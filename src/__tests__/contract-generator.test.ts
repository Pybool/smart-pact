import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { ContractGenerator } from '../recorder/contract-generator';
import { RecordedInteraction } from '../types';

describe('ContractGenerator', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-pact-gen-'));
  });

  afterEach(() => {
    fs.removeSync(tmpDir);
  });

  function makeInteraction(overrides: Partial<RecordedInteraction> = {}): RecordedInteraction {
    return {
      id: 'test-id',
      consumerService: 'frontend',
      providerService: 'user-api',
      description: 'GET /users/1',
      request: { method: 'GET', path: '/users/1' },
      response: { status: 200, body: { id: 1, name: 'Alice', email: 'alice@test.com' } },
      capturedAt: new Date(),
      responseSnapshot: JSON.stringify({ id: 1, name: 'Alice', email: 'alice@test.com' }),
      ...overrides,
    };
  }

  it('generates a pact JSON file from interactions', async () => {
    const gen = new ContractGenerator(tmpDir);
    const interactions = [makeInteraction()];

    const filePath = await gen.generate('frontend', 'user-api', interactions);

    expect(fs.existsSync(filePath)).toBe(true);
    const contract = fs.readJsonSync(filePath);
    expect(contract.consumer.name).toBe('frontend');
    expect(contract.provider.name).toBe('user-api');
    expect(contract.interactions).toHaveLength(1);
    expect(contract.metadata.generatedBy).toBe('smart-pact');
    expect(contract.metadata.pactSpecification.version).toBe('2.0.0');
  });

  it('deduplicates identical interactions by method+path+status', async () => {
    const gen = new ContractGenerator(tmpDir);
    const interactions = [
      makeInteraction({ id: '1' }),
      makeInteraction({ id: '2' }), 
    ];

    const filePath = await gen.generate('frontend', 'user-api', interactions, true);
    const contract = fs.readJsonSync(filePath);

    expect(contract.interactions).toHaveLength(1);
  });

  it('keeps distinct interactions with different paths', async () => {
    const gen = new ContractGenerator(tmpDir);
    const interactions = [
      makeInteraction({ id: '1', description: 'GET /users/1', request: { method: 'GET', path: '/users/1' } }),
      makeInteraction({ id: '2', description: 'GET /users/2', request: { method: 'GET', path: '/users/2' } }),
    ];

    const filePath = await gen.generate('frontend', 'user-api', interactions, true);
    const contract = fs.readJsonSync(filePath);

    expect(contract.interactions).toHaveLength(2);
  });

  it('bumps version when updating an existing contract', async () => {
    const gen = new ContractGenerator(tmpDir, 'patch');

    // First generate
    await gen.generate('frontend', 'user-api', [makeInteraction()]);

    const filePath = await gen.generate('frontend', 'user-api', [makeInteraction()]);
    const contract = fs.readJsonSync(filePath);

    expect(contract.metadata.version).toBe('1.0.1');
  });

  it('returns empty string and logs warning for empty interactions', async () => {
    const gen = new ContractGenerator(tmpDir);
    const result = await gen.generate('frontend', 'user-api', []);
    expect(result).toBe('');
  });
});
