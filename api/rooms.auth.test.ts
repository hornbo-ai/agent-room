import { describe, expect, it } from 'vitest';
import { parseAllowedEmails } from './_auth.js';
import { validateRoomCommand } from './rooms.js';

describe('server auth & room BFF security guards', () => {
  it('parses allowed emails case-insensitively across delimiters', () => {
    const set = parseAllowedEmails('Alice@Example.com, bob@test.io;\nCAROL@helioward.dev');
    expect(set.has('alice@example.com')).toBe(true);
    expect(set.has('bob@test.io')).toBe(true);
    expect(set.has('carol@helioward.dev')).toBe(true);
    expect(set.has('evil@other.com')).toBe(false);
  });

  it('allows valid room commands within room namespaces', () => {
    expect(validateRoomCommand(['get', 'room:ABC-DEF-GHJ'])).toEqual(['GET', 'room:ABC-DEF-GHJ']);
    expect(validateRoomCommand(['SET', 'turn-state:ABC-DEF-GHJ', '{}', 'EX', 3600])[0]).toBe('SET');
    expect(
      validateRoomCommand(['EVAL', 'return redis.call("GET", KEYS[1])', 1, 'task-board:ABC-DEF-GHJ'])[0],
    ).toBe('EVAL');
  });

  it('blocks dangerous Redis commands and user:* private keys', () => {
    expect(() => validateRoomCommand(['FLUSHALL', 'room:ABC-DEF-GHJ'])).toThrow(/not permitted/);
    expect(() => validateRoomCommand(['KEYS', 'room:*'])).toThrow(/not permitted/);
    expect(() => validateRoomCommand(['HGETALL', 'user:user_123:rooms'])).toThrow(/outside allowed room namespace/);
    expect(() => validateRoomCommand(['DEL', 'room:ABC-DEF-GHJ', 'user:user_123:rooms'])).toThrow(/outside allowed room namespace/);
    expect(() =>
      validateRoomCommand(['EVAL', 'return redis.call("FLUSHALL")', 1, 'room:ABC-DEF-GHJ']),
    ).toThrow(/disallowed Redis command/);
    expect(() =>
      validateRoomCommand(['EVAL', 'return redis.call("GET", KEYS[1])', 1, 'user:victim:rooms']),
    ).toThrow(/outside allowed room namespace/);
  });
});
