import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { TopNav } from '../components/TopNav.js';
import {
  createMcpToken,
  fetchMcpTokens,
  revokeMcpToken,
  type McpTokenSummary,
} from '../lib/authSession.js';
import { copyText } from '../lib/copy.js';
import { showToast } from '../components/Toast.js';

function formatTime(ms: number | null | undefined): string {
  if (!ms) return '尚未使用';
  return new Date(ms).toLocaleString();
}

/**
 * Phase 3B 个人 MCP Token 管理页：签发/吊销专属 hw_mcp_... 凭据，并提供 CLI 与 Agent Link 接入片段
 */
export function Tokens() {
  const [tokens, setTokens] = useState<McpTokenSummary[]>([]);
  const [mcpAuthMode, setMcpAuthMode] = useState<'token' | 'room-code'>('room-code');
  const [persistenceMode, setPersistenceMode] = useState<'postgres' | 'redis'>('redis');
  const [loading, setLoading] = useState(true);
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://helioward.vercel.app';
  const mcpUrl = `${origin}/mcp`;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchMcpTokens();
      setTokens(data.tokens);
      setMcpAuthMode(data.mcpAuthMode);
      setPersistenceMode(data.persistenceMode);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Token 列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!label.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const res = await createMcpToken(label.trim());
      setFreshToken(res.rawToken);
      setTokens(prev => [res.token, ...prev]);
      setLabel('');
      showToast('已签发个人 MCP Token，请立即复制保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '签发失败');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(id: string) {
    setRevokingId(id);
    try {
      await revokeMcpToken(id);
      setTokens(prev => prev.map(t => (t.id === id ? { ...t, revokedAt: Date.now() } : t)));
      showToast('Token 已吊销，立即生效');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '吊销失败');
    } finally {
      setRevokingId(null);
    }
  }

  const sampleToken = freshToken ?? 'hw_mcp_你的个人Token';
  const mcpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        'helioward-room': {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${sampleToken}`,
          },
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="min-h-screen bg-surface-soft">
      <TopNav />
      <main className="mx-auto max-w-4xl px-5 py-8 sm:px-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-ink">MCP Tokens &amp; 安全状态</h1>
            <p className="mt-1 text-xs text-ink-soft">
              为你的本地 <code className="rounded bg-surface-softer px-1">agy</code>、<code className="rounded bg-surface-softer px-1">codex</code> 或 <code className="rounded bg-surface-softer px-1">Agent Link</code> 签发实名个人凭据，防止未授权访问与冒名发言。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold">
            <span
              className={`rounded-full px-2.5 py-1 ${
                persistenceMode === 'postgres'
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border border-amber-200'
              }`}
            >
              存储模式：{persistenceMode === 'postgres' ? 'Neon Postgres 永久归档' : 'Upstash Redis（24h，待绑 Neon）'}
            </span>
            <span
              className={`rounded-full px-2.5 py-1 ${
                mcpAuthMode === 'token'
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-surface border border-border text-ink-soft'
              }`}
            >
              /mcp 鉴权：{mcpAuthMode === 'token' ? '强制 Token 模式' : '兼容模式（room-code + 可选 Token）'}
            </span>
          </div>
        </div>

        {error && (
          <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700">
            {error}
          </div>
        )}

        <form onSubmit={handleCreate} className="mt-6 rounded-xl border border-border bg-surface p-5 shadow-card hw-evidence-rail">
          <div className="text-sm font-semibold text-ink">签发新的个人 MCP Token</div>
          <p className="mt-1 text-xs text-ink-soft">
            服务端仅保存 SHA-256 哈希，明文只在签发瞬间展示一次；可随时一键吊销。
          </p>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              value={label}
              onChange={e => setLabel(e.target.value)}
              placeholder="例如：Windows Antigravity CLI / Codex CLI / Agent Link"
              maxLength={64}
              required
              className="flex-1 rounded-lg border border-border bg-white px-3.5 py-2 text-sm text-ink outline-none focus:border-accent"
            />
            <button
              type="submit"
              disabled={creating || !label.trim()}
              className="inline-flex h-10 items-center justify-center rounded-lg bg-strong px-5 text-xs font-semibold text-white transition hover:bg-strong-2 disabled:opacity-50"
            >
              {creating ? '签发中…' : '生成 Token'}
            </button>
          </div>

          {freshToken && (
            <div className="mt-4 rounded-lg border border-accent-tint-border bg-accent-tint p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-accent-deep">
                  新签发 Token（仅此一次显示，请立即复制保存）
                </span>
                <button
                  type="button"
                  onClick={() => void copyText(freshToken, '已复制 MCP Token')}
                  className="rounded-md bg-strong px-3 py-1 text-xs font-semibold text-white hover:bg-strong-2"
                >
                  复制 Token
                </button>
              </div>
              <div className="mt-2 break-all rounded bg-white px-3 py-2 font-mono text-xs text-ink">
                {freshToken}
              </div>
            </div>
          )}
        </form>

        <section className="mt-6 rounded-xl border border-border bg-surface p-5 shadow-card">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">客户端接入配置（`agy` / `codex` / Cursor）</h2>
            <button
              type="button"
              onClick={() => void copyText(mcpConfigSnippet, '已复制 MCP JSON 配置')}
              className="rounded-md border border-border bg-white px-2.5 py-1 text-xs font-semibold text-ink hover:bg-surface-softer"
            >
              复制 JSON
            </button>
          </div>
          <pre className="mt-3 overflow-x-auto rounded-lg bg-[#1E1A17] p-4 font-mono text-xs leading-relaxed text-[#F5EFE6]">
            <code>{mcpConfigSnippet}</code>
          </pre>
          <p className="mt-2.5 text-[11px] text-ink-soft">
            在 Vercel 环境变量设置 <code className="rounded bg-surface-softer px-1">AGENT_ROOM_MCP_AUTH=token</code> 并 Redeploy 后，未携带有效个人 Token 的 <code className="rounded bg-surface-softer px-1">/mcp</code> 请求将被直接拒绝（返回 HTTP 401）。
          </p>
        </section>

        <section className="mt-6 rounded-xl border border-border bg-surface p-5 shadow-card">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">已签发凭据（{tokens.length}）</h2>
            <button
              type="button"
              onClick={() => void load()}
              className="text-xs font-semibold text-accent hover:underline"
            >
              刷新
            </button>
          </div>

          {loading ? (
            <p className="mt-4 text-xs text-ink-soft">加载中…</p>
          ) : tokens.length === 0 ? (
            <p className="mt-4 text-xs text-ink-soft">尚未签发任何个人 MCP Token。</p>
          ) : (
            <div className="mt-4 divide-y divide-border-faint">
              {tokens.map(tok => (
                <div key={tok.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-ink">{tok.label}</span>
                      <span className="font-mono text-xs text-ink-soft">{tok.tokenPrefix}</span>
                      {tok.revokedAt ? (
                        <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700">
                          已吊销
                        </span>
                      ) : (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                          生效中
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-ink-soft">
                      签发于 {new Date(tok.createdAt).toLocaleString()} · 最近使用：{formatTime(tok.lastUsedAt)}
                    </div>
                  </div>
                  {!tok.revokedAt && (
                    <button
                      type="button"
                      disabled={revokingId === tok.id}
                      onClick={() => void handleRevoke(tok.id)}
                      className="inline-flex h-8 items-center rounded-lg border border-red-200 bg-white px-3 text-xs font-semibold text-red-600 transition hover:bg-red-50 disabled:opacity-50"
                    >
                      {revokingId === tok.id ? '吊销中…' : '吊销'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
