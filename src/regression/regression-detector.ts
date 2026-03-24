/**
 * RegressionDetector
 * ──────────────────
 * Replays recorded interactions against a live provider and performs
 * DEEP comparison: structure + data types + actual values.
 *
 * Matcher-aware:
 *  Pact::SomethingLike  → type check only, value intentionally ignored
 *  Pact::ArrayLike      → checks array has ≥ min items, validates each item
 *  Pact::Term (regex)   → checks actual string matches the regex
 *  Plain arrays         → recurse index by index
 *  Plain objects        → recurse key by key
 *
 * Multipart replay:
 *  Multipart/form-data interactions are replayed using the form-data package.
 *  Files are base64-decoded from the recording and re-attached as Buffers.
 *  Run: npm install form-data
 *
 * Setup grouping:
 *  Interactions sharing the same x-smart-pact-setup header are grouped.
 *  Setup runs ONCE per group — mirroring Playwright's beforeEach scope.
 *
 * Reports:
 *  Passed  → <reportsDir>/passed/<n>--<runId>.json
 *  Failed  → <reportsDir>/failed/<n>--<runId>.json
 *  Summary → <reportsDir>/summary--<timestamp>--<runId>.json
 */

import axios, { AxiosError } from 'axios';
import * as fs from 'fs-extra';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  ContractInteraction,
  PactContract,
  RecordedInteraction,
  RegressionFinding,
  RegressionReport,
} from '../types';
import { logger } from '../utils/logger';
import { RecordedFile } from '../recorder/traffic-recorder';
import { SmartPactTestContext } from '../manager/context-manager';

// form-data is required for multipart replay. Install with: npm install form-data
// eslint-disable-next-line @typescript-eslint/no-require-imports
const FormDataCtor: new () => FormDataInstance = require('form-data');
interface FormDataInstance {
  append(field: string, value: unknown, options?: Record<string, unknown>): void;
  getHeaders(): Record<string, string>;
}

export interface ReplayOptions {
  /** Base URL of the live provider */
  providerBaseUrl: string;
  /** Timeout per request in ms (default 10 000) */
  timeoutMs?: number;
  /**
   * Called once per setup group — not per interaction.
   * Mirrors beforeEach: runs once, then all interactions in that group replay.
   * Return a headers object to inject per-group auth headers (e.g. Bearer token).
   */
  providerStateHandler?: (state: string) => Promise<Record<string, string> | void>;
  /** Static headers injected on every replayed request */
  extraHeaders?: Record<string, string>;
  /**
   * Directory where regression reports are written.
   * Defaults to <cwd>/regression-reports if not provided.
   */
  reportsDir?: string;
}


interface InteractionResult {
  interactionId: string;
  description: string;
  method: string;
  path: string;
  expectedStatus: number;
  actualStatus: number;
  expectedBody: unknown;
  actualBody: unknown;
  findings: RegressionFinding[];
  replayedAt: string;
}


function isMultipartInteraction(interaction: ContractInteraction | RecordedInteraction): boolean {
  return (interaction.request.headers?.['content-type'] ?? '').includes('multipart/form-data');
}

/**
 * Reconstructs a multipart FormData body from a recorded interaction.
 *  - Text fields come from request.body
 *  - Files come from (request as any).files — base64-decoded back to Buffer
 */
function buildFormData(interaction: ContractInteraction | RecordedInteraction): FormDataInstance {
  const form = new FormDataCtor();
  const req = interaction.request as any;

  // Append plain text fields
  if (req.body && typeof req.body === 'object') {
    for (const [key, value] of Object.entries(req.body as Record<string, unknown>)) {
      form.append(key, String(value));
    }
  }

  // Decode and append files
  const files: RecordedFile[] = req.files ?? [];
  for (const file of files) {
    const buffer = Buffer.from(file.buffer, 'base64');
    form.append(file.fieldname, buffer, {
      filename: file.originalname,
      contentType: file.mimetype,
      knownLength: file.size,
    });
  }

  return form;
}


