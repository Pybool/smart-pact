/**
 * SmartPact
 * ─────────
 * The single public entry point for the entire library.
 *
 * SmartPact is a zero-maintenance wrapper around @pact-foundation/pact that:
 *
 *  ✅ Auto-generates contracts from real HTTP traffic (no manual writing)
 *  ✅ Auto-discovers all consumer-provider relationships
 *  ✅ Detects data regressions beyond structural contract checks
 *  ✅ Sends Slack/webhook notifications on contract changes
 *  ✅ Manages test data using REAL captured payloads
 *  ✅ Supports async/message-based contracts
 *  ✅ Integrates into any CI/CD pipeline with a single command
 *  ✅ Provides a click-to-approve workflow for contract changes
 */

export { SmartPact } from './smart-pact-core';

// Public API surface
export { TrafficRecorder, attachAxiosRecorder } from './recorder/traffic-recorder';
export { ContractGenerator } from './recorder/contract-generator';
export { RegressionDetector } from './regression/regression-detector';
export { DependencyGraphManager } from './manager/dependency-graph';
export { ContractManager } from './manager/contract-manager';
export { SmartPactTestContext } from './manager/context-manager';
export { Notifier } from './notifications/notifier';
export { TestDataManager, MockServer } from './data/test-data-manager';
export { AsyncMessageRecorder, AsyncContractVerifier } from './async/async-recorder';
export { CiRunner, writeGitHubActionsOutput } from './ci/ci-runner';

// Types
export type {
  SmartPactConfig,
  RecordedInteraction,
  PactContract,
  RegressionReport,
  RegressionFinding,
  ContractChangeEvent,
  NotifierConfig,
  CiResult,
  DependencyGraph,
} from './types';

export type { ReplayOptions } from './regression/regression-detector';
export type { ApprovalRecord } from './manager/contract-manager';
export type { TestAction, ActionHandler } from './manager/context-manager';
export type { RecordedMessage, AsyncContract, AsyncVerificationResult } from './async/async-recorder';
export type { MockResponse, ProviderStateFixture } from './data/test-data-manager';
export type { CiSuiteResult } from './ci/ci-runner';
