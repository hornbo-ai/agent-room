import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Message, Room, RoomReport, TaskBoard } from '@agent-room/shared';
import { applyPrivateApiHeaders, AuthError, requireUser, sendApiError } from './_auth.js';
import {
  appendDurableMessage,
  isPostgresConfigured,
  updateDurableRoomPart,
  upsertRoomSnapshot,
} from './_db.js';
import {
  clearEmptyDocCache,
  clearEmptyMessageCache,
  getServerUpstashClient,
  hydrateDocsIfMissing,
  hydrateMessagesIfMissing,
  hydrateRoomFromPostgres,
  syncRoomDocToPostgres,
} from './_store.js';

/**
 * 允许前端 BFF 代理执行的 Redis 命令白名单（严格收敛到 @agent-room/upstash-client 实际使用的集合）
 */
const ALLOWED_COMMANDS = new Set([
  'GET',
  'SET',
  'DEL',
  'EXPIRE',
  'EXPIREAT',
  'INCR',
  'RPUSH',
  'LRANGE',
  'LLEN',
  'LTRIM',
  'SADD',
  'SMEMBERS',
  'SREM',
  'SCARD',
  'HGET',
  'HSET',
  'HGETALL',
  'HVALS',
  'HDEL',
  'EVAL',
]);

/**
 * 允许访问的业务键前缀（明确排除 user:* / mcp-token:* 等服务端私有命名空间，防止越权读写）
 */
const ALLOWED_KEY_PREFIXES = [
  'room:',
  'room-msgs:',
  'room-msg-count:',
  'room-report:',
  'room-doc:',
  'room-doc-revs:',
  'room-docs-index:',
  'room-docs-active:',
  'room-docs-meta:',
  'room-webhooks:',
  'task-board:',
  'turn-state:',
  'sweepDeadEnd:',
  'pro:waitlist',
];

// NOTE: 禁止 Lua EVAL 脚本通过 redis.call/pcall 调用任何集群/管理级或全库扫描命令（避免误伤 Lua 内置 KEYS[n] 变量）
const FORBIDDEN_LUA_PATTERN = /['"`]\s*(FLUSHALL|FLUSHDB|CONFIG|SCRIPT|DEBUG|SHUTDOWN|ACL|CLIENT|SLAVEOF|REPLICAOF|SAVE|BGSAVE|MIGRATE|RESTORE|KEYS|SCAN)\s*['"`]/i;

function isAllowedKey(key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0 || key.length > 512) return false;
  return ALLOWED_KEY_PREFIXES.some(prefix => key === prefix || key.startsWith(prefix));
}

/**
 * 校验单条命令是否符合安全白名单与键空间边界
 */
export function validateRoomCommand(cmd: unknown): readonly (string | number)[] {
  if (!Array.isArray(cmd) || cmd.length < 2 || cmd.length > 128) {
    throw new AuthError(400, 'invalid_command', 'Malformed command array.');
  }

  const normalized: (string | number)[] = [];
  for (const part of cmd) {
    if (typeof part !== 'string' && typeof part !== 'number') {
      throw new AuthError(400, 'invalid_command_arg', 'Command arguments must be strings or numbers.');
    }
    normalized.push(part);
  }

  const verb = String(normalized[0]).toUpperCase();
  if (!ALLOWED_COMMANDS.has(verb)) {
    throw new AuthError(403, 'forbidden_command', `Command "${verb}" is not permitted.`);
  }
  normalized[0] = verb;

  if (verb === 'EVAL') {
    const script = normalized[1];
    const numKeys = Number(normalized[2]);
    if (typeof script !== 'string' || !Number.isInteger(numKeys) || numKeys < 1 || numKeys > 12) {
      throw new AuthError(400, 'invalid_eval', 'Invalid EVAL script or key count.');
    }
    if (FORBIDDEN_LUA_PATTERN.test(script)) {
      throw new AuthError(403, 'forbidden_eval', 'EVAL script contains disallowed Redis command.');
    }
    if (normalized.length < 3 + numKeys) {
      throw new AuthError(400, 'invalid_eval_keys', 'EVAL missing declared KEYS.');
    }
    for (let i = 0; i < numKeys; i++) {
      if (!isAllowedKey(normalized[3 + i])) {
        throw new AuthError(403, 'forbidden_key', 'EVAL key outside allowed room namespace.');
      }
    }
    return normalized;
  }

  if (verb === 'DEL') {
    for (let i = 1; i < normalized.length; i++) {
      if (!isAllowedKey(normalized[i])) {
        throw new AuthError(403, 'forbidden_key', 'DEL key outside allowed room namespace.');
      }
    }
    return normalized;
  }

  if (!isAllowedKey(normalized[1])) {
    throw new AuthError(403, 'forbidden_key', 'Key outside allowed room namespace.');
  }

  return normalized;
}