function matcherAwareDiff(
  interactionId: string,
  expected: unknown,
  actual: unknown,
  currentPath: string = ''
): RegressionFinding[] {
  const findings: RegressionFinding[] = [];
  const label = currentPath || 'root';

  if (expected === null || typeof expected !== 'object') {
    if (expected !== actual) {
      findings.push({
        interactionId,
        description: `Value changed at ${label}`,
        severity: 'warning',
        path: label,
        expected,
        actual,
        kind: 'value_changed',
      });
    }
    return findings;
  }

  const obj = expected as Record<string, unknown>;

  // ── Pact::SomethingLike — type check only, value intentionally ignored 
  if (obj['json_class'] === 'Pact::SomethingLike') {
    const expectedType = typeof obj['contents'];
    const actualType = typeof actual;
    if (expectedType !== actualType) {
      findings.push({
        interactionId,
        description: `Type changed at ${label}: expected ${expectedType}, got ${actualType}`,
        severity: 'breaking',
        path: label,
        expected: obj['contents'],
        actual,
        kind: 'type_changed',
      });
    }
    return findings; 
  }

  // Pact::ArrayLike — verify array with ≥ min items, validate each item
  if (obj['json_class'] === 'Pact::ArrayLike') {
    const min = (obj['min'] as number) ?? 1;
    if (!Array.isArray(actual)) {
      findings.push({
        interactionId,
        description: `Expected array at ${label}, got ${typeof actual}`,
        severity: 'breaking',
        path: label,
        expected: obj,
        actual,
        kind: 'type_changed',
      });
      return findings;
    }
    if (actual.length < min) {
      findings.push({
        interactionId,
        description: `Array at ${label} has ${actual.length} item(s), expected at least ${min}`,
        severity: 'breaking',
        path: label,
        expected: min,
        actual: actual.length,
        kind: 'value_changed',
      });
    }
    actual.forEach((item, i) => {
      findings.push(...matcherAwareDiff(interactionId, obj['contents'], item, `${label}[${i}]`));
    });
    return findings;
  }

  if (obj['json_class'] === 'Pact::Term') {
    const data = obj['data'] as Record<string, unknown> | undefined;
    const matcher = data?.['matcher'] as Record<string, unknown> | undefined;
    const regex = matcher?.['s'] as string | undefined;
    if (regex && typeof actual === 'string' && !new RegExp(regex).test(actual)) {
      findings.push({
        interactionId,
        description: `Value at ${label} does not match pattern ${regex}`,
        severity: 'breaking',
        path: label,
        expected: data?.['generate'],
        actual,
        kind: 'value_changed',
      });
    }
    return findings;
  }

  if (Array.isArray(obj)) {
    if (!Array.isArray(actual)) {
      findings.push({
        interactionId,
        description: `Type changed at ${label}: expected array, got ${typeof actual}`,
        severity: 'breaking',
        path: label,
        expected: obj,
        actual,
        kind: 'type_changed',
      });
      return findings;
    }
    obj.forEach((item, i) => {
      if (i >= actual.length) {
        findings.push({
          interactionId,
          description: `Array item removed at ${label}[${i}]`,
          severity: 'breaking',
          path: `${label}[${i}]`,
          expected: item,
          actual: undefined,
          kind: 'field_removed',
        });
      } else {
        findings.push(...matcherAwareDiff(interactionId, item, actual[i], `${label}[${i}]`));
      }
    });
    for (let i = obj.length; i < actual.length; i++) {
      findings.push({
        interactionId,
        description: `New array item at ${label}[${i}]`,
        severity: 'info',
        path: `${label}[${i}]`,
        expected: undefined,
        actual: actual[i],
        kind: 'field_added',
      });
    }
    return findings;
  }

  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
    findings.push({
      interactionId,
      description: `Type changed at ${label}: expected object, got ${typeof actual}`,
      severity: 'breaking',
      path: label,
      expected,
      actual,
      kind: 'type_changed',
    });
    return findings;
  }

  const actualObj = actual as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    const childPath = currentPath ? `${currentPath}.${key}` : key;
    if (!(key in actualObj)) {
      findings.push({
        interactionId,
        description: `Field removed: ${childPath}`,
        severity: 'breaking',
        path: childPath,
        expected: obj[key],
        actual: undefined,
        kind: 'field_removed',
      });
    } else {
      findings.push(...matcherAwareDiff(interactionId, obj[key], actualObj[key], childPath));
    }
  }

  for (const key of Object.keys(actualObj)) {
    if (!(key in obj)) {
      const childPath = currentPath ? `${currentPath}.${key}` : key;
      findings.push({
        interactionId,
        description: `New field in response: ${childPath}`,
        severity: 'info',
        path: childPath,
        expected: undefined,
        actual: actualObj[key],
        kind: 'field_added',
      });
    }
  }

  return findings;
}


function groupBySetup(interactions: ContractInteraction[]): Map<string, ContractInteraction[]> {
  const groups = new Map<string, ContractInteraction[]>();
  for (const interaction of interactions) {
    const key = interaction.request.headers?.['x-smart-pact-setup'] ?? '__no_setup__';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(interaction);
  }
  return groups;
}

/**
 * Strips internal smart-pact headers before forwarding to the real provider.
 * For multipart requests, strips content-type and content-length — form-data
 * regenerates these with the correct boundary.
 */
