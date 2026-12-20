import { createClient, type UpstashClient } from '@agent-room/upstash-client';
import {
  deleteDurableRoomDoc,
  getDurableRoomSnapshot,
  isPostgresConfigured,
  listDurableRoomDocs,
  upsertDurableRoomDoc,
} from './_db.js';

/**
 * 持久化运行模式：配置 DATABASE_URL / POSTGRES_URL 后自动启用 postgres 永久冷热分层模式
 */
export type PersistenceMode = 'redis' | 'postgres';

const HYDRATED_REDIS_TTL_SECONDS = 24 * 60 * 60;
const EMPTY_HYDRATION_CACHE_MS = 15_000;

let cachedClient: UpstashClient | null = null;
let cachedEnvKey = '';

// NOTE: 缓存刚查过且在 Postgres 中确实为空消息/空文档列表的房间，避免新建空房间 3 秒轮询高频打穿 Neon
const emptyMessagesCheckedAt = new Map<string, number>();
const emptyDocsCheckedAt = new Map<string, number>();

export function clearEmptyMessageCache(code: string): void {
  emptyMessagesCheckedAt.delete(code);
}

export function clearEmptyDocCache(code: string): void {
  emptyDocsCheckedAt.delete(code);
}

/**
 * 读取当前实际生效的持久化模式
 */
export function getPersistenceMode(): PersistenceMode {
  return isPostgresConfigured() ? 'postgres' : 'redis';
}

/**
 * NOTE: 防止原版上游的“硬 24h 死亡时间”（EXPIREAT = room.createdAt + 86400）在常驻房间超过 24 小时后
 * 传入过去时间戳导致 Redis 立刻删除 room-msgs / room-msg-count / room-doc 等键。
 * 启用 Postgres 永久持久化时，自动将过期时间戳钳制为滑动 24h 热窗口，并将 KEEPTTL 转为滚动 24h。
 */
export function sanitizeRedisCommandForDurability(
  cmd: readonly (string | number)[],
  nowSec = Math.floor(Date.now() / 1000),
): readonly (string | number)[] {
  if (cmd.length < 2) return cmd;
  const verb = String(cmd[0]).toUpperCase();
  const minExpireAt = nowSec + HYDRATED_REDIS_TTL_SECONDS;

  if (verb === 'EXPIREAT' && cmd.length >= 3) {
    const rawTs = Number(cmd[2]);
    if (Number.isFinite(rawTs) && rawTs < minExpireAt) {
      const next = [...cmd];
      next[2] = typeof cmd[2] === 'string' ? String(minExpireAt) : minExpireAt;
      return next;
    }
    return cmd;
  }

  if (verb === 'SET' && cmd.length >= 4 && String(cmd[cmd.length - 1]).toUpperCase() === 'KEEPTTL') {
    const key = String(cmd[1]);
    if (key.startsWith('room:') || key.startsWith('task-board:') || key.startsWith('room-report:')) {
      return [...cmd.slice(0, -1), 'EX', HYDRATED_REDIS_TTL_SECONDS];
    }
    return cmd;
  }

  if (verb === 'EVAL' && typeof cmd[1] === 'string') {
    const script = cmd[1];
    const numKeys = Number(cmd[2]);
    if (
      Number.isInteger(numKeys)
      && numKeys >= 1
      && (script.includes('-- task-notification') || script.includes('-- room-doc-cas'))
    ) {
      // task-notification 与 room-doc-cas 的 ARGV[8] 均为 expireAt（秒级时间戳）
      const argv8Index = 3 + numKeys + 7;
      if (argv8Index < cmd.length) {
        const rawTs = Number(cmd[argv8Index]);
        if (Number.isFinite(rawTs) && rawTs < minExpireAt) {
          const next = [...cmd];
          next[argv8Index] = String(minExpireAt);
          return next;
        }
      }
    }
  }

  return cmd;
}

