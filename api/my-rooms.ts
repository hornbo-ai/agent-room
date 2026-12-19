import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isValidCode, type Room, type RoomReport } from '@agent-room/shared';
import { applyPrivateApiHeaders, AuthError, requireUser, sendApiError } from './_auth.js';
import {
  deleteDurableUserRoom,
  getDurableRoomSnapshots,
  isPostgresConfigured,
  listDurableUserRooms,
  upsertDurableUserRoom,
} from './_db.js';
import { getPersistenceMode, getServerUpstashClient } from './_store.js';

const USER_ROOMS_TTL_SECONDS = 30 * 24 * 60 * 60;
const STALE_EXPIRED_PRUNE_MS = 48 * 60 * 60 * 1000;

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
  durable: boolean;
  addedAt: number;
  createdAt?: number;
  endedAt?: number;
  hostKey?: string;
}

function userRoomsKey(userId: string): string {
  return `user:${userId}:rooms`;
}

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
 * 个人房间列表（My Rooms）管理接口：Phase 3A 支持 Neon Postgres 永久归档与 Redis 热态无缝融合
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
    const persistenceMode = getPersistenceMode();

    if (req.method === 'GET') {
      const entryMap = new Map<string, StoredUserRoomEntry>();

      // 1. 先加载 Postgres 永久个人房间索引（若已配置 Neon）
      if (isPostgresConfigured()) {
        try {
          const pgRows = await listDurableUserRooms(user.userId);
          for (const row of pgRows) {
            entryMap.set(row.code, {
              code: row.code,
              role: row.role,
              hostKey: row.hostKey,
              addedAt: row.addedAt,
              lastTopic: row.lastTopic,
            });
          }
        } catch {
          // 降级读取 Redis，不阻断页面加载
        }
      }

      // 2. 合并 Redis 索引（兼容尚未同步到 Postgres 的旧记录）
      const rawHash = await store.command<unknown>(['HGETALL', key]);
      for (const [code, val] of parseHashResult(rawHash)) {
        const parsed = safeJsonParse<StoredUserRoomEntry>(val);
        if (parsed && isValidCode(parsed.code || code)) {
          const normalizedCode = parsed.code || code;
          const existing = entryMap.get(normalizedCode);
          if (!existing) {
            entryMap.set(normalizedCode, { ...parsed, code: normalizedCode });
          } else if (parsed.role === 'host' && existing.role !== 'host') {
            entryMap.set(normalizedCode, { ...existing, role: 'host', hostKey: parsed.hostKey ?? existing.hostKey });
          }
        }
      }

      const entries = Array.from(entryMap.values());
      if (entries.length === 0) {
        res.status(200).json({ user, persistenceMode, rooms: [] });
        return;
      }

      // 3. 批量拉取 Redis 热态 + Postgres 永久快照
      const cmds: (string | number)[][] = [];
      for (const entry of entries) {
        cmds.push(['GET', `room:${entry.code}`]);
        cmds.push(['GET', `room-report:${entry.code}`]);
      }
      const hydrated = await store.pipeline<string | null>(cmds);
      const pgSnapshots = isPostgresConfigured()
        ? await getDurableRoomSnapshots(entries.map(e => e.code)).catch(() => new Map())
        : new Map();

      const now = Date.now();
      const summaries: MyRoomSummary[] = [];
      const staleCodes: string[] = [];

      entries.forEach((entry, idx) => {
        const pgSnap = pgSnapshots.get(entry.code);
        const room = safeJsonParse<Room>(hydrated[idx * 2]) ?? pgSnap?.room ?? null;
        const report = safeJsonParse<RoomReport>(hydrated[idx * 2 + 1]) ?? pgSnap?.report ?? null;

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
            durable: false,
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
          durable: Boolean(pgSnap),
          addedAt: entry.addedAt,
          createdAt: room?.createdAt ?? pgSnap?.createdAt,
          endedAt: room?.endedAt,
          ...(entry.role === 'host' && entry.hostKey ? { hostKey: entry.hostKey } : {}),
        });
      });

      if (staleCodes.length > 0) {
        void store.command(['HDEL', key, ...staleCodes]).catch(() => {});
      }

      const rank = { live: 0, ended: 1, expired: 2 };
      summaries.sort((a, b) => {
        if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
        return (b.createdAt ?? b.addedAt) - (a.createdAt ?? a.addedAt);
      });

      res.status(200).json({ user, persistenceMode, rooms: summaries });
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

      if (isPostgresConfigured()) {
        await upsertDurableUserRoom({
          userId: user.userId,
          code: nextEntry.code,
          role: nextEntry.role,
          hostKey: nextEntry.hostKey,
          lastTopic: nextEntry.lastTopic,
          addedAt: nextEntry.addedAt,
        }).catch(() => {});
      }

      res.status(200).json({ ok: true, entry: { code: nextEntry.code, role: nextEntry.role, addedAt: nextEntry.addedAt } });
      return;
    }

    if (req.method === 'DELETE') {
      const code = typeof req.query.code === 'string' ? req.query.code.trim().toUpperCase() : '';
      if (!isValidCode(code)) {
        throw new AuthError(400, 'invalid_code', 'Invalid room code.');
      }
      await store.command(['HDEL', key, code]);
      if (isPostgresConfigured()) {
        await deleteDurableUserRoom(user.userId, code).catch(() => {});
      }
      res.status(200).json({ ok: true });
      return;
    }

    res.status(405).json({ error: { code: 'method_not_allowed', message: 'Use GET, POST, or DELETE.' } });
  } catch (err) {
    sendApiError(res, err);
  }
}
