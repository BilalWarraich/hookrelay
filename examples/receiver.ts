/**
 * A demo webhook receiver for docker compose. It verifies signatures and, to
 * make the retry and circuit-breaker behaviour visible, fails a configurable
 * share of requests: FAIL_RATE=0.3 answers 30% of requests with a 503.
 */
import { createServer } from 'node:http';
import { verify } from '../src/lib/signing.js';

const secret = process.env.WEBHOOK_SECRET;
const failRate = Number(process.env.FAIL_RATE ?? '0.2');
const port = Number(process.env.PORT ?? '4000');
const seen = new Set<string>();

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (secret) {
      try {
        verify(secret, req.headers, body);
      } catch (err) {
        res.statusCode = 401;
        return res.end((err as Error).message);
      }
    }
    if (Math.random() < failRate) {
      res.statusCode = 503;
      return res.end('simulated outage');
    }
    // Receivers must dedupe on webhook-id: delivery is at-least-once.
    const id = String(req.headers['webhook-id']);
    const dup = seen.has(id);
    seen.add(id);
    console.log(`${dup ? 'DUPLICATE ' : ''}${id} attempt=${req.headers['hookrelay-attempt']} ${body.slice(0, 120)}`);
    res.statusCode = 204;
    res.end();
  });
}).listen(port, () => console.log(`receiver listening on :${port}`));
