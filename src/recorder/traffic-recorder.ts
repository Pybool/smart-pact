/**
 * TrafficRecorder
 * ───────────────
 * Express middleware that captures every request/response pair and saves it
 * to a local JSON store. These recordings become the source of truth for
 * auto-generating Pact contracts — no manual interaction writing required.
 *
 * Multipart support:
 *  When a request has content-type: multipart/form-data, the middleware
 *  captures both form fields (req.body) and uploaded files (req.files / req.file).
 *  Files are base64-encoded and stored inside the recording so they can be
 *  faithfully replayed by RegressionDetector without any external assets.
 *
 * Solves:
 *  Manual contract creation
 *  Limited to scenarios you define
 *  Test data is synthetic — uses REAL payloads
 *  File upload endpoints captured and replayable
 */

import type { NextFunction, Request, Response } from 'express';
import * as fs from 'fs-extra';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { RecordedInteraction, RecordedRequest, RecordedResponse } from '../types';
import { logger } from '../utils/logger';

export interface RecorderOptions {
  /** Service name of the consumer making the requests */
  consumerService: string;
  /** Service name of the provider being recorded */
  providerService: string;
  /** Directory where recordings are written */
  recordingsDir: string;
  /**
   * Optional filter: return false to skip recording this request.
   * Use to exclude health-checks, metrics, etc.
   */
  filter?: (req: Request) => boolean;
  /**
   * Optional sanitizer: strip sensitive fields from recorded payloads
   * before writing to disk (passwords, tokens, PII, etc.)
   */
  sanitize?: (payload: unknown) => unknown;
}


/** A single captured uploaded file — buffer stored as base64 for JSON serialisation */
export interface RecordedFile {
  fieldname: string;
  originalname: string;
  mimetype: string;
  /** base64-encoded file content */
  buffer: string;
  size: number;
}

/** Extended request shape that includes captured files */
export interface RecordedRequestWithFiles extends RecordedRequest {
  files?: RecordedFile[];
}

interface RecordingStore {
  interactions: RecordedInteraction[];
}


function isMultipart(req: Request): boolean {
  return (req.headers['content-type'] ?? '').includes('multipart/form-data');
}

/**
 * Extracts multer-processed files from req.files (array or fields map) or req.file.
 * Returns an empty array if no files are present.
 */
function extractFiles(req: any): RecordedFile[] {
  const recorded: RecordedFile[] = [];

  // upload.single() → req.file
  if (req.file) {
    recorded.push({
      fieldname: req.file.fieldname,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      buffer: (req.file.buffer as Buffer).toString('base64'),
      size: req.file.size,
    });
    return recorded;
  }

  if (!req.files) return recorded;

  // upload.array() → req.files is Multer.File[]
  if (Array.isArray(req.files)) {
    for (const f of req.files) {
      recorded.push({
        fieldname: f.fieldname,
        originalname: f.originalname,
        mimetype: f.mimetype,
        buffer: (f.buffer as Buffer).toString('base64'),
        size: f.size,
      });
    }
    return recorded;
  }

  // upload.fields() → req.files is { [field]: Multer.File[] }
  for (const files of Object.values(req.files as Record<string, any[]>)) {
    for (const f of files) {
      recorded.push({
        fieldname: f.fieldname,
        originalname: f.originalname,
        mimetype: f.mimetype,
        buffer: (f.buffer as Buffer).toString('base64'),
        size: f.size,
      });
    }
  }
  return recorded;
}


function captureResponseBody(res: Response): Promise<unknown> {
  return new Promise((resolve) => {
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    let captured: unknown = undefined;

    res.json = function (body: unknown) {
      captured = body;
      resolve(body);
      return originalJson(body);
    };

    res.send = function (body: unknown) {
      if (captured === undefined) {
        try {
          captured = typeof body === 'string' ? JSON.parse(body) : body;
        } catch {
          captured = body;
        }
        resolve(captured);
      }
      return originalSend(body);
    };

    // Fallback if response finishes without json/send being called
    res.on('finish', () => resolve(captured));
  });
}


export class TrafficRecorder {
  private readonly storePath: string;
  private readonly opts: RecorderOptions;
  private store: RecordingStore = { interactions: [] };

  constructor(opts: RecorderOptions) {
    this.opts = opts;
    this.storePath = path.join(
      opts.recordingsDir,
      `${opts.consumerService}--${opts.providerService}.recordings.json`
    );
    this.loadStore();
  }


  private loadStore(): void {
    try {
      if (fs.existsSync(this.storePath)) {
        this.store = fs.readJsonSync(this.storePath);
        this.store.interactions.sort(
          (a, b) => new Date(a.capturedAt).getTime() - new Date(b.capturedAt).getTime()
        );
      } else {
        fs.ensureDirSync(this.opts.recordingsDir);
        this.store = { interactions: [] };
      }
    } catch {
      this.store = { interactions: [] };
    }
  }

  private async saveStore(): Promise<void> {
    this.store.interactions.sort(
      (a, b) => new Date(a.capturedAt).getTime() - new Date(b.capturedAt).getTime()
    );
    await fs.outputJson(this.storePath, this.store, { spaces: 2 });
  }


