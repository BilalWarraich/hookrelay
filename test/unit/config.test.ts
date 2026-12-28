import { describe, expect, it } from 'vitest';
import { loadConfig, DEV_ADMIN_TOKEN } from '../../src/config.js';

describe('config', () => {
  it('accepts the dev admin token outside production', () => {
    expect(loadConfig({}).ADMIN_TOKEN).toBe(DEV_ADMIN_TOKEN);
  });

  it('refuses to start in production without a real admin token', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/ADMIN_TOKEN/);
    expect(() => loadConfig({ NODE_ENV: 'production', ADMIN_TOKEN: DEV_ADMIN_TOKEN })).toThrow(/ADMIN_TOKEN/);
    expect(loadConfig({ NODE_ENV: 'production', ADMIN_TOKEN: 'a-long-unique-production-token' }).NODE_ENV).toBe(
      'production',
    );
  });

  it('refuses a lease shorter than twice the request timeout', () => {
    expect(() => loadConfig({ LEASE_MS: '15000', REQUEST_TIMEOUT_MS: '10000' })).toThrow(/LEASE_MS/);
  });
});
