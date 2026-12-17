# Changelog

## 2.1.0 (unreleased)

- **Breaking change** — Removed `@mcma/azure-logger/application-insights`. Use the [native Azure Functions logger](azure/logger/README.md) instead.
- Updated cloud SDKs and HTTP dependencies and removed unused dependencies and redundant peers. Google HTTP Functions applications that use `@google-cloud/functions-framework` must declare it directly.

- Added opt-in ProcessCancelOperation to @mcma/worker with an optional backend cancellation hook. Final assignments stay unchanged. Hook failures are logged and cancellation proceeds by default.

- Worker profile handlers can customize fallback problem types and titles through ProcessJobAssignmentOperation options. Framework failures retain their existing defaults.
- Opt into strictInputValidation to reject nullish required inputs, blank strings and empty arrays. Existing presence-only validation remains the default.

- ResourceManager and ResourceManagerProvider accept partial configuration. Worker registry variables retain provider HTTP defaults, and per-call HTTP options merge with those defaults without changing caller-owned configuration.

- Security: API key rules could authorize unintended paths through substring matches. Rules now match full paths and only configured keys qualify for shared authenticated permissions. Review prefix patterns before upgrading. First-match order is preserved within each group. Set `matchMode: "any"` to opt into additive permissions. Method lists now accept multiple HTTP methods.

- Security: structured messages and formatted arguments could expose credential fields. MCMA loggers now redact these fields recursively, including configured additions from `MCMA_LOG_REDACT_KEYS`. Google Cloud now uses the shared flattened event format.
- Security: exception stacks previously included unfiltered context. Stacks and detailed cause chains now include redacted copies while preserving the original context for callers.

- Worker updates preserve Completed, Failed and Canceled assignments. Delayed invocations skip profile execution and skipped writes send no notification. Built-in database providers reject concurrent stale replacements.

- Omit HTTP transport causes and reason phrases from logged exceptions, including formatted and nested errors. Remove URL credentials and query strings from AWS region and resource lookup errors.
- Standard log events retain tracker ID, label and string-valued custom jobId. Other custom tracker fields are no longer emitted.

- AWS, Azure and Google Cloud API controllers now log request metadata at debug level. Remove application logging of raw events and contexts when upgrading.
- Set `requestLogging` to `false` or supply a replacement callback. See the README for the fields available.
- HTTP errors omit request and response bodies, credentials and query strings from their diagnostic context in logs. Response data remains accessible as `error.context.response` but is no longer enumerable.

## 2.0.0

### Breaking changes

- All 30 libraries now publish ESM JavaScript and TypeScript declarations. Migrate consuming applications to ESM and use Node-aware TypeScript module resolution.
- Node.js 22 or newer is required. Node.js 18 and 20 are no longer supported.

### Build and release

- Pin TypeScript 5.9.3 and use its fixed `Node20` module mode.
- Fix interoperability with the existing CommonJS dependencies without changing external dependency versions.
- Fix declarations for strict TypeScript consumers and explicitly declare their Axios, AWS SDK, Express type and Azure Functions dependencies without upgrading their locked versions.
- Build unpublished internal dependencies through npm workspaces with one committed lockfile, while retaining Gradle entry points.
- Verify Linux on Node 22, 24 and 26, and Windows on Node 22, including tests and installation of all packed libraries.
- Publish manually through GitHub Actions and npm trusted publishing, with a dry-run option and verification before any package is published.
