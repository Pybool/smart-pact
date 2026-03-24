import axios from 'axios';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { Notifier } from '../notifications/notifier';
import { AsyncMessageRecorder, AsyncContractVerifier } from '../async/async-recorder';
import { TestDataManager } from '../data/test-data-manager';
import { ContractChangeEvent, RecordedInteraction } from '../types';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;


describe('Notifier', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sends Slack payload on contract_broken event', async () => {
    mockedAxios.post = jest.fn().mockResolvedValue({ status: 200 });

    const notifier = new Notifier({
      slack: { webhookUrl: 'https://hooks.slack.com/test', channel: '#alerts' },
      console: false,
    });

    await notifier.notify({
      kind: 'contract_broken',
      consumer: 'frontend',
      provider: 'user-api',
      version: '1.2.0',
      runId: 'run-1',
      timestamp: new Date(),
    });

    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://hooks.slack.com/test',
      expect.objectContaining({ attachments: expect.any(Array) }),
      expect.any(Object),
    );
  });

  it('sends webhook payload on any event', async () => {
    mockedAxios.post = jest.fn().mockResolvedValue({ status: 200 });

    const notifier = new Notifier({
      webhook: { url: 'https://my-ci.example.com/hook' },
      console: false,
    });

    const event: ContractChangeEvent = {
      kind: 'verification_passed',
      consumer: 'mobile',
      provider: 'payment-api',
      version: '2.0.0',
      runId: 'run-2',
      timestamp: new Date(),
    };

    await notifier.notify(event);

    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://my-ci.example.com/hook',
      expect.objectContaining({ kind: 'verification_passed' }),
      expect.any(Object),
    );
  });

  it('does not throw when Slack delivery fails', async () => {
    mockedAxios.post = jest.fn().mockRejectedValue(new Error('timeout'));

    const notifier = new Notifier({
      slack: { webhookUrl: 'https://hooks.slack.com/broken' },
      console: false,
    });


    await expect(notifier.notifyPassed('a', 'b', '1.0.0', 'r1')).resolves.toBeUndefined();
  });
});



describe('AsyncMessageRecorder', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-pact-async-'));
  });
  afterEach(() => fs.removeSync(tmpDir));

  it('records messages and retrieves by topic', async () => {
    const recorder = new AsyncMessageRecorder('order-service', 'notification-service', tmpDir);

    await recorder.record('order.created', { orderId: 1, userId: 42 });
    await recorder.record('order.created', { orderId: 2, userId: 43 });
    await recorder.record('order.cancelled', { orderId: 1, reason: 'test' });

    expect(recorder.getMessages('order.created')).toHaveLength(2);
    expect(recorder.getMessages('order.cancelled')).toHaveLength(1);
    expect(recorder.getMessages()).toHaveLength(3);
  });

  it('generates an async contract file from recorded messages', async () => {
    const recorder = new AsyncMessageRecorder('order-service', 'notification-service', tmpDir);

    await recorder.record('order.created', { orderId: 1, userId: 42, status: 'pending' });
    await recorder.record('order.created', { orderId: 2, userId: 43, status: 'pending' });

    const filePath = await recorder.generateContract(tmpDir);

    expect(fs.existsSync(filePath)).toBe(true);
    const contract = fs.readJsonSync(filePath);

    expect(contract.producer.name).toBe('order-service');
    expect(contract.consumer.name).toBe('notification-service');
    expect(contract.interactions).toHaveLength(1); 
    expect(contract.interactions[0].topic).toBe('order.created');

    expect(contract.interactions[0].requiredFields).toContain('orderId');
    expect(contract.interactions[0].requiredFields).toContain('userId');
  });

  it('clear removes all recorded messages', async () => {
    const recorder = new AsyncMessageRecorder('a', 'b', tmpDir);
    await recorder.record('topic', { x: 1 });
    await recorder.clear();
    expect(recorder.getMessages()).toHaveLength(0);
  });
});


