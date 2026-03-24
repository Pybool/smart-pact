/**
 * CiRunner
 * ────────
 * Orchestrates the full SmartPact verification pipeline in CI/CD environments.
 * Loads all contracts in pactDir, replays them against live providers,
 * performs regression detection, sends notifications, and exits with
 * appropriate process codes.
 *
 * Works with: GitHub Actions, GitLab CI, Bitbucket Pipelines, Jenkins,
 *             CircleCI, any system that reads exit codes.
 *
 * Solves:
 *  CI/CD Pipeline Integration Challenges (Pact is hard to integrate)
 *  No automated gate on contract breakage before production deploy
 *  No immediate feedback loop for developers
 */

import * as fs from 'fs-extra';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { CiResult, PactContract, RegressionFinding, RegressionReport } from '../types';
import { RegressionDetector, ReplayOptions } from '../regression/regression-detector';
import { DependencyGraphManager } from '../manager/dependency-graph';
import { Notifier } from '../notifications/notifier';
import { logger } from '../utils/logger';

export interface CiRunnerOptions {
  /** Directory containing pact JSON files */
  pactDir: string;
  /** Directory containing async contract JSON files (optional) */
  asyncPactDir?: string;
  /** Map of provider name → base URL for live verification */
  providerUrls: Record<string, string>;
  /** Notification configuration */
  notifier?: Notifier;
  /** Regression detector options per provider */
  replayOptions?: Omit<ReplayOptions, 'providerBaseUrl'>;
  /**
   * If true, pipeline fails on any breaking regression (default: true).
   * Set false to run in "report only" mode.
   */
  failOnBreaking?: boolean;
  /**
   * Glob patterns of contracts to SKIP.
   * e.g. ['legacy-*'] to skip legacy service contracts.
   */
  skip?: string[];
}

export interface CiSuiteResult {
  runId: string;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  results: CiResult[];
  totalContracts: number;
  passed: number;
  failed: number;
  /** Non-zero exit code if failed > 0 and failOnBreaking is true */
  exitCode: number;
}


export class CiRunner {
  private readonly detector = new RegressionDetector();

  async run(opts: CiRunnerOptions): Promise<CiSuiteResult> {
    const runId = uuidv4();
    const startedAt = new Date();

    logger.info(`[CI] SmartPact run ${runId} started`);
    this.printBanner();

    const contracts = await this.loadContracts(opts.pactDir, opts.skip ?? []);
    logger.info(`[CI] Found ${contracts.length} contracts to verify`);

    const results: CiResult[] = [];

    for (const contract of contracts) {
      const providerUrl = opts.providerUrls[contract.provider.name];

      if (!providerUrl) {
        logger.warn(`[CI] No URL configured for provider "${contract.provider.name}" — skipping`);
        continue;
      }

      const replayOpts: ReplayOptions = {
        providerBaseUrl: providerUrl,
        ...(opts.replayOptions ?? {}),
      };

      const contractStart = Date.now();

      let report: RegressionReport;
      try {
        report = await this.detector.runContract(contract, replayOpts);
      } catch (e) {
        logger.error(`[CI] Regression run threw: ${String(e)}`);
        results.push({
          ok: false,
          consumer: contract.consumer.name,
          provider: contract.provider.name,
          interactions: contract.interactions.length,
          regressions: 1,
          findings: [],
          durationMs: Date.now() - contractStart,
        });
        continue;
      }

      const breakingRegressions = report.findings.filter((f) => f.severity === 'breaking');
      const ok = breakingRegressions.length === 0;

      // Notify
      if (opts.notifier) {
        const version = contract.metadata?.version ?? '1.0.0';
        if (ok) {
          await opts.notifier.notifyPassed(
            contract.consumer.name, contract.provider.name, version, runId,
          );
        } else {
          await opts.notifier.notifyBroken(
            contract.consumer.name, contract.provider.name, version,
            breakingRegressions, runId,
          );
        }
      }

      results.push({
        ok,
        consumer: contract.consumer.name,
        provider: contract.provider.name,
        interactions: report.totalInteractions,
        regressions: breakingRegressions.length,
        findings: report.findings,
        durationMs: Date.now() - contractStart,
      });
    }

    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    const exitCode = (failed > 0 && opts.failOnBreaking !== false) ? 1 : 0;

    const suite: CiSuiteResult = {
      runId,
      startedAt,
      finishedAt,
      durationMs,
      results,
      totalContracts: contracts.length,
      passed,
      failed,
      exitCode,
    };

    this.printReport(suite);
    return suite;
  }

  /**
   * Run and exit the process with the appropriate exit code.
   * Use this as the entry point in CI scripts.
   */
  async runAndExit(opts: CiRunnerOptions): Promise<void> {
    const suite = await this.run(opts);
    (process as NodeJS.Process).exit(suite.exitCode);
  }

  private async loadContracts(dir: string, skip: string[]): Promise<PactContract[]> {
    if (!fs.existsSync(dir)) return [];

    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const contracts: PactContract[] = [];

    for (const file of files) {
      if (skip.some((pattern) => file.startsWith(pattern.replace('*', '')))) {
        logger.info(`[CI] Skipping ${file}`);
        continue;
      }
      try {
        const contract: PactContract = await fs.readJson(path.join(dir, file));
        contracts.push(contract);
      } catch {
        logger.warn(`[CI] Could not parse ${file}`);
      }
    }

    return contracts;
  }

  private printBanner(): void {
    console.log(`
╔═══════════════════════════════════════╗
║         SmartPact CI Runner           ║
║   Zero-maintenance contract testing   ║
╚═══════════════════════════════════════╝
    `);
  }

  private printReport(suite: CiSuiteResult): void {
    console.log('\n─────────────────────────────────────────');
    console.log(`  SmartPact Results  (${suite.durationMs}ms)`);
    console.log('─────────────────────────────────────────');

    for (const r of suite.results) {
      const icon = r.ok ? 'OK' : 'FAIL';
      console.log(`  ${icon}  ${r.consumer} → ${r.provider}  ` +
        `(${r.interactions} interactions, ${r.regressions} breaking)`);

      if (!r.ok) {
        const breaking = r.findings.filter((f: RegressionFinding) => f.severity === 'breaking');
        for (const f of breaking.slice(0, 3)) {
          console.log(`         [${f.path}] ${f.description}`);
        }
        if (breaking.length > 3) {
          console.log(`       … and ${breaking.length - 3} more breaking issues`);
        }
      }
    }

    console.log('─────────────────────────────────────────');
    console.log(`  Total: ${suite.totalContracts}  ${suite.passed}  ❌ ${suite.failed}`);
    console.log(`  Exit code: ${suite.exitCode}`);
    console.log('─────────────────────────────────────────\n');
  }
}

export function writeGitHubActionsOutput(suite: CiSuiteResult): void {
  const core = {
    setOutput: (name: string, value: string) => {
      console.log(`::set-output name=${name}::${value}`);
    },
    setFailed: (msg: string) => {
      console.log(`::error::${msg}`);
    },
  };

  core.setOutput('run_id', suite.runId);
  core.setOutput('total_contracts', String(suite.totalContracts));
  core.setOutput('passed', String(suite.passed));
  core.setOutput('failed', String(suite.failed));
  core.setOutput('duration_ms', String(suite.durationMs));

  if (suite.failed > 0) {
    core.setFailed(`${suite.failed} contract(s) have breaking regressions`);
  }
}
