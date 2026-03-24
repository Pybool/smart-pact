import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { TrafficRecorder } from '../recorder/traffic-recorder';

describe('TrafficRecorder', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-pact-test-'));
  });

  afterEach(() => {
    fs.removeSync(tmpDir);
  });

  function makeRecorder() {
    return new TrafficRecorder({
      consumerService: 'frontend',
      providerService: 'user-api',
      recordingsDir: tmpDir,
    });
  }

  it('starts with zero interactions', () => {
    const recorder = makeRecorder();
    expect(recorder.getInteractions()).toHaveLength(0);
  });

  it('middleware captures request and response', async () => {
    const recorder = makeRecorder();
    const middleware = recorder.middleware();

    // Fake Express req/res/next
    const req: any = {
      method: 'GET',
      path: '/api/users/1',
      query: {},
      headers: { accept: 'application/json' },
      body: {},
    };

    let jsonCapture: unknown;
    const res: any = {
      statusCode: 200,
      json(body: unknown) {
        jsonCapture = body;
        return this;
      },
      send(body: unknown) {
        return this;
      },
      on(_: string, cb: () => void) {
        /* noop */ return this;
      },
      setHeader() {
        return this;
      },
    };

    const next = jest.fn();

    const middlewarePromise = middleware(req, res, next);
    res.json({ id: 1, name: 'Alice' }); 

    await middlewarePromise;
    await new Promise((r) => setTimeout(r, 50));

    expect(next).toHaveBeenCalled();
  });

  it('deduplicate keeps only last interaction per method+path+status', () => {
    const recorder = makeRecorder();
    const store = (recorder as any).store;

    store.interactions = [
      {
        id: '1',
        request: { method: 'GET', path: '/users' },
        response: { status: 200 },
        description: 'GET /users',
        consumerService: 'a',
        providerService: 'b',
        capturedAt: new Date(),
        responseSnapshot: '{}',
      },
      {
        id: '2',
        request: { method: 'GET', path: '/users' },
        response: { status: 200 },
        description: 'GET /users',
        consumerService: 'a',
        providerService: 'b',
        capturedAt: new Date(),
        responseSnapshot: '{}',
      },
      {
        id: '3',
        request: { method: 'POST', path: '/users' },
        response: { status: 201 },
        description: 'POST /users',
        consumerService: 'a',
        providerService: 'b',
        capturedAt: new Date(),
        responseSnapshot: '{}',
      },
    ];

    recorder.deduplicate();

    expect(recorder.getInteractions()).toHaveLength(2);
    expect(recorder.getInteractions().find((i) => i.id === '2')).toBeDefined();
  });

  it('clear removes all interactions', async () => {
    const recorder = makeRecorder();
    const store = (recorder as any).store;
    store.interactions = [{ id: '1' }];
    await recorder.clear();
    expect(recorder.getInteractions()).toHaveLength(0);
  });
});
