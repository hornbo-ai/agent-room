import { Pool } from 'pg';
import type { Message, Room, RoomReport, TaskBoard } from '@agent-room/shared';

/**
 * Phase 3A/3B 永久存储表结构（幂等自动建表，绑定 Neon Postgres 后无需手工跑迁移即可生效）
 */
const PHASE3_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hw_room_snapshots (
  code text PRIMARY KEY,
  owner_user_id text,
  topic text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_by text NOT NULL DEFAULT '',
  room_json jsonb NOT NULL,
  messages_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  board_json jsonb,
  report_json jsonb,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS hw_user_rooms (
  user_id text NOT NULL,
  room_code text NOT NULL,
  role text NOT NULL CHECK (role IN ('host', 'member')),
  host_key text,
  last_topic text,
  added_at bigint NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, room_code)
);

CREATE INDEX IF NOT EXISTS hw_user_rooms_user_idx
  ON hw_user_rooms(user_id, added_at DESC);

CREATE TABLE IF NOT EXISTS hw_mcp_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  user_email text NOT NULL,
  user_name text NOT NULL,
  label text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  scope text NOT NULL DEFAULT 'full',
  created_at bigint NOT NULL,
  last_used_at bigint,
  revoked_at bigint
);

CREATE INDEX IF NOT EXISTS hw_mcp_tokens_user_idx
  ON hw_mcp_tokens(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hw_room_docs (
  room_code text NOT NULL,
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  doc_json jsonb NOT NULL,
  revs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at bigint NOT NULL,
  PRIMARY KEY (room_code, slug)
);

CREATE INDEX IF NOT EXISTS hw_room_docs_room_idx
  ON hw_room_docs(room_code, updated_at DESC);
`;

export interface DurableRoomSnapshot {
  code: string;
  ownerUserId?: string | null;
  topic: string;
  status: string;
  createdBy: string;
  room: Room;
  messages: Message[];
  board?: TaskBoard | null;
  report?: RoomReport | null;
  createdAt: number;
  updatedAt: number;
}

export interface DurableUserRoom {
  userId: string;
  code: string;
  role: 'host' | 'member';
  hostKey?: string;
  lastTopic?: string;
  addedAt: number;
}

export interface DurableMcpTokenRecord {
  id: string;
  userId: string;
  userEmail: string;
  userName: string;
  label: string;
  tokenPrefix: string;
  tokenHash: string;
  scope: string;
  createdAt: number;
  lastUsedAt?: number | null;
  revokedAt?: number | null;
}

let poolInstance: Pool | null = null;
let poolConnStr = '';
let schemaInitPromise: Promise<void> | null = null;

/**
 * 获取 Neon / Postgres 连接串（Vercel 集成 Neon 时通常自动注入 DATABASE_URL 或 POSTGRES_URL）
 */
export function getPostgresConnectionString(): string | null {
  const raw = (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
  return raw.length > 0 ? raw : null;
}

/**
 * 当前是否已启用 Postgres 永久存储（未显式禁用且配置了数据库连接串）
 */
export function isPostgresConfigured(): boolean {
  if (process.env.AGENT_ROOM_PERSISTENCE === 'redis') return false;
  return getPostgresConnectionString() !== null;
}

/**
 * 获取 Serverless 友好的 Postgres 连接池并确保表结构已就绪
 */
export async function getPostgresPool(): Promise<Pool | null> {
  const connStr = getPostgresConnectionString();
  if (!connStr || process.env.AGENT_ROOM_PERSISTENCE === 'redis') return null;

  if (!poolInstance || poolConnStr !== connStr) {
    const isLocal = /localhost|127\.0\.0\.1/i.test(connStr);
    poolInstance = new Pool({
      connectionString: connStr,
      max: 3,
      idleTimeoutMillis: 15_000,
      connectionTimeoutMillis: 8_000,
      ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
    });
    poolConnStr = connStr;
    schemaInitPromise = null;
  }

  if (!schemaInitPromise) {
    const activePool = poolInstance;
    schemaInitPromise = activePool.query(PHASE3_SCHEMA_SQL).then(() => undefined).catch(err => {
      schemaInitPromise = null;
      throw err;
    });
  }
  await schemaInitPromise;
  return poolInstance;
}

function parseJsonCol<T>(val: unknown): T {
  return (typeof val === 'string' ? JSON.parse(val) : val) as T;
}

/**
 * 写入或更新房间永久快照（冷热双写：Redis 管 24h 热轮询，Postgres 管永久归档）
 */
export async function upsertRoomSnapshot(input: {
  room: Room;
  ownerUserId?: string;
  messages?: Message[];
  board?: TaskBoard | null;
  report?: RoomReport | null;
}): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  const now = Date.now();
  const { room } = input;

  await pool.query(
    `INSERT INTO hw_room_snapshots
      (code, owner_user_id, topic, status, created_by, room_json, messages_json, board_json, report_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, COALESCE($7::jsonb, '[]'::jsonb), $8::jsonb, $9::jsonb, $10, $11)
     ON CONFLICT (code) DO UPDATE SET
       owner_user_id = COALESCE(hw_room_snapshots.owner_user_id, EXCLUDED.owner_user_id),
       topic = EXCLUDED.topic,
       status = EXCLUDED.status,
       created_by = EXCLUDED.created_by,
       room_json = EXCLUDED.room_json,
       messages_json = CASE
         WHEN $7::jsonb IS NOT NULL
              AND jsonb_typeof($7::jsonb) = 'array'
              AND jsonb_array_length($7::jsonb) > 0
              AND jsonb_array_length($7::jsonb) >= jsonb_array_length(hw_room_snapshots.messages_json)
         THEN $7::jsonb
         ELSE hw_room_snapshots.messages_json
       END,
       board_json = CASE WHEN $8::jsonb IS NOT NULL THEN $8::jsonb ELSE hw_room_snapshots.board_json END,
       report_json = CASE WHEN $9::jsonb IS NOT NULL THEN $9::jsonb ELSE hw_room_snapshots.report_json END,
       updated_at = EXCLUDED.updated_at`,
    [
      room.code,
      input.ownerUserId ?? null,
      room.topic,
      room.status,
      room.createdBy,
      JSON.stringify(room),
      input.messages !== undefined ? JSON.stringify(input.messages) : null,
      input.board !== undefined ? JSON.stringify(input.board) : null,
      input.report !== undefined ? JSON.stringify(input.report) : null,
      room.createdAt || now,
      now,
    ],
  );
}

/**
 * 增量追加单条消息至 Postgres 永久快照（按 message.id 去重，避免并发或回源重复写入）
 */
export async function appendDurableMessage(code: string, message: Message): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(
    `UPDATE hw_room_snapshots
        SET messages_json = CASE
              WHEN EXISTS (
                SELECT 1
                  FROM jsonb_array_elements(messages_json) elem
                 WHERE elem->>'id' = $4
              ) THEN messages_json
              ELSE messages_json || $2::jsonb
            END,
            updated_at = $3
      WHERE code = $1`,
    [code, JSON.stringify([message]), Date.now(), String(message.id)],
  );
}

/**
 * 单独更新任务板或报告快照至 Postgres
 */
export async function updateDurableRoomPart(
  code: string,
  part: { board?: TaskBoard; report?: RoomReport },
): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  if (part.board !== undefined) {
    await pool.query(
      `UPDATE hw_room_snapshots SET board_json = $2::jsonb, updated_at = $3 WHERE code = $1`,
      [code, JSON.stringify(part.board), Date.now()],
    );
  }
  if (part.report !== undefined) {
    await pool.query(
      `UPDATE hw_room_snapshots SET report_json = $2::jsonb, updated_at = $3 WHERE code = $1`,
      [code, JSON.stringify(part.report), Date.now()],
    );
  }
}

/**
 * 按房间码查询 Postgres 永久快照（Redis 24 小时过期后用于自动回源展示与导出）
 */
export async function getDurableRoomSnapshot(code: string): Promise<DurableRoomSnapshot | null> {
  const pool = await getPostgresPool();
  if (!pool) return null;
  const res = await pool.query<{
    code: string;
    owner_user_id: string | null;
    topic: string;
    status: string;
    created_by: string;
    room_json: unknown;
    messages_json: unknown;
    board_json: unknown;
    report_json: unknown;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT code, owner_user_id, topic, status, created_by, room_json, messages_json, board_json, report_json, created_at, updated_at
       FROM hw_room_snapshots WHERE code = $1`,
    [code],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    code: row.code,
    ownerUserId: row.owner_user_id,
    topic: row.topic,
    status: row.status,
    createdBy: row.created_by,
    room: parseJsonCol<Room>(row.room_json),
    messages: parseJsonCol<Message[]>(row.messages_json ?? []),
    board: row.board_json ? parseJsonCol<TaskBoard>(row.board_json) : null,
    report: row.report_json ? parseJsonCol<RoomReport>(row.report_json) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * 批量读取多个房间的永久快照
 */
export async function getDurableRoomSnapshots(codes: string[]): Promise<Map<string, DurableRoomSnapshot>> {
  const map = new Map<string, DurableRoomSnapshot>();
  if (codes.length === 0) return map;
  const pool = await getPostgresPool();
  if (!pool) return map;

  const res = await pool.query<{
    code: string;
    owner_user_id: string | null;
    topic: string;
    status: string;
    created_by: string;
    room_json: unknown;
    messages_json: unknown;
    board_json: unknown;
    report_json: unknown;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT code, owner_user_id, topic, status, created_by, room_json, messages_json, board_json, report_json, created_at, updated_at
       FROM hw_room_snapshots WHERE code = ANY($1::text[])`,
    [codes],
  );
  for (const row of res.rows) {
    map.set(row.code, {
      code: row.code,
      ownerUserId: row.owner_user_id,
      topic: row.topic,
      status: row.status,
      createdBy: row.created_by,
      room: parseJsonCol<Room>(row.room_json),
      messages: parseJsonCol<Message[]>(row.messages_json ?? []),
      board: row.board_json ? parseJsonCol<TaskBoard>(row.board_json) : null,
      report: row.report_json ? parseJsonCol<RoomReport>(row.report_json) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    });
  }
  return map;
}

/**
 * 永久保存用户与房间的归属记录（My Rooms 永久历史）
 */
export async function upsertDurableUserRoom(entry: DurableUserRoom): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(
    `INSERT INTO hw_user_rooms (user_id, room_code, role, host_key, last_topic, added_at, archived)
     VALUES ($1, $2, $3, $4, $5, $6, false)
     ON CONFLICT (user_id, room_code) DO UPDATE SET
       role = CASE WHEN hw_user_rooms.role = 'host' OR EXCLUDED.role = 'host' THEN 'host' ELSE 'member' END,
       host_key = COALESCE(EXCLUDED.host_key, hw_user_rooms.host_key),
       last_topic = COALESCE(EXCLUDED.last_topic, hw_user_rooms.last_topic),
       archived = false`,
    [entry.userId, entry.code, entry.role, entry.hostKey ?? null, entry.lastTopic ?? null, entry.addedAt],
  );
}

export async function listDurableUserRooms(userId: string): Promise<DurableUserRoom[]> {
  const pool = await getPostgresPool();
  if (!pool) return [];
  const res = await pool.query<{
    user_id: string;
    room_code: string;
    role: 'host' | 'member';
    host_key: string | null;
    last_topic: string | null;
    added_at: string;
  }>(
    `SELECT user_id, room_code, role, host_key, last_topic, added_at
       FROM hw_user_rooms
      WHERE user_id = $1 AND archived = false
      ORDER BY added_at DESC
      LIMIT 100`,
    [userId],
  );
  return res.rows.map(row => ({
    userId: row.user_id,
    code: row.room_code,
    role: row.role,
    hostKey: row.host_key ?? undefined,
    lastTopic: row.last_topic ?? undefined,
    addedAt: Number(row.added_at),
  }));
}

export async function deleteDurableUserRoom(userId: string, code: string): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(
    `DELETE FROM hw_user_rooms WHERE user_id = $1 AND room_code = $2`,
    [userId, code],
  );
}

/**
 * Phase 3B：个人 MCP Token 持久化 CRUD（Postgres 主存储）
 */
export async function insertDurableMcpToken(rec: DurableMcpTokenRecord): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(
    `INSERT INTO hw_mcp_tokens
      (id, user_id, user_email, user_name, label, token_prefix, token_hash, scope, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [rec.id, rec.userId, rec.userEmail, rec.userName, rec.label, rec.tokenPrefix, rec.tokenHash, rec.scope, rec.createdAt],
  );
}

export async function listDurableMcpTokens(userId: string): Promise<DurableMcpTokenRecord[]> {
  const pool = await getPostgresPool();
  if (!pool) return [];
  const res = await pool.query<{
    id: string;
    user_id: string;
    user_email: string;
    user_name: string;
    label: string;
    token_prefix: string;
    token_hash: string;
    scope: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  }>(
    `SELECT id, user_id, user_email, user_name, label, token_prefix, token_hash, scope, created_at, last_used_at, revoked_at
       FROM hw_mcp_tokens
      WHERE user_id = $1
      ORDER BY created_at DESC`,
    [userId],
  );
  return res.rows.map(row => ({
    id: row.id,
    userId: row.user_id,
    userEmail: row.user_email,
    userName: row.user_name,
    label: row.label,
    tokenPrefix: row.token_prefix,
    tokenHash: row.token_hash,
    scope: row.scope,
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
    revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
  }));
}

export async function findDurableMcpTokenByHash(tokenHash: string): Promise<DurableMcpTokenRecord | null> {
  const pool = await getPostgresPool();
  if (!pool) return null;
  const res = await pool.query<{
    id: string;
    user_id: string;
    user_email: string;
    user_name: string;
    label: string;
    token_prefix: string;
    token_hash: string;
    scope: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  }>(
    `SELECT id, user_id, user_email, user_name, label, token_prefix, token_hash, scope, created_at, last_used_at, revoked_at
       FROM hw_mcp_tokens
      WHERE token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    userEmail: row.user_email,
    userName: row.user_name,
    label: row.label,
    tokenPrefix: row.token_prefix,
    tokenHash: row.token_hash,
    scope: row.scope,
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
    revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
  };
}

export async function touchDurableMcpToken(id: string): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(`UPDATE hw_mcp_tokens SET last_used_at = $2 WHERE id = $1`, [id, Date.now()]);
}

export async function revokeDurableMcpToken(userId: string, id: string): Promise<boolean> {
  const pool = await getPostgresPool();
  if (!pool) return false;
  const res = await pool.query(
    `UPDATE hw_mcp_tokens SET revoked_at = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [id, userId, Date.now()],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface DurableRoomDocRecord {
  roomCode: string;
  slug: string;
  status: 'active' | 'frozen' | 'archived';
  doc: Record<string, unknown>;
  revs: unknown[];
  updatedAt: number;
}

/**
 * 永久保存房间协作文档（room_doc）及其修订历史至 Neon Postgres，避免 24h 后丢失
 */
export async function upsertDurableRoomDoc(input: DurableRoomDocRecord): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(
    `INSERT INTO hw_room_docs (room_code, slug, status, doc_json, revs_json, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
     ON CONFLICT (room_code, slug) DO UPDATE SET
       status = EXCLUDED.status,
       doc_json = EXCLUDED.doc_json,
       revs_json = CASE
         WHEN jsonb_typeof(EXCLUDED.revs_json) = 'array'
              AND jsonb_array_length(EXCLUDED.revs_json) >= jsonb_array_length(hw_room_docs.revs_json)
         THEN EXCLUDED.revs_json
         ELSE hw_room_docs.revs_json
       END,
       updated_at = EXCLUDED.updated_at`,
    [
      input.roomCode,
      input.slug,
      input.status,
      JSON.stringify(input.doc),
      JSON.stringify(input.revs),
      input.updatedAt || Date.now(),
    ],
  );
}

export async function deleteDurableRoomDoc(roomCode: string, slug: string): Promise<void> {
  const pool = await getPostgresPool();
  if (!pool) return;
  await pool.query(`DELETE FROM hw_room_docs WHERE room_code = $1 AND slug = $2`, [roomCode, slug]);
}

export async function listDurableRoomDocs(roomCode: string): Promise<DurableRoomDocRecord[]> {
  const pool = await getPostgresPool();
  if (!pool) return [];
  const res = await pool.query<{
    room_code: string;
    slug: string;
    status: 'active' | 'frozen' | 'archived';
    doc_json: unknown;
    revs_json: unknown;
    updated_at: string;
  }>(
    `SELECT room_code, slug, status, doc_json, revs_json, updated_at
       FROM hw_room_docs
      WHERE room_code = $1
      ORDER BY updated_at DESC`,
    [roomCode],
  );
  return res.rows.map(row => ({
    roomCode: row.room_code,
    slug: row.slug,
    status: row.status,
    doc: parseJsonCol<Record<string, unknown>>(row.doc_json),
    revs: parseJsonCol<unknown[]>(row.revs_json ?? []),
    updatedAt: Number(row.updated_at),
  }));
}
