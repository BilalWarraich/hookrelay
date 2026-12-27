import { pino } from 'pino';

export function createLogger(level: string) {
  return pino({ level, base: { service: 'hookrelay' }, redact: ['req.headers.authorization'] });
}
