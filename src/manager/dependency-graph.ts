/**
 * DependencyGraphManager
 * ──────────────────────
 * Automatically discovers and maintains a live graph of all
 * consumer <===> provider relationships by scanning the pact directory.
 * Uses chokidar to watch for contract file changes and updates the
 * graph in real-time.
 *
 * Solves:
 *  Manual dependency management
 *  Teams not knowing about downstream impacts of their changes
 *  No visibility into multi-hop dependency chains
 */

import * as chokidar from 'chokidar';
import * as fs from 'fs-extra';
import * as path from 'path';
import { DependencyGraph, PactContract, ServiceEdge, ServiceNode } from '../types';
import { logger } from '../utils/logger';

export class DependencyGraphManager {
  private graph: DependencyGraph = {
    nodes: new Map(),
    edges: [],
  };

  private watcher: chokidar.FSWatcher | null = null;

  constructor(private readonly pactDir: string) {}

  /** Performs an initial scan and starts watching for changes */
  async start(): Promise<void> {
    await this.scan();
    this.watch();
    logger.info(`[DependencyGraph] Watching ${this.pactDir}`);
  }

  stop(): void {
    this.watcher?.close();
  }

  getGraph(): DependencyGraph {
    return this.graph;
  }

  getConsumersOf(provider: string): string[] {
    return this.graph.edges.filter((e) => e.provider === provider).map((e) => e.consumer);
  }

  getProvidersFor(consumer: string): string[] {
    return this.graph.edges.filter((e) => e.consumer === consumer).map((e) => e.provider);
  }

  /**
   * Returns the full transitive dependency chain for a service.
   * e.g. if A ==> B ==> C, getDependencyChain('C') returns [B, A]
   */
  getDependencyChain(provider: string, visited = new Set<string>()): string[] {
    if (visited.has(provider)) return []; // cycle guard
    visited.add(provider);

    const consumers = this.getConsumersOf(provider);
    const chain: string[] = [...consumers];
    for (const c of consumers) {
      chain.push(...this.getDependencyChain(c, visited));
    }
    return chain;
  }

  /**
   * Returns which services would be impacted if {serviceName} changes its API.
   * Used before deploying to warn about downstream breakage.
   */
  getImpactedServices(serviceName: string): string[] {
    const directConsumers = this.getConsumersOf(serviceName);
    const all = new Set<string>(directConsumers);
    for (const c of directConsumers) {
      for (const s of this.getDependencyChain(c)) {
        all.add(s);
      }
    }
    return [...all];
  }

  /** Returns a human-readable text graph for CLI output */
  renderAscii(): string {
    const lines: string[] = ['', '  Service Dependency Map', '  ─────────────────────'];
    const providers = new Set(this.graph.edges.map((e) => e.provider));
    for (const provider of providers) {
      const consumers = this.getConsumersOf(provider);
      const statusIcon = this.graph.edges.some(
        (e) => e.provider === provider && e.status === 'broken'
      )
        ? 'FAIL'
        : 'OK';
      lines.push(`  ${statusIcon}  ${provider}`);
      for (const c of consumers) {
        const edge = this.graph.edges.find((e) => e.provider === provider && e.consumer === c)!;
        const icon = edge.status === 'broken' ? 'WARN ' : '   ';
        lines.push(
          `  ${icon}  └─ consumed by: ${c}  (v${edge.contractVersion}, ${edge.interactionCount} interactions)`
        );
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  /** Export graph as JSON for dashboards / Slack messages */
  toJSON(): object {
    return {
      nodes: [...this.graph.nodes.values()],
      edges: this.graph.edges,
      generatedAt: new Date().toISOString(),
    };
  }

  private async scan(): Promise<void> {
    if (!fs.existsSync(this.pactDir)) return;

    const files = fs.readdirSync(this.pactDir).filter((f: string) => f.endsWith('.json'));

    for (const file of files) {
      await this.processFile(path.join(this.pactDir, file));
    }

    logger.info(
      `[DependencyGraph] Scanned ${files.length} contracts — ` +
        `${this.graph.nodes.size} services, ${this.graph.edges.length} relationships`
    );
  }

  private watch(): void {
    this.watcher = chokidar.watch(path.join(this.pactDir, '*.json'), {
      persistent: true,
      ignoreInitial: true,
    });

    this.watcher.on('add', (p: string) => this.processFile(p));
    this.watcher.on('change', (p: string) => this.processFile(p));
    this.watcher.on('unlink', (p: string) => this.removeFile(p));
  }

  private async processFile(filePath: string): Promise<void> {
    try {
      const contract: PactContract = await fs.readJson(filePath);
      const consumer = contract.consumer.name;
      const provider = contract.provider.name;

      // Update nodes
      this.upsertNode(consumer, 'consumer');
      this.upsertNode(provider, 'provider');

      // Update edge
      const edgeIdx = this.graph.edges.findIndex(
        (e) => e.consumer === consumer && e.provider === provider
      );

      const edge: ServiceEdge = {
        consumer,
        provider,
        contractVersion: contract.metadata?.version ?? '1.0.0',
        contractPath: filePath,
        status: 'healthy',
        lastVerified: null,
        interactionCount: contract.interactions?.length ?? 0,
      };

      if (edgeIdx >= 0) {
        this.graph.edges[edgeIdx] = edge;
      } else {
        this.graph.edges.push(edge);
      }
    } catch (e) {
      logger.warn(`[DependencyGraph] Could not parse ${filePath}: ${String(e)}`);
    }
  }

  private removeFile(filePath: string): void {
    this.graph.edges = this.graph.edges.filter((e) => e.contractPath !== filePath);
    logger.info(`[DependencyGraph] Removed contract: ${path.basename(filePath)}`);
  }

  private upsertNode(name: string, type: ServiceNode['type']): void {
    if (this.graph.nodes.has(name)) {
      const existing = this.graph.nodes.get(name)!;
      if (existing.type !== type) {
        this.graph.nodes.set(name, { ...existing, type: 'both', lastSeen: new Date() });
      } else {
        this.graph.nodes.set(name, { ...existing, lastSeen: new Date() });
      }
    } else {
      this.graph.nodes.set(name, { name, type, lastSeen: new Date() });
    }
  }

  /** Marks an edge as broken after a failed verification */
  markBroken(consumer: string, provider: string): void {
    const edge = this.graph.edges.find((e) => e.consumer === consumer && e.provider === provider);
    if (edge) {
      edge.status = 'broken';
      edge.lastVerified = new Date();
    }
  }

  /** Marks an edge as healthy after a successful verification */
  markHealthy(consumer: string, provider: string): void {
    const edge = this.graph.edges.find((e) => e.consumer === consumer && e.provider === provider);
    if (edge) {
      edge.status = 'healthy';
      edge.lastVerified = new Date();
    }
  }
}
