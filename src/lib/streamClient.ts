/**
 * streamClient.ts — SSE-compatible streaming client for the Apex 90 Dashboard.
 *
 * Standards:
 * - Native ES module (`type="module"`), strict TypeScript (zero implicit `any`).
 * - No unvalidated `JSON.parse`; every incoming SSE frame passes runtime validation.
 * - Full `AbortController` cancellation support (both external signal and internal abort).
 * - Automatic reconnection with exponential backoff + jitter, respecting SSE `retry:` hints
 *   and `Last-Event-ID` resumption.
 * - Explicit error boundaries on every async path; malformed frames emit a typed error
 *   frame without crashing the stream or dashboard.
 */

export type VerdictState = 'PASS' | 'PUBLISH' | 'REJECT' | 'ERROR';

export type StreamStage =
  | 'processing'
  | 'baseline_comparison'
  | 'edge_calculation'
  | 'verdict';

export interface ProcessingEvent {
  readonly stage: 'processing';
  readonly id?: string;
  readonly timestamp: string;
  readonly step: string;
  readonly message: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BaselineComparisonEvent {
  readonly stage: 'baseline_comparison';
  readonly id?: string;
  readonly timestamp: string;
  readonly metric: string;
  readonly currentValue: number;
  readonly baselineValue: number;
  readonly delta: number;
  readonly unit?: string;
}

export interface EdgeCalculationEvent {
  readonly stage: 'edge_calculation';
  readonly id?: string;
  readonly timestamp: string;
  readonly label: string;
  readonly edgeValue: number;
  readonly threshold: number;
  readonly confidence?: number;
  readonly exceedsThreshold: boolean;
}

export interface VerdictEvent {
  readonly stage: 'verdict';
  readonly id?: string;
  readonly timestamp: string;
  readonly verdict: VerdictState;
  readonly rationale: string;
  readonly metrics?: Readonly<Record<string, number | string>>;
}

export type StreamEvent =
  | ProcessingEvent
  | BaselineComparisonEvent
  | EdgeCalculationEvent
  | VerdictEvent;

export interface StreamErrorFrame {
  readonly stage: 'verdict';
  readonly timestamp: string;
  readonly verdict: 'ERROR';
  readonly rationale: string;
  readonly code: StreamErrorCode;
  readonly rawData?: string;
  readonly retryable: boolean;
}

export type StreamErrorCode =
  | 'ABORTED'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'EMPTY_BODY'
  | 'INVALID_JSON'
  | 'VALIDATION_ERROR'
  | 'MAX_RETRIES_EXCEEDED'
  | 'UNKNOWN_ERROR';

export type StreamFrame = StreamEvent | StreamErrorFrame;

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export interface StreamClientOptions {
  /** Endpoint URL serving `text/event-stream`. */
  readonly url: string;
  /** HTTP method (defaults to `'POST'` when body is provided, else `'GET'`). */
  readonly method?: 'GET' | 'POST';
  /** Optional request headers (merged with `Accept: text/event-stream`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional serialized payload for POST requests (e.g. `FormData` or JSON string). */
  readonly body?: BodyInit | null;
  /** External `AbortSignal` to cancel the stream and any pending reconnect timers. */
  readonly signal?: AbortSignal;
  /** Runtime validator for parsed event payloads. Defaults to built-in `validateStreamEvent`. */
  readonly validateEvent?: (raw: unknown) => ValidationResult<StreamEvent>;
  /** Maximum automatic reconnection attempts after retryable network interruptions. Default: 5. */
  readonly maxRetries?: number;
  /** Initial reconnect delay in milliseconds. Default: 1000. */
  readonly initialBackoffMs?: number;
  /** Maximum reconnect delay cap in milliseconds. Default: 30000. */
  readonly maxBackoffMs?: number;
  /** Backoff multiplier per failed attempt. Default: 2. */
  readonly backoffMultiplier?: number;
  /** Jitter fraction (0..1) applied to reconnect delays. Default: 0.2. */
  readonly jitterRatio?: number;
  /** Optional callback fired before each reconnection attempt. */
  readonly onReconnect?: (attempt: number, delayMs: number, reason: string) => void;
  /** Optional callback fired when connection opens with HTTP 2xx. */
  readonly onOpen?: () => void;
  /** Optional callback fired on fatal or non-fatal stream errors. */
  readonly onError?: (error: StreamErrorFrame) => void;
  /** Custom fetch implementation for testing/DI. Defaults to `globalThis.fetch`. */
  readonly fetchFn?: typeof fetch;
}

interface ParsedSseMessage {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
  readonly retry?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isVerdictState(value: unknown): value is VerdictState {
  return value === 'PASS' || value === 'PUBLISH' || value === 'REJECT' || value === 'ERROR';
}

/**
 * Built-in runtime type guard/validator for incoming Apex 90 stream events.
 * Can be replaced with a Zod-based validator exported from `validators.ts`.
 */
export function validateStreamEvent(raw: unknown): ValidationResult<StreamEvent> {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'Event payload must be a non-null JSON object.' };
  }

