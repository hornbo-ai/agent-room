import { createClient, type UpstashClient } from '@agent-room/upstash-client';
import { getDurableRoomSnapshot, isPostgresConfigured } from './_db.js';

/**
 * 持久化运行模式：配置 DATABASE_URL / POSTGRES_URL 后自动启用 postgres 永久冷热分层模式
 */
export type PersistenceMode = 'redis' | 'postgres';

const HYDRATED_REDIS_TTL_SECONDS = 24 * 60 * 60;

let cachedClient: UpstashClient | null = null;
let cachedEnvKey = '';

/**
 * 读取当前实际生效的持久化模式
 */
export function getPersistenceMode(): PersistenceMode {
  return isPostgresConfigured() ? 'postgres' : 'redis';
}

/**
 * 获取服务端专用的 Upstash Redis 客户端（凭据仅存在于服务端环境变量，绝不下发至浏览器）
 */
export function getServerUpstashClient(): UpstashClient {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) {
    throw new Error('Server Upstash credentials (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN) are not configured.');
  }
  const envKey = `${url}|${token}`;
  if (!cachedClient || cachedEnvKey !== envKey) {
    cachedClient = createClient({ url, token });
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
  }
  if (snapshot.board) {
    cmds.push(['SET', `task-board:${code}`, JSON.stringify(snapshot.board), 'EX', HYDRATED_REDIS_TTL_SECONDS]);
  }
  if (reportRaw) {
    cmds.push(['SET', `room-report:${code}`, reportRaw, 'EX', HYDRATED_REDIS_TTL_SECONDS]);
  }

  await store.pipeline(cmds);
  return { roomRaw, reportRaw };
}
