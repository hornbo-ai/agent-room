import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyPrivateApiHeaders, AuthError, requireUser, sendApiError } from './_auth.js';
import { getPersistenceMode } from './_store.js';
import {
  createPersonalMcpToken,
  listPersonalMcpTokens,
  revokePersonalMcpToken,
} from './_tokens.js';

/**
 * Phase 3B：个人 MCP Token 签发、列表与吊销接口（第 9/12 个 Serverless Function）
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  applyPrivateApiHeaders(res, 'GET, POST, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const user = await requireUser(req);
    const mcpAuthMode = process.env.AGENT_ROOM_MCP_AUTH === 'token' ? 'token' : 'room-code';
    const persistenceMode = getPersistenceMode();

    if (req.method === 'GET') {
      const tokens = await listPersonalMcpTokens(user.userId);
      res.status(200).json({ user, mcpAuthMode, persistenceMode, tokens });
      return;
    }

    if (req.method === 'POST') {
      const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as Record<string, unknown> | null;
      const label = typeof body?.label === 'string' ? body.label.trim() : '';
      if (!label) {
        throw new AuthError(400, 'invalid_label', 'Please provide a descriptive label for this token.');
      }
      const created = await createPersonalMcpToken(user, label);
      res.status(201).json({
        rawToken: created.rawToken,
        token: created.token,
        mcpAuthMode,
        persistenceMode,
      });
      return;
    }

    if (req.method === 'DELETE') {
      const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
      if (!id) {
        throw new AuthError(400, 'invalid_id', 'Missing token id.');
      }
      const revoked = await revokePersonalMcpToken(user.userId, id);
      res.status(200).json({ ok: true, revoked });
      return;
    }

    res.status(405).json({ error: { code: 'method_not_allowed', message: 'Use GET, POST, or DELETE.' } });
  } catch (err) {
    sendApiError(res, err);
  }
}
