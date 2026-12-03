import { WebApi, getBearerHandler, getPersonalAccessTokenHandler } from 'azure-devops-node-api/WebApi.js';
import type { IRequestOptions } from 'azure-devops-node-api/interfaces/common/VsoBaseInterfaces.js';
import type * as TestInterfaces from 'azure-devops-node-api/interfaces/TestInterfaces.js';
import type * as Test from 'azure-devops-node-api/TestApi.js';
import type { Reporter, TestCase, TestCollection, TestModule } from 'vitest/node';
import Logger from './logger.js';
import { IWorkItemTrackingApi } from "azure-devops-node-api/WorkItemTrackingApi";
/**
 * How the token is sent to Azure DevOps.
 * - `pat`: a Personal Access Token (Basic auth).
 * - `bearer`: an OAuth/Entra access token, such as the pipeline's `$(System.AccessToken)`.
 * - `auto` (default): `bearer` when the token is a JWT, which `System.AccessToken` is, otherwise `pat`.
 */
export type AzureAuthType = 'auto' | 'pat' | 'bearer';

// Azure DevOps accepts at most 200 test case ids per points query; stay below it.
const MAX_TEST_CASE_IDS_PER_QUERY = 190;
// Page size for points queries. The server may return fewer per page, so pages are read until one comes back empty.
const POINTS_PAGE_SIZE = 200;
// Upper bound on pages per batch, so a server that ignores $skip cannot cause an endless loop.
const MAX_POINTS_PAGES = 500;
// Results are published in chunks to stay well under the request size limit.
const RESULTS_PER_REQUEST = 100;

export interface AzureReporterOptions {
  token: string;
  authType?: AzureAuthType;
  planId: number;
  orgUrl: string;
  projectName: string;
  environment?: string;
  testRunTitle?: string;
  testRunConfig?: Omit<TestInterfaces.RunCreateModel, 'name' | 'automated' | 'plan' | 'pointIds'>;
  logging?: boolean;
  isDisabled?: boolean;
  testPointMapper?: (
    // eslint-disable-next-line no-unused-vars
    testCase: TestCase,
    // eslint-disable-next-line no-unused-vars
    testPoints: TestInterfaces.TestPoint[]
  ) => Promise<TestInterfaces.TestPoint[] | undefined>;
}

interface TestResult {
  testCase: TestCase;
  caseIds: string[];
  outcome: string;
  duration: number;
  error?: string;
  stack?: string;
}

class AzureDevOpsReporter implements Reporter {
  private readonly logger: Logger;
  // Created on first use and always awaited right away, so a bad token can never surface as an unhandled rejection.
  private testApiPromise?: Promise<Test.ITestApi>;
  private workItemApiPromise?: Promise<IWorkItemTrackingApi>;
  private azureConnection?: WebApi;
  // Set once Azure DevOps reporting has failed (bad config, invalid/expired token, API error). Tests keep running.
  private reportingFailed = false;
  private readonly azureOptions: Required<AzureReporterOptions>;
  private readonly pendingResults: TestResult[] = [];
  private testRunId?: number;
  private hasAnnotatedTests: boolean = false;
  private readonly testPointMapper: (
    // eslint-disable-next-line no-unused-vars
    testCase: TestCase,
    // eslint-disable-next-line no-unused-vars
    testPoints: TestInterfaces.TestPoint[]
  ) => Promise<TestInterfaces.TestPoint[] | undefined>;

  constructor(options: AzureReporterOptions) {
    // Default test point mapper
    const defaultTestPointMapper = async (
      testCase: TestCase,
      testPoints: TestInterfaces.TestPoint[]
    ): Promise<TestInterfaces.TestPoint[] | undefined> => {
      if (testPoints.length > 1) {
        console.warn(
          `There are ${testPoints.length} testPoints found for the test case "${testCase.name}". ` +
          'You should set testRunConfig.configurationIds and/or use a testPointMapper!'
        );
      }
      return testPoints;
    };

    this.azureOptions = {
      environment: '',
      testRunTitle: 'Vitest Test Run',
      logging: false,
      testPointMapper: defaultTestPointMapper,
      isDisabled: false,
      authType: 'auto',
      ...options
    } as Required<AzureReporterOptions>;

    this.testPointMapper = options.testPointMapper || defaultTestPointMapper;
    this.logger = new Logger(this.azureOptions.logging);

    // Skip validation and Azure connection if disabled
    if (this.azureOptions.isDisabled) {
      this.logger.info('Azure DevOps Reporter is disabled. Skipping validation and connection setup.');
      return;
    }

    // A configuration problem disables reporting with a warning instead of failing the test run.
    try {
      this.validateConfig();
    } catch (error: any) {
      this.disableReporting(error.message);
      return;
    }

    this.azureConnection = new WebApi(
      this.azureOptions.orgUrl,
      this.createAuthHandler(),
      {
        allowRetries: true,
        maxRetries: 5
      } as IRequestOptions
    );
  }

