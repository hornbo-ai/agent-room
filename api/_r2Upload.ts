// Shared Cloudflare R2 upload + MIME normalization helpers used by both the
// multipart HTTP endpoint (`api/upload.ts`) and MCP inline attachment uploads
// (`api/_mcpTools.ts`). Prefixed with `_` so Vercel does not expose it as a route.

import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import type { MessageAttachment } from '@agent-room/shared';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const UPLOAD_ROOM_CODE_RE = /^[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}$/;

export function isValidUploadRoomCode(code: string): boolean {
  return UPLOAD_ROOM_CODE_RE.test(code);
}

const ROOM_STORAGE_KEY_RE = /^rooms\/[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\/[a-zA-Z0-9._-]+\/[^/\\]+$/;

/**
 * 校验 R2 存储键是否严格位于 rooms/{roomCode}/{uuid}/{filename} 命名空间内，防止路径穿越
 */
export function isValidRoomStorageKey(key: string): boolean {
  if (!key || key.length > 512 || key.includes('..')) return false;
  return ROOM_STORAGE_KEY_RE.test(key);
}

export const ALLOWED_UPLOAD_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/html',
  'text/csv',
  'application/json',
  'application/zip',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
};

export interface R2Env {
  accountId: string;
  bucket: string;
  publicUrl: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function inferMimeFromFilename(nameOrUrl: string): string {
  const clean = nameOrUrl.split(/[?#]/)[0] ?? '';
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return '';
  return EXT_TO_MIME[clean.slice(dot).toLowerCase()] ?? '';
}

/**
 * Normalize MIME types (`image/jpg` -> `image/jpeg`) and infer from filename
 * extension when the client sends an empty or generic `application/octet-stream` type.
 */
export function resolveUploadMime(rawMime: string | undefined, filename?: string): string {
  const cleaned = (rawMime ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (cleaned === 'image/jpg') return 'image/jpeg';
  if (cleaned && cleaned !== 'application/octet-stream') return cleaned;
  return filename ? inferMimeFromFilename(filename) : '';
}

export function sanitizeUploadFilename(rawName: string | undefined, fallbackUrl?: string, mime?: string): string {
  let candidate = (rawName ?? '').trim();
  if (!candidate && fallbackUrl) {
    try {
      const seg = new URL(fallbackUrl).pathname.split('/').filter(Boolean).pop();
      if (seg) candidate = decodeURIComponent(seg);
    } catch { /* ignore */ }
  }
  candidate = candidate
    .replaceAll('\\', '/')
    .split('/')
    .pop()
    ?.replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\]/g, '_')
    .trim()
    .slice(0, 180) ?? '';
  if (!candidate || candidate === '.' || candidate === '..' || candidate === '.metadata.json') {
    const ext = mime?.startsWith('image/')
      ? `.${mime.split('/')[1]?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') || 'png'}`
      : '';
    return `attachment${ext}`;
  }
  return candidate;
}

export function readR2Env(): R2Env | { missing: string[] } {
  const env = {
    accountId: process.env.R2_ACCOUNT_ID,
    bucket: process.env.R2_BUCKET,
    publicUrl: process.env.R2_PUBLIC_URL,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  };
  const missing = Object.entries(env).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return { missing };
  return env as R2Env;
}

let cachedClient: S3Client | null = null;
let cachedEndpoint = '';
function getR2Client(env: R2Env): S3Client {
  const endpoint = `https://${env.accountId}.r2.cloudflarestorage.com`;
  if (cachedClient && cachedEndpoint === endpoint) return cachedClient;
  cachedEndpoint = endpoint;
  cachedClient = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId: env.accessKeyId,
      secretAccessKey: env.secretAccessKey,
    },
  });
  return cachedClient;
}

export interface UploadBufferInput {
  roomCode: string;
  filename: string;
  mime: string;
  bytes: Buffer;
  width?: number;
  height?: number;
}

export async function uploadBufferToR2(
  env: R2Env,
  input: UploadBufferInput,
): Promise<MessageAttachment> {
  if (!isValidUploadRoomCode(input.roomCode)) {
    throw new Error(`Invalid roomCode for R2 upload: "${input.roomCode}".`);
  }
  const id = randomUUID();
  const safeName = sanitizeUploadFilename(input.filename, undefined, input.mime);
  const key = `rooms/${input.roomCode}/${id}/${safeName}`;

  await getR2Client(env).send(new PutObjectCommand({
    Bucket: env.bucket,
    Key: key,
    Body: input.bytes,
    ContentType: input.mime,
    // Cache aggressively: object keys are content-addressable (uuid in path)
    // so an attachment's bytes never change.
    CacheControl: 'public, max-age=31536000, immutable',
  }));

  const publicUrl = `${env.publicUrl.replace(/\/$/, '')}/${key}`;
  const isImage = input.mime.startsWith('image/');
  return {
    id,
    type: isImage ? 'image' : 'file',
    url: publicUrl,
    storageKey: key,
    name: safeName,
    size: input.bytes.length,
    mime: input.mime,
    uploadedAt: Date.now(),
    ...(isImage && input.width && Number.isFinite(input.width) && input.width > 0 ? { width: Math.round(input.width) } : {}),
    ...(isImage && input.height && Number.isFinite(input.height) && input.height > 0 ? { height: Math.round(input.height) } : {}),
  };
}

/**
 * 服务端直读 R2 文本附件（供“一键转存为 Doc”使用，彻底规避浏览器直连 R2 的 CORS 跨域限制）
 */
export async function readTextFromR2(
  env: R2Env,
  key: string,
  maxBytes: number,
): Promise<string> {
  if (!isValidRoomStorageKey(key)) {
    throw new Error('Invalid R2 attachment key.');
  }
  const resp = await getR2Client(env).send(new GetObjectCommand({
    Bucket: env.bucket,
    Key: key,
  }));
  if (!resp.Body) {
    throw new Error('Attachment body is empty.');
  }
  const contentLength = resp.ContentLength ?? 0;
  if (contentLength > maxBytes) {
    throw new Error(`Attachment exceeds ${maxBytes} bytes limit.`);
  }
  const bytes = await resp.Body.transformToByteArray();
  if (bytes.byteLength > maxBytes) {
    throw new Error(`Attachment exceeds ${maxBytes} bytes limit.`);
  }
  return new TextDecoder('utf-8').decode(bytes);
}
