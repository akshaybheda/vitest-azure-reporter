# Changelog

## [2.2.0] - Resilient reporting and System.AccessToken

### Added

- `authType` option (`'auto'` | `'pat'` | `'bearer'`, default `'auto'`). Azure Pipelines' `$(System.AccessToken)` now works as `token`: it is detected as a JWT and sent as a bearer token.
- Reporting failures show as an Azure Pipelines warning (`##vso[task.logissue type=warning]`) when running under `TF_BUILD`.

### Fixed

- Runs with more than ~200 test case IDs lost results: the test points query returned only its first page. Points are now paged until Azure DevOps returns no more, and results are published 100 per request.
- An invalid or expired token no longer aborts the Vitest run with an unhandled rejection. The Azure DevOps clients are created lazily, and any reporting failure (bad config, HTTP 401, API errors) prints one warning and disables reporting for the rest of the run; tests are unaffected.
- A missing or invalid option (`token`, `orgUrl`, `projectName`, `planId`) now disables reporting with a warning instead of throwing from the constructor.
- If publishing fails after the test run was created, the run is marked `Aborted` instead of being left in progress.

## [2.1.0] - Vitest 5 Support

### Changed

- Peer dependency widened from `vitest: ^4.1.1` to `vitest: ^4.1.1 || ^5.0.0`. The reporter uses only the `vitest/node` reporter API (`onInit`, `onTestModuleEnd`, `onTestRunEnd`, `TestCase.result()`, `TestCase.annotations()`), which Vitest 5 left unchanged, so no code changes were needed.
- Development now builds and type-checks against Vitest 5.1.2; `vite` is a dev dependency because Vitest 5 made it a peer.
- Publish workflow runs on Node.js 22.

No configuration changes are required. Vitest 4 users can upgrade without changing anything.

## [2.0.0] - BREAKING CHANGE: Vitest 4.0 Support

### Changed

- **BREAKING**: Updated to support Vitest v4.0.16
- Updated `onTestRunEnd` method signature to match new Vitest v4 Reporter API (added `unhandledErrors` and `reason` parameters)
- Updated peer dependency from `vitest: ^3.0.0` to `vitest: ^4.0.16`

### Migration Guide

This version requires Vitest v4.0.16 or higher. Update your Vitest dependency to v4:

```bash
npm install vitest@^4.0.16
# or
yarn add vitest@^4.0.16
```

The reporter API is backward compatible for basic usage, but the internal methods have been updated to match Vitest v4's new reporter lifecycle.

## [1.0.5] - Previous Release

### Fixed

- Everything works as expected
- All core functionality is operational
- Minor bug fixes and improvements

## [1.0.2] - Previous Release

### Fixed

- Everything works as expected
- All core functionality is operational

- Minor bug fixes and improvements

## [1.0.0] - Initial version

### Added

- Initial release of Vitest Azure Reporter
- Core reporting functionality for Azure DevOps
- Basic test result reporting to Azure Pipelines
- Integration with Vitest test framework

[2.0.0]: https://github.com/akshaybheda/vitest-azure-reporter/compare/v1.0.5...v2.0.0
[1.0.5]: https://github.com/akshaybheda/vitest-azure-reporter/compare/v1.0.2...v1.0.5
[1.0.3]: https://github.com/akshaybheda/vitest-azure-reporter/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/akshaybheda/vitest-azure-reporter/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/akshaybheda/vitest-azure-reporter/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/akshaybheda/vitest-azure-reporter/releases/tag/v1.0.0