describe('AsyncContractVerifier', () => {
  const verifier = new AsyncContractVerifier();

  it('passes when handler processes the message successfully', async () => {
    const contract = {
      producer: { name: 'order-service' },
      consumer: { name: 'notification-service' },
      interactions: [
        {
          description: 'order created',
          topic: 'order.created',
          expectedPayload: { orderId: 1, userId: 42 },
          requiredFields: ['orderId', 'userId'],
        },
      ],
      metadata: { version: '1.0.0', generatedAt: '', generatedBy: 'smart-pact' },
    };

    const results = await verifier.verify(contract, async (_topic, _payload) => {
    });

    expect(results[0].passed).toBe(true);
    expect(results[0].missingFields).toHaveLength(0);
  });

  it('fails when handler throws', async () => {
    const contract = {
      producer: { name: 'a' },
      consumer: { name: 'b' },
      interactions: [
        { description: 'fail', topic: 'bad.topic', expectedPayload: {}, requiredFields: [] },
      ],
      metadata: { version: '1.0.0', generatedAt: '', generatedBy: 'smart-pact' },
    };

    const results = await verifier.verify(contract, async () => {
      throw new Error('consumer crashed');
    });

    expect(results[0].passed).toBe(false);
    expect(results[0].error).toContain('consumer crashed');
  });

  it('verifyProducerMessage detects missing fields', async () => {
    const result = await verifier.verifyProducerMessage(
      'order.created',
      { orderId: 1 }, 
      { orderId: 'number', userId: 'number' },
    );

    expect(result.passed).toBe(false);
    expect(result.errors).toContain('Missing required field: userId');
  });
});



describe('TestDataManager', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-pact-data-'));
  });
  afterEach(() => fs.removeSync(tmpDir));

  function makeInteraction(method: string, pathStr: string, body: unknown): RecordedInteraction {
    return {
      id: 'id1',
      consumerService: 'frontend',
      providerService: 'user-api',
      description: `${method} ${pathStr}`,
      request: { method, path: pathStr },
      response: { status: 200, body },
      capturedAt: new Date(),
      responseSnapshot: JSON.stringify(body),
    };
  }

  it('derives fixtures from recorded interactions', () => {
    const mgr = new TestDataManager(tmpDir);
    const interactions = [
      makeInteraction('GET', '/users/1', { id: 1, name: 'Alice' }),
      makeInteraction('POST', '/users', { id: 2, name: 'Bob' }),
    ];

    const fixtures = mgr.deriveFixtures(interactions);

    expect(fixtures).toHaveLength(2);
    expect(fixtures[0].realData).toEqual({ id: 1, name: 'Alice' });
    expect(fixtures[1].realData).toEqual({ id: 2, name: 'Bob' });
  });

  it('saves and loads fixtures round-trip', async () => {
    const mgr = new TestDataManager(tmpDir);
    const fixtures = [{ state: 'user exists', setupRequest: { url: '/pstates', body: {} }, realData: { id: 1 } }];

    await mgr.saveFixtures(fixtures);
    const loaded = await mgr.loadFixtures();

    expect(loaded).toHaveLength(1);
    expect(loaded[0].realData).toEqual({ id: 1 });
  });

  it('buildMocks deduplicates by method+path (last wins)', () => {
    const mgr = new TestDataManager(tmpDir);
    const interactions = [
      makeInteraction('GET', '/users/1', { id: 1, name: 'Alice' }),
      makeInteraction('GET', '/users/1', { id: 1, name: 'Alice Updated' }),
    ];

    const mocks = mgr.buildMocks(interactions);

    expect(mocks).toHaveLength(1);
    expect((mocks[0].body as any).name).toBe('Alice Updated');
  });

  it('saves and loads snapshot round-trip', async () => {
    const mgr = new TestDataManager(tmpDir);
    await mgr.saveSnapshot('users-list', [{ id: 1 }, { id: 2 }]);
    const snap = await mgr.loadSnapshot('users-list');
    expect(snap).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('loadSnapshot returns null when key does not exist', async () => {
    const mgr = new TestDataManager(tmpDir);
    const snap = await mgr.loadSnapshot('nonexistent');
    expect(snap).toBeNull();
  });
});
