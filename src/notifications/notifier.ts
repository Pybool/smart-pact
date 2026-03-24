/**
 * Notifier
 * ────────
 * Sends real-time alerts when contracts change or break.
 * Supports Slack webhooks, generic HTTP webhooks, and console output.
 *
 * Solves:
 *  "Collaboration mainly through shared contract files, communication is manual" (image)
 *  Teams not knowing when their upstream provider changes its API
 *  No automated Slack notifications on contract drift
 */

import axios from 'axios';
import { ContractChangeEvent, NotifierConfig, RegressionFinding } from '../types';
import { logger } from '../utils/logger';

const KIND_EMOJI: Record<ContractChangeEvent['kind'], string> = {
  contract_created:     '🆕',
  contract_updated:     '🔄',
  contract_broken:      '🔴',
  verification_passed:  '✅',
  verification_failed:  '❌',
};

const KIND_COLOR: Record<ContractChangeEvent['kind'], string> = {
  contract_created:    '#36a64f', 
  contract_updated:    '#f0b400', 
  contract_broken:     '#e01e5a', 
  verification_passed: '#36a64f',
  verification_failed: '#e01e5a',
};


function buildSlackPayload(event: ContractChangeEvent, channel?: string, mention?: string): object {
  const emoji  = KIND_EMOJI[event.kind];
  const color  = KIND_COLOR[event.kind];
  const title  = `${emoji} Contract ${event.kind.replace(/_/g, ' ')}: ${event.consumer} → ${event.provider}`;

  const fields = [
    { title: 'Consumer',  value: event.consumer, short: true },
    { title: 'Provider',  value: event.provider, short: true },
    { title: 'Version',   value: `v${event.version}`, short: true },
    { title: 'Run ID',    value: event.runId, short: true },
  ];

  if (event.changedFields && event.changedFields.length > 0) {
    fields.push({ title: 'Changed Fields', value: event.changedFields.join(', '), short: false });
  }

  const breakingRegressions = (event.regressions ?? []).filter((r) => r.severity === 'breaking');
  if (breakingRegressions.length > 0) {
    const lines = breakingRegressions.slice(0, 5).map((r) => `• \`${r.path}\`: ${r.description}`);
    if (breakingRegressions.length > 5) lines.push(`…and ${breakingRegressions.length - 5} more`);
    fields.push({ title: 'WARN: Breaking Changes', value: lines.join('\n'), short: false });
  }

  const text = mention ? `${mention} — Action required` : title;

  return {
    ...(channel ? { channel } : {}),
    text,
    attachments: [
      {
        color,
        title,
        fields,
        footer: 'SmartPact',
        ts: Math.floor(event.timestamp.getTime() / 1000),
      },
    ],
  };
}


function buildPlainText(event: ContractChangeEvent): string {
  const lines: string[] = [
    `[SmartPact] ${KIND_EMOJI[event.kind]} ${event.kind.toUpperCase()}`,
    `  Consumer : ${event.consumer}`,
    `  Provider : ${event.provider}`,
    `  Version  : v${event.version}`,
    `  Run ID   : ${event.runId}`,
    `  Time     : ${event.timestamp.toISOString()}`,
  ];

  if (event.changedFields?.length) {
    lines.push(`  Changed  : ${event.changedFields.join(', ')}`);
  }

  const breaking = (event.regressions ?? []).filter((r) => r.severity === 'breaking');
  if (breaking.length > 0) {
    lines.push(`  Breaking regressions (${breaking.length}):`);
    breaking.slice(0, 5).forEach((r) => lines.push(`    ⚠  [${r.path}] ${r.description}`));
  }

  return lines.join('\n');
}


export class Notifier {
  constructor(private readonly config: NotifierConfig) {}

  async notify(event: ContractChangeEvent): Promise<void> {
    const promises: Promise<void>[] = [];

    if (this.config.console !== false) {
      console.log(buildPlainText(event));
    }

    if (this.config.slack?.webhookUrl) {
      promises.push(this.sendSlack(event));
    }

    if (this.config.webhook?.url) {
      promises.push(this.sendWebhook(event));
    }

    await Promise.allSettled(promises);
  }

  /** Convenience: fire contract_broken event with regressions attached */
  async notifyBroken(
    consumer: string,
    provider: string,
    version: string,
    regressions: RegressionFinding[],
    runId: string,
  ): Promise<void> {
    const changedFields = [...new Set(regressions.map((r) => r.path))];
    await this.notify({
      kind: 'contract_broken',
      consumer,
      provider,
      version,
      regressions,
      changedFields,
      runId,
      timestamp: new Date(),
    });
  }

  /** Convenience: fire verification_passed */
  async notifyPassed(
    consumer: string,
    provider: string,
    version: string,
    runId: string,
  ): Promise<void> {
    await this.notify({
      kind: 'verification_passed',
      consumer,
      provider,
      version,
      runId,
      timestamp: new Date(),
    });
  }

  /** Convenience: fire contract_updated */
  async notifyUpdated(
    consumer: string,
    provider: string,
    version: string,
    changedFields: string[],
    runId: string,
  ): Promise<void> {
    await this.notify({
      kind: 'contract_updated',
      consumer,
      provider,
      version,
      changedFields,
      runId,
      timestamp: new Date(),
    });
  }


  private async sendSlack(event: ContractChangeEvent): Promise<void> {
    const { webhookUrl, channel, mentionOnBreaking } = this.config.slack!;
    const mention = event.kind === 'contract_broken' ? mentionOnBreaking : undefined;
    const payload = buildSlackPayload(event, channel, mention);

    try {
      await axios.post(webhookUrl, payload, { timeout: 5_000 });
      logger.debug(`[Notifier] Slack notification sent for ${event.kind}`);
    } catch (e) {
      logger.warn(`[Notifier] Slack delivery failed: ${String(e)}`);
    }
  }

  private async sendWebhook(event: ContractChangeEvent): Promise<void> {
    const { url, headers } = this.config.webhook!;
    try {
      await axios.post(url, event, {
        headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
        timeout: 5_000,
      });
      logger.debug(`[Notifier] Webhook notification sent to ${url}`);
    } catch (e) {
      logger.warn(`[Notifier] Webhook delivery failed: ${String(e)}`);
    }
  }
}
