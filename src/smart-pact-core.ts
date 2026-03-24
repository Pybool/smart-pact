/**
 * SmartPact (core facade)
 * ───────────────────────
 * Fluent API that wires all subsystems together.
 * Designed to be a drop-in replacement for any existing Pact setup.
 */

import * as path from 'path';
import { ContractManager } from './manager/contract-manager';
import { DependencyGraphManager } from './manager/dependency-graph';
import { Notifier } from './notifications/notifier';
import { CiRunner } from './ci/ci-runner';
import { AsyncMessageRecorder, AsyncContractVerifier } from './async/async-recorder';
import { TestDataManager, MockServer } from './data/test-data-manager';
import { TrafficRecorder, attachAxiosRecorder } from './recorder/traffic-recorder';
import { RegressionDetector } from './regression/regression-detector';
import { SmartPactConfig } from './types';
import { createSmartPactLogger } from './utils/logger';
import { setSmartPactConfig } from './config/config-store';

export class SmartPact {
  private readonly config: Required<SmartPactConfig>;
  private readonly notifier: Notifier | undefined;
  private readonly manager: ContractManager;
  private readonly log: ReturnType<typeof createSmartPactLogger>;

  constructor(config: SmartPactConfig) {
    this.config = {
      pactDir: config.pactDir,
      recordingsDir: config.recordingsDir,

      // default: record everything
      filter: config.filter ?? (() => true),

      logLevel: config.logLevel ?? 'info',
      notifications: config.notifications ?? {},

      arrayItemsExactMatching: config.arrayItemsExactMatching ?? true,

      deduplicateInteractions: config.deduplicateInteractions ?? true,
      versionBump: config.versionBump ?? 'patch',
    };

    setSmartPactConfig(this.config);

    this.log = createSmartPactLogger(this.config.logLevel);

    if (Object.keys(this.config.notifications ?? {}).length > 0) {
      this.notifier = new Notifier(this.config.notifications);
    }

    this.manager = new ContractManager(this.config, this.notifier);
  }


  /** Start the dependency graph watcher. Call once at app start. */
  async start(): Promise<this> {
    await this.manager.start();
    this.log.info('SmartPact started: OK');
    return this;
  }

  stop(): void {
    this.manager.stop();
  }


  /**
   * Returns an Express middleware that records all traffic between
   * consumer and provider automatically.
   *
   * @example
   * app.use(smartPact.middleware('frontend', 'user-api'));
   */
  middleware(consumer: string, provider: string) {
    return this.manager.createRecorder(consumer, provider).middleware();
  }

  /**
   * Attaches a recorder to an Axios instance to capture all outgoing requests.
   *
   * @example
   * smartPact.recordAxios(axios, 'payment-service', 'user-api');
   */
  recordAxios(
    axiosInstance: { interceptors: { request: any; response: any } },
    consumer: string,
    provider: string
  ): TrafficRecorder {
    return attachAxiosRecorder(axiosInstance, {
      consumerService: consumer,
      providerService: provider,
      recordingsDir: this.config.recordingsDir,
    });
  }


  /**
   * Generates a Pact contract file from all recorded interactions.
   * Call this after traffic has been recorded, or in your CI pre-step.
   */
  async generateContract(consumer: string, provider: string): Promise<string> {
    return this.manager.generateFromRecordings(consumer, provider);
  }

  /**
   * Verifies a contract against a live provider and returns a full
   * regression report including data-level findings.
   */
  async verify(
    consumer: string,
    provider: string,
    providerBaseUrl: string,
    extraHeaders?: Record<string, string>
  ) {
    return this.manager.verify(consumer, provider, { providerBaseUrl, extraHeaders });
  }


  /** Prints an ASCII dependency map to stdout */
  printDependencyMap(): void {
    this.manager.printDependencyMap();
  }

  /** Returns services impacted if the given provider changes its API */
  getImpactedServices(provider: string): string[] {
    return this.manager.getDependencyGraph().getImpactedServices(provider);
  }

  /** Returns all services that consume the given provider */
  getConsumers(provider: string): string[] {
    return this.manager.getDependencyGraph().getConsumersOf(provider);
  }


  /**
   * Provider teams call this when they change their API.
   * Creates pending approvals for all affected consumers.
   */
  async requestApproval(
    provider: string,
    changedFields: string[],
    fromVersion: string,
    toVersion: string
  ) {
    return this.manager.requestApproval(provider, changedFields, fromVersion, toVersion);
  }

  async approveChange(approvalId: string, approvedBy: string, notes?: string) {
    return this.manager.approveChange(approvalId, approvedBy, notes);
  }

  async rejectChange(approvalId: string, rejectedBy: string, reason: string) {
    return this.manager.rejectChange(approvalId, rejectedBy, reason);
  }

  async getPendingApprovals(consumer?: string) {
    return this.manager.getPendingApprovals(consumer);
  }


  /**
   * Creates an async message recorder for event-driven services.
   *
   * @example
   * const recorder = smartPact.asyncRecorder('order-service', 'notification-service');
   * await recorder.record('order.created', { orderId: 1, userId: 2 });
   */
  asyncRecorder(producer: string, consumer: string): AsyncMessageRecorder {
    return new AsyncMessageRecorder(producer, consumer, this.config.recordingsDir);
  }

  asyncVerifier(): AsyncContractVerifier {
    return new AsyncContractVerifier();
  }


  /**
   * Returns a TestDataManager backed by the recordings directory.
   * Use to build real-data mocks and provider fixtures.
   */
  testData(): TestDataManager {
    return new TestDataManager(this.config.recordingsDir);
  }

  /**
   * Starts a mock server serving real-data responses on the given port.
   *
   * @example
   * const server = await smartPact.startMockServer('frontend', 'user-api', 4010);
   */
  async startMockServer(consumer: string, provider: string, port = 4010): Promise<MockServer> {
    const recorder = this.manager.createRecorder(consumer, provider);
    const dataManager = new TestDataManager(this.config.recordingsDir);
    const mocks = dataManager.buildMocks(recorder.getInteractions());

    const server = new MockServer();
    await server.start(mocks, port);
    return server;
  }


  /**
   * Runs the full verification pipeline and returns a suite result.
   * Use in CI scripts — automatically exits with code 1 on failure.
   *
   * @example
   * await smartPact.runCi({
   *   providerUrls: { 'user-api': 'http://user-api:3000' },
   * });
   */
  async runCi(opts: {
    providerUrls: Record<string, string>;
    failOnBreaking?: boolean;
    extraHeaders?: Record<string, string>;
  }) {
    const runner = new CiRunner();
    return runner.run({
      pactDir: this.config.pactDir,
      providerUrls: opts.providerUrls,
      notifier: this.notifier,
      failOnBreaking: opts.failOnBreaking ?? true,
      replayOptions: { extraHeaders: opts.extraHeaders },
    });
  }

  get regressionDetector(): RegressionDetector {
    return new RegressionDetector();
  }

  get dependencyGraph(): DependencyGraphManager {
    return this.manager.getDependencyGraph();
  }
}