function wrapWithDurableTtlGuard(rawClient: UpstashClient): UpstashClient {
  return {
    async command<T>(cmd: readonly (string | number)[]): Promise<T> {
      const safeCmd = isPostgresConfigured() ? sanitizeRedisCommandForDurability(cmd) : cmd;
      return rawClient.command<T>(safeCmd);
    },
    async pipeline<T>(cmds: readonly (readonly (string | number)[])[]): Promise<T[]> {
      if (!isPostgresConfigured()) {
        return rawClient.pipeline<T>(cmds);
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const safeCmds = cmds.map(c => sanitizeRedisCommandForDurability(c, nowSec));
      return rawClient.pipeline<T>(safeCmds);
    },
  };
}

/**
 * 获取服务端专用的 Upstash Redis 客户端（凭据仅存在于服务端环境变量，绝不下发至浏览器；
 * 开启 Postgres 持久化时自动附加滑动 TTL 保护，彻底杜绝 24h 后 EXPIREAT 误删消息）。
 */
export function getServerUpstashClient(): UpstashClient {
  const url = (process.env.UPSTASH_REDIS_REST_URL ?? process.env.VITE_UPSTASH_REDIS_REST_URL)?.trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.VITE_UPSTASH_REDIS_REST_TOKEN)?.trim();
  if (!url || !token) {
    throw new Error('Server Upstash credentials (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN) are not configured.');
  }
  const envKey = `${url}|${token}`;
  if (!cachedClient || cachedEnvKey !== envKey) {
    cachedClient = wrapWithDurableTtlGuard(createClient({ url, token }));
    cachedEnvKey = envKey;
  }
  return cachedClient;
}

/**
 * 当 Redis 热数据因 24 小时 TTL 过期未命中时，自动从 Neon Postgres 永久快照回源并回填至 Redis
 */
export async function hydrateRoomFromPostgres(
  store: UpstashClient,
  code: string,
): Promise<{ roomRaw: string; reportRaw: string | null } | null> {
  if (!isPostgresConfigured()) return null;
  const snapshot = await getDurableRoomSnapshot(code);
  if (!snapshot) return null;

  const roomRaw = JSON.stringify(snapshot.room);
  const reportRaw = snapshot.report ? JSON.stringify(snapshot.report) : null;

  const cmds: (string | number)[][] = [
    ['SET', `room:${code}`, roomRaw, 'EX', HYDRATED_REDIS_TTL_SECONDS],
    ['SET', `room-msg-count:${code}`, String(snapshot.messages.length), 'EX', HYDRATED_REDIS_TTL_SECONDS],
  ];
  if (snapshot.messages.length > 0) {
    cmds.push(['DEL', `room-msgs:${code}`]);
    cmds.push(['RPUSH', `room-msgs:${code}`, ...snapshot.messages.map(m => JSON.stringify(m))]);
    cmds.push(['EXPIRE', `room-msgs:${code}`, HYDRATED_REDIS_TTL_SECONDS]);
    clearEmptyMessageCache(code);
  }
  if (snapshot.board) {
    cmds.push(['SET', `task-board:${code}`, JSON.stringify(snapshot.board), 'EX', HYDRATED_REDIS_TTL_SECONDS]);
  }
  if (reportRaw) {
    cmds.push(['SET', `room-report:${code}`, reportRaw, 'EX', HYDRATED_REDIS_TTL_SECONDS]);
  }

  await store.pipeline(cmds);
  // 顺带回填该房间的全部协作文档（room_doc）及其修订历史
  await hydrateDocsIfMissing(store, code).catch(() => 0);
  return { roomRaw, reportRaw };
}

function buildDocSummaryFromStored(doc: Record<string, unknown>): Record<string, unknown> {
  return {
    slug: doc.slug,
    title: doc.title,
    status: doc.status,
    rev: doc.rev,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedBy: doc.updatedBy,
    updatedClient: doc.updatedClient,
    updatedAt: doc.updatedAt,
    lineCount: doc.lineCount,
    byteLength: doc.byteLength,
    ...(doc.summary ? { summary: doc.summary } : {}),
    ...(doc.frozenBy ? { frozenBy: doc.frozenBy } : {}),
    ...(doc.frozenAt ? { frozenAt: doc.frozenAt } : {}),
  };
}

/**
 * 将 Redis 中单篇协作文档（room_doc）及修订历史同步写入 Neon Postgres；若已删除则同步删除
 */
export async function syncRoomDocToPostgres(
  store: UpstashClient,
  code: string,
  slug: string,
): Promise<void> {
  if (!isPostgresConfigured() || !code || !slug) return;
  clearEmptyDocCache(code);
  const [docRaw, revRaws] = await store.pipeline<unknown>([
    ['GET', `room-doc:${code}:${slug}`],
    ['LRANGE', `room-doc-revs:${code}:${slug}`, 0, -1],
  ]);
  if (typeof docRaw !== 'string' || !docRaw) {
    await deleteDurableRoomDoc(code, slug);
    return;
  }
  const doc = JSON.parse(docRaw) as Record<string, unknown>;
  const revs = Array.isArray(revRaws)
    ? revRaws
      .filter((r): r is string => typeof r === 'string')
      .map(r => {
        try { return JSON.parse(r); } catch { return null; }
      })
      .filter(Boolean)
    : [];
  const rawStatus = doc.status;
  const status: 'active' | 'frozen' | 'archived' =
    rawStatus === 'frozen' || rawStatus === 'archived' ? rawStatus : 'active';
  await upsertDurableRoomDoc({
    roomCode: code,
    slug,
    status,
    doc,
    revs,
    updatedAt: typeof doc.updatedAt === 'number' ? doc.updatedAt : Date.now(),
  });
}