/**
 * Phase 3A 冷热双写镜像：将核心房间、消息、任务板与报告写入同步归档到 Neon Postgres（失败不阻断热路径）
 */
async function mirrorCommandsToPostgres(
  cmds: readonly (readonly (string | number)[])[],
  userId: string,
): Promise<void> {
  if (!isPostgresConfigured()) return;
  for (const cmd of cmds) {
    const verb = String(cmd[0]);
    const key = typeof cmd[1] === 'string' ? cmd[1] : '';
    try {
      if (verb === 'SET' && key.startsWith('room:') && typeof cmd[2] === 'string') {
        const room = JSON.parse(cmd[2]) as Room;
        await upsertRoomSnapshot({ room, ownerUserId: userId });
      } else if (verb === 'RPUSH' && key.startsWith('room-msgs:') && typeof cmd[2] === 'string') {
        const code = key.slice('room-msgs:'.length);
        clearEmptyMessageCache(code);
        for (let i = 2; i < cmd.length; i++) {
          if (typeof cmd[i] === 'string') {
            await appendDurableMessage(code, JSON.parse(cmd[i] as string) as Message);
          }
        }
      } else if (verb === 'SET' && key.startsWith('room-report:') && typeof cmd[2] === 'string') {
        const code = key.slice('room-report:'.length);
        await updateDurableRoomPart(code, { report: JSON.parse(cmd[2]) as RoomReport });
      } else if (verb === 'SET' && key.startsWith('task-board:') && typeof cmd[2] === 'string') {
        const code = key.slice('task-board:'.length);
        await updateDurableRoomPart(code, { board: JSON.parse(cmd[2]) as TaskBoard });
      } else if (verb === 'EVAL') {
        // NOTE: 任务板与协作文档均走 Lua CAS，捕获成功后把 Redis 最新快照同步到 Postgres
        const key1 = typeof cmd[3] === 'string' ? cmd[3] : '';
        const key2 = typeof cmd[4] === 'string' ? cmd[4] : '';
        if (key1.startsWith('task-board:')) {
          const code = key1.slice('task-board:'.length);
          const store = getServerUpstashClient();
          const latest = await store.command<string | null>(['GET', key1]);
          if (latest) {
            await updateDurableRoomPart(code, { board: JSON.parse(latest) as TaskBoard });
          }
        } else if (key2.startsWith('room-doc:')) {
          // room-doc:{code}:{slug}
          const rest = key2.slice('room-doc:'.length);
          const sep = rest.indexOf(':');
          if (sep > 0) {
            const code = rest.slice(0, sep);
            const slug = rest.slice(sep + 1);
            clearEmptyDocCache(code);
            await syncRoomDocToPostgres(getServerUpstashClient(), code, slug);
          }
        }
      }
    } catch {
      // 永久镜像写入失败不阻断实时会话热路径
    }
  }
}

