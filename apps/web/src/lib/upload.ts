import type { MessageAttachment } from '@agent-room/shared';
import { getAuthorizationHeader } from './authSession.js';

// Tunables — kept in sync with api/upload.ts on the server side. The server
// re-validates anyway; these constants exist for client-side preflight (so
// the user gets a fast, specific error instead of a generic 4xx).
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

export const ALLOWED_ATTACHMENT_TYPES = new Set([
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
  'application/json',
  'text/csv',
  'application/zip',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export class UploadError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'UploadError';
    this.code = code;
    this.status = status;
  }
}

// Upload a single file attachment to /api/upload (Vercel Function backed
// by Vercel Blob). The returned MessageAttachment can be appended directly
// to a Message's `attachments` array. Validation runs on both sides — the
// client side guards mostly to give a nice toast before the round trip.
//
// `roomCode` is required: the server uses it as the blob path prefix so we
// can batch-delete all of a room's attachments when the meeting ends.
export async function uploadAttachment(
  file: File,
  roomCode: string,
): Promise<MessageAttachment> {
  if (!ALLOWED_ATTACHMENT_TYPES.has(file.type)) {
    throw new UploadError('mime_not_allowed', 415, `Unsupported file type: ${file.type || file.name}`);
  }
  if (file.size === 0) {
    throw new UploadError('empty_file', 400, `${file.name} is empty.`);
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new UploadError(
      'file_too_large',
      413,
      `Attachment too large: ${file.name} is ${formatBytes(file.size)}, limit is ${formatBytes(MAX_ATTACHMENT_BYTES)}.`,
    );
  }

  const fd = new FormData();
  fd.append('file', file);
  fd.append('roomCode', roomCode);

  // Pre-read image dimensions so the bubble can reserve space and avoid a
  // layout flash when the <img> finally loads. SVG / unmeasurable images
  // fall through with no dims — the renderer just uses its CSS default.
  if (file.type.startsWith('image/') && file.type !== 'image/svg+xml') {
    try {
      const dims = await readImageDimensions(file);
      if (dims.width && dims.height) {
        fd.append('width', String(dims.width));
        fd.append('height', String(dims.height));
      }
    } catch { /* non-essential */ }
  }

  // NOTE: 携带 Clerk Bearer Token 通过 /api/upload 鉴权；切勿手动设置 Content-Type，交由浏览器自动生成 multipart boundary
  let authHeaders: Record<string, string>;
  try {
    authHeaders = await getAuthorizationHeader();
  } catch (err) {
    throw new UploadError(
      'unauthorized',
      401,
      err instanceof Error ? err.message : 'Session expired. Please sign in again.',
    );
  }

  const resp = await fetch('/api/upload', {
    method: 'POST',
    headers: authHeaders,
    body: fd,
    cache: 'no-store',
  });
  if (!resp.ok) {
    let body: { error?: string | { code?: string; message?: string }; message?: string } = {};
    try { body = (await resp.json()) as typeof body; } catch { /* keep empty */ }
    const errCode = typeof body.error === 'string' ? body.error : body.error?.code;
    const errMsg = typeof body.error === 'object' && body.error?.message ? body.error.message : body.message;
    throw new UploadError(
      errCode ?? 'upload_failed',
      resp.status,
      errMsg ?? `Upload failed (${resp.status}).`,
    );
  }
  return (await resp.json()) as MessageAttachment;
}

// Best-effort cleanup hook. With Helioward permanent retention enabled,
// `/api/delete-room-blobs` preserves R2 objects unless `R2_DELETE_ON_END=true`.
export async function deleteRoomBlobs(roomCode: string): Promise<{ deleted: number }> {
  try {
    const authHeaders = await getAuthorizationHeader();
    const resp = await fetch('/api/delete-room-blobs', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomCode }),
      cache: 'no-store',
    });
    if (!resp.ok) return { deleted: 0 };
    const body = (await resp.json()) as { deleted?: number };
    return { deleted: body.deleted ?? 0 };
  } catch {
    return { deleted: 0 };
  }
}

function readImageDimensions(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const cleanup = () => URL.revokeObjectURL(url);
    image.onload = () => {
      resolve({ width: image.naturalWidth, height: image.naturalHeight });
      cleanup();
    };
    image.onerror = () => {
      resolve({ width: 0, height: 0 });
      cleanup();
    };
    image.src = url;
  });
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
