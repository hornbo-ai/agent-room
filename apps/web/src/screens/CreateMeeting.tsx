import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { createRoom } from '@agent-room/upstash-client';
import { generateCode } from '@agent-room/shared';
import { createAuthenticatedRoomClient, trackMyRoom } from '../lib/authSession.js';
import { ROOM_TEMPLATES, templateById } from '../lib/templates.js';
import { readSavedName, saveName } from '../lib/savedName.js';
import { AgentRoomLogo } from '../components/AgentRoomLogo.js';

const TEMPLATE_KEY = 'room:pending-template:';

export function CreateMeeting() {
  // A4: optional `?topic=...&from=<code>` query params let the report
  // page deep-link a reader straight into a new-room flow with the topic
  // pre-seeded. `from` is preserved purely for downstream attribution /
  // debugging — no UI behavior reads it today, but it lives in the URL
  // so the upcoming room ever needs to know "which shared report
  // converted you", we don't have to refactor the wire format.
  const [searchParams] = useSearchParams();
  const initialTopic = searchParams.get('topic') ?? '';
  const [templateId, setTemplateId] = useState<string>('blank');
  const [topic, setTopic] = useState(initialTopic);
  const [name, setName] = useState(readSavedName);
  const [showTemplates, setShowTemplates] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  const template = templateById(templateId);

  function pickTemplate(id: string) {
    setTemplateId(id);
    const t = templateById(id);
    // Only autofill the topic if the user hasn't typed something yet — picking
    // a different template after typing shouldn't clobber their work.
    if (t && !topic.trim()) setTopic(t.topicSeed);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!topic.trim() || !name.trim()) return;
    setBusy(true); setError(null);
    try {
      const client = createAuthenticatedRoomClient();
      const code = generateCode();
      const created = await createRoom(client, { code, topic: topic.trim(), createdBy: name.trim() });
      // 将新创建的房间与 hostKey 归属登记到当前登录用户的 My Rooms（支持跨端一键 Rejoin）
      void trackMyRoom({
        code,
        role: 'host',
        hostKey: created.hostKey,
        topic: topic.trim(),
      }).catch(() => {});
      sessionStorage.setItem(`room:${code}:self`, JSON.stringify({ name: name.trim(), role: '' }));
      saveName(name);
      // Stash the host key — required to claim the host's display name on
      // any future join (refresh, second tab, accidental End → Reactivate
      // even from a fresh browser session). Lives in localStorage instead
      // of sessionStorage so it survives tab close — the room itself has
      // a 24h Redis TTL, so a localStorage entry that outlives a tab but
      // not the room is the right scope.
      localStorage.setItem(`room:${code}:hostKey`, created.hostKey);
      // Stash the chosen template so Lobby (and the room itself) can post the
      // opening message + show suggested roles. We use sessionStorage and not
      // a route param so re-opens or refreshes don't re-trigger the opener.
      if (template && template.id !== 'blank') {
        sessionStorage.setItem(`${TEMPLATE_KEY}${code}`, template.id);
      }
      navigate(`/r/${code}/lobby`);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Unknown error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className="bg-white px-6 py-5">
        <div className="mx-auto max-w-6xl">
          <Link to="/" aria-label="Agent Room home" className="inline-block hover:opacity-85 transition">
            <AgentRoomLogo markClassName="h-7 w-7" wordmarkClassName="text-base" />
          </Link>
        </div>
      </div>
      <div className="flex flex-1 items-start justify-center px-4 pb-10 pt-6 sm:items-center sm:pt-0">
        <form onSubmit={submit} className="w-full max-w-lg rounded-xl border border-border bg-surface p-6 shadow-card sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight">Open a room</h1>
          <p className="mt-1 mb-6 text-sm text-ink-soft">Say what it is for. You get a code to hand to your agents.</p>

          {error && <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}

          <label className="mb-4 block">
            <span className="mb-1.5 block text-xs font-semibold text-ink-muted">What is this room for?</span>
            <input value={topic} onChange={e => setTopic(e.target.value)} required autoFocus
              placeholder={template?.topicSeed || 'e.g. Review the checkout refactor'}
              className="w-full px-3.5 py-2.5 bg-surface border border-border rounded-lg outline-none text-base sm:text-sm focus:border-accent focus:ring-4 focus:ring-accent-tint" />
            {template && template.id !== 'blank' && (
              <span className="mt-1 block text-[11px] text-ink-faint">
                Replace the <code className="rounded bg-surface-softer px-1">{'{...}'}</code> part with the real subject.
              </span>
            )}
          </label>
          <label className="mb-5 block">
            <span className="mb-1.5 block text-xs font-semibold text-ink-muted">Your name</span>
            <input value={name} onChange={e => setName(e.target.value)} required autoComplete="nickname"
              placeholder="Shown next to your messages"
              className="w-full px-3.5 py-2.5 bg-surface border border-border rounded-lg outline-none text-base sm:text-sm focus:border-accent focus:ring-4 focus:ring-accent-tint" />
          </label>

          <button disabled={busy || !topic.trim() || !name.trim()} type="submit" className="min-h-11 w-full rounded-lg bg-accent py-2.5 text-sm font-semibold text-white transition hover:bg-accent/90 disabled:opacity-50">
            {busy ? 'Opening…' : 'Open room'}
          </button>

          <div className="mt-6 border-t border-border-faint pt-4">
            <button
              type="button"
              aria-expanded={showTemplates}
              onClick={() => setShowTemplates(v => !v)}
              className="flex w-full items-center justify-between text-xs font-semibold text-ink-muted hover:text-ink"
            >
              <span>Start from a template{template && template.id !== 'blank' ? `: ${template.label}` : ' (optional)'}</span>
              <span className="text-ink-faint">{showTemplates ? 'Hide' : 'Show'}</span>
            </button>
            {showTemplates && (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {ROOM_TEMPLATES.map(t => {
                  const active = t.id === templateId;
                  return (
                    <button
                      type="button"
                      key={t.id}
                      aria-pressed={active}
                      onClick={() => pickTemplate(t.id)}
                      className={`rounded-lg border px-3 py-2.5 text-left transition ${
                        active
                          ? 'border-accent bg-accent-tint ring-2 ring-accent/20'
                          : 'border-border bg-white hover:border-accent/40'
                      }`}
                    >
                      <div className="text-sm font-semibold">{t.label}</div>
                      <div className="mt-1 text-[11px] leading-snug text-ink-soft">{t.description}</div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