  const timestamp = isNonEmptyString(raw.timestamp)
    ? raw.timestamp
    : new Date().toISOString();
  const id = typeof raw.id === 'string' ? raw.id : undefined;

  switch (raw.stage) {
    case 'processing': {
      if (!isNonEmptyString(raw.step) || !isNonEmptyString(raw.message)) {
        return { ok: false, reason: 'Processing event requires non-empty "step" and "message" strings.' };
      }
      const metadata = isRecord(raw.metadata) ? raw.metadata : undefined;
      return {
        ok: true,
        value: { stage: 'processing', id, timestamp, step: raw.step, message: raw.message, metadata },
      };
    }

    case 'baseline_comparison': {
      if (
        !isNonEmptyString(raw.metric) ||
        !isFiniteNumber(raw.currentValue) ||
        !isFiniteNumber(raw.baselineValue) ||
        !isFiniteNumber(raw.delta)
      ) {
        return {
          ok: false,
          reason: 'Baseline comparison requires "metric" string and finite numeric "currentValue", "baselineValue", "delta".',
        };
      }
      return {
        ok: true,
        value: {
          stage: 'baseline_comparison',
          id,
          timestamp,
          metric: raw.metric,
          currentValue: raw.currentValue,
          baselineValue: raw.baselineValue,
          delta: raw.delta,
          unit: typeof raw.unit === 'string' ? raw.unit : undefined,
        },
      };
    }

    case 'edge_calculation': {
      if (
        !isNonEmptyString(raw.label) ||
        !isFiniteNumber(raw.edgeValue) ||
        !isFiniteNumber(raw.threshold) ||
        typeof raw.exceedsThreshold !== 'boolean'
      ) {
        return {
          ok: false,
          reason: 'Edge calculation requires "label", numeric "edgeValue"/"threshold", and boolean "exceedsThreshold".',
        };
      }
      if (raw.confidence !== undefined && !isFiniteNumber(raw.confidence)) {
        return { ok: false, reason: 'Edge calculation "confidence" must be a finite number when provided.' };
      }
      return {
        ok: true,
        value: {
          stage: 'edge_calculation',
          id,
          timestamp,
          label: raw.label,
          edgeValue: raw.edgeValue,
          threshold: raw.threshold,
          confidence: raw.confidence,
          exceedsThreshold: raw.exceedsThreshold,
        },
      };
    }

    case 'verdict': {
      if (!isVerdictState(raw.verdict) || !isNonEmptyString(raw.rationale)) {
        return {
          ok: false,
          reason: 'Verdict event requires valid "verdict" (PASS|PUBLISH|REJECT|ERROR) and non-empty "rationale".',
        };
      }
      let metrics: Record<string, number | string> | undefined;
      if (raw.metrics !== undefined) {
        if (!isRecord(raw.metrics)) {
          return { ok: false, reason: 'Verdict "metrics" must be an object when provided.' };
        }
        metrics = {};
        for (const [k, v] of Object.entries(raw.metrics)) {
          if (typeof v === 'string' || isFiniteNumber(v)) {
            metrics[k] = v;
          } else {
            return { ok: false, reason: `Verdict metric "${k}" must be a string or finite number.` };
          }
        }
      }
      return {
        ok: true,
        value: { stage: 'verdict', id, timestamp, verdict: raw.verdict, rationale: raw.rationale, metrics },
      };
    }

    default:
      return {
        ok: false,
        reason: `Unknown or missing event stage: "${String(raw.stage)}".`,
      };
  }
}

