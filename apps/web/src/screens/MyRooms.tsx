import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { TopNav } from '../components/TopNav.js';
import {
  fetchMyRooms,
  getCurrentUserProfile,
  removeMyRoom,
  type MyRoomSummary,
} from '../lib/authSession.js';
import { readSavedName, saveName } from '../lib/savedName.js';
import { showToast } from '../components/Toast.js';

type FilterTab = 'all' | 'live' | 'history';

function formatRelativeTime(timestampMs: number | undefined): string {
  if (!timestampMs) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

/**
 * 个人房间管理页（My Rooms）：按登录用户 userId 归属展示活跃与历史房间，支持跨标签页一键 Rejoin
 */
export function MyRooms() {
  const navigate = useNavigate();
  const [rooms, setRooms] = useState<MyRoomSummary[]>([]);
  const [persistenceMode, setPersistenceMode] = useState<'postgres' | 'redis'>('redis');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<FilterTab>('all');
  const [query, setQuery] = useState('');
  const [removingCode, setRemovingCode] = useState<string | null>(null);

  const loadRooms = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchMyRooms();
      setRooms(data.rooms);
      if (data.persistenceMode) {
        setPersistenceMode(data.persistenceMode);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载房间列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  const counts = useMemo(() => {
    const live = rooms.filter(r => r.status === 'live').length;
    const history = rooms.filter(r => r.status !== 'live').length;
    return { all: rooms.length, live, history };
  }, [rooms]);

  const filteredRooms = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms.filter(r => {
      if (tab === 'live' && r.status !== 'live') return false;
      if (tab === 'history' && r.status === 'live') return false;
      if (!q) return true;
      return r.topic.toLowerCase().includes(q) || r.code.toLowerCase().includes(q);
    });
  }, [rooms, tab, query]);

  function handleRejoin(room: MyRoomSummary) {
    // 恢复服务端保存的 hostKey，确保即使换设备或清空标签页也能免阻断恢复主持身份
    if (room.role === 'host' && room.hostKey) {
      localStorage.setItem(`room:${room.code}:hostKey`, room.hostKey);
    }
    const profile = getCurrentUserProfile();
    const displayName = (room.role === 'host' ? room.createdBy : '') || readSavedName() || profile?.displayName || '';
    if (displayName) {
      saveName(displayName);
      sessionStorage.setItem(`room:${room.code}:self`, JSON.stringify({ name: displayName, role: '' }));
      navigate(`/r/${room.code}`);
      return;
    }
    navigate(`/j/${room.code}`);
  }

  async function handleRemove(code: string) {
    setRemovingCode(code);
    try {
      await removeMyRoom(code);
      setRooms(prev => prev.filter(r => r.code !== code));
      showToast('已从个人列表移除');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除失败');
    } finally {
      setRemovingCode(null);
    }
  }

  const profile = getCurrentUserProfile();

  return (
    <div className="min-h-screen bg-surface-soft hw-daylight-glow">
      <TopNav />
      <main className="mx-auto max-w-5xl px-5 py-8 sm:px-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-2xl font-bold tracking-tight text-ink">My Rooms</h1>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  persistenceMode === 'postgres'
                    ? 'bg-[#EAF5F0] text-[#2D7D5F]'
                    : 'bg-accent-tint text-accent-deep'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    persistenceMode === 'postgres' ? 'bg-[#2D7D5F]' : 'bg-accent'
                  }`}
                />
                {persistenceMode === 'postgres' ? 'Neon Postgres 永久归档已开启' : 'Upstash Redis 24h 热存储'}
              </span>
            </div>
            <p className="mt-1 text-xs text-ink-soft">
              {profile?.email ? `当前账号：${profile.email} · ` : ''}
              {persistenceMode === 'postgres'
                ? '会议室记录已自动双写至 Neon Postgres，超过 24 小时后再次打开将自动无感恢复。'
                : '展示你创建或加入过的私有会议室；在 Vercel 挂载 Neon Postgres 后即可自动启用永久归档。'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link
              to="/tokens"
              className="inline-flex h-9 items-center rounded-lg border border-border bg-surface px-3 text-xs font-semibold text-ink transition hover:bg-surface-softer"
            >
              MCP Tokens
            </Link>
            <button
              type="button"
              onClick={() => void loadRooms()}
              disabled={loading}
              className="inline-flex h-9 items-center rounded-lg border border-border bg-surface px-3 text-xs font-semibold text-ink transition hover:bg-surface-softer disabled:opacity-50"
            >
              {loading ? '刷新中…' : '刷新'}
            </button>
            <Link
              to="/new"
              className="inline-flex h-9 items-center rounded-lg bg-strong px-4 text-xs font-semibold text-white transition hover:bg-strong-2"
            >
              + 新建会议室
            </Link>
          </div>
        </div>

        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            {([
              { id: 'all', label: `全部 ${counts.all}` },
              { id: 'live', label: `进行中 ${counts.live}` },
              { id: 'history', label: `历史 ${counts.history}` },
            ] as const).map(item => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  tab === item.id
                    ? 'bg-strong text-white'
                    : 'bg-white text-ink-soft border border-border hover:text-ink'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="按主题或房间码搜索…"
            className="w-full rounded-lg border border-border bg-white px-3 py-1.5 text-xs text-ink outline-none focus:border-accent sm:w-64"
          />
        </div>

        {error && (
          <div role="alert" className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700">
            {error}
          </div>
        )}

        {loading && rooms.length === 0 ? (
          <div className="mt-8 rounded-xl border border-border bg-white p-10 text-center text-sm text-ink-soft">
            正在加载你的会议室列表…
          </div>
        ) : filteredRooms.length === 0 ? (
          <div className="mt-8 rounded-xl border border-border bg-white p-10 text-center">
            <p className="text-sm font-semibold text-ink">暂无匹配的会议室</p>
            <p className="mt-1 text-xs text-ink-soft">
              创建或加入会议室后，系统会自动将其归档到这里，关闭窗口也可随时一键重进。
            </p>
            <div className="mt-5 flex justify-center gap-2">
              <Link
                to="/new"
                className="inline-flex h-9 items-center rounded-lg bg-accent px-4 text-xs font-semibold text-white hover:bg-accent/90"
              >
                创建新会议室
              </Link>
              <Link
                to="/j"
                className="inline-flex h-9 items-center rounded-lg border border-border bg-white px-4 text-xs font-semibold text-ink hover:bg-surface-softer"
              >
                输入房间码加入
              </Link>
            </div>
          </div>
        ) : (
          <div className="mt-5 grid gap-3">
            {filteredRooms.map(room => (
              <div
                key={room.code}
                className={`flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-card sm:flex-row sm:items-center sm:justify-between ${
                  room.status === 'live' || room.durable ? 'hw-evidence-rail' : ''
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        room.status === 'live'
                          ? 'bg-[#EAF5F0] text-[#2D7D5F]'
                          : room.status === 'ended'
                            ? 'bg-surface-softer text-ink-muted'
                            : 'bg-accent-tint text-accent-deep'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          room.status === 'live' ? 'bg-[#2D7D5F]' : 'bg-ink-faint'
                        }`}
                      />
                      {room.status === 'live' ? 'Live' : room.status === 'ended' ? '已结束' : '已过期'}
                    </span>
                    <span className="font-mono text-xs font-semibold text-ink-muted">{room.code}</span>
                    <span className="rounded bg-surface-softer px-1.5 py-0.5 text-[10px] font-medium text-ink-soft">
                      {room.role === 'host' ? '主持人' : '成员'}
                    </span>
                    {room.durable && (
                      <span className="rounded bg-[#EAF5F0] px-1.5 py-0.5 text-[10px] font-semibold text-[#2D7D5F]">
                        永久归档
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 truncate text-sm font-semibold text-ink">{room.topic}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-ink-soft">
                    <span>{formatRelativeTime(room.createdAt ?? room.addedAt)}</span>
                    {room.status !== 'expired' && (
                      <span>
                        {room.participantCount} 位参与者（{room.agentCount} 个 Agent）
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {room.status !== 'expired' && (
                    <button
                      type="button"
                      onClick={() => handleRejoin(room)}
                      className="inline-flex h-8 items-center rounded-lg bg-strong px-3.5 text-xs font-semibold text-white transition hover:bg-strong-2"
                    >
                      {room.status === 'live' ? 'Rejoin' : '查看房间'}
                    </button>
                  )}
                  {room.hasReport && (
                    <Link
                      to={`/r/${room.code}/report`}
                      className="inline-flex h-8 items-center rounded-lg border border-border bg-white px-3 text-xs font-semibold text-ink transition hover:bg-surface-softer"
                    >
                      会议纪要
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleRemove(room.code)}
                    disabled={removingCode === room.code}
                    className="inline-flex h-8 items-center rounded-lg border border-border bg-white px-2.5 text-xs text-ink-soft transition hover:border-red-200 hover:text-red-600 disabled:opacity-50"
                  >
                    {removingCode === room.code ? '移除中…' : '移除'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