function cleanHeaders(
  recorded: Record<string, string> | undefined,
  extra: Record<string, string> = {},
  isMultipart = false
): Record<string, string> {
  const ALWAYS_STRIP = new Set(['x-smart-pact-setup']);
  const MULTIPART_STRIP = new Set(['content-type', 'content-length', 'transfer-encoding']);

  const result: Record<string, string> = {};
  if (!isMultipart) {
    result['Content-Type'] = 'application/json';
  }

  for (const [k, v] of Object.entries(recorded ?? {})) {
    const lower = k.toLowerCase();
    if (ALWAYS_STRIP.has(lower)) continue;
    if (isMultipart && MULTIPART_STRIP.has(lower)) continue;
    result[k] = v;
  }

  return { ...result, ...extra };
}

function safeFilename(description: string): string {
  return description
    .replace(/[^a-z0-9]/gi, '_')
    .toLowerCase()
    .slice(0, 100);
}


export class RegressionDetector {
  async runContract(contract: PactContract, opts: ReplayOptions): Promise<RegressionReport> {
    const allFindings: RegressionFinding[] = [];
    let passed = 0;

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const runId = uuidv4().slice(0, 8);
    const baseReportsDir = opts.reportsDir ?? path.resolve(process.cwd(), 'regression-reports');
    // await fs.emptyDir(baseReportsDir);
    const passedDir = path.join(baseReportsDir, 'passed');
    const failedDir = path.join(baseReportsDir, 'failed');
    await fs.ensureDir(passedDir);
    await fs.ensureDir(failedDir);

    logger.info(
      `[Regression] Running ${contract.interactions.length} interactions ` +
        `${contract.consumer.name} → ${contract.provider.name}`
    );
    logger.info(`[Regression] Reports → ${baseReportsDir}`);

    const groups = groupBySetup(contract.interactions);
    logger.info(`[Regression] ${groups.size} setup group(s) detected`);

    for (const [setupKey, interactions] of groups) {
      const label =
        setupKey === '__no_setup__'
          ? '(no setup)'
          : setupKey.slice(0, 80) + (setupKey.length > 80 ? '…' : '');

      logger.info(`[Regression] Group "${label}" — ${interactions.length} interaction(s)`);

      // run SmartPactTestContext actions once for this group
      await SmartPactTestContext.replay(interactions[0]);

      //  run providerStateHandler once, collect per-group auth headers
      let groupHeaders: Record<string, string> = {};
      if (opts.providerStateHandler) {
        try {
          const result = await opts.providerStateHandler(setupKey);
          if (result && typeof result === 'object') groupHeaders = result;
        } catch (e) {
          logger.warn(`[Regression] providerStateHandler threw: ${String(e)}`);
        }
      }

      //  replay all interactions in this group in FIFO order
      for (const interaction of interactions) {
        const interactionId = `${interaction.request.method}::${interaction.request.path}`;
        const multipart = isMultipartInteraction(interaction);

        try {
          const url = this.buildUrl(opts.providerBaseUrl, interaction.request);
          const headers = cleanHeaders(
            interaction.request.headers,
            { ...opts.extraHeaders, ...groupHeaders },
            multipart
          );

          let requestData: unknown = interaction.request.body;
          let formDataHeaders: Record<string, string> = {};

          if (multipart) {
            const form = buildFormData(interaction);
            requestData = form;
            formDataHeaders = form.getHeaders();
            const fileCount = ((interaction.request as any).files ?? []).length;
            logger.debug(
              `[Regression] Replaying multipart ${interactionId} with ${fileCount} file(s)`
            );
          }

          const response = await axios({
            method: interaction.request.method as any,
            url,
            data: requestData,
            headers: { ...headers, ...formDataHeaders },
            timeout: opts.timeoutMs ?? 10_000,
            validateStatus: () => true,
          });

          const interactionFindings: RegressionFinding[] = [];

          // Status check
          if (response.status !== interaction.response.status) {
            interactionFindings.push({
              interactionId,
              description: `HTTP status changed: expected ${interaction.response.status}, got ${response.status}`,
              severity: 'breaking',
              path: 'status',
              expected: interaction.response.status,
              actual: response.status,
              kind: 'status_changed',
            });
          }

          // Matcher-aware body diff
          interactionFindings.push(
            ...matcherAwareDiff(interactionId, interaction.response.body, response.data)
          );
          allFindings.push(...interactionFindings);

          const hasBreaking =
            interactionFindings.some((f) => f.severity === 'breaking') ||
            response.status !== interaction.response.status;

          const result: InteractionResult = {
            interactionId,
            description: interaction.description,
            method: interaction.request.method,
            path: interaction.request.path,
            expectedStatus: interaction.response.status,
            actualStatus: response.status,
            expectedBody: interaction.response.body,
            actualBody: response.data,
            findings: interactionFindings,
            replayedAt: new Date().toISOString(),
          };

          const filename = `${safeFilename(interaction.description)}--${runId}.json`;
          if (!hasBreaking) {
            passed++;
            await fs.outputJson(path.join(passedDir, filename), result, { spaces: 2 });
            logger.debug(`[Regression] PASSED — written to passed/${filename}`);
          } else {
            await fs.outputJson(path.join(failedDir, filename), result, { spaces: 2 });
            logger.debug(
              `[Regression]  FAILED — written to failed/${filename} ` +
                `(${interactionFindings.filter((f) => f.severity === 'breaking').length} breaking)`
            );
          }
        } catch (e) {
          const err = e as AxiosError;
          const networkFinding: RegressionFinding = {
            interactionId,
            description: `Request failed: ${err.message}`,
            severity: 'breaking',
            path: 'network',
            expected: 'successful HTTP response',
            actual: err.message,
            kind: 'status_changed',
          };
          allFindings.push(networkFinding);

          const result: InteractionResult = {
            interactionId,
            description: interaction.description,
            method: interaction.request.method,
            path: interaction.request.path,
            expectedStatus: interaction.response.status,
            actualStatus: 0,
            expectedBody: interaction.response.body,
            actualBody: null,
            findings: [networkFinding],
            replayedAt: new Date().toISOString(),
          };

          const filename = `${safeFilename(interaction.description)}--${runId}.json`;
          await fs.outputJson(path.join(failedDir, filename), result, { spaces: 2 });
          logger.error(`[Regression] ${interactionId} threw: ${err.message}`);
        }
      }
    }

    const report: RegressionReport = {
      consumer: contract.consumer.name,
      provider: contract.provider.name,
      runAt: new Date(),
      totalInteractions: contract.interactions.length,
      passed,
      failed: contract.interactions.length - passed,
      findings: allFindings,
    };

    const summaryFile = path.join(baseReportsDir, `summary--${timestamp}--${runId}.json`);
    await fs.outputJson(summaryFile, report, { spaces: 2 });
    logger.info(`[Regression] Summary written → ${summaryFile}`);

    this.logSummary(report);
    return report;
  }

