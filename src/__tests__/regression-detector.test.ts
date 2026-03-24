import axios from 'axios';
import { RegressionDetector } from '../regression/regression-detector';
import { PactContract, RecordedInteraction } from '../types';

jest.mock('axios');
const mockedAxios = (axios as jest.MockedFunction<typeof axios>)

describe('RegressionDetector', () => {
  const detector = new RegressionDetector();

  function makeContract(responseBody: unknown, status = 200): PactContract {
    return {
      consumer: { name: 'frontend' },
      provider: { name: 'user-api' },
      interactions: [
        {
          description: 'GET /users/1',
          request: { method: 'GET', path: '/users/1' },
          response: { status, body: responseBody },
        },
      ],
      metadata: {
        pactSpecification: { version: '2.0.0' },
        generatedAt: new Date().toISOString(),
        generatedBy: 'smart-pact',
        version: '1.0.0',
      },
    };
  }

  const opts = { providerBaseUrl: 'http://localhost:3000' };

  beforeEach(() => {
    jest.clearAllMocks();
  });


  it('passes when response matches contract exactly', async () => {
    mockedAxios.mockResolvedValue({ status: 200, data: { id: 1, name: 'Alice' } });

    const report = await detector.runContract(makeContract({ id: 1, name: 'Alice' }), opts);

    expect(report.passed).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.findings.filter((f) => f.severity === 'breaking')).toHaveLength(0);
  });


  it('detects HTTP status change as breaking', async () => {
    mockedAxios.mockResolvedValue({ status: 404, data: { error: 'not found' } });

    const report = await detector.runContract(makeContract({ id: 1 }, 200), opts);

    const statusFindings = report.findings.filter((f) => f.kind === 'status_changed');
    expect(statusFindings).toHaveLength(1);
    expect(statusFindings[0].severity).toBe('breaking');
    expect(statusFindings[0].expected).toBe(200);
    expect(statusFindings[0].actual).toBe(404);
  });


  it('detects removed field as breaking', async () => {
    mockedAxios.mockResolvedValue({ status: 200, data: { id: 1, name: 'Alice' } });

    const report = await detector.runContract(
      makeContract({ id: 1, name: 'Alice', email: 'alice@test.com' }),
      opts,
    );

    const removed = report.findings.filter((f) => f.kind === 'field_removed');
    expect(removed).toHaveLength(1);
    expect(removed[0].severity).toBe('breaking');
    expect(removed[0].path).toBe('email');
  });


  it('detects type change as breaking', async () => {
    // Contract expects id as number, provider returns it as string
    mockedAxios.mockResolvedValue({ status: 200, data: { id: '1', name: 'Alice' } });

    const report = await detector.runContract(makeContract({ id: 1, name: 'Alice' }), opts);

    const typeFindings = report.findings.filter((f) => f.kind === 'type_changed');
    expect(typeFindings).toHaveLength(1);
    expect(typeFindings[0].severity).toBe('breaking');
    expect(typeFindings[0].path).toBe('id');
  });


  it('detects new field as info (non-breaking)', async () => {
    mockedAxios.mockResolvedValue({
      status: 200,
      data: { id: 1, name: 'Alice', phoneNumber: '+2348012345678' },
    });

    const report = await detector.runContract(makeContract({ id: 1, name: 'Alice' }), opts);

    const added = report.findings.filter((f) => f.kind === 'field_added');
    expect(added).toHaveLength(1);
    expect(added[0].severity).toBe('info');
    expect(added[0].path).toBe('phoneNumber');
  });

  // ── Value change (warning) ────────────────────────────────────────────────────

  it('detects value change as warning', async () => {
    mockedAxios.mockResolvedValue({ status: 200, data: { id: 1, name: 'Bob' } });

    const report = await detector.runContract(makeContract({ id: 1, name: 'Alice' }), opts);

    const changed = report.findings.filter((f) => f.kind === 'value_changed');
    expect(changed).toHaveLength(1);
    expect(changed[0].severity).toBe('warning');
    expect(changed[0].path).toBe('name');
    expect(changed[0].expected).toBe('Alice');
    expect(changed[0].actual).toBe('Bob');
  });


  it('reports network failures as breaking', async () => {
    mockedAxios.mockRejectedValue(new Error('ECONNREFUSED'));

    const report = await detector.runContract(makeContract({ id: 1 }), opts);

    expect(report.failed).toBe(1);
    expect(report.findings[0].severity).toBe('breaking');
    expect(report.findings[0].kind).toBe('status_changed');
  });


  it('processes all interactions and reports summary correctly', async () => {
    const contract: PactContract = {
      consumer: { name: 'frontend' },
      provider: { name: 'user-api' },
      interactions: [
        { description: 'GET /users/1', request: { method: 'GET', path: '/users/1' }, response: { status: 200, body: { id: 1 } } },
        { description: 'GET /users/2', request: { method: 'GET', path: '/users/2' }, response: { status: 200, body: { id: 2 } } },
      ],
      metadata: { pactSpecification: { version: '2.0.0' }, generatedAt: '', generatedBy: 'smart-pact', version: '1.0.0' },
    };

    mockedAxios
      .mockResolvedValueOnce({ status: 200, data: { id: 1 } })       
      .mockResolvedValueOnce({ status: 404, data: { error: 'nf' } });

    const report = await detector.runContract(contract, opts);

    expect(report.totalInteractions).toBe(2);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
  });
});