  private validateConfig(): void {
    const requiredFields: Array<keyof AzureReporterOptions> = ['orgUrl', 'projectName', 'planId', 'token'];

    for (const field of requiredFields) {
      if (!this.azureOptions[field]) {
        throw new Error(`'${field}' is not set`);
      }
    }

    try {
      new URL(this.azureOptions.orgUrl);
    } catch {
      throw new Error(`'orgUrl' must be a valid URL`);
    }

    if (typeof this.azureOptions.planId !== 'number' || this.azureOptions.planId <= 0) {
      throw new Error(`'planId' must be a positive number`);
    }

    if (!['auto', 'pat', 'bearer'].includes(this.azureOptions.authType)) {
      throw new Error(`'authType' must be 'auto', 'pat' or 'bearer'`);
    }
  }

  private createAuthHandler() {
    const { token, authType } = this.azureOptions;
    // System.AccessToken and other Entra/OAuth access tokens are JWTs; PATs are not.
    const isJwt = /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/.test(token);
    const useBearer = authType === 'bearer' || (authType === 'auto' && isJwt);
    this.logger.debug(`Authenticating to Azure DevOps with a ${useBearer ? 'bearer token' : 'personal access token'}`);
    return useBearer ? getBearerHandler(token) : getPersonalAccessTokenHandler(token);
  }

  private isActive(): boolean {
    return !this.azureOptions.isDisabled && !this.reportingFailed && this.azureConnection !== undefined;
  }

  private getTestApi(): Promise<Test.ITestApi> {
    this.testApiPromise ??= this.azureConnection!.getTestApi();
    return this.testApiPromise;
  }

  private getWorkItemApi(): Promise<IWorkItemTrackingApi> {
    this.workItemApiPromise ??= this.azureConnection!.getWorkItemTrackingApi();
    return this.workItemApiPromise;
  }

