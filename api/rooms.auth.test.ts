import { describe, expect, it } from 'vitest';
import { parseAllowedEmails } from './_auth.js';
import { generateRawMcpToken, hashMcpToken } from './_tokens.js';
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

  it('blocks dangerous Redis commands and private user / MCP token keys', () => {
    expect(() => validateRoomCommand(['FLUSHALL', 'room:ABC-DEF-GHJ'])).toThrow(/not permitted/);
    expect(() => validateRoomCommand(['KEYS', 'room:*'])).toThrow(/not permitted/);
    expect(() => validateRoomCommand(['HGETALL', 'user:user_123:rooms'])).toThrow(/outside allowed room namespace/);
    expect(() => validateRoomCommand(['HGETALL', 'user-mcp-tokens:user_123'])).toThrow(/outside allowed room namespace/);
    expect(() => validateRoomCommand(['GET', 'mcp-token-hash:deadbeef'])).toThrow(/outside allowed room namespace/);
    expect(() => validateRoomCommand(['DEL', 'room:ABC-DEF-GHJ', 'user:user_123:rooms'])).toThrow(/outside allowed room namespace/);
    expect(() =>
      validateRoomCommand(['EVAL', 'return redis.call("FLUSHALL")', 1, 'room:ABC-DEF-GHJ']),
    ).toThrow(/disallowed Redis command/);
    expect(() =>
      validateRoomCommand(['EVAL', 'return redis.call("GET", KEYS[1])', 1, 'user:victim:rooms']),
    ).toThrow(/outside allowed room namespace/);
  });

  it('generates prefixed personal MCP tokens and deterministic SHA-256 hashes', () => {
    const generated = generateRawMcpToken();
    expect(generated.rawToken).toMatch(/^hw_mcp_[0-9a-f]{48}$/);
    expect(generated.tokenPrefix).toBe(`${generated.rawToken.slice(0, 15)}…`);
    expect(generated.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashMcpToken(generated.rawToken)).toBe(generated.tokenHash);
    expect(hashMcpToken(`${generated.rawToken}x`)).not.toBe(generated.tokenHash);
  });
});