  /** Returns the Express middleware function */
  middleware() {
    return async (req: any, res: Response, next: NextFunction): Promise<void> => {
      const url =
        req?.originalUrl?.split('?')?.[0] ||
        (req?.baseUrl + req?.path)?.split('?')?.[0] ||
        req?.path?.split('?')?.[0] ||
        '/';

      // Honour user-supplied filter
      if (this.opts.filter && !this.opts.filter(req)) {
        next();
        return;
      }

      if (!url.startsWith('/')) {
        next();
        return;
      }

      const bodyPromise = captureResponseBody(res);

      next();

      const responseBody = await bodyPromise;
      const sanitize = this.opts.sanitize ?? ((x) => x);
      const multipart = isMultipart(req);

      const recordedReq: RecordedRequestWithFiles = {
        method: req.method,
        path: url,
        query:
          Object.keys(req.query).length > 0 ? (req.query as Record<string, string>) : undefined,
        headers: this.sanitizeHeaders(req.headers as Record<string, string>),
        // For multipart: body holds form fields only; files are stored separately
        body: req.body && Object.keys(req.body).length > 0 ? sanitize(req.body) : undefined,
      };

      // Capture files for multipart requests
      if (multipart) {
        const files = extractFiles(req);
        if (files.length > 0) {
          recordedReq.files = files;
          logger.debug(
            `[TrafficRecorder] Captured ${files.length} file(s) for ${req.method} ${url}`
          );
        }
      }

      const recordedRes: RecordedResponse = {
        status: res.statusCode,
        body: sanitize(responseBody),
      };

      const queryString =
        Object.keys(req.query).length > 0
          ? '?' + new URLSearchParams(req.query as Record<string, string>).toString()
          : '';

      const interaction: RecordedInteraction = {
        id: uuidv4(),
        consumerService: this.opts.consumerService,
        providerService: this.opts.providerService,
        description: `${req.method} ${url}${queryString}`,
        request: recordedReq,
        response: recordedRes,
        capturedAt: new Date(),
        responseSnapshot: JSON.stringify(responseBody),
      };

      this.store.interactions.push(interaction);
      await this.saveStore();

      logger.debug(
        `Recorded: ${interaction.description} → ${res.statusCode}` +
          (multipart ? ' [multipart]' : '')
      );
    };
  }

  /** Returns all recorded interactions */
  getInteractions(): RecordedInteraction[] {
    return this.store.interactions;
  }

  /** Clears all recordings */
  async clear(): Promise<void> {
    this.store = { interactions: [] };
    await this.saveStore();
  }

  /**
   * De-duplicates interactions by method + path + query + status.
   * Query params are included so GET /customers and GET /customers?page=1&limit=10
   * are treated as distinct interactions and both preserved.
   * First recording wins — preserves the earliest captured interaction.
   */
  deduplicate(): void {
    const seen = new Map<string, RecordedInteraction>();
    for (const interaction of this.store.interactions) {
      const query = interaction.request.query
        ? '?' + new URLSearchParams(interaction.request.query as Record<string, string>).toString()
        : '';
      const key = `${interaction.request.method}::${interaction.request.path}${query}::${interaction.response.status}`;
      if (!seen.has(key)) {
        seen.set(key, interaction);
      }
    }
    this.store.interactions = [...seen.values()];
    logger.info(`Deduplicated → ${this.store.interactions.length} unique interactions`);
  }


  private sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
    return { ...headers };
  }
}

/**
 * Patches an Axios instance to record all *outgoing* requests made by the
 * consumer. Captures the consumer side automatically — no mocks needed.
 * Note: multipart file buffers are not captured on the axios side since the
 * FormData stream is consumed before the interceptor can access it.
 */
export function attachAxiosRecorder(
  axiosInstance: { interceptors: { request: any; response: any } },
  opts: RecorderOptions
): TrafficRecorder {
  const recorder = new TrafficRecorder(opts);
  const pendingRequests = new Map<string, { config: any; startedAt: number }>();

  axiosInstance.interceptors.request.use((config: any) => {
    const reqId = uuidv4();
    config.__smartPactId = reqId;
    pendingRequests.set(reqId, { config, startedAt: Date.now() });
    return config;
  });

  axiosInstance.interceptors.response.use(
    async (response: any) => {
      const reqId = response.config.__smartPactId;
      const pending = pendingRequests.get(reqId);
      if (!pending) return response;
      pendingRequests.delete(reqId);

      const url = new URL(response.config.url, response.config.baseURL ?? 'http://localhost');

      const interaction: RecordedInteraction = {
        id: uuidv4(),
        consumerService: opts.consumerService,
        providerService: opts.providerService,
        description: `${pending.config.method?.toUpperCase()} ${url.pathname}`,
        request: {
          method: pending.config.method?.toUpperCase() ?? 'GET',
          path: url.pathname,
          query:
            url.searchParams.size > 0 ? Object.fromEntries(url.searchParams.entries()) : undefined,
          body: pending.config.data ? JSON.parse(pending.config.data) : undefined,
        },
        response: {
          status: response.status,
          body: response.data,
        },
        capturedAt: new Date(),
        responseSnapshot: JSON.stringify(response.data),
      };

      (recorder as any).store.interactions.push(interaction);
      await (recorder as any).saveStore();

      logger.debug(`[Axios] Recorded: ${interaction.description} → ${response.status}`);
      return response;
    },
    async (error: any) => {
      if (error?.config?.__smartPactId) {
        pendingRequests.delete(error.config.__smartPactId);
      }
      return Promise.reject(error);
    }
  );

  return recorder;
}
