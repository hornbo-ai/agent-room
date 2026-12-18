import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyPrivateApiHeaders, AuthError, requireUser, sendApiError } from './_auth.js';
import { getServerUpstashClient } from './_store.js';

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
 * 允许访问的业务键前缀（明确排除 user:* 等服务端私有命名空间，防止越权读写他人房间列表）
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

  // 非 EVAL 命令：第 1 个参数（DEL 允许多个键）必须全部落在业务房间前缀内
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
 * 鉴权房间存储代理接口（替代浏览器端直连 Upstash，彻底消除 VITE_UPSTASH_* 凭据暴露）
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
    await requireUser(req);
    const store = getServerUpstashClient();
    const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as Record<string, unknown> | null;

    if (!body || typeof body !== 'object') {
      throw new AuthError(400, 'invalid_body', 'Request body must be a JSON object.');
    }

    if (body.op === 'command') {
      const cmd = validateRoomCommand(body.cmd);
      const result = await store.command(cmd);
      res.status(200).json({ result });
      return;
    }

    if (body.op === 'pipeline') {
      if (!Array.isArray(body.cmds) || body.cmds.length === 0 || body.cmds.length > 64) {
        throw new AuthError(400, 'invalid_pipeline', 'Pipeline must contain between 1 and 64 commands.');
      }
      const cmds = body.cmds.map(validateRoomCommand);
      const results = await store.pipeline(cmds);
      res.status(200).json({ results });
      return;
    }

    throw new AuthError(400, 'invalid_op', 'Unsupported op; expected "command" or "pipeline".');
  } catch (err) {
    sendApiError(res, err);
  }
}
