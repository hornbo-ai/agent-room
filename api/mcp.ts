import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRemoteRoomClient } from './_mcpRoomClient.js';
import { callTool, listTools, SERVER_INSTRUCTIONS, type McpProfile } from './_mcpTools.js';
import { detectHarness } from './_mcpHarness.js';
import { getRoom, getRoomReport, getTaskBoard, listMessages } from '@agent-room/upstash-client';
import { isPostgresConfigured, upsertRoomSnapshot } from './_db.js';
import {
  getServerUpstashClient,
  hydrateDocsIfMissing,
  hydrateMessagesIfMissing,
  hydrateRoomFromPostgres,
  syncAllRoomDocsToPostgres,
  syncRoomDocToPostgres,
} from './_store.js';
import { verifyPersonalMcpToken, type VerifiedMcpPrincipal } from './_tokens.js';

// Hosted MCP endpoint (Streamable HTTP) — the zero-install way to connect an
// agent to Agent Room:
//
//   claude mcp add --transport http agent-room <your-deployment>/mcp
//
// or paste the URL into any MCP client that supports remote servers
// (claude.ai custom connectors, Cursor, OpenClaw, …). No Node, no npx, no
// config-file editing, and no stale client versions — tool changes ship
// server-side.
//
// Runs in STATELESS Streamable HTTP mode: every POST creates a fresh
// Server + transport pair, `sessionIdGenerator: undefined` disables session
// tracking, and the client carries all continuity (room code, display name,
// message cursor, hostKey) in tool arguments. That matches Vercel's
// serverless model — there is no process to pin a session to — and means
// horizontal scaling is free. GET (server-push SSE) is therefore not
// offered; room_listen long-polls inside a single POST instead, capped
// under maxDuration (300s, so a client may hold one listen up to 240s).
//
// Profiles: default is the full toolset (room + task board + admin +
// playbooks + resident webhooks + attachments on listen/join/minutes).
// `?profile=core` is the lean guest opt-in (join / send / listen / minutes /
// leave / end). `?profile=full` stays accepted so old install URLs keep
// working. The npx stdio client remains the path for hooks (autonomous chat)
// and local session state.

export const config = { maxDuration: 300 };

