/**
 * ContractManager
 * ───────────────
 * The main coordination layer. Manages the full lifecycle of a contract:
 *   Record → Generate → Verify → Notify → Approve/Reject
 *
 * Also handles the approval workflow: when a provider changes its API,
 * affected consumer teams are notified and can approve the new contract
 * with a single function call — no PACT file editing needed.
 *
 * Solves:
 *  Every contract change needs to be updated manually in PACT files
 *  Coordination overhead between multiple consumer teams
 *  No single-click contract approval
 */

import * as fs from 'fs-extra';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { ContractGenerator } from '../recorder/contract-generator';
import { TrafficRecorder } from '../recorder/traffic-recorder';
import { DependencyGraphManager } from '../manager/dependency-graph';
import { RegressionDetector, ReplayOptions } from '../regression/regression-detector';
import { Notifier } from '../notifications/notifier';
import { TestDataManager } from '../data/test-data-manager';
import { PactContract, RecordedInteraction, RegressionReport, SmartPactConfig } from '../types';
import { logger } from '../utils/logger';

export interface ApprovalRecord {
  id: string;
  consumer: string;
  provider: string;
  fromVersion: string;
  toVersion: string;
  changedFields: string[];
  status: 'pending' | 'approved' | 'rejected';
  createdAt: Date;
  resolvedAt?: Date;
  resolvedBy?: string;
  notes?: string;
}


export class ContractManager {
  private readonly generator: ContractGenerator;
  private readonly depGraph: DependencyGraphManager;
  private readonly detector: RegressionDetector;
  private readonly dataManager: TestDataManager;
  private readonly approvalPath: string;

  constructor(
    private readonly config: SmartPactConfig,
    private readonly notifier?: Notifier
  ) {
    this.generator = new ContractGenerator(config.pactDir, config.versionBump ?? 'patch');
    this.depGraph = new DependencyGraphManager(config.pactDir);
    this.detector = new RegressionDetector();
    this.dataManager = new TestDataManager(config.recordingsDir);
    this.approvalPath = path.join(config.pactDir, '_approvals.json');
  }

  async start(): Promise<void> {
    await this.depGraph.start();
  }

  stop(): void {
    this.depGraph.stop();
  }

  createRecorder(consumer: string, provider: string): TrafficRecorder {
    return new TrafficRecorder({
      consumerService: consumer,
      providerService: provider,
      recordingsDir: this.config.recordingsDir,
      ...(this.config.deduplicateInteractions ? {} : {}),
      filter: this.config.filter
    });
  }


  async generateFromRecordings(consumer: string, provider: string): Promise<string> {
    const recorder = this.createRecorder(consumer, provider);
    let interactions = recorder.getInteractions();

    if (this.config.deduplicateInteractions !== false) {
      recorder.deduplicate();
      interactions = recorder.getInteractions();
    }

    // Derive and save test data fixtures alongside the contract
    const fixtures = this.dataManager.deriveFixtures(interactions);
    await this.dataManager.saveFixtures(fixtures);

    const mocks = this.dataManager.buildMocks(interactions);
    await this.dataManager.saveMocks(mocks, `${consumer}-${provider}`);

    const filePath = await this.generator.generate(consumer, provider, interactions);

    // Notify consumers of the provider that a new contract exists
    const impacted = this.depGraph.getConsumersOf(provider);
    if (impacted.length > 0 && this.notifier) {
      logger.info(`[Manager] Notifying ${impacted.length} consumers of ${provider}`);
    }

    if (this.notifier) {
      await this.notifier.notify({
        kind: 'contract_created',
        consumer,
        provider,
        version: '1.0.0',
        runId: uuidv4(),
        timestamp: new Date(),
      });
    }

    return filePath;
  }

  async verify(
    consumer: string,
    provider: string,
    replayOpts: ReplayOptions
  ): Promise<RegressionReport> {
    const contractPath = this.generator.contractPath(consumer, provider);
    if (!fs.existsSync(contractPath)) {
      throw new Error(
        `No contract found for ${consumer}→${provider}. Run generateFromRecordings() first.`
      );
    }

    const contract: PactContract = await fs.readJson(contractPath);
    const report = await this.detector.runContract(contract, replayOpts);

    const runId = uuidv4();
    const version = contract.metadata?.version ?? '1.0.0';
    const breakingCount = report.findings.filter((f) => f.severity === 'breaking').length;

    if (breakingCount > 0) {
      this.depGraph.markBroken(consumer, provider);
      if (this.notifier) {
        await this.notifier.notifyBroken(
          consumer,
          provider,
          version,
          report.findings.filter((f) => f.severity === 'breaking'),
          runId
        );
      }
    } else {
      this.depGraph.markHealthy(consumer, provider);
      if (this.notifier) {
        await this.notifier.notifyPassed(consumer, provider, version, runId);
      }
    }

    return report;
  }

