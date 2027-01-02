import { randomBytes } from 'node:crypto';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, drain, Receiver, setup, type Harness } from './helpers.js';
import { registerTracing } from '../../src/tracing.js';

// Each test file runs in its own worker, so this global provider stays here.
const exporter = new InMemorySpanExporter();
const provider = registerTracing(new SimpleSpanProcessor({ exporter }), 'hookrelay-test');

let h: Harness;
let rx: Receiver;
let token: string;

beforeAll(async () => {
  h = await setup();
  rx = await new Receiver().start();
  ({ token } = await h.createTenant());
  await h.app.inject({ method: 'POST', url: '/v1/endpoints', headers: auth(token), payload: { url: `${rx.url}/h` } });
});
afterAll(async () => {
  await rx.stop();
  await h.close();
  await provider.shutdown();
});
beforeEach(() => {
  exporter.reset();
  rx.requests.length = 0;
  rx.sequence();
});

const send = (headers: Record<string, string> = {}, type = 'order.created') =>
  h.app.inject({ method: 'POST', url: '/v1/events', headers: { ...auth(token), ...headers }, payload: { type, payload: {} } });
const spans = (name: string): ReadableSpan[] => exporter.getFinishedSpans().filter((s) => s.name === name);
const traceId = (s: ReadableSpan) => s.spanContext().traceId;

describe('tracing', () => {
  it('puts ingest and delivery in one trace, with the delivery as a child', async () => {
    const res = await send();
    await drain(h.worker);

    const [ingest] = spans('hookrelay.ingest');
    const [deliver] = spans('hookrelay.deliver');
    expect(ingest!.kind).toBe(SpanKind.SERVER);
    expect(ingest!.attributes).toMatchObject({
      'hookrelay.event_type': 'order.created',
      'hookrelay.event_id': res.json().id,
      'hookrelay.deliveries': 1,
      'hookrelay.idempotent_replay': false,
    });
    expect(deliver!.kind).toBe(SpanKind.CLIENT);
    expect(traceId(deliver!)).toBe(traceId(ingest!));
    expect(deliver!.parentSpanContext?.spanId).toBe(ingest!.spanContext().spanId);
    expect(deliver!.attributes).toMatchObject({
      'hookrelay.attempt': 1,
      'hookrelay.outcome': 'succeed',
      'http.response.status_code': 204,
    });
  });

  it('stores the ingest span context on the event', async () => {
    const res = await send();
    const row = await h.pool.query('SELECT trace_context FROM events WHERE id = $1', [res.json().id]);
    const [ingest] = spans('hookrelay.ingest');
    expect(row.rows[0].trace_context).toBe(`00-${traceId(ingest!)}-${ingest!.spanContext().spanId}-01`);
    await drain(h.worker);
  });

  it('continues a producer’s trace from its traceparent header', async () => {
    const producerTrace = randomBytes(16).toString('hex');
    await send({ traceparent: `00-${producerTrace}-${randomBytes(8).toString('hex')}-01` });
    await drain(h.worker);
    expect(traceId(spans('hookrelay.ingest')[0]!)).toBe(producerTrace);
    expect(traceId(spans('hookrelay.deliver')[0]!)).toBe(producerTrace);
  });

  it('records one delivery span per attempt in the same trace', async () => {
    rx.sequence(503, 500);
    await send();
    await drain(h.worker);
    const delivers = spans('hookrelay.deliver');
    expect(delivers.map((s) => s.attributes['hookrelay.outcome'])).toEqual(['retry', 'retry', 'succeed']);
    expect(delivers.map((s) => s.attributes['http.response.status_code'])).toEqual([503, 500, 204]);
    expect(new Set(delivers.map(traceId)).size).toBe(1);
  });

  it('traces claims as separate root spans', async () => {
    await send();
    await drain(h.worker);
    const claims = spans('hookrelay.claim');
    expect(claims.length).toBeGreaterThan(0);
    expect(claims[0]!.parentSpanContext).toBeUndefined();
    expect(claims[0]!.attributes['hookrelay.claim.claimed']).toBe(1);
  });

  it('marks a refused ingest as an error', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: auth(token),
      payload: { type: 'bad type', payload: {} },
    });
    expect(res.statusCode).toBe(400);
    const [ingest] = spans('hookrelay.ingest');
    expect(ingest!.status.code).toBe(SpanStatusCode.ERROR);
    expect(ingest!.events.some((e) => e.name === 'exception')).toBe(true);
  });

  it('sends traceparent to receivers only when turned on', async () => {
    await send();
    await drain(h.worker);
    expect(rx.requests[0]!.headers.traceparent).toBeUndefined();

    rx.requests.length = 0;
    exporter.reset();
    await send();
    await drain(h.newWorker({ OUTBOUND_TRACEPARENT: true }));
    const [deliver] = spans('hookrelay.deliver');
    expect(rx.requests[0]!.headers.traceparent).toBe(
      `00-${traceId(deliver!)}-${deliver!.spanContext().spanId}-01`,
    );
  });
});