function createErrorFrame(
  code: StreamErrorCode,
  rationale: string,
  retryable: boolean,
  rawData?: string,
): StreamErrorFrame {
  return {
    stage: 'verdict',
    timestamp: new Date().toISOString(),
    verdict: 'ERROR',
    code,
    rationale,
    retryable,
    rawData,
  };
}

/** Safe JSON parser returning a discriminated result instead of throwing untyped exceptions. */
function safeParseJson(text: string): ValidationResult<unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Malformed JSON payload';
    return { ok: false, reason: message };
  }
}

/** Wait for `ms` unless `signal` aborts first. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function computeBackoffMs(
  attempt: number,
  initialMs: number,
  maxMs: number,
  multiplier: number,
  jitterRatio: number,
  serverRetryMs?: number,
): number {
  const base =
    serverRetryMs !== undefined && serverRetryMs >= 0
      ? serverRetryMs
      : Math.min(maxMs, initialMs * Math.pow(multiplier, Math.max(0, attempt - 1)));
  const clamped = Math.min(maxMs, Math.max(0, base));
  const jitter = clamped * jitterRatio * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(clamped + jitter));
}

function isAbortError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return err instanceof DOMException && err.name === 'AbortError';
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Parses an SSE byte stream into structured `ParsedSseMessage` frames.
 * Handles `\r\n`, `\n`, and `\r` line endings, multi-line `data:`,
 * `event:`, `id:`, `retry:`, and comment lines starting with `:`.
 */
async function* readSseMessages(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<ParsedSseMessage, void, undefined> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];
  let currentId: string | undefined;
  let currentEvent: string | undefined;
  let currentRetry: number | undefined;

  const flushEvent = (): ParsedSseMessage | undefined => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      currentRetry = undefined;
      return undefined;
    }
    const message: ParsedSseMessage = {
      id: currentId,
      event: currentEvent,
      data: dataLines.join('\n'),
      retry: currentRetry,
    };
    dataLines = [];
    currentEvent = undefined;
    currentRetry = undefined;
    return message;
  };

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line === '') {
          const msg = flushEvent();
          if (msg !== undefined) {
            yield msg;
          }
          continue;
        }

        if (line.startsWith(':')) {
          // SSE comment / heartbeat frame
          continue;
        }

        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let fieldValue = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (fieldValue.startsWith(' ')) {
          fieldValue = fieldValue.slice(1);
        }

        switch (field) {
          case 'data':
            dataLines.push(fieldValue);
            break;
          case 'event':
            currentEvent = fieldValue;
            break;
          case 'id':
            if (!fieldValue.includes('\0')) {
              currentId = fieldValue;
            }
            break;
          case 'retry': {
            if (/^\d+$/.test(fieldValue)) {
              currentRetry = Number.parseInt(fieldValue, 10);
            }
            break;
          }
          default:
            break;
        }
      }
    }

    // Flush trailing buffered data if the stream closed cleanly without a final blank line
    buffer += decoder.decode();
    if (buffer.startsWith('data:')) {
      let trailing = buffer.slice(5);
      if (trailing.startsWith(' ')) trailing = trailing.slice(1);
      dataLines.push(trailing);
    }
    const finalMsg = flushEvent();
    if (finalMsg !== undefined && !signal.aborted) {
      yield finalMsg;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancellation errors on already-closed streams
    }
    reader.releaseLock();
  }
}

/**
 * Class wrapper around the SSE async generator providing explicit `.abort()`,
 * `.isStreaming` state, and typed event listener subscription.
 */
export class ApexStreamClient {
  private controller: AbortController | null = null;