/**
 * 将房间在 Redis 中的全部协作文档批量同步至 Neon Postgres
 */
export async function syncAllRoomDocsToPostgres(store: UpstashClient, code: string): Promise<void> {
  if (!isPostgresConfigured() || !code) return;
  const slugs = await store.command<string[] | null>(['SMEMBERS', `room-docs-index:${code}`]);
  if (!Array.isArray(slugs) || slugs.length === 0) return;
  for (const slug of slugs) {
    if (typeof slug === 'string' && slug) {
      await syncRoomDocToPostgres(store, code, slug);
    }
  }
}

/**
 * 当 Redis 中房间协作文档索引缺失/为空时，从 Neon Postgres `hw_room_docs` 自动恢复全部文档与修订历史
 */
export async function hydrateDocsIfMissing(store: UpstashClient, code: string): Promise<number> {
  if (!isPostgresConfigured()) return 0;
  const lastChecked = emptyDocsCheckedAt.get(code);
  if (lastChecked && Date.now() - lastChecked < EMPTY_HYDRATION_CACHE_MS) {
    return 0;
  }

  const docs = await listDurableRoomDocs(code);
  if (docs.length === 0) {
    emptyDocsCheckedAt.set(code, Date.now());
    return 0;
  }

  clearEmptyDocCache(code);
  const cmds: (string | number)[][] = [];
  const allSlugs: string[] = [];
  const activeSlugs: string[] = [];
  const metaArgs: string[] = [];

  for (const item of docs) {
    allSlugs.push(item.slug);
    if (item.status !== 'archived') {
      activeSlugs.push(item.slug);
    }
    metaArgs.push(item.slug, JSON.stringify(buildDocSummaryFromStored(item.doc)));
    cmds.push(['SET', `room-doc:${code}:${item.slug}`, JSON.stringify(item.doc), 'EX', HYDRATED_REDIS_TTL_SECONDS]);
    if (item.revs.length > 0) {
      cmds.push(['DEL', `room-doc-revs:${code}:${item.slug}`]);
      cmds.push(['RPUSH', `room-doc-revs:${code}:${item.slug}`, ...item.revs.map(r => JSON.stringify(r))]);
      cmds.push(['EXPIRE', `room-doc-revs:${code}:${item.slug}`, HYDRATED_REDIS_TTL_SECONDS]);
    }
  }

  cmds.push(['SADD', `room-docs-index:${code}`, ...allSlugs]);
  cmds.push(['EXPIRE', `room-docs-index:${code}`, HYDRATED_REDIS_TTL_SECONDS]);
  if (activeSlugs.length > 0) {
    cmds.push(['SADD', `room-docs-active:${code}`, ...activeSlugs]);
    cmds.push(['EXPIRE', `room-docs-active:${code}`, HYDRATED_REDIS_TTL_SECONDS]);
  }
  if (metaArgs.length > 0) {
    cmds.push(['HSET', `room-docs-meta:${code}`, ...metaArgs]);
    cmds.push(['EXPIRE', `room-docs-meta:${code}`, HYDRATED_REDIS_TTL_SECONDS]);
  }

  await store.pipeline(cmds);
  return docs.length;
}

/**
 * 当 Redis 中 room:* 仍在但 room-msgs:* 缺失或被清空时，单独从 Neon Postgres 自动补回历史消息列表
 */
export async function hydrateMessagesIfMissing(
  store: UpstashClient,
  code: string,
): Promise<number> {
  if (!isPostgresConfigured()) return 0;
  const lastChecked = emptyMessagesCheckedAt.get(code);
  if (lastChecked && Date.now() - lastChecked < EMPTY_HYDRATION_CACHE_MS) {
    return 0;
  }

  const snapshot = await getDurableRoomSnapshot(code);
  if (!snapshot || snapshot.messages.length === 0) {
    emptyMessagesCheckedAt.set(code, Date.now());
    return 0;
  }

  clearEmptyMessageCache(code);
  await store.pipeline([
    ['DEL', `room-msgs:${code}`],
    ['RPUSH', `room-msgs:${code}`, ...snapshot.messages.map(m => JSON.stringify(m))],
    ['EXPIRE', `room-msgs:${code}`, HYDRATED_REDIS_TTL_SECONDS],
    ['SET', `room-msg-count:${code}`, String(snapshot.messages.length), 'EX', HYDRATED_REDIS_TTL_SECONDS],
  ]);
  return snapshot.messages.length;
}
