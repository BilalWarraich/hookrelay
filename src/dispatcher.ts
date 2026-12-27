import { Agent, request } from 'undici';
import { guardedLookup } from './lib/ssrf.js';
import { parseRetryAfter } from './lib/backoff.js';
import type { AttemptResult } from './lib/outcome.js';

export interface DispatchRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}

export interface DispatchResult {
  result: AttemptResult;
  durationMs: number;
  snippet?: string;
}

const SNIPPET_BYTES = 1024;

/**
 * Sends one webhook attempt. Never throws: every failure becomes an
 * AttemptResult the retry policy can reason about.
 */
export class Dispatcher {
  private readonly agent: Agent;

  constructor(private readonly opts: { timeoutMs: number; allowPrivate: boolean }) {
    this.agent = new Agent({
      connect: { lookup: guardedLookup(opts.allowPrivate) as never, timeout: opts.timeoutMs },
      headersTimeout: opts.timeoutMs,
      bodyTimeout: opts.timeoutMs,
      keepAliveTimeout: 10_000,
      connections: 64, // per origin
    });
  }

  async send(req: DispatchRequest): Promise<DispatchResult> {
    const started = performance.now();
    try {
      const res = await request(req.url, {
        method: 'POST',
        body: req.body,
        headers: { 'content-type': 'application/json', 'user-agent': 'hookrelay/1.0', ...req.headers },
        dispatcher: this.agent,
        signal: AbortSignal.timeout(this.opts.timeoutMs),
        maxRedirections: 0,
      } as Parameters<typeof request>[1]);
      // Read a small snippet for debugging, then drop the rest of the body.
      const snippet = await readSnippet(res.body);
      const retryAfter = res.headers['retry-after'];
      const retryAfterMs = parseRetryAfter(Array.isArray(retryAfter) ? retryAfter[0] : retryAfter);
      return {
        result: { kind: 'response', status: res.statusCode, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
        durationMs: Math.round(performance.now() - started),
        snippet,
      };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
      const code = e.code ?? e.cause?.code;
      const message = code ? `${code}: ${e.cause?.message ?? e.message}` : e.message;
      return { result: { kind: 'error', message }, durationMs: Math.round(performance.now() - started) };
    }
  }

  close(): Promise<void> {
    return this.agent.close();
  }
}

async function readSnippet(body: AsyncIterable<Buffer> & { destroy?: () => void }): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= SNIPPET_BYTES) break;
    }
  } catch {
    // a body error after the status line does not change the outcome
  } finally {
    body.destroy?.();
  }
  return Buffer.concat(chunks).subarray(0, SNIPPET_BYTES).toString('utf8');
}
