# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.0.0] - 2026-03-09

### Added

**Core recording**
- `TrafficRecorder` — Express middleware that captures real HTTP traffic automatically
- `attachAxiosRecorder` — patches any Axios instance to record outgoing requests
- Automatic header sanitisation (redacts `Authorization`, `Cookie`, `x-api-key`)
- Configurable `filter` and `sanitize` hooks per recorder
- Interaction deduplication: collapses identical `method + path + status` recordings

**Contract generation**
- `ContractGenerator` — produces valid Pact v2 JSON from recorded interactions
- Smart matcher generation: wraps response bodies in `Pact::SomethingLike` / `Pact::ArrayLike`
- Multi-recording merge: combines N recordings of the same route into a single matcher-based body
- Automatic semantic version bumping (`patch` / `minor` / `major`) on contract updates

**Regression detection**
- `RegressionDetector` — replays contracts against live providers with deep field-level diffing
- Detects `field_removed` (breaking), `type_changed` (breaking), `status_changed` (breaking)
- Detects `value_changed` (warning), `field_added` (info)
- `providerStateHandler` hook for DB fixture setup before each interaction
- Single-interaction spot-check via `runSingle()`

**Dependency graph**
- `DependencyGraphManager` — auto-discovers all consumer ↔ provider relationships by scanning pact files
- Live file watching via chokidar — graph updates when contracts are added, changed, or deleted
- `getImpactedServices(provider)` — computes full transitive dependency chain
- `renderAscii()` — human-readable dependency map for CLI output
- `markBroken()` / `markHealthy()` — tracks verification status per edge

**Notifications**
- `Notifier` — Slack incoming webhooks with colour-coded attachments
- Generic HTTP webhook support
- Distinct event kinds: `contract_created`, `contract_updated`, `contract_broken`, `verification_passed`, `verification_failed`
- `mentionOnBreaking` — auto-mentions a user or channel on breaking regressions

**Test data**
- `TestDataManager` — derives provider state fixtures from real captured payloads
- `buildMocks()` — generates real-data mock responses for downstream stubbing
- `MockServer` — lightweight Express server serving real-data mocks on a configurable port
- Snapshot save/load for golden-file regression checks

**Async / message queues**
- `AsyncMessageRecorder` — records pub/sub messages (Kafka, RabbitMQ, SQS, etc.)
- Auto-generates `AsyncContract` from recorded messages, grouped by topic
- Required-field intersection: fields present in every recording become contract requirements
- `AsyncContractVerifier` — verifies consumer handlers against async contracts
- `verifyProducerMessage()` — validates outgoing messages match expected schema

**Contract lifecycle & approvals**
- `ContractManager` — orchestrates the full record → generate → verify → notify lifecycle
- Approval workflow: `requestApproval()`, `approveChange()`, `rejectChange()`
- Pending approval query per consumer team
- Auto-notification of all affected consumers when a provider changes its API

**CI/CD**
- `CiRunner` — loads all contracts, runs verification, prints summary table, returns exit code
- `runAndExit()` — single-call CI entrypoint
- `writeGitHubActionsOutput()` — sets GitHub Actions step outputs
- Contract skip patterns (glob) for excluding legacy services
- Per-provider URL configuration via environment variables

**Facade**
- `SmartPact` — single-instance facade wiring all subsystems together
- `smartPact.middleware(consumer, provider)` — one-line Express integration
- `smartPact.recordAxios(instance, consumer, provider)` — one-line Axios integration
- `smartPact.startMockServer(consumer, provider, port)` — real-data mock server
- `smartPact.runCi(opts)` — full CI pipeline from one call
