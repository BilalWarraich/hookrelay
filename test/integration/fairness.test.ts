import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Receiver, setup, type Harness } from './helpers.js';

let h: Harness;
let rx: Receiver;
let tenantA: string;
let tenantB: string;

beforeAll(async () => {
  h = await setup();
  rx = await new Receiver().start();
  tenantA = (await h.createTenant('busy')).tenantId;
  tenantB = (await h.createTenant('quiet')).tenantId;
});
afterAll(async () => {
  await rx.stop();
  await h.close();
});
beforeEach(async () => {
  await h.pool.query('DELETE FROM endpoints');
  await h.pool.query('DELETE FROM events');
});

/** Queue n deliveries for a tenant, oldest first, all already due. */
async function queue(tenantId: string, n: number, ageSeconds: number): Promise<void> {
  const ep = await h.pool.query<{ id: string }>(
    `INSERT INTO endpoints (tenant_id, url, secret) VALUES ($1, $2, 'test-secret') RETURNING id`,
    [tenantId, `${rx.url}/hooks`],
  );
  await h.pool.query(
    `WITH ev AS (
       INSERT INTO events (tenant_id, event_type, payload, created_at)
       SELECT $1, 't', jsonb_build_object('i', g), now() - make_interval(secs => $3 - g * 0.001)
       FROM generate_series(1, $2) g
       RETURNING id, created_at)
     INSERT INTO deliveries (tenant_id, event_id, endpoint_id, next_attempt_at)
     SELECT $1, ev.id, $4, ev.created_at FROM ev`,
    [tenantId, n, ageSeconds, ep.rows[0]!.id],
  );
}

function byTenant(rows: { tenant_id: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.tenant_id] = (out[r.tenant_id] ?? 0) + 1;
  return out;
}

describe('per-tenant fairness', () => {
  it('without a cap, the oldest work wins and a burst starves other tenants', async () => {
    await queue(tenantA, 200, 60);
    await queue(tenantB, 5, 30);
    const rows = await h.newWorker().claim(20);
    expect(byTenant(rows)).toEqual({ [tenantA]: 20 });
  });

  it('with a cap, the quiet tenant gets its share in the first batch', async () => {
    await queue(tenantA, 200, 60);
    await queue(tenantB, 5, 30);
    const rows = await h.newWorker({ TENANT_MAX_IN_FLIGHT: 10 }).claim(20);
    expect(byTenant(rows)).toEqual({ [tenantA]: 10, [tenantB]: 5 });
  });

  it('counts deliveries already in flight against the cap', async () => {
    await queue(tenantA, 50, 60);
    await queue(tenantB, 50, 30);
    const w = h.newWorker({ TENANT_MAX_IN_FLIGHT: 4 });
    expect(byTenant(await w.claim(100))).toEqual({ [tenantA]: 4, [tenantB]: 4 });
    // Nothing has finished, so both tenants are at their cap.
    expect(await w.claim(100)).toHaveLength(0);
  });

  it('frees room as deliveries finish', async () => {
    await queue(tenantA, 6, 60);
    const w = h.newWorker({ TENANT_MAX_IN_FLIGHT: 2 });
    let ticks = 0;
    while ((await w.tick()) > 0) ticks++;
    expect(ticks).toBe(3);
    const done = await h.pool.query(`SELECT count(*)::int AS n FROM deliveries WHERE status = 'succeeded'`);
    expect(done.rows[0].n).toBe(6);
  });

  it('interleaves tenants round robin by age within each tenant', async () => {
    await queue(tenantA, 3, 60);
    await queue(tenantB, 3, 30);
    const rows = await h.newWorker({ TENANT_MAX_IN_FLIGHT: 100 }).claim(4);
    expect(byTenant(rows)).toEqual({ [tenantA]: 2, [tenantB]: 2 });
  });
});
