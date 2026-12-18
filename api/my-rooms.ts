import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isValidCode, type Room, type RoomReport } from '@agent-room/shared';
import { applyPrivateApiHeaders, AuthError, requireUser, sendApiError } from './_auth.js';
import { getServerUpstashClient } from './_store.js';

const USER_ROOMS_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 天索引保留期
const STALE_EXPIRED_PRUNE_MS = 48 * 60 * 60 * 1000; // 房间与报告均不存在超过 48 小时后自动清理索引

interface StoredUserRoomEntry {
  code: string;
  role: 'host' | 'member';
  hostKey?: string;
  addedAt: number;
  lastTopic?: string;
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
  addedAt: number;
  createdAt?: number;
  endedAt?: number;
  hostKey?: string;
}

/**
 * 服务端私有用户房间索引键（api/rooms.ts 白名单明确拦截 user:* 前缀，只能通过本接口按登录态访问）
 */
function userRoomsKey(userId: string): string {
  return `user:${userId}:rooms`;
}

/**
 * 解析 Upstash HGETALL 返回值（可能是平铺数组 [k1, v1, ...] 或键值对象）
 */
function parseHashResult(raw: unknown): Array<[string, string]> {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      pairs.push([String(raw[i]), String(raw[i + 1])]);
    }
    return pairs;
  }
  if (typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
  }
  return [];
}

function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * 个人房间列表（My Rooms）管理接口：支持查询实时状态、登记归属/HostKey、移除历史项
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  applyPrivateApiHeaders(res, 'GET, POST, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const user = await requireUser(req);
    const store = getServerUpstashClient();
    const key = userRoomsKey(user.userId);

    if (req.method === 'GET') {
      const rawHash = await store.command<unknown>(['HGETALL', key]);
      const pairs = parseHashResult(rawHash);
      const entries: StoredUserRoomEntry[] = [];
      for (const [code, val] of pairs) {
        const parsed = safeJsonParse<StoredUserRoomEntry>(val);
        if (parsed && isValidCode(parsed.code || code)) {
          entries.push({ ...parsed, code: parsed.code || code });
        }
      }

      if (entries.length === 0) {
        res.status(200).json({ user, rooms: [] });
        return;
      }

      // 批量拉取每个房间的实时状态与导出报告，避免 N+1 往返
      const cmds: (string | number)[][] = [];
      for (const entry of entries) {
        cmds.push(['GET', `room:${entry.code}`]);
        cmds.push(['GET', `room-report:${entry.code}`]);
      }
      const hydrated = await store.pipeline<string | null>(cmds);

      const now = Date.now();
      const summaries: MyRoomSummary[] = [];
      const staleCodes: string[] = [];

      entries.forEach((entry, idx) => {
        const room = safeJsonParse<Room>(hydrated[idx * 2]);
        const report = safeJsonParse<RoomReport>(hydrated[idx * 2 + 1]);

        if (!room && !report) {
          if (now - entry.addedAt > STALE_EXPIRED_PRUNE_MS) {
            staleCodes.push(entry.code);
            return;
          }
          summaries.push({
            code: entry.code,
            topic: entry.lastTopic || 'Expired room',
            role: entry.role,
            status: 'expired',
            createdBy: user.displayName,
            participantCount: 0,
            agentCount: 0,
            hasReport: false,
            addedAt: entry.addedAt,
          });
          return;
        }

        const participants = room?.participants ?? report?.participants ?? [];
        const agentCount = participants.filter(p => p.client !== 'web').length;
        const status: MyRoomSummary['status'] = room
          ? (room.status === 'ended' ? 'ended' : 'live')
          : 'ended';

        summaries.push({
          code: entry.code,
          topic: room?.topic ?? report?.topic ?? entry.lastTopic ?? entry.code,
          role: entry.role,
          status,
          createdBy: room?.createdBy ?? user.displayName,
          participantCount: participants.length,
          agentCount,
          hasReport: Boolean(report),
          addedAt: entry.addedAt,
          createdAt: room?.createdAt,
          endedAt: room?.endedAt,
          // NOTE: 仅向房间拥有者本人下发其登记的 hostKey，支持跨浏览器一键 Rejoin 恢复主持权
          ...(entry.role === 'host' && entry.hostKey ? { hostKey: entry.hostKey } : {}),
        });
      });

      if (staleCodes.length > 0) {
        void store.command(['HDEL', key, ...staleCodes]).catch(() => {});
      }

      // 排序：在线房间优先，其后按时间倒序
      const rank = { live: 0, ended: 1, expired: 2 };
      summaries.sort((a, b) => {
        if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
        return (b.createdAt ?? b.addedAt) - (a.createdAt ?? a.addedAt);
      });

      res.status(200).json({ user, rooms: summaries });
      return;
    }

    if (req.method === 'POST') {
      const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as Record<string, unknown> | null;
      const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : '';
      if (!isValidCode(code)) {
        throw new AuthError(400, 'invalid_code', 'Invalid room code.');
      }

      const incomingRole = body?.role === 'host' ? 'host' : 'member';
      const incomingHostKey = typeof body?.hostKey === 'string' && body.hostKey.trim()
        ? body.hostKey.trim()
        : undefined;
      const incomingTopic = typeof body?.topic === 'string' && body.topic.trim()
        ? body.topic.trim().slice(0, 200)
        : undefined;

      // 保留已有 host 身份与 hostKey，防止后续作为普通重进覆盖主持权
      const existingRaw = await store.command<string | null>(['HGET', key, code]);
      const existing = safeJsonParse<StoredUserRoomEntry>(existingRaw);

      const nextEntry: StoredUserRoomEntry = {
        code,
        role: existing?.role === 'host' || incomingRole === 'host' ? 'host' : 'member',
        hostKey: incomingHostKey ?? existing?.hostKey,
        addedAt: existing?.addedAt ?? Date.now(),
        lastTopic: incomingTopic ?? existing?.lastTopic,
      };

      await store.pipeline([
        ['HSET', key, code, JSON.stringify(nextEntry)],
        ['EXPIRE', key, USER_ROOMS_TTL_SECONDS],
      ]);

      res.status(200).json({ ok: true, entry: { code: nextEntry.code, role: nextEntry.role, addedAt: nextEntry.addedAt } });
      return;
    }

    if (req.method === 'DELETE') {
      const code = typeof req.query.code === 'string' ? req.query.code.trim().toUpperCase() : '';
      if (!isValidCode(code)) {
        throw new AuthError(400, 'invalid_code', 'Invalid room code.');
      }
      await store.command(['HDEL', key, code]);
      res.status(200).json({ ok: true });
      return;
    }

    res.status(405).json({ error: { code: 'method_not_allowed', message: 'Use GET, POST, or DELETE.' } });
  } catch (err) {
    sendApiError(res, err);
  }
}
