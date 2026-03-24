/**
 * ContractGenerator
 * ─────────────────
 * Converts a set of RecordedInteractions into a valid Pact contract JSON file.
 * Also performs intelligent grouping — multiple recordings of the same
 * endpoint are merged into a single interaction with matchers so the contract
 * stays slim and resilient.
 *
 * Grouping key includes query params so that:
 *   GET /customers          → one interaction (no pagination)
 *   GET /customers?page=1   → separate interaction (explicit pagination)
 */

import * as fs from 'fs-extra';
import * as path from 'path';
import * as semver from 'semver';
import { ContractInteraction, PactContract, RecordedInteraction, SmartPactConfig } from '../types';
import { logger } from '../utils/logger';
import { getSmartPactConfig } from '../config/config-store';

let smartPactConfig: SmartPactConfig | null = null;

/**
 * Builds an ArrayLike template from the intersection of all items in the array.
 * Only fields present in every item are included — optional fields are excluded
 * so they never cause "field removed" failures.
 */
function arrayLikeTemplate(items: unknown[], config: SmartPactConfig): unknown {
  const objects = items.filter(
    (i) => i !== null && typeof i === 'object' && !Array.isArray(i)
  ) as Record<string, unknown>[];

  if (objects.length === 0) {
    // No objects — just wrap the first item as-is
    return matcherFor(items[0], config);
  }

  // Keys present in every item
  const allKeys = objects.map((o) => new Set(Object.keys(o)));
  const universalKeys = [...allKeys[0]].filter((k) => allKeys.every((s) => s.has(k)));

  const template: Record<string, unknown> = {};
  for (const key of universalKeys) {
    template[key] = matcherFor(objects[0][key], config);
  }
  return template;
}

function matcherFor(value: unknown, config: SmartPactConfig): unknown {
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    if (value.length === 0) return [];

    const matcher = {
      json_class: 'Pact::ArrayLike',
      contents: config?.arrayItemsExactMatching
        ? matcherFor(value[0], config)
        : arrayLikeTemplate(value, config),
      min: 1,
    };

    return matcher;
  }

  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = matcherFor(v, config);
    }
    return result;
  }

  if (typeof value === 'string') return { json_class: 'Pact::SomethingLike', contents: value };
  if (typeof value === 'number') return { json_class: 'Pact::SomethingLike', contents: value };
  if (typeof value === 'boolean') return { json_class: 'Pact::SomethingLike', contents: value };

  return value;
}

function mergeBodyToMatcher(bodies: unknown[], config: SmartPactConfig): unknown {
  if (bodies.length === 0) return undefined;
  if (bodies.length === 1) return matcherFor(bodies[0], config);

  const template = bodies[0] as Record<string, unknown>;
  if (typeof template !== 'object' || template === null) {
    return matcherFor(bodies[0], config);
  }

  const merged: Record<string, unknown> = {};
  for (const key of Object.keys(template)) {
    const values = bodies
      .filter((b) => b !== null && typeof b === 'object')
      .map((b) => (b as Record<string, unknown>)[key]);
    const allSame = values.every((v) => JSON.stringify(v) === JSON.stringify(values[0]));
    merged[key] = allSame ? values[0] : matcherFor(values[0], config);
  }
  return merged;
}

// ─── Grouping key ─────────────────────────────────────────────────────────────

/**
 * Two interactions belong to the same group only if method, path, query AND
 * status all match. This ensures GET /customers and GET /customers?page=1&limit=10
 * are treated as distinct interactions and both appear in the contract.
 */
function groupKey(i: RecordedInteraction): string {
  const query =
    i.request.query && Object.keys(i.request.query).length > 0
      ? '?' + new URLSearchParams(i.request.query as Record<string, string>).toString()
      : '';
  return `${i.request.method}::${i.request.path}${query}::${i.response.status}`;
}


function bumpVersion(existing: string, strategy: 'patch' | 'minor' | 'major'): string {
  const bumped = semver.inc(existing, strategy);
  return bumped ?? existing;
}


