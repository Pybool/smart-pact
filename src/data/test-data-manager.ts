/**
 * TestDataManager
 * ───────────────
 * Manages provider-side test data by extracting real request payloads from
 * recorded interactions and replaying them as database seeds or API fixtures.
 *
 * The core insight: PACT creates synthetic provider states manually.
 * SmartPact uses ACTUAL data from recorded traffic — so the test data
 * is always representative of production behaviour.
 *
 * Solves:
 *  "Test Data Management" — Pact uses synthetic data, not real data
 *  "Data Synchronization" — consumer and provider always use same data
 *  "Partial Mocking Limitations" — mocks are derived from real responses
 */

import * as fs from 'fs-extra';
import * as path from 'path';
import { RecordedInteraction } from '../types';
import { logger } from '../utils/logger';

export interface ProviderStateFixture {
  state: string;
  /**
   * HTTP request to make against the provider's state setup endpoint.
   * SmartPact automatically hits `POST /provider-states` (or custom URL)
   * with this body before each interaction.
   */
  setupRequest: {
    url: string;
    body: unknown;
  };
  /** The real data captured from recorded traffic for this state */
  realData: unknown;
}

export interface MockResponse {
  path: string;
  method: string;
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}


export class TestDataManager {
  private readonly fixturesPath: string;

  constructor(private readonly dataDir: string) {
    this.fixturesPath = path.join(dataDir, 'fixtures.json');
    fs.ensureDirSync(dataDir);
  }


  /**
   * Derives provider state fixtures from recorded interactions.
   * Maps each unique (method, path) to a named state and the real data
   * observed in the response.
   */
  deriveFixtures(
    interactions: RecordedInteraction[],
    providerStateEndpoint = '/provider-states'
  ): ProviderStateFixture[] {
    const fixtures: ProviderStateFixture[] = [];
    const seen = new Set<string>();

    for (const interaction of interactions) {
      const stateKey = `${interaction.request.method}:${interaction.request.path}`;
      if (seen.has(stateKey)) continue;
      seen.add(stateKey);

      const state = interaction.providerState ?? this.inferState(interaction);

      fixtures.push({
        state,
        setupRequest: {
          url: providerStateEndpoint,
          body: {
            state,
            params: interaction.request.body ?? {},
            realData: interaction.response.body,
          },
        },
        realData: interaction.response.body,
      });
    }

    return fixtures;
  }

  /**
   * Saves fixtures to disk so they can be loaded by the provider test suite.
   */
  async saveFixtures(fixtures: ProviderStateFixture[]): Promise<void> {
    await fs.outputJson(this.fixturesPath, fixtures, { spaces: 2 });
    logger.info(`[TestData] Saved ${fixtures.length} fixtures → ${this.fixturesPath}`);
  }

  /**
   * Loads previously saved fixtures.
   */
  async loadFixtures(): Promise<ProviderStateFixture[]> {
    if (!fs.existsSync(this.fixturesPath)) return [];
    return fs.readJson(this.fixturesPath);
  }

  /**
   * Builds a set of mock responses from recordings.
   * These mocks are 100% derived from REAL traffic not hand-crafted.
   *
   * They can be served by the built-in MockServer (see below) to stub
   * downstream dependencies during provider verification.
   */
  buildMocks(interactions: RecordedInteraction[]): MockResponse[] {
    const mockMap = new Map<string, MockResponse>();

    for (const interaction of interactions) {
      const key = `${interaction.request.method}::${interaction.request.path}`;
      // Later recordings win, they reflect the most curent provider behavoiour
      mockMap.set(key, {
        path: interaction.request.path,
        method: interaction.request.method,
        status: interaction.response.status,
        body: interaction.response.body,
        headers: interaction.response.headers,
      });
    }

    const mocks = [...mockMap.values()];
    logger.info(`[TestData] Built ${mocks.length} mock responses from real traffic`);
    return mocks;
  }

  /**
   * Saves generated mocks to disk.
   */
  async saveMocks(mocks: MockResponse[], label = 'default'): Promise<void> {
    const p = path.join(this.dataDir, `mocks-${label}.json`);
    await fs.outputJson(p, mocks, { spaces: 2 });
    logger.info(`[TestData] Saved ${mocks.length} mocks → ${p}`);
  }

  /**
   * Loads previously saved mocks.
   */
  async loadMocks(label = 'default'): Promise<MockResponse[]> {
    const p = path.join(this.dataDir, `mocks-${label}.json`);
    if (!fs.existsSync(p)) return [];
    return fs.readJson(p);
  }

  /**
   * Saves a golden snapshot of a response.
   * On subsequent runs, the actual response is compared against the snapshot
   * to detect silent data drift.
   */
  async saveSnapshot(key: string, data: unknown): Promise<void> {
    const p = path.join(this.dataDir, 'snapshots', `${key}.json`);
    await fs.outputJson(p, { key, data, savedAt: new Date() }, { spaces: 2 });
  }

  /**
   * Loads a previously saved snapshot.
   */
  async loadSnapshot(key: string): Promise<unknown | null> {
    const p = path.join(this.dataDir, 'snapshots', `${key}.json`);
    if (!fs.existsSync(p)) return null;
    const snap = await fs.readJson(p);
    return snap.data;
  }


  private inferState(interaction: RecordedInteraction): string {
    const method = interaction.request.method;
    const parts = interaction.request.path.split('/').filter(Boolean);
    const resource = parts[parts.length - 2] ?? parts[0] ?? 'resource';
    const id = parts[parts.length - 1];
    const headers = interaction.request.headers ?? {};

    // determine auth context from recorded headers
    const hasAuth = !!headers['authorization'] || !!headers['Authorization'];
    const hasApiKey = !!headers['x-api-key'];
    const isAdmin =
      hasAuth &&
      (headers['authorization']?.includes('admin') ||
        headers['x-user-role'] === 'admin' ||
        parts.includes('admin'));

    const authSuffix = isAdmin
      ? ' as admin'
      : hasAuth
        ? ' as authenticated user'
        : hasApiKey
          ? ' with api key'
          : '';

    if (method === 'GET' && id && !/\{/.test(id)) {
      return `${resource} with id ${id} exists${authSuffix}`;
    }
    if (method === 'GET') return `${resource} list is populated${authSuffix}`;
    if (method === 'POST') return `${resource} can be created${authSuffix}`;
    if (method === 'PUT' || method === 'PATCH')
      return `${resource} exists and can be updated${authSuffix}`;
    if (method === 'DELETE') return `${resource} exists and can be deleted${authSuffix}`;
    return `${method} ${interaction.request.path} state${authSuffix}`;
  }
}

/**
 * Serves real-data mocks over HTTP so provider tests can stub downstream
 * dependencies without writing a single mock by hand.
 */
export class MockServer {
  private server: import('node:http').Server | null = null;

  async start(mocks: MockResponse[], port = 4010): Promise<void> {
    const express = await import('express');
    const app = express.default();
    app.use(express.default.json());

    for (const mock of mocks) {
      const method = mock.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch';
      app[method](mock.path, (_req: unknown, res: any) => {
        if (mock.headers) {
          for (const [k, v] of Object.entries(mock.headers)) res.setHeader(k, v);
        }
        res.status(mock.status).json(mock.body);
      });
    }

    return new Promise((resolve) => {
      this.server = app.listen(port, () => {
        logger.info(`[MockServer] Serving ${mocks.length} real-data mocks on :${port}`);
        resolve();
      });
    });
  }

  stop(): void {
    this.server?.close();
    logger.info('[MockServer] Stopped');
  }
}