  /**
   * When a provider changes its API, call this to create a pending approval
   * for all affected consumers. Teams are notified automatically.
   *
   * Solves: "Every contract change needs to be updated in PACT files" —
   * instead, the provider requests approval, consumers click-to-approve.
   */
  async requestApproval(
    provider: string,
    changedFields: string[],
    fromVersion: string,
    toVersion: string
  ): Promise<ApprovalRecord[]> {
    const consumers = this.depGraph.getConsumersOf(provider);
    const approvals: ApprovalRecord[] = [];

    for (const consumer of consumers) {
      const approval: ApprovalRecord = {
        id: uuidv4(),
        consumer,
        provider,
        fromVersion,
        toVersion,
        changedFields,
        status: 'pending',
        createdAt: new Date(),
      };
      approvals.push(approval);
      await this.saveApproval(approval);

      if (this.notifier) {
        await this.notifier.notifyUpdated(
          consumer,
          provider,
          toVersion,
          changedFields,
          approval.id
        );
      }
    }

    logger.info(
      `[Manager] Created ${approvals.length} approval requests for ${provider} v${toVersion}`
    );
    return approvals;
  }

  /**
   * Consumer team approves a contract change — regenerates their contract
   * to incorporate the provider's changes without manual file editing.
   */
  async approveChange(approvalId: string, approvedBy: string, notes?: string): Promise<void> {
    const approvals = await this.loadApprovals();
    const approval = approvals.find((a) => a.id === approvalId);

    if (!approval) throw new Error(`Approval ${approvalId} not found`);
    if (approval.status !== 'pending')
      throw new Error(`Approval ${approvalId} is already ${approval.status}`);

    approval.status = 'approved';
    approval.resolvedAt = new Date();
    approval.resolvedBy = approvedBy;
    approval.notes = notes;

    await this.saveApprovals(approvals);

    // Re-generate the consumer's contract at the new provider version
    const recorder = this.createRecorder(approval.consumer, approval.provider);
    await this.generator.generate(approval.consumer, approval.provider, recorder.getInteractions());

    if (this.notifier) {
      await this.notifier.notify({
        kind: 'contract_updated',
        consumer: approval.consumer,
        provider: approval.provider,
        version: approval.toVersion,
        changedFields: approval.changedFields,
        runId: approval.id,
        timestamp: new Date(),
      });
    }

    logger.info(
      `[Manager] ${approval.consumer} approved ${approval.provider} v${approval.toVersion}`
    );
  }

  /**
   * Consumer team rejects a contract change, blocking the provider deploy.
   */
  async rejectChange(approvalId: string, rejectedBy: string, reason: string): Promise<void> {
    const approvals = await this.loadApprovals();
    const approval = approvals.find((a) => a.id === approvalId);

    if (!approval) throw new Error(`Approval ${approvalId} not found`);

    approval.status = 'rejected';
    approval.resolvedAt = new Date();
    approval.resolvedBy = rejectedBy;
    approval.notes = reason;

    await this.saveApprovals(approvals);

    if (this.notifier) {
      await this.notifier.notifyBroken(
        approval.consumer,
        approval.provider,
        approval.toVersion,
        [
          {
            interactionId: approvalId,
            description: `Rejected by ${rejectedBy}: ${reason}`,
            severity: 'breaking',
            path: 'contract',
            expected: approval.fromVersion,
            actual: approval.toVersion,
            kind: 'value_changed',
          },
        ],
        approvalId
      );
    }

    logger.warn(
      `[Manager] ${approval.consumer} rejected ${approval.provider} v${approval.toVersion}: ${reason}`
    );
  }

  async getPendingApprovals(consumer?: string): Promise<ApprovalRecord[]> {
    const all = await this.loadApprovals();
    return all.filter((a) => a.status === 'pending' && (!consumer || a.consumer === consumer));
  }


  getDependencyGraph() {
    return this.depGraph;
  }

  printDependencyMap(): void {
    console.log(this.depGraph.renderAscii());
  }


  private async saveApproval(approval: ApprovalRecord): Promise<void> {
    const approvals = await this.loadApprovals();
    approvals.push(approval);
    await this.saveApprovals(approvals);
  }

  private async loadApprovals(): Promise<ApprovalRecord[]> {
    if (!fs.existsSync(this.approvalPath)) return [];
    return fs.readJson(this.approvalPath);
  }

  private async saveApprovals(approvals: ApprovalRecord[]): Promise<void> {
    await fs.outputJson(this.approvalPath, approvals, { spaces: 2 });
  }
}
