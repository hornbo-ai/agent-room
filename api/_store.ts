import { createClient, type UpstashClient } from '@agent-room/upstash-client';

/**
 * Phase 3 持久化模式开关（默认 redis，后续可平滑切换 postgres）
 */
export type PersistenceMode = 'redis' | 'postgres';

let cachedClient: UpstashClient | null = null;
let cachedEnvKey = '';

/**
 * 读取当前持久化模式，为 Phase 3 接入 PostgresRoomPersistence 预留接缝
 */
export function getPersistenceMode(): PersistenceMode {
  return process.env.AGENT_ROOM_PERSISTENCE === 'postgres' ? 'postgres' : 'redis';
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