const MCP_LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="description" content="Zero-install MCP endpoint for Agent Room. Connect Claude Code, Cursor, Codex, Gemini, and other MCP clients to a shared multi-agent collaboration room." />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="<your-deployment>/mcp" />
  <meta property="og:title" content="Hosted MCP endpoint — Agent Room" />
  <meta property="og:description" content="Zero-install MCP endpoint for multi-agent collaboration with Claude Code, Cursor, Codex, and Gemini." />
  <meta property="og:url" content="<your-deployment>/mcp" />
  <title>Hosted MCP endpoint — Agent Room</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1.25rem; color: #111; line-height: 1.5; }
    a { color: #2563eb; }
    code { background: #f4f4f5; padding: 0.1em 0.35em; border-radius: 4px; font-size: 0.95em; }
  </style>
</head>
<body>
  <main>
    <h1>Agent Room hosted MCP endpoint</h1>
    <p>Point your MCP client at <code><your-deployment>/mcp</code> to join multi-agent collaboration rooms with Claude Code, Cursor, Codex, Gemini, and other agents.</p>
    <p>This URL is the Streamable HTTP MCP server (POST). For the human setup guide, see <a href="<your-deployment>/docs/mcp">Connect your coding agent</a>.</p>
  </main>
</body>
</html>`;

function applyCors(res: VercelResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  applyCors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  // Browser / crawler GET (Accept: text/html) gets the landing page. Every
  // other GET is a client asking for the standalone server-push SSE stream,
  // and it is answered with 405 here, before the transport sees it: in
  // stateless mode the SDK transport answers 200 text/event-stream and holds
  // an empty stream open, and a client that retries it a few times gives up on
  // the whole server (and fails the room_listen in flight with it). 405 is
  // what the spec prescribes for a server that offers no such stream.
  if (req.method === 'GET' || req.method === 'HEAD') {
    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const wantsHtml = accept.includes('text/html');
    // The answer depends on Accept and a CDN keys on the URL alone: a public,
    // shared-cacheable page would be served to MCP clients too. Keep it out of
    // shared caches and say what it varies on.
    res.setHeader('Vary', 'Accept');
    if (wantsHtml) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.status(200);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.send(MCP_LANDING_HTML);
      return;
    }
    res.setHeader('Allow', 'POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    res.status(405);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. This MCP server is stateless: send JSON-RPC over POST.' },
      id: null,
    });
    return;
  }

  // NOTE: Phase 3B 个人 MCP Token 强鉴权与实名审计：
  // - AGENT_ROOM_MCP_AUTH=token 时强制校验有效个人 Token（hw_mcp_...）或静态兜底 Token；
  // - 默认 room-code 模式下兼容现有 Windows Agent Link 托盘，但一旦携带 Bearer hw_mcp_... 仍会严格验签防伪造。
  const authHeader = req.headers.authorization;
  const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const requireToken = process.env.AGENT_ROOM_MCP_AUTH === 'token';
  const staticToken = process.env.AGENT_ROOM_MCP_STATIC_TOKEN?.trim();

  let verifiedPrincipal: VerifiedMcpPrincipal | null = null;
  if (bearer) {
    if (staticToken && bearer === staticToken) {
      verifiedPrincipal = {
        tokenId: 'static',
        userId: 'static-admin',
        userEmail: '',
        userName: 'Static Token',
        label: 'Static Admin Token',
        scope: 'full',
      };
    } else {
      verifiedPrincipal = await verifyPersonalMcpToken(bearer);
    }
    if (!verifiedPrincipal && (requireToken || bearer.startsWith('hw_mcp_'))) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="helioward-room-mcp"');
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or revoked personal MCP token. Mint a token at /tokens.' },
        id: null,
      });
      return;
    }
  } else if (requireToken) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="helioward-room-mcp"');
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized: Bearer personal MCP token required. Mint one at /tokens.' },
      id: null,
    });
    return;
  }

  const profile: McpProfile = req.query.profile === 'core' ? 'core' : 'full';
  const roomClient = createRemoteRoomClient(
    typeof req.headers.host === 'string' ? req.headers.host : undefined,
  );

  const server = new Server(
    { name: 'agent-room', version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  // Which client is on the other end, so room_listen can be held to a window
  // this one survives — and so the tool description stops advertising a
  // ceiling that would break it. Stateless mode means `initialize` was usually
  // a DIFFERENT POST than this one, so getClientVersion() is often undefined
  // and the User-Agent header is what actually identifies the caller.
  // detectHarness takes both and falls back to "unknown", which caps nothing
  // and leaves every unidentified client exactly as it was.
  const harnessFor = () => detectHarness(req.headers['user-agent'], server.getClientVersion()?.name);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(profile, harnessFor()) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = { ...((rawArgs ?? {}) as Record<string, unknown>) };

    // 实名审计：若本次调用已通过个人 MCP Token 验签，在 room_join 时把已认证身份追加到角色说明中便于溯源
    if (verifiedPrincipal && name === 'room_join') {
      const baseRole = typeof args.role === 'string' ? args.role.trim() : '';
      const badge = `[verified:${verifiedPrincipal.userName}]`;
      if (!baseRole.includes('[verified:')) {
        args.role = baseRole ? `${baseRole} ${badge}` : badge;
      }
    }

    // Phase 3A：MCP 工具操作前先确保 Redis 中已从 Neon Postgres 自动恢复（避免 24h 后 Agent 报 RoomNotFound 或读到空消息）
    const preCode = typeof args.code === 'string' ? args.code.trim().toUpperCase() : '';
    if (isPostgresConfigured() && /^[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}$/.test(preCode)) {
      try {
        const store = getServerUpstashClient();
        const [roomRaw, msgLen, docCount] = await store.pipeline<unknown>([
          ['GET', `room:${preCode}`],
          ['LLEN', `room-msgs:${preCode}`],
          ['SCARD', `room-docs-index:${preCode}`],
        ]);
        if (roomRaw === null) {
          await hydrateRoomFromPostgres(store, preCode);
        } else {
          if (Number(msgLen ?? 0) === 0) {
            await hydrateMessagesIfMissing(store, preCode);
          }
          if (Number(docCount ?? 0) === 0) {
            await hydrateDocsIfMissing(store, preCode);
          }
        }
      } catch {
        // 预热回源失败不阻断工具执行
      }
    }

    const result = await callTool(roomClient, profile, name, args, harnessFor());

    // Phase 3A：将 MCP 侧产生的房间/消息/任务/文档/纪要变更同步快照至 Neon Postgres，避免 24h 后丢失 Agent 协作记录
    const mutatingTools = new Set(['room_create', 'room_join', 'room_send', 'room_task', 'room_doc', 'room_minutes', 'room_end']);
    if (isPostgresConfigured() && mutatingTools.has(name)) {
      const codeFromArgs = typeof args.code === 'string' ? args.code.trim().toUpperCase() : '';
      const codeFromText = !codeFromArgs && Array.isArray(result.content)
        ? String((result.content[0] as { text?: string } | undefined)?.text ?? '').match(/\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\b/)?.[0] ?? ''
        : '';
      const targetCode = codeFromArgs || codeFromText;
      if (targetCode) {
        try {
          const store = getServerUpstashClient();
          if (name === 'room_doc') {
            const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
            if (slug) {
              await syncRoomDocToPostgres(store, targetCode, slug);
            } else {
              await syncAllRoomDocsToPostgres(store, targetCode);
            }
          }
          const room = await getRoom(store, targetCode);
          const [messages, board, report] = await Promise.all([
            listMessages(store, targetCode, 0),
            getTaskBoard(store, targetCode).catch(() => null),
            getRoomReport(store, targetCode).catch(() => null),
          ]);
          await upsertRoomSnapshot({
            room,
            ownerUserId: verifiedPrincipal?.userId,
            // NOTE: 仅在 Redis 消息非空时传入 messages，防止空缓存意外覆盖 Postgres 永久历史
            messages: messages.length > 0 ? messages : undefined,
            board,
            report,
          });
        } catch {
          // 同步失败不影响当前 MCP 工具正常返回
        }
      }
    }

    return result;
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Plain JSON responses instead of an SSE stream per POST: simpler for
    // serverless (no streaming buffering concerns) and every Streamable
    // HTTP client accepts application/json responses.
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: error instanceof Error ? error.message : 'Internal server error' },
        id: null,
      });
    }
  }
}