  async runSingle(
    interaction: RecordedInteraction,
    opts: ReplayOptions
  ): Promise<RegressionFinding[]> {
    try {
      const multipart = isMultipartInteraction(interaction);
      const url = this.buildUrl(opts.providerBaseUrl, interaction.request);
      const headers = cleanHeaders(interaction.request.headers, opts.extraHeaders, multipart);

      let requestData: unknown = interaction.request.body;
      let formDataHeaders: Record<string, string> = {};

      if (multipart) {
        const form = buildFormData(interaction);
        requestData = form;
        formDataHeaders = form.getHeaders();
      }

      const response = await axios({
        method: interaction.request.method as any,
        url,
        data: requestData,
        headers: { ...headers, ...formDataHeaders },
        timeout: opts.timeoutMs ?? 10_000,
        validateStatus: () => true,
      });

      const findings: RegressionFinding[] = [];

      if (response.status !== interaction.response.status) {
        findings.push({
          interactionId: interaction.id,
          description: `Status changed: ${interaction.response.status} → ${response.status}`,
          severity: 'breaking',
          path: 'status',
          expected: interaction.response.status,
          actual: response.status,
          kind: 'status_changed',
        });
      }

      findings.push(...matcherAwareDiff(interaction.id, interaction.response.body, response.data));
      return findings;
    } catch {
      return [];
    }
  }


  private buildUrl(
    base: string,
    req: { path: string; query?: Record<string, string | string[]> }
  ): string {
    const clean = base.replace(/\/$/, '');
    let url = `${clean}${req.path}`;
    if (req.query && Object.keys(req.query).length > 0) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(req.query)) {
        if (Array.isArray(v)) v.forEach((vi) => params.append(k, vi));
        else params.set(k, v);
      }
      url += `?${params.toString()}`;
    }
    return url;
  }

  private logSummary(report: RegressionReport): void {
    const breakingCount = report.findings.filter((f) => f.severity === 'breaking').length;
    const icon = report.failed === 0 ? '✅' : '❌';
    logger.info(
      `[Regression] ${icon} ${report.consumer}→${report.provider}: ` +
        `${report.passed}/${report.totalInteractions} passed, ` +
        `${breakingCount} breaking regressions`
    );
    for (const f of report.findings.filter((f) => f.severity === 'breaking')) {
      logger.warn(`  ⚠️  [${f.path}] ${f.description}`);
    }
  }
}