  private describeError(error: any): string {
    const status = error?.statusCode ?? error?.status;
    if (status === 401) {
      return 'the token is invalid or has expired (HTTP 401)';
    }
    if (status === 403) {
      return 'the token is not allowed to do this (HTTP 403); check its scopes or the build service permissions';
    }
    // Azure DevOps puts its JSON error body in the message; keep just the readable part.
    const message = String(error?.message ?? error);
    const match = /"message":"([^"]+)"/.exec(message);
    return match ? match[1] : message;
  }

  /** Stops all further Azure DevOps calls for this run and warns once. The test run itself is not affected. */
  private disableReporting(reason: string): void {
    if (this.reportingFailed) {
      return;
    }
    this.reportingFailed = true;
    const message = `Azure DevOps reporting is disabled for this run: ${reason}. Tests are not affected, but results will not be published.`;
    this.logger.warn(message);
    if (process.env.TF_BUILD === 'True') {
      // Show it as a warning on the Azure Pipelines run summary.
      console.log(`##vso[task.logissue type=warning]${message}`);
    }
  }

  async onEnd(): Promise<void> {
    try {
      if (this.azureConnection && typeof (this.azureConnection as any).dispose === 'function') {
        (this.azureConnection as any).dispose();
      }
    } catch (error: any) {
      this.logger.warn(`Error disposing Azure connection: ${error.message}`);
    }
  }

  // Additional cleanup method that Vitest might call
  async close(): Promise<void> {
    await this.onEnd();
  }

  private async getTestPointsForTestCases(testCases: string[]): Promise<Map<string, TestInterfaces.TestPoint[]>> {
    const result = new Map<string, TestInterfaces.TestPoint[]>();

    const testcaseIds = [...new Set(testCases.map(id => parseInt(id, 10)).filter(id => !isNaN(id)))];

    const api = await this.getTestApi();

    for (let i = 0; i < testcaseIds.length; i += MAX_TEST_CASE_IDS_PER_QUERY) {
      const batch = testcaseIds.slice(i, i + MAX_TEST_CASE_IDS_PER_QUERY);
      const pointsQuery: TestInterfaces.TestPointsQuery = {
        pointsFilter: { testcaseIds: batch },
      };

      // The query returns points for every plan and configuration of these test cases, one page at a time.
      // Without paging only the first page came back, so test cases past it lost their points.
      let skip = 0;
      for (let page = 0; page < MAX_POINTS_PAGES; page++) {
        const response = await api.getPointsByQuery(pointsQuery, this.azureOptions.projectName, skip, POINTS_PAGE_SIZE);
        const points = response?.points ?? [];
        if (points.length === 0) {
          break;
        }

        for (const point of points) {
          if (point.testCase?.id) {
            const testCaseId = point.testCase.id;
            if (!result.has(testCaseId)) {
              result.set(testCaseId, []);
            }
            result.get(testCaseId)!.push(point);
          }
        }
        skip += points.length;
      }
    }

    return result;
  }

  private filterTestPoints(
    testPoints: TestInterfaces.TestPoint[],
    testCaseId: string
  ): TestInterfaces.TestPoint[] {
    return testPoints?.filter((testPoint) => {
      // Filter by plan ID
      if (!testPoint.testPlan?.id || parseInt(testPoint.testPlan.id, 10) !== this.azureOptions.planId) {
        return false;
      }

      // Filter by test case ID
      if (!testPoint.testCase?.id || testPoint.testCase.id !== testCaseId) {
        return false;
      }

      // Filter by configuration IDs if specified
      if (this.azureOptions.testRunConfig?.configurationIds?.length) {
        const configIds = this.azureOptions.testRunConfig.configurationIds;
        const pointConfigId = testPoint.configuration?.id ? parseInt(testPoint.configuration.id, 10) : null;
        if (pointConfigId && !configIds.includes(pointConfigId)) {
          return false;
        }
      }

      return true;
    }) || [];
  }

  async onInit() {
    if (this.azureOptions.isDisabled) {
      this.logger.info('Azure DevOps Reporter is disabled. No Azure DevOps integration will be performed.');
      return;
    }
    // We'll defer initialization until we know there are annotated tests
    this.logger.info('Azure DevOps Reporter initialized. Will create test run only if annotated tests are found.');
  }

  private async ensureTestRunCreated() {
    if (this.azureOptions.isDisabled) {
      return; // Skip if disabled
    }

    if (this.testRunId || !this.hasAnnotatedTests) {
      return; // Already created or no annotated tests
    }

    const runTitle = `${this.azureOptions.environment ? `[${this.azureOptions.environment}] ` : ''}${this.azureOptions.testRunTitle}`;
    const api = await this.getTestApi();
    const runModel: TestInterfaces.RunCreateModel = {
      name: runTitle,
      automated: true,
      plan: { id: String(this.azureOptions.planId) },
      ...(this.azureOptions.testRunConfig
        ? this.azureOptions.testRunConfig
        : {
          configurationIds: [1],
        }),
    };

    const run = await api.createTestRun(runModel, this.azureOptions.projectName);

    if (!run?.id) {
      throw new Error('Failed to create test run');
    }

    this.logger.info(`Created test run ${run.id}`);
    this.testRunId = run.id;
  }

  private async updateAutomationProperties(testCase: TestCase, caseIds: string[]): Promise<void> {
    if (!this.isActive() || caseIds.length === 0) {
      return;
    }

    try {
      const workItemApi = await this.getWorkItemApi();

      // Process each test case ID
      for (const caseId of caseIds) {
        const workItem = await workItemApi.getWorkItem(Number(caseId), ["Microsoft.VSTS.TCM.AutomationStatus"]);

        if (workItem.fields?.["Microsoft.VSTS.TCM.AutomationStatus"] === "Not Automated") {
          this.logger.info(`Found 'Not Automated' Test Case ${caseId}, will be marked as 'Automated'`);

          const patchDocument = [
            {
              op: "add",
              path: "/fields/Microsoft.VSTS.TCM.AutomatedTestName",
              value: testCase.name,
            },
            {
              op: "add",
              path: "/fields/Microsoft.VSTS.TCM.AutomatedTestStorage",
              value: "Bentley-Admin-App-playwright-tests",
            },
            {
              op: "add",
              path: "/fields/Microsoft.VSTS.TCM.AutomationStatus",
              value: "Automated",
            },
            {
              op: "add",
              path: "/fields/Microsoft.VSTS.TCM.AutomatedTestId",
              value: testCase.id || testCase.name,
            },
          ];

          await workItemApi.updateWorkItem({}, patchDocument, workItem.id!);
          this.logger.info(`Updated Test Case ${caseId} automation properties`);
        } else {
          this.logger.debug(`Test Case ${caseId} automation status: ${workItem.fields?.["Microsoft.VSTS.TCM.AutomationStatus"]}`);
        }
      }
    } catch (error: any) {
      // 401 means the token itself is bad, so stop. Anything else (including a 403 for a token that can't edit
      // work items) is not fatal: results can still be published without the automation fields.
      if ((error?.statusCode ?? error?.status) === 401) {
        this.disableReporting(this.describeError(error));
        return;
      }
      this.logger.warn(`Could not update automation properties for test case ${caseIds.join(', ')}: ${this.describeError(error)}`);
    }
  }

  async onTestRunEnd(testModules: ReadonlyArray<TestModule>, unhandledErrors: ReadonlyArray<any>, reason: 'passed' | 'failed' | 'interrupted') {
    if (this.azureOptions.isDisabled) {
      this.logger.info('Azure DevOps Reporter is disabled. Skipping test result publishing.');
      return;
    }

    if (!this.isActive()) {
      // disableReporting() has already warned.
      return;
    }

    if (!this.hasAnnotatedTests) {
      this.logger.info('No annotated tests found, skipping Azure DevOps workflow');
      return;
    }

    if (this.pendingResults.length === 0) {
      this.logger.info('No test results to publish');
      return;
    }

    if (!this.testRunId) {
      this.logger.warn('No test run ID available, skipping result publishing');
      return;
    }

    try {
      await this.publishResults(this.testRunId);
    } catch (error: any) {
      this.disableReporting(`could not publish results to test run ${this.testRunId}: ${this.describeError(error)}`);
      // Best effort: don't leave the run "In progress" in Azure DevOps.
      try {
        const api = await this.getTestApi();
        await api.updateTestRun({ state: 'Aborted' }, this.azureOptions.projectName, this.testRunId);
      } catch {
        // Already warned above.
      }
    } finally {
      await this.close();
    }
  }

  private async publishResults(testRunId: number): Promise<void> {
    const api = await this.getTestApi();

    // Group results by case ID
    const resultsByCase = new Map<string, TestResult[]>();
    for (const result of this.pendingResults) {
      for (const caseId of result.caseIds) {
        const results = resultsByCase.get(caseId) || [];
        results.push(result);
        resultsByCase.set(caseId, results);
      }
    }

    // Get all test case IDs for fetching test points
    const allCaseIds = Array.from(resultsByCase.keys());
    const testPointsMap = await this.getTestPointsForTestCases(allCaseIds);

    // Create test results
    const testResults: TestInterfaces.TestCaseResult[] = [];
    for (const [caseId, results] of resultsByCase) {
      // Use latest result for this case ID
      const result = results[results.length - 1];

      // Get and filter test points for this test case
      const allTestPoints = testPointsMap.get(caseId) || [];
      const filteredTestPoints = this.filterTestPoints(allTestPoints, caseId);

      // Use test point mapper to resolve which test points to use
      const selectedTestPoints = await this.testPointMapper(result.testCase, filteredTestPoints);

      if (!selectedTestPoints || selectedTestPoints.length === 0) {
        this.logger.warn(`No test points found for test case ${caseId}. Creating result without test point.`);

        // Build full test name including describe context
        const fullTestName = result.testCase.name;

        // Create result without test point (for unplanned tests)
        const testCaseResult: TestInterfaces.TestCaseResult = {
          testCase: { id: caseId },
          testCaseTitle: fullTestName,
          testCaseRevision: 1,
          outcome: result.outcome,
          state: 'Completed',
          durationInMs: result.duration,
          errorMessage: result.error,
          stackTrace: result.stack,
          // Add automated test information for better identification
          automatedTestName: fullTestName,
          automatedTestType: 'Vitest',
          automatedTestStorage: (result.testCase as any).file?.filepath || 'vitest',
          runBy: {
            id: process.env.BUILD_REQUESTEDFORID || undefined,
            displayName: process.env.BUILD_REQUESTEDFOR || 'Vitest Reporter',
          }
        };

        testResults.push(testCaseResult);
      } else {
        // Create results for each selected test point
        for (const testPoint of selectedTestPoints) {
          // Build full test name including describe context
          const fullTestName = result.testCase.name;

          const testCaseResult: TestInterfaces.TestCaseResult = {
            testCase: { id: caseId },
            testCaseTitle: fullTestName,
            testCaseRevision: 1,
            testPoint: { id: String(testPoint.id) },
            outcome: result.outcome,
            state: 'Completed',
            durationInMs: result.duration,
            errorMessage: result.error,
            stackTrace: result.stack,
            // Add automated test information for better identification
            automatedTestName: fullTestName,
            automatedTestStorage: (result.testCase as any).file?.filepath || 'vitest',
            runBy: {
              id: process.env.BUILD_REQUESTEDFORID || undefined,
              displayName: process.env.BUILD_REQUESTEDFOR || 'Vitest Reporter',
            }
          };

          testResults.push(testCaseResult);
        }
      }
    }

    // Publish in chunks: a single request with hundreds of results can exceed Azure DevOps' request limits.
    for (let i = 0; i < testResults.length; i += RESULTS_PER_REQUEST) {
      await api.addTestResultsToTestRun(testResults.slice(i, i + RESULTS_PER_REQUEST), this.azureOptions.projectName, testRunId);
    }
    this.logger.info(`Published ${testResults.length} test results`);

    await api.updateTestRun(
      { state: 'Completed' },
      this.azureOptions.projectName,
      testRunId
    );
    this.logger.info(`Completed test run ${testRunId}`);
  }

  async onTestModuleEnd(testModule: TestModule): Promise<void> {
    if (!this.isActive()) {
      return;
    }

    // Process all test cases in the module
    const testCases = this.getAllTestCases(testModule);

    for (const testCase of testCases) {
      const result = testCase.result();
      const state = result?.state || 'unknown';

      const caseIds = this.getCaseIdsFromAnnotations(testCase);

      if (caseIds.length === 0) {
        continue;
      }

      // Update automation properties for test case IDs
      await this.updateAutomationProperties(testCase, caseIds);

      // Mark that we found annotated tests
      this.hasAnnotatedTests = true;

      // Ensure test run is created now that we know we have annotated tests.
      // A failure here (e.g. an expired token) must not fail the Vitest run, so it becomes a warning.
      try {
        await this.ensureTestRunCreated();
      } catch (error: any) {
        this.disableReporting(`could not create the test run: ${this.describeError(error)}`);
      }
      if (!this.isActive()) {
        return;
      }

      // Get duration from the test task if available
      const duration = (testCase as any).task?.result?.duration || 0;

      const testResult: TestResult = {
        testCase: testCase,
        caseIds,
        outcome: this.getAzureStatus(state),
        duration: duration,
      };

      // Check the test result state for errors
      if (state === 'failed' && result?.errors && result.errors.length > 0) {
        testResult.error = result.errors
          .map((error: any, idx: number) => `ERROR #${idx + 1}:\n${error.message?.replace(/\u001b\[.*?m/g, '')}`)
          .join('\n\n');
        testResult.stack = result.errors
          .map((error: any, idx: number) => `STACK #${idx + 1}:\n${error.stack?.replace(/\u001b\[.*?m/g, '')}`)
          .join('\n\n');
      }

      this.pendingResults.push(testResult);
    }
  }

  private getAllTestCases(testModule: TestModule): TestCase[] {
    const testCases: TestCase[] = [];

    function collectTestCases(collection: TestCollection): void {
      // Handle TestCollection which is iterable
      for (const child of collection) {
        if (child.type === 'test') {
          testCases.push(child as TestCase);
        } else if (child.children) {
          collectTestCases(child.children);
        }
      }
    }

    if (testModule.children) {
      collectTestCases(testModule.children);
    }

    return testCases;
  }

  private getCaseIdsFromAnnotations(testCase: TestCase): string[] {
    const caseIds: string[] = [];
    const annotations = testCase.annotations ? testCase.annotations() : [];
    if (Array.isArray(annotations)) {
      annotations.forEach((annotation: any) => {
        if (annotation.message) {
          const idRegex = /\[([0-9,\s]+)\]/g;
          let match;
          while ((match = idRegex.exec(annotation.message)) !== null) {
            const ids = match[1].split(',').map(id => id.trim()).filter(id => id.length > 0);
            caseIds.push(...ids);
          }
        }
      });
    }
    const testNameRegex = /\[([0-9,\s]+)\]/g;
    let nameMatch;
    while ((nameMatch = testNameRegex.exec(testCase.name)) !== null) {
      const ids = nameMatch[1].split(',').map(id => id.trim()).filter(id => id.length > 0);
      caseIds.push(...ids);
    }
    const uniqueIds = [...new Set(caseIds)];
    return uniqueIds;
  }

  private getAzureStatus(state: string): string {
    switch (state) {
      case 'passed':
        return 'Passed';
      case 'failed':
        return 'Failed';
      case 'skipped':
        return 'NotApplicable';
      case 'pending':
        return 'Paused';
      case 'unknown':
      default:
        return 'Passed';
    }
  }
}

export default AzureDevOpsReporter;
