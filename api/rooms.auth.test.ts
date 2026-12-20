import { describe, expect, it } from 'vitest';
import { parseAllowedEmails } from './_auth.js';
import { sanitizeRedisCommandForDurability } from './_store.js';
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

  it('clamps past EXPIREAT, KEEPTTL, and Lua ARGV[8] timestamps to sliding 24h TTL when durable persistence is active', () => {
    const nowSec = 1_800_000_000;
    const expectedMin = nowSec + 86_400;

    // 超过 24h 的房间发送新消息时，过去时间戳 EXPIREAT 必须被钳制到未来 24h，绝不能误删 room-msgs
    expect(sanitizeRedisCommandForDurability(['EXPIREAT', 'room-msgs:5VA-Q4Y-JW2', nowSec - 60], nowSec)).toEqual([
      'EXPIREAT',
      'room-msgs:5VA-Q4Y-JW2',
      expectedMin,
    ]);
    expect(sanitizeRedisCommandForDurability(['EXPIREAT', 'room-msg-count:5VA-Q4Y-JW2', String(nowSec - 60)], nowSec)).toEqual([
      'EXPIREAT',
      'room-msg-count:5VA-Q4Y-JW2',
      String(expectedMin),
    ]);

    // 活跃房间的 SET KEEPTTL 自动续期为 EX 86400
    expect(sanitizeRedisCommandForDurability(['SET', 'room:5VA-Q4Y-JW2', '{}', 'KEEPTTL'], nowSec)).toEqual([
      'SET',
      'room:5VA-Q4Y-JW2',
      '{}',
      'EX',
      86_400,
    ]);

    // task-notification Lua 脚本中的 ARGV[8]（索引 3 + 4 + 7 = 14）同步钳制
    const luaCmd = [
      'EVAL',
      '-- task-notification\nredis.call("EXPIREAT", KEYS[2], tonumber(ARGV[8]))',
      4,
      'room:5VA-Q4Y-JW2',
      'room-msgs:5VA-Q4Y-JW2',
      'room-msg-count:5VA-Q4Y-JW2',
      'task-board:5VA-Q4Y-JW2',
      'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', String(nowSec - 120),
    ];
    const clampedLua = sanitizeRedisCommandForDurability(luaCmd, nowSec);
    expect(clampedLua[14]).toBe(String(expectedMin));
  });
});
