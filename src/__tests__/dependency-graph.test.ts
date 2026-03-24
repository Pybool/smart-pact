import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { DependencyGraphManager } from '../manager/dependency-graph';
import { PactContract } from '../types';

describe('DependencyGraphManager', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-pact-graph-'));
  });

  afterEach(async () => {
    fs.removeSync(tmpDir);
  });

  function writeContract(consumer: string, provider: string, version = '1.0.0') {
    const contract: PactContract = {
      consumer: { name: consumer },
      provider: { name: provider },
      interactions: [
        { description: 'test', request: { method: 'GET', path: '/test' }, response: { status: 200 } },
      ],
      metadata: { pactSpecification: { version: '2.0.0' }, generatedAt: '', generatedBy: 'smart-pact', version },
    };
    fs.outputJsonSync(path.join(tmpDir, `${consumer}-${provider}.json`), contract, { spaces: 2 });
  }

  it('discovers edges from existing contract files', async () => {
    writeContract('frontend', 'user-api');
    writeContract('mobile', 'user-api');

    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    expect(mgr.getConsumersOf('user-api')).toEqual(expect.arrayContaining(['frontend', 'mobile']));
    expect(mgr.getGraph().edges).toHaveLength(2);
  });

  it('getProvidersFor returns all providers for a consumer', async () => {
    writeContract('frontend', 'user-api');
    writeContract('frontend', 'payment-api');

    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    const providers = mgr.getProvidersFor('frontend');
    expect(providers).toContain('user-api');
    expect(providers).toContain('payment-api');
  });

  it('getImpactedServices includes transitive consumers', async () => {
    writeContract('frontend', 'user-api');
    writeContract('mobile', 'frontend');

    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    const impacted = mgr.getImpactedServices('user-api');
    expect(impacted).toContain('frontend');
    expect(impacted).toContain('mobile');
  });

  it('markBroken updates edge status', async () => {
    writeContract('frontend', 'user-api');

    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    mgr.markBroken('frontend', 'user-api');
    const edge = mgr.getGraph().edges.find((e) => e.consumer === 'frontend' && e.provider === 'user-api');
    expect(edge?.status).toBe('broken');
  });

  it('markHealthy updates edge status back to healthy', async () => {
    writeContract('frontend', 'user-api');

    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    mgr.markBroken('frontend', 'user-api');
    mgr.markHealthy('frontend', 'user-api');

    const edge = mgr.getGraph().edges.find((e) => e.consumer === 'frontend');
    expect(edge?.status).toBe('healthy');
  });

  it('renderAscii returns non-empty string', async () => {
    writeContract('frontend', 'user-api');

    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    const ascii = mgr.renderAscii();
    expect(ascii).toContain('user-api');
    expect(ascii).toContain('frontend');
  });

  it('handles empty pact directory gracefully', async () => {
    const mgr = new DependencyGraphManager(tmpDir);
    await mgr.start();
    mgr.stop();

    expect(mgr.getGraph().edges).toHaveLength(0);
    expect(mgr.getGraph().nodes.size).toBe(0);
  });
});