  public get isStreaming(): boolean {
    return this.controller !== null && !this.controller.signal.aborted;
  }

  public abort(reason = 'Stream aborted by user.'): void {
    if (this.controller !== null && !this.controller.signal.aborted) {
      this.controller.abort(new DOMException(reason, 'AbortError'));
    }
  }

  /**
   * Connects to the SSE endpoint and yields validated `StreamFrame` objects in real time.
   * Malformed frames yield a typed `StreamErrorFrame` rather than terminating the stream.
   */
  public async *stream(
    options: StreamClientOptions,
  ): AsyncGenerator<StreamFrame, void, undefined> {
    this.abort('Replaced by a new stream request.');

    const localController = new AbortController();
    this.controller = localController;

    const onExternalAbort = (): void => {
      localController.abort(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const fetchImpl = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    const validate = options.validateEvent ?? validateStreamEvent;
    const maxRetries = options.maxRetries ?? 5;
    const initialBackoffMs = options.initialBackoffMs ?? 1000;
    const maxBackoffMs = options.maxBackoffMs ?? 30_000;
    const backoffMultiplier = options.backoffMultiplier ?? 2;
    const jitterRatio = options.jitterRatio ?? 0.2;
    const method = options.method ?? (options.body !== undefined && options.body !== null ? 'POST' : 'GET');

    let attempt = 0;
    let lastEventId: string | undefined;
    let serverRetryMs: number | undefined;
    let receivedTerminalVerdict = false;

    const emitError = (frame: StreamErrorFrame): StreamErrorFrame => {
      options.onError?.(frame);
      return frame;
    };

    try {
      while (!localController.signal.aborted && !receivedTerminalVerdict) {
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...(options.headers ?? {}),
        };
        if (lastEventId !== undefined) {
          headers['Last-Event-ID'] = lastEventId;
        }

        let response: Response;
        try {
          response = await fetchImpl(options.url, {
            method,
            headers,
            body: method === 'GET' ? undefined : options.body,
            signal: localController.signal,
          });
        } catch (err: unknown) {
          if (isAbortError(err, localController.signal)) {
            return;
          }
          attempt += 1;
          const message = err instanceof Error ? err.message : 'Network request failed.';
          if (attempt > maxRetries) {
            yield emitError(
              createErrorFrame(
                'MAX_RETRIES_EXCEEDED',
                `Connection lost after ${maxRetries} retries: ${message}`,
                false,
              ),
            );
            return;
          }
          const delayMs = computeBackoffMs(
            attempt,
            initialBackoffMs,
            maxBackoffMs,
            backoffMultiplier,
            jitterRatio,
            serverRetryMs,
          );
          options.onReconnect?.(attempt, delayMs, message);
          yield emitError(
            createErrorFrame(
              'NETWORK_ERROR',
              `Network interruption (${message}). Reconnecting in ${delayMs}ms (attempt ${attempt}/${maxRetries}).`,
              true,
            ),
          );
          const shouldContinue = await abortableDelay(delayMs, localController.signal);
          if (!shouldContinue) return;
          continue;
        }

        if (!response.ok) {
          const retryable = isRetryableHttpStatus(response.status);
          const message = `HTTP ${response.status} ${response.statusText || 'Error'}`;
          if (!retryable) {
            yield emitError(createErrorFrame('HTTP_ERROR', message, false));
            return;
          }
          attempt += 1;
          if (attempt > maxRetries) {
            yield emitError(
              createErrorFrame(
                'MAX_RETRIES_EXCEEDED',
                `${message} after ${maxRetries} retries.`,
                false,
              ),
            );
            return;
          }
          const delayMs = computeBackoffMs(
            attempt,
            initialBackoffMs,
            maxBackoffMs,
            backoffMultiplier,
            jitterRatio,
            serverRetryMs,
          );
          options.onReconnect?.(attempt, delayMs, message);
          yield emitError(
            createErrorFrame(
              'HTTP_ERROR',
              `${message}. Reconnecting in ${delayMs}ms (attempt ${attempt}/${maxRetries}).`,
              true,
            ),
          );
          const shouldContinue = await abortableDelay(delayMs, localController.signal);
          if (!shouldContinue) return;
          continue;
        }

        if (response.body === null) {
          yield emitError(createErrorFrame('EMPTY_BODY', 'Server returned an empty response body.', false));
          return;
        }

        // Successful connection resets retry counter
        attempt = 0;
        options.onOpen?.();

        try {
          for await (const sseMessage of readSseMessages(response.body, localController.signal)) {
            if (sseMessage.id !== undefined) {
              lastEventId = sseMessage.id;
            }
            if (sseMessage.retry !== undefined) {
              serverRetryMs = sseMessage.retry;
            }

            const trimmed = sseMessage.data.trim();
            if (trimmed === '[DONE]' || sseMessage.event === 'done') {
              receivedTerminalVerdict = true;
              break;
            }

            const parsed = safeParseJson(sseMessage.data);
            if (!parsed.ok) {
              yield emitError(
                createErrorFrame(
                  'INVALID_JSON',
                  `Malformed JSON frame skipped: ${parsed.reason}`,
                  true,
                  sseMessage.data,
                ),
              );
              continue;
            }

            const validated = validate(parsed.value);
            if (!validated.ok) {
              yield emitError(
                createErrorFrame(
                  'VALIDATION_ERROR',
                  `Stream frame failed runtime validation: ${validated.reason}`,
                  true,
                  sseMessage.data,
                ),
              );
              continue;
            }

            yield validated.value;

            if (validated.value.stage === 'verdict') {
              receivedTerminalVerdict = true;
              break;
            }
          }

          if (receivedTerminalVerdict || localController.signal.aborted) {
            return;
          }

          // Stream ended unexpectedly without a terminal verdict — attempt reconnect
          attempt += 1;
          if (attempt > maxRetries) {
            yield emitError(
              createErrorFrame(
                'MAX_RETRIES_EXCEEDED',
                `Stream closed prematurely after ${maxRetries} retries.`,
                false,
              ),
            );
            return;
          }
          const delayMs = computeBackoffMs(
            attempt,
            initialBackoffMs,
            maxBackoffMs,
            backoffMultiplier,
            jitterRatio,
            serverRetryMs,
          );
          options.onReconnect?.(attempt, delayMs, 'Stream ended before verdict');
          yield emitError(
            createErrorFrame(
              'NETWORK_ERROR',
              `Stream closed before verdict. Reconnecting in ${delayMs}ms (attempt ${attempt}/${maxRetries}).`,
              true,
            ),
          );
          const shouldContinue = await abortableDelay(delayMs, localController.signal);
          if (!shouldContinue) return;
        } catch (err: unknown) {
          if (isAbortError(err, localController.signal)) {
            return;
          }
          attempt += 1;
          const message = err instanceof Error ? err.message : 'Stream read interrupted.';
          if (attempt > maxRetries) {
            yield emitError(
              createErrorFrame(
                'MAX_RETRIES_EXCEEDED',
                `Stream interrupted after ${maxRetries} retries: ${message}`,
                false,
              ),
            );
            return;
          }
          const delayMs = computeBackoffMs(
            attempt,
            initialBackoffMs,
            maxBackoffMs,
            backoffMultiplier,
            jitterRatio,
            serverRetryMs,
          );
          options.onReconnect?.(attempt, delayMs, message);
          yield emitError(
            createErrorFrame(
              'NETWORK_ERROR',
              `Stream interrupted (${message}). Reconnecting in ${delayMs}ms (attempt ${attempt}/${maxRetries}).`,
              true,
            ),
          );
          const shouldContinue = await abortableDelay(delayMs, localController.signal);
          if (!shouldContinue) return;
        }
      }
    } finally {
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
      if (this.controller === localController) {
        this.controller = null;
      }
    }
  }
}

/**
 * Convenience helper for consuming the stream as a standalone async generator.
 */
export async function* streamApexEvents(
  options: StreamClientOptions,
): AsyncGenerator<StreamFrame, void, undefined> {
  const client = new ApexStreamClient();
  yield* client.stream(options);
}
