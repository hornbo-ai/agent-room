import { createHash, randomBytes } from 'node:crypto';
import type { AuthUser } from './_auth.js';
import {
  findDurableMcpTokenByHash,
  insertDurableMcpToken,
  isPostgresConfigured,
  listDurableMcpTokens,
  revokeDurableMcpToken,
  touchDurableMcpToken,
  type DurableMcpTokenRecord,
} from './_db.js';
import { getServerUpstashClient } from './_store.js';

export interface PublicMcpToken {
  id: string;
  label: string;
  tokenPrefix: string;
  scope: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface VerifiedMcpPrincipal {
  tokenId: string;
  userId: string;
  userEmail: string;
  userName: string;
  label: string;
  scope: string;
}

// NOTE: 服务端私有 Redis 键前缀（api/rooms.ts 白名单明确拦截，客户端无法越权读取）
function userTokensRedisKey(userId: string): string {
  return `user-mcp-tokens:${userId}`;
}
function hashLookupRedisKey(tokenHash: string): string {
  return `mcp-token-hash:${tokenHash}`;
}

export function hashMcpToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateRawMcpToken(): { rawToken: string; tokenPrefix: string; tokenHash: string } {
  const secret = randomBytes(24).toString('hex');
  const rawToken = `hw_mcp_${secret}`;
  return {
    rawToken,
    tokenPrefix: rawToken.slice(0, 15) + '…',
    tokenHash: hashMcpToken(rawToken),
  };
}

function toPublic(rec: DurableMcpTokenRecord): PublicMcpToken {
  return {
    id: rec.id,
    label: rec.label,
    tokenPrefix: rec.tokenPrefix,
    scope: rec.scope,
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt ?? null,
    revokedAt: rec.revokedAt ?? null,
  };
}

function parseRedisHash(raw: unknown): Array<[string, string]> {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    const out: Array<[string, string]> = [];
    for (let i = 0; i + 1 < raw.length; i += 2) out.push([String(raw[i]), String(raw[i + 1])]);
    return out;
  }
  if (typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
  }
  return [];
}

/**
 * 为已认证用户签发新的个人 MCP Token（库中只存 SHA-256 哈希，明文仅此一次返回）
 */
export async function createPersonalMcpToken(
  user: AuthUser,
  label: string,
): Promise<{ rawToken: string; token: PublicMcpToken }> {
  const cleanLabel = label.trim().slice(0, 64) || 'Personal MCP Token';
  const { rawToken, tokenPrefix, tokenHash } = generateRawMcpToken();
  const id = `tok_${randomBytes(8).toString('hex')}`;
  const now = Date.now();

  const rec: DurableMcpTokenRecord = {
    id,
    userId: user.userId,
    userEmail: user.email,
    userName: user.displayName,
    label: cleanLabel,
    tokenPrefix,
    tokenHash,
    scope: 'full',
    createdAt: now,
    lastUsedAt: null,
    revokedAt: null,
  };

  if (isPostgresConfigured()) {
    await insertDurableMcpToken(rec);
  }

  // 同步写入 Redis 热查表（即使尚未配置 Neon Postgres 也能立刻可用，且校验零冷启动延迟）
  const store = getServerUpstashClient();
  const serialized = JSON.stringify(rec);
  await store.pipeline([
    ['HSET', userTokensRedisKey(user.userId), id, serialized],
    ['SET', hashLookupRedisKey(tokenHash), serialized],
  ]);

  return { rawToken, token: toPublic(rec) };
}

/**
 * 查询当前用户已签发的个人 MCP Token 列表
 */
export async function listPersonalMcpTokens(userId: string): Promise<PublicMcpToken[]> {
  const byId = new Map<string, DurableMcpTokenRecord>();

  if (isPostgresConfigured()) {
    try {
      const pgRows = await listDurableMcpTokens(userId);
      for (const r of pgRows) byId.set(r.id, r);
    } catch {
      // 降级读取 Redis
    }
  }

  const store = getServerUpstashClient();
  const rawHash = await store.command<unknown>(['HGETALL', userTokensRedisKey(userId)]);
  for (const [, val] of parseRedisHash(rawHash)) {
    try {
      const parsed = JSON.parse(val) as DurableMcpTokenRecord;
      if (parsed?.id && !byId.has(parsed.id)) {
        byId.set(parsed.id, parsed);
      }
    } catch { /* ignore malformed row */ }
  }

  return Array.from(byId.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toPublic);
}

/**
 * 立即吊销个人 MCP Token（同时清理 Redis 热查表与 Postgres 记录）
 */
export async function revokePersonalMcpToken(userId: string, tokenId: string): Promise<boolean> {
  const store = getServerUpstashClient();
  const existingRaw = await store.command<string | null>(['HGET', userTokensRedisKey(userId), tokenId]);
  let revoked = false;
  const now = Date.now();

  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as DurableMcpTokenRecord;
      if (!parsed.revokedAt) {
        parsed.revokedAt = now;
        await store.pipeline([
          ['HSET', userTokensRedisKey(userId), tokenId, JSON.stringify(parsed)],
          ['DEL', hashLookupRedisKey(parsed.tokenHash)],
        ]);
        revoked = true;
      }
    } catch { /* ignore */ }
  }

  if (isPostgresConfigured()) {
    const pgRevoked = await revokeDurableMcpToken(userId, tokenId).catch(() => false);
    if (pgRevoked) revoked = true;
  }

  return revoked;
}

/**
 * 校验 /mcp 请求携带的 Bearer 个人凭据，返回实名主体并异步刷新最后使用时间
 */
export async function verifyPersonalMcpToken(rawToken: string): Promise<VerifiedMcpPrincipal | null> {
  if (!rawToken || !rawToken.startsWith('hw_mcp_')) return null;
  const tokenHash = hashMcpToken(rawToken);
  const store = getServerUpstashClient();

  // 1. 优先命中 Redis 热表
  const redisRaw = await store.command<string | null>(['GET', hashLookupRedisKey(tokenHash)]);
  let record: DurableMcpTokenRecord | null = null;
  if (redisRaw) {
    try {
      const parsed = JSON.parse(redisRaw) as DurableMcpTokenRecord;
      if (!parsed.revokedAt) record = parsed;
    } catch { /* ignore */ }
  }

  // 2. Redis 未命中时回源 Neon Postgres（覆盖重启/缓存淘汰场景）
  if (!record && isPostgresConfigured()) {
    record = await findDurableMcpTokenByHash(tokenHash).catch(() => null);
    if (record && !record.revokedAt) {
      void store.command(['SET', hashLookupRedisKey(tokenHash), JSON.stringify(record)]).catch(() => {});
    }
  }

  if (!record || record.revokedAt) return null;

  // 异步刷新 lastUsedAt
  const now = Date.now();
  const updated = { ...record, lastUsedAt: now };
  void store.command(['HSET', userTokensRedisKey(record.userId), record.id, JSON.stringify(updated)]).catch(() => {});
  if (isPostgresConfigured()) {
    void touchDurableMcpToken(record.id).catch(() => {});
  }

  return {
    tokenId: record.id,
    userId: record.userId,
    userEmail: record.userEmail,
    userName: record.userName,
    label: record.label,
    scope: record.scope,
  };
}
