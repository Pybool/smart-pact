import { ContractInteraction, RecordedInteraction } from '../types';

export interface TestAction {
  name: string;
  params?: Record<string, unknown>;
}

export type ActionHandler = (params: Record<string, unknown>) => Promise<void>;

export class SmartPactTestContext {
  private actions: TestAction[] = [];
  private static registry = new Map<string, ActionHandler>();

  static register(name: string, handler: ActionHandler): void {
    this.registry.set(name, handler);
  }

  static unregister(name: string): void {
    this.registry.delete(name);
  }

  static clearRegistry(): void {
    this.registry.clear();
  }

  async run(name: string, params?: Record<string, unknown>): Promise<void> {
    const handler = SmartPactTestContext.registry.get(name);
    if (!handler) {
      throw new Error(
        `[SmartPact] No handler registered for action: "${name}". ` +
        `Register it with SmartPactTestContext.register("${name}", async (params) => { ... })`
      );
    }
    await handler(params ?? {});
    this.actions.push({ name, params });
  }

  getHeaders(): Record<string, string> {
    if (!this.actions.length) return {};
    return { 'x-smart-pact-setup': JSON.stringify(this.actions) };
  }

  getActions(): TestAction[] {
    return [...this.actions];
  }

  reset(): void {
    this.actions = [];
  }

  static async replay(interaction: ContractInteraction | RecordedInteraction): Promise<void> {
    const header = interaction.request.headers?.['x-smart-pact-setup'];
    if (!header) return;

    let actions: TestAction[];
    try {
      actions = JSON.parse(header);
    } catch {
      console.warn('[SmartPact] Could not parse x-smart-pact-setup header — skipping');
      return;
    }

    for (const action of actions) {
      const handler = this.registry.get(action.name);
      if (!handler) {
        console.warn(`[SmartPact] No handler registered for action "${action.name}" — skipping`);
        continue;
      }
      await handler(action.params ?? {});
    }
  }
}