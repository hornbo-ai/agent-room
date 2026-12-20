import { NetworkError, RateLimitError, UpstashError, type UpstashClient } from '@agent-room/upstash-client';

export interface CurrentUserProfile {
  userId: string;
  email: string;
  displayName: string;
}

export interface MyRoomSummary {
  code: string;
  topic: string;
  role: 'host' | 'member';
  status: 'live' | 'ended' | 'expired';
  createdBy: string;
  participantCount: number;
  agentCount: number;
  hasReport: boolean;
  durable?: boolean;
  addedAt: number;
  createdAt?: number;
  endedAt?: number;
  hostKey?: string;
}

export interface McpTokenSummary {
  id: string;
  label: string;
  tokenPrefix: string;
  scope: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

type TokenProvider = () => Promise<string | null>;

let tokenProvider: TokenProvider | null = null;
let currentUserProfile: CurrentUserProfile | null = null;

/**
 * 注入 Clerk Session Token 获取器（由 AuthGate 登录完成后注册）
 */
export function setAuthTokenProvider(provider: TokenProvider | null): void {
  tokenProvider = provider;
}

export function setCurrentUserProfile(profile: CurrentUserProfile | null): void {
  currentUserProfile = profile;
}

export function getCurrentUserProfile(): CurrentUserProfile | null {
  return currentUserProfile;
}

/**
 * 获取仅含 Authorization Bearer 的请求头（供 multipart FormData 上传等非 JSON 请求复用）
 */
export async function getAuthorizationHeader(): Promise<Record<string, string>> {
  const token = tokenProvider ? await tokenProvider() : null;
  if (!token) {
    throw new UpstashError('Session expired. Please sign in again.');
  }
  return {
    'Authorization': `Bearer ${token}`,
  };
}

async function getBearerHeader(): Promise<Record<string, string>> {
  const auth = await getAuthorizationHeader();
  return {
    ...auth,
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
  };
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

async function authedJsonFetch<T>(url: string, init: RequestInit): Promise<T> {
  const headers = await getBearerHeader();
  let resp: Response;
  try {
    resp = await fetch(url, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
      cache: 'no-store',
    });
  } catch (e) {
    throw new NetworkError(e);
  }

  const text = await resp.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (resp.status === 429) throw new RateLimitError();
  if (!resp.ok) {
    const errObj = parsed?.error as { code?: string; message?: string } | undefined;
    throw new ApiRequestError(
      resp.status,
      errObj?.code ?? `http_${resp.status}`,
      errObj?.message ?? `Request failed with HTTP ${resp.status}`,
    );
  }
  return parsed as T;
}

/**
 * 创建走后端 /api/rooms 鉴权代理的房间存储客户端（零前端数据库密钥）
 */
export function createAuthenticatedRoomClient(): UpstashClient {
  return {
    async command<T>(cmd: readonly (string | number)[]): Promise<T> {
      try {
        const data = await authedJsonFetch<{ result: T }>('/api/rooms', {
          method: 'POST',
          body: JSON.stringify({ op: 'command', cmd }),
        });
        return data.result;
      } catch (err) {
        if (err instanceof NetworkError || err instanceof RateLimitError || err instanceof UpstashError) {
          throw err;
        }
        throw new UpstashError(err instanceof Error ? err.message : String(err));
      }
    },
    async pipeline<T>(cmds: readonly (readonly (string | number)[])[]): Promise<T[]> {
      try {
        const data = await authedJsonFetch<{ results: T[] }>('/api/rooms', {
          method: 'POST',
          body: JSON.stringify({ op: 'pipeline', cmds }),
        });
        return data.results;
      } catch (err) {
        if (err instanceof NetworkError || err instanceof RateLimitError || err instanceof UpstashError) {
          throw err;
        }
        throw new UpstashError(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

/**
 * 拉取当前登录用户的 My Rooms 列表（同时承担服务端白名单准入校验与持久化状态返回）
 */
export async function fetchMyRooms(): Promise<{
  user: CurrentUserProfile;
  persistenceMode?: 'postgres' | 'redis';
  rooms: MyRoomSummary[];
}> {
  return authedJsonFetch<{
    user: CurrentUserProfile;
    persistenceMode?: 'postgres' | 'redis';
    rooms: MyRoomSummary[];
  }>('/api/my-rooms', {
    method: 'GET',
  });
}

/**
 * 将创建或加入的房间登记到当前用户的 My Rooms 列表（best-effort，不阻塞进房主流程）
 */
export async function trackMyRoom(input: {
  code: string;
  role: 'host' | 'member';
  hostKey?: string;
  topic?: string;
}): Promise<void> {
  await authedJsonFetch<{ ok: boolean }>('/api/my-rooms', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/**
 * 从当前用户的 My Rooms 列表移除一条房间记录
 */
export async function removeMyRoom(code: string): Promise<void> {
  await authedJsonFetch<{ ok: boolean }>(`/api/my-rooms?code=${encodeURIComponent(code)}`, {
    method: 'DELETE',
  });
}

/**
 * Phase 3B：查询当前用户的个人 MCP Token 列表与运行状态
 */
export async function fetchMcpTokens(): Promise<{
  user: CurrentUserProfile;
  mcpAuthMode: 'token' | 'room-code';
  persistenceMode: 'postgres' | 'redis';
  tokens: McpTokenSummary[];
}> {
  return authedJsonFetch('/api/tokens', { method: 'GET' });
}

/**
 * Phase 3B：签发新的个人 MCP Token（明文仅此次返回）
 */
export async function createMcpToken(label: string): Promise<{
  rawToken: string;
  token: McpTokenSummary;
  mcpAuthMode: 'token' | 'room-code';
  persistenceMode: 'postgres' | 'redis';
}> {
  return authedJsonFetch('/api/tokens', {
    method: 'POST',
    body: JSON.stringify({ label }),
  });
}

/**
 * Phase 3B：吊销个人 MCP Token
 */
export async function revokeMcpToken(id: string): Promise<void> {
  await authedJsonFetch(`/api/tokens?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
}
