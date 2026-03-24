/**
 * AsyncMessageRecorder & Verifier
 * ────────────────────────────────
 * Captures and verifies contracts for asynchronous message-based
 * communication (event queues, Kafka, RabbitMQ, WebSocket events, etc.)
 *
 * Standard Pact has limited and inconsistent async support across languages.
 * This module provides a unified, framework-agnostic approach:
 *
 *  1. Producer publishes a message → RecordedMessage is saved
 *  2. Consumer declares what messages it expects → AsyncContract is saved
 *  3. Verifier replays recorded messages through the consumer handler
 *     and checks the consumer handles them correctly
 *
 * Solves:
 *  "Testing Asynchronous Patterns" — immature Pact async support
 *  Message schema drift between producer and consumer
 *  No record of what events consumers actually depend on
 */

import * as fs from 'fs-extra';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../utils/logger';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RecordedMessage {
  id: string;
  producerService: string;
  consumerService: string;
  topic: string;
  description: string;
  payload: unknown;
  metadata?: Record<string, string>; 
  recordedAt: Date;
  payloadSnapshot: string;
}

export interface AsyncInteraction {
  description: string;
  topic: string;
  /** The consumer declares the message structure it expects */
  expectedPayload: unknown;
  /** Optional: key fields that MUST be present */
  requiredFields?: string[];
}

export interface AsyncContract {
  producer: { name: string };
  consumer: { name: string };
  interactions: AsyncInteraction[];
  metadata: {
    version: string;
    generatedAt: string;
    generatedBy: string;
  };
}

export interface AsyncVerificationResult {
  topic: string;
  description: string;
  passed: boolean;
  missingFields: string[];
  typeErrors: string[];
  error?: string;
}


export class AsyncMessageRecorder {
  private readonly storePath: string;
  private messages: RecordedMessage[] = [];

  constructor(
    private readonly producerService: string,
    private readonly consumerService: string,
    private readonly recordingsDir: string,
  ) {
    this.storePath = path.join(
      recordingsDir,
      `async-${producerService}--${consumerService}.json`,
    );
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.storePath)) {
        this.messages = fs.readJsonSync(this.storePath);
      }
    } catch {  }
  }

  private async save(): Promise<void> {
    await fs.outputJson(this.storePath, this.messages, { spaces: 2 });
  }

  /**
   * Record a message published by the producer.
   * Call this in your producer's message-publish code path.
   *
   * @example
   * await recorder.record('user.created', { userId: 123, email: 'a@b.com' });
   */
  async record(topic: string, payload: unknown, description?: string, metadata?: Record<string, string>): Promise<void> {
    const msg: RecordedMessage = {
      id: uuidv4(),
      producerService: this.producerService,
      consumerService: this.consumerService,
      topic,
      description: description ?? `Message on ${topic}`,
      payload,
      metadata,
      recordedAt: new Date(),
      payloadSnapshot: JSON.stringify(payload),
    };
    this.messages.push(msg);
    await this.save();
    logger.debug(`[AsyncRecorder] Recorded message: ${topic}`);
  }

  getMessages(topic?: string): RecordedMessage[] {
    return topic ? this.messages.filter((m) => m.topic === topic) : this.messages;
  }

  async clear(): Promise<void> {
    this.messages = [];
    await this.save();
  }

  /**
   * Auto-generate an AsyncContract from all recorded messages.
   * Groups by topic and extracts the common schema across all messages
   * for that topic.
   */
  async generateContract(outputDir: string): Promise<string> {
    const byTopic = new Map<string, RecordedMessage[]>();
    for (const m of this.messages) {
      if (!byTopic.has(m.topic)) byTopic.set(m.topic, []);
      byTopic.get(m.topic)!.push(m);
    }

    const interactions: AsyncInteraction[] = [];
    for (const [topic, msgs] of byTopic) {
      const representative = msgs[msgs.length - 1];
      const requiredFields = this.extractRequiredFields(msgs.map((m) => m.payload));

      interactions.push({
        description: representative.description,
        topic,
        expectedPayload: representative.payload,
        requiredFields,
      });
    }

    const contract: AsyncContract = {
      producer: { name: this.producerService },
      consumer: { name: this.consumerService },
      interactions,
      metadata: {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        generatedBy: 'smart-pact',
      },
    };

    const filePath = path.join(outputDir, `async-${this.producerService}-${this.consumerService}.json`);
    await fs.outputJson(filePath, contract, { spaces: 2 });
    logger.info(`[AsyncRecorder] Contract written: ${filePath}`);
    return filePath;
  }

  /**
   * Returns fields that appear in ALL messages (intersection).
   * These become the required fields in the contract.
   */
  private extractRequiredFields(payloads: unknown[]): string[] {
    if (payloads.length === 0) return [];
    const first = payloads[0];
    if (typeof first !== 'object' || first === null) return [];

    const firstKeys = new Set(Object.keys(first as object));
    for (const payload of payloads.slice(1)) {
      if (typeof payload !== 'object' || payload === null) return [];
      for (const key of [...firstKeys]) {
        if (!(key in (payload as object))) firstKeys.delete(key);
      }
    }
    return [...firstKeys];
  }
}

