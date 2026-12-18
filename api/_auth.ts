import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClerkClient, verifyToken } from '@clerk/backend';

/**
 * 鉴权通过后的统一用户身份模型（屏蔽 Clerk 细节，便于 Phase 3 对接 Helioward 主账号体系）
 */
export interface AuthUser {
  userId: string;
  email: string;
  displayName: string;
}

export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

interface CachedUserProfile {
  emails: string[];
  primaryEmail: string;
  displayName: string;
  expiresAt: number;
}

// NOTE: 缓存 60 秒用户基础资料，避免前端 3 秒轮询高频打爆 Clerk Users API 限流
const USER_PROFILE_TTL_MS = 60_000;
const userProfileCache = new Map<string, CachedUserProfile>();

/**
 * 解析服务端邮箱白名单（支持逗号、分号或换行分隔，统一转小写）
 */
export function parseAllowedEmails(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  const list = raw
    .split(/[\s,;]+/)
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  return new Set(list);
}

/**
 * 从请求头提取 Bearer JWT
 */
function extractBearerToken(req: VercelRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * 拉取并缓存 Clerk 用户已验证邮箱与显示名
 */
async function loadUserProfile(secretKey: string, userId: string): Promise<CachedUserProfile> {
  const now = Date.now();
  const cached = userProfileCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  const clerk = createClerkClient({ secretKey });
  const user = await clerk.users.getUser(userId);
  const verifiedEmails = user.emailAddresses
    .filter(e => e.verification?.status === 'verified')
    .map(e => e.emailAddress.trim().toLowerCase());
  const allEmails = verifiedEmails.length > 0
    ? verifiedEmails
    : user.emailAddresses.map(e => e.emailAddress.trim().toLowerCase());

  const primaryObj = user.emailAddresses.find(e => e.id === user.primaryEmailAddressId) ?? user.emailAddresses[0];
  const primaryEmail = primaryObj?.emailAddress.trim().toLowerCase() ?? '';
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  const displayName = fullName || user.username || (primaryEmail ? primaryEmail.split('@')[0] : 'Member');

  const profile: CachedUserProfile = {
    emails: allEmails,
    primaryEmail,
    displayName,
    expiresAt: now + USER_PROFILE_TTL_MS,
  };
  userProfileCache.set(userId, profile);
  return profile;
}

/**
 * 服务端强制鉴权：验证 Clerk Session JWT 并执行服务端 ALLOWED_EMAILS 白名单校验
 */
export async function requireUser(req: VercelRequest): Promise<AuthUser> {
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new AuthError(500, 'auth_not_configured', 'Server authentication (CLERK_SECRET_KEY) is not configured.');
  }

  const token = extractBearerToken(req);
  if (!token) {
    throw new AuthError(401, 'missing_token', 'Authentication required.');
  }

  let userId = '';
  try {
    const authorizedParties = process.env.CLERK_AUTHORIZED_PARTIES
      ? process.env.CLERK_AUTHORIZED_PARTIES.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    const payload = await verifyToken(token, {
      secretKey,
      ...(authorizedParties && authorizedParties.length > 0 ? { authorizedParties } : {}),
    });
    userId = typeof payload.sub === 'string' ? payload.sub : '';
  } catch {
    throw new AuthError(401, 'invalid_token', 'Invalid or expired session token.');
  }

  if (!userId) {
    throw new AuthError(401, 'invalid_token', 'Session token missing subject.');
  }

  const profile = await loadUserProfile(secretKey, userId);
  const allowed = parseAllowedEmails(process.env.ALLOWED_EMAILS);
  if (allowed.size > 0) {
    const matched = profile.emails.some(email => allowed.has(email));
    if (!matched) {
      throw new AuthError(403, 'email_not_allowed', 'Your account is not on the allowlist for this Agent Room.');
    }
  }

  return {
    userId,
    email: profile.primaryEmail,
    displayName: profile.displayName,
  };
}

/**
 * 为私有 BFF 接口统一设置无缓存与同源响应头
 */
export function applyPrivateApiHeaders(res: VercelResponse, methods: string): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

/**
 * 统一异常转 HTTP JSON 响应，防止泄漏内部堆栈或密钥
 */
export function sendApiError(res: VercelResponse, err: unknown): void {
  if (err instanceof AuthError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: { code: 'internal_error', message } });
}
