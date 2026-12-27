import { describe, expect, it } from 'vitest';
import { newApiKey, parseToken, secretMatches } from '../../src/lib/apikeys.js';

describe('api keys', () => {
  it('round-trips and verifies only the right secret', () => {
    const key = newApiKey();
    const parsed = parseToken(key.token);
    expect(parsed?.id).toBe(key.id);
    expect(secretMatches(parsed!.secret, key.secretHash)).toBe(true);
    expect(secretMatches(parsed!.secret + 'x', key.secretHash)).toBe(false);
  });
  it('rejects malformed tokens', () => {
    expect(parseToken('nope')).toBeNull();
    expect(parseToken('hr_xyz_abc')).toBeNull();
  });
});