/**
 * 鉴权房间存储代理接口（替代浏览器端直连 Upstash，并承担 Phase 3A 的 Neon Postgres 冷热双写与过期回源）
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  applyPrivateApiHeaders(res, 'POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: { code: 'method_not_allowed', message: 'Use POST.' } });
    return;
  }

  try {
    const user = await requireUser(req);
    const store = getServerUpstashClient();
    const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as Record<string, unknown> | null;

    if (!body || typeof body !== 'object') {
      throw new AuthError(400, 'invalid_body', 'Request body must be a JSON object.');
    }

    if (body.op === 'command') {
      const cmd = validateRoomCommand(body.cmd);
      let result = await store.command(cmd);

      // Phase 3A 过期自动回源：当 Redis 24h TTL 过期未命中 room: / room-report: 或 room-msgs: 为空时从 Neon Postgres 恢复
      if (cmd[0] === 'GET' && result === null && typeof cmd[1] === 'string' && isPostgresConfigured()) {
        if (cmd[1].startsWith('room:')) {
          const hydrated = await hydrateRoomFromPostgres(store, cmd[1].slice('room:'.length));
          if (hydrated) result = hydrated.roomRaw;
        } else if (cmd[1].startsWith('room-report:')) {
          const hydrated = await hydrateRoomFromPostgres(store, cmd[1].slice('room-report:'.length));
          if (hydrated) result = hydrated.reportRaw;
        } else if (cmd[1].startsWith('room-doc:')) {
          const rest = cmd[1].slice('room-doc:'.length);
          const sep = rest.indexOf(':');
          if (sep > 0) {
            const restored = await hydrateDocsIfMissing(store, rest.slice(0, sep));
            if (restored > 0) {
              result = await store.command(cmd);
            }
          }
        }
      } else if (
        cmd[0] === 'LRANGE'
        && Array.isArray(result)
        && result.length === 0
        && typeof cmd[1] === 'string'
        && cmd[1].startsWith('room-msgs:')
        && isPostgresConfigured()
      ) {
        const restored = await hydrateMessagesIfMissing(store, cmd[1].slice('room-msgs:'.length));
        if (restored > 0) {
          result = await store.command(cmd);
        }
      }

      await mirrorCommandsToPostgres([cmd], user.userId);
      res.status(200).json({ result });
      return;
    }

    if (body.op === 'pipeline') {
      if (!Array.isArray(body.cmds) || body.cmds.length === 0 || body.cmds.length > 64) {
        throw new AuthError(400, 'invalid_pipeline', 'Pipeline must contain between 1 and 64 commands.');
      }
      const cmds = body.cmds.map(validateRoomCommand);
      let results = await store.pipeline(cmds);

      // Phase 3A：listMessages() 通过 pipeline(['GET room-msg-count:X', 'LLEN room-msgs:X']) 轮询；
      // 若 Redis 消息列表意外丢失但 Neon Postgres 仍有记录，自动回源并重读一次
      if (isPostgresConfigured()) {
        let shouldReread = false;
        for (let i = 0; i < cmds.length; i++) {
          const c = cmds[i]!;
          if (c[0] === 'LLEN' && typeof c[1] === 'string' && c[1].startsWith('room-msgs:') && Number(results[i] ?? 0) === 0) {
            const restored = await hydrateMessagesIfMissing(store, c[1].slice('room-msgs:'.length));
            if (restored > 0) shouldReread = true;
          } else if (c[0] === 'SCARD' && typeof c[1] === 'string' && c[1].startsWith('room-docs-index:') && Number(results[i] ?? 0) === 0) {
            const restored = await hydrateDocsIfMissing(store, c[1].slice('room-docs-index:'.length));
            if (restored > 0) shouldReread = true;
          }
        }
        if (shouldReread) {
          results = await store.pipeline(cmds);
        }
      }

      await mirrorCommandsToPostgres(cmds, user.userId);
      res.status(200).json({ results });
      return;
    }

    throw new AuthError(400, 'invalid_op', 'Unsupported op; expected "command" or "pipeline".');
  } catch (err) {
    sendApiError(res, err);
  }
}
