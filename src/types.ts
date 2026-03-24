
export interface RecordedRequest {
  method: string;
  path: string;
  query?: Record<string, string | string[]>;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface RecordedResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/** A single captured HTTP exchange between a consumer and a provider */
export interface RecordedInteraction {
  id: string;
  consumerService: string;
  providerService: string;
  description: string;
  providerState?: string;
  request: RecordedRequest;
  response: RecordedResponse;
  capturedAt: Date;
  /** The raw payload snapshot used for data-level regression */
  responseSnapshot: string;
}


export interface ContractInteraction {
  description: string;
  providerState?: string;
  request: RecordedRequest;
  response: RecordedResponse;
}

export interface PactContract {
  consumer: { name: string };
  provider: { name: string };
  interactions: ContractInteraction[];
  metadata: {
    pactSpecification: { version: string };
    generatedAt: string;
    generatedBy: string;
    version: string;
  };
}


export interface ServiceNode {
  name: string;
  type: 'consumer' | 'provider' | 'both';
  lastSeen: Date;
}

export interface ServiceEdge {
  consumer: string;
  provider: string;
  contractVersion: string;
  contractPath: string;
  status: 'healthy' | 'broken' | 'stale' | 'pending';
  lastVerified: Date | null;
  interactionCount: number;
}

export interface DependencyGraph {
  nodes: Map<string, ServiceNode>;
  edges: ServiceEdge[];
}


export type RegressionSeverity = 'breaking' | 'warning' | 'info';

export interface RegressionFinding {
  interactionId: string;
  description: string;
  severity: RegressionSeverity;
  path: string;         // JSON path to the changed field  e.g. "data.user.phone"
  expected: unknown;
  actual: unknown;
  kind: 'field_removed' | 'field_added' | 'value_changed' | 'type_changed' | 'status_changed';
}

export interface RegressionReport {
  consumer: string;
  provider: string;
  runAt: Date;
  totalInteractions: number;
  passed: number;
  failed: number;
  findings: RegressionFinding[];
}


export interface ContractChangeEvent {
  kind: 'contract_created' | 'contract_updated' | 'contract_broken' | 'verification_passed' | 'verification_failed';
  consumer: string;
  provider: string;
  version: string;
  changedFields?: string[];
  regressions?: RegressionFinding[];
  runId: string;
  timestamp: Date;
}

export interface NotifierConfig {
  slack?: {
    webhookUrl: string;
    channel?: string;
    mentionOnBreaking?: string; // @channel or @username
  };
  webhook?: {
    url: string;
    headers?: Record<string, string>;
  };
  /** Print to stdout (always available) */
  console?: boolean;
}


import { Request } from "express";

export interface SmartPactConfig {
  /** Directory where generated pact files are stored */
  pactDir: string;

  /** Where to store traffic recordings (JSON DB) */
  recordingsDir: string;

  /** Function used to determine whether a request should be recorded */
  filter?: (req: Request) => boolean;

  /** Log level */
  logLevel?: 'debug' | 'info' | 'warn' | 'error';

  /** Notification channels */
  notifications?: NotifierConfig;

  /** Auto-deduplicate interactions that are structurally identical */
  deduplicateInteractions?: boolean;

  arrayItemsExactMatching?: boolean;

  /** Semver bump strategy when contracts auto-update */
  versionBump?: 'patch' | 'minor' | 'major';
}


export interface CiResult {
  ok: boolean;
  consumer: string;
  provider: string;
  interactions: number;
  regressions: number;
  findings: RegressionFinding[];
  durationMs: number;
}