export class ContractGenerator {
  private config: SmartPactConfig;
  constructor(
    private readonly pactDir: string,
    private readonly versionBump: 'patch' | 'minor' | 'major' = 'patch'
  ) {
    fs.ensureDirSync(pactDir);
    this.config = getSmartPactConfig(); // load per instance
  }

  async generate(
    consumer: string,
    provider: string,
    interactions: RecordedInteraction[],
    dedup = true
  ): Promise<string> {
    if (interactions.length === 0) {
      logger.warn(`[Generator] No interactions for ${consumer} → ${provider}. Skipping.`);
      return '';
    }

    // Group recordings by (method, path, query, status) and merge bodies
    const groups = new Map<string, RecordedInteraction[]>();
    for (const i of interactions) {
      const k = groupKey(i);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(i);
    }

    const contractInteractions: ContractInteraction[] = [];

    for (const [, group] of groups) {
      const representative = group[group.length - 1]; // most recent
      const responseBodies = group.map((g) => g.response.body);
      const mergedBody = dedup
        ? mergeBodyToMatcher(responseBodies, this.config)
        : representative.response.body;

      contractInteractions.push({
        description: representative.description,
        providerState: representative.providerState,
        request: representative.request,
        response: {
          ...representative.response,
          body: mergedBody,
        },
      });
    }

    const filePath = this.contractPath(consumer, provider);
    let version = '1.0.0';
    if (fs.existsSync(filePath)) {
      try {
        const existing: PactContract = await fs.readJson(filePath);
        version = bumpVersion(existing.metadata.version ?? '1.0.0', this.versionBump);
        logger.info(
          `[Generator] Updating existing contract ${consumer}→${provider} to v${version}`
        );
      } catch {
        logger.warn('[Generator] Could not read existing contract — creating fresh.');
      }
    } else {
      logger.info(`[Generator] Creating new contract ${consumer}→${provider} v${version}`);
    }

    const contract: PactContract = {
      consumer: { name: consumer },
      provider: { name: provider },
      interactions: contractInteractions,
      metadata: {
        pactSpecification: { version: '2.0.0' },
        generatedAt: new Date().toISOString(),
        generatedBy: 'smart-pact',
        version,
      },
    };

    await fs.outputJson(filePath, contract, { spaces: 2 });
    logger.info(`[Generator] Written ${contractInteractions.length} interactions → ${filePath}`);
    return filePath;
  }

  async merge(
    consumer: string,
    provider: string,
    newInteractions: RecordedInteraction[]
  ): Promise<string> {
    const filePath = this.contractPath(consumer, provider);
    let existingInteractions: ContractInteraction[] = [];

    if (fs.existsSync(filePath)) {
      const existing: PactContract = await fs.readJson(filePath);
      existingInteractions = existing.interactions;
    }

    const existingKeys = new Set(
      existingInteractions.map((i) => {
        const query =
          i.request.query && Object.keys(i.request.query).length > 0
            ? '?' + new URLSearchParams(i.request.query as Record<string, string>).toString()
            : '';
        return `${i.request.method}::${i.request.path}${query}::${i.response.status}`;
      })
    );

    const novelInteractions = newInteractions.filter((i) => !existingKeys.has(groupKey(i)));

    if (novelInteractions.length === 0) {
      logger.info('[Generator] No new interactions to merge.');
      return filePath;
    }

    logger.info(`[Generator] Merging ${novelInteractions.length} new interactions.`);
    return this.generate(
      consumer,
      provider,
      [...this.interactionsFromContract(existingInteractions), ...novelInteractions],
      true
    );
  }

  contractPath(consumer: string, provider: string): string {
    return path.join(this.pactDir, `${consumer}-${provider}.json`);
  }

  private interactionsFromContract(ci: ContractInteraction[]): RecordedInteraction[] {
    return ci.map((i) => ({
      id: '',
      consumerService: '',
      providerService: '',
      description: i.description,
      providerState: i.providerState,
      request: i.request,
      response: i.response,
      capturedAt: new Date(),
      responseSnapshot: JSON.stringify(i.response.body),
    }));
  }
}