export class AsyncContractVerifier {
  /**
   * Verifies that a consumer handler correctly processes all interactions
   * in an async contract.
   *
   * @param contract   The AsyncContract to verify
   * @param handler    The consumer's message handler function
   *
   * @example
   * const results = await verifier.verify(contract, async (topic, payload) => {
   *   await myConsumer.handle(topic, payload);
   * });
   */
  async verify(
    contract: AsyncContract,
    handler: (topic: string, payload: unknown) => Promise<void>,
  ): Promise<AsyncVerificationResult[]> {
    const results: AsyncVerificationResult[] = [];

    for (const interaction of contract.interactions) {
      try {
        // Call the consumer handler with the recorded payload
        await handler(interaction.topic, interaction.expectedPayload);

        // Verify required fields are present in the payload
        const missingFields = this.checkRequiredFields(
          interaction.expectedPayload,
          interaction.requiredFields ?? [],
        );

        const typeErrors = this.checkTypes(interaction.expectedPayload);

        results.push({
          topic: interaction.topic,
          description: interaction.description,
          passed: missingFields.length === 0 && typeErrors.length === 0,
          missingFields,
          typeErrors,
        });
      } catch (e) {
        results.push({
          topic: interaction.topic,
          description: interaction.description,
          passed: false,
          missingFields: [],
          typeErrors: [],
          error: String(e),
        });
      }
    }

    const passed = results.filter((r) => r.passed).length;
    logger.info(
      `[AsyncVerifier] ${contract.producer.name}→${contract.consumer.name}: ` +
      `${passed}/${results.length} interactions passed`,
    );

    return results;
  }

  /**
   * Verifies that a PRODUCER correctly generates the expected message shape.
   * Useful to run on the producer side before publishing.
   */
  async verifyProducerMessage(
    topic: string,
    payload: unknown,
    expectedSchema: Record<string, string>,
  ): Promise<{ passed: boolean; errors: string[] }> {
    const errors: string[] = [];
    if (typeof payload !== 'object' || payload === null) {
      return { passed: false, errors: ['Payload must be an object'] };
    }

    for (const [field, expectedType] of Object.entries(expectedSchema)) {
      const value = (payload as Record<string, unknown>)[field];
      if (value === undefined) {
        errors.push(`Missing required field: ${field}`);
      } else if (typeof value !== expectedType) {
        errors.push(`Field ${field}: expected ${expectedType}, got ${typeof value}`);
      }
    }

    return { passed: errors.length === 0, errors };
  }

  private checkRequiredFields(payload: unknown, required: string[]): string[] {
    if (required.length === 0) return [];
    if (typeof payload !== 'object' || payload === null) return required;
    return required.filter((f) => !(f in (payload as object)));
  }

  private checkTypes(payload: unknown): string[] {
    const errors: string[] = [];
    if (typeof payload === 'object' && payload !== null) {
      for (const [k, v] of Object.entries(payload as object)) {
        if (v === null || v === undefined) {
          errors.push(`Field ${k} is null/undefined`);
        }
      }
    }
    return errors;
  }
}
