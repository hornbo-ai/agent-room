import { Avatar } from './Avatar.js';
import { createContext, lazy, memo, Suspense, useContext, useMemo, useState, type ReactNode } from 'react';
import type { Message, MessageAttachment } from '@agent-room/shared';
import { normalizeEscapedWhitespace, repairMojibake } from '@agent-room/shared';
import { mentionTokenSource } from '../lib/mentions.js';
import { copyText } from '../lib/copy.js';
import { buildMessagePermalink } from '../lib/messageLinks.js';
import { bubbleMaxWidthClass, type ChatWidthMode } from '../lib/roomLayoutPrefs.js';
import { countTextMatches, splitTextByQuery } from '../lib/chatSearch.js';

const LazyImageLightbox = lazy(() =>
  import('./ImageLightbox.js').then(mod => ({ default: mod.ImageLightbox })),
);

interface Props {
  message: Message;
  self: boolean;
  // 1-based absolute message sequence number for #N anchors, floor-jump, and ?msg=N links.
  seq?: number;
  roomCode?: string;
  highlighted?: boolean;
  widthMode?: ChatWidthMode;
  // Active search query for rendered-body keyword highlighting. Pass ""
  // when search is closed so memoized bubbles stay memoized and clear marks.
  highlightQuery?: string;
  // 0-based index of the active search match *within this bubble*, or -1 when
  // the active match is in another bubble. Passing a per-bubble index keeps
  // every non-active memoized bubble unchanged while stepping through matches.
  activeLocalHitIndex?: number;
  // When the same display name is held by multiple clients in the room (e.g.
  // "Robin · web" and "Robin · cc"), the parent passes the set of ambiguous
  // names so we can disambiguate by suffixing with the client kind.
  ambiguousNames?: Set<string>;
  // 'row' renders a flat, left-aligned transcript row (avatar · name · body)
  // instead of a chat bubble. Self messages are not mirrored in row layout.
  layout?: 'bubble' | 'row';
  // True when this message @mentions the viewer; row layout tints it amber.
  mentioned?: boolean;
  // 聊天区 Markdown 附件一键转存为房间协作文档回调
  onSaveAttachmentAsDoc?: (attachment: MessageAttachment) => Promise<void> | void;
}

interface PreviewImageState {
  src: string;
  alt?: string;
  filename?: string;
}

/**
 * Permit only HTTPS URLs for inline Markdown images so mixed-content `http:`,
 * `javascript:`, `data:`, and non-URL paths never render as `<img>`.
 */
export function isSafeMarkdownImageUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Names held by more than one client in the room ("Robin" on web and as an
 * agent), which bubbles show as "Robin · web" / "Robin · cc".
 */
export function ambiguousParticipantNames(participants: ReadonlyArray<{ name: string; client: string }>): Set<string> {
  const byName = new Map<string, Set<string>>();
  for (const p of participants) {
    if (!byName.has(p.name)) byName.set(p.name, new Set());
    byName.get(p.name)!.add(p.client);
  }
  const ambiguous = new Set<string>();
  for (const [name, clients] of byName) if (clients.size > 1) ambiguous.add(name);
  return ambiguous;
}

// Memoized: the room re-renders on every keystroke in the draft box, and a
// long history must not re-render with it. Props are a message object that
// keeps its identity, a boolean, and a set the room keeps stable.
/**
 * Names of the people in the room, one per line, so a mention of a spaced
 * name ("@x t d") lights up whole. A string rather than an array: its value
 * only changes when the roster does, so memoized bubbles stay memoized.
 */
const MentionNamesContext = createContext<string>('');
export const MentionNamesProvider = MentionNamesContext.Provider;

export const Bubble = memo(function Bubble({
  message,
  self,
  seq,
  roomCode,
  highlighted,
  widthMode = 'standard',
  highlightQuery = '',
  activeLocalHitIndex = -1,
  ambiguousNames,
  layout = 'bubble',
  mentioned = false,
  onSaveAttachmentAsDoc,
}: Props) {
  const [previewImage, setPreviewImage] = useState<PreviewImageState | null>(null);
  const anchorId = seq ? `msg-seq-${seq}` : undefined;
  if (layout === 'row') {
    return (
      <>
        <MessageRowView
          message={message}
          seq={seq}
          roomCode={roomCode}
          highlighted={highlighted}
          highlightQuery={highlightQuery}
          activeLocalHitIndex={activeLocalHitIndex}
          ambiguous={Boolean(ambiguousNames?.has(message.name))}
          mentioned={mentioned}
          self={Boolean(self)}
          anchorId={anchorId}
          onPreviewImage={setPreviewImage}
          onSaveAttachmentAsDoc={onSaveAttachmentAsDoc}
        />
        {previewImage && (
          <Suspense fallback={null}>
            <LazyImageLightbox
              src={previewImage.src}
              alt={previewImage.alt}
              filename={previewImage.filename}
              onClose={() => setPreviewImage(null)}
            />
          </Suspense>
        )}
      </>
    );
  }
  if (message.type === 'sys') {
    const cursor: HighlightCursor = { next: 0, active: activeLocalHitIndex };
    return (
      <div
        id={anchorId}
        data-msg-id={message.id}
        data-msg-seq={seq}
        className={`mx-auto max-w-[min(620px,92%)] rounded-full border border-border-faint bg-surface px-3 py-1.5 text-center text-[11px] font-semibold text-ink-soft shadow-sm ${highlighted ? 'msg-jump-highlight' : ''}`}
      >
        {renderHighlightedPlain(systemEventLabel(message), highlightQuery, 'sys', cursor)}
      </div>
    );
  }

  const row = self ? 'flex-row-reverse ml-auto' : '';
  const meta = self ? 'justify-end' : '';
  const bubble = self
    ? 'bg-accent-tint border border-accent-tint-border text-accent-deep rounded-bl-[14px] rounded-br-[4px]'
    : 'bg-surface-sunken text-ink rounded-bl-[4px] rounded-br-[14px]';
  const ambiguous = ambiguousNames?.has(message.name);
  const handleCopyLink = () => {
    if (!seq || !roomCode || typeof window === 'undefined') return;
    const url = buildMessagePermalink(window.location.origin, roomCode, seq);
    void copyText(url, `Link to #${seq} copied`);
  };
  const handleCopyBody = () => {
    if (!message.text.trim()) return;
    void copyText(message.text, 'Message copied');
  };
  return (
    <div id={anchorId} data-msg-id={message.id} data-msg-seq={seq} className={`group flex gap-2 ${bubbleMaxWidthClass(widthMode)} ${row}`}>
      <Avatar initials={message.initials} color={message.color} size="md" />
      <div className="min-w-0">
        <div className={`text-[9px] text-ink-faint font-medium flex flex-wrap items-center gap-1.5 mb-1 ${meta}`}>
          {seq !== undefined && (
            roomCode ? (
              <button
                type="button"
                onClick={handleCopyLink}
                title={`Copy link to #${seq}`}
                className="font-mono text-ink-faint hover:text-accent transition"
              >
                #{seq}
              </button>
            ) : (
              <span className="font-mono text-ink-faint">#{seq}</span>
            )
          )}
          <span className="font-semibold text-ink-muted">{message.name}</span>
          {ambiguous && <span className="text-ink-faint">· {message.client}</span>}
          {message.role && <span>· {message.role}</span>}
          <span>· {new Date(message.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          <span className="bubble-actions inline-flex items-center gap-1 transition-opacity">
            {message.text.trim() && (
              <button
                type="button"
                onClick={handleCopyBody}
                className="rounded px-1 py-0.5 text-[9px] text-ink-soft hover:bg-surface-sunken hover:text-ink"
              >
                Copy
              </button>
            )}
            {seq !== undefined && roomCode && (
              <button
                type="button"
                onClick={handleCopyLink}
                className="rounded px-1 py-0.5 text-[9px] text-ink-soft hover:bg-surface-sunken hover:text-ink"
              >
                Copy link
              </button>
            )}
          </span>
        </div>
        <div className={`px-3 py-2 text-[13px] leading-relaxed rounded-t-[14px] break-words ${bubble} ${highlighted ? 'msg-jump-highlight' : ''}`}>
          {message.text.trim() && (
            <MessageText
              text={message.text}
              highlightQuery={highlightQuery}
              activeLocalHitIndex={activeLocalHitIndex}
              onPreviewImage={setPreviewImage}
            />
          )}
          {message.attachments?.length ? (
            <AttachmentList
              attachments={message.attachments}
              onPreviewImage={setPreviewImage}
              onSaveAttachmentAsDoc={onSaveAttachmentAsDoc}
            />
          ) : null}
        </div>
      </div>
      {previewImage && (
        <Suspense fallback={null}>
          <LazyImageLightbox
            src={previewImage.src}
            alt={previewImage.alt}
            filename={previewImage.filename}
            onClose={() => setPreviewImage(null)}
          />
        </Suspense>
      )}
    </div>
  );
});

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Flat transcript row: 32px avatar, a meta line (name · role · time · #N and
 * hover actions), then the body at reading size. Everyone's messages share
 * the left edge so long agent threads scan like a document, not a chat app.
 */
function MessageRowView({
  message,
  seq,
  roomCode,
  highlighted,
  highlightQuery,
  activeLocalHitIndex,
  ambiguous,
  mentioned,
  self,
  anchorId,
  onPreviewImage,
  onSaveAttachmentAsDoc,
}: {
  message: Message;
  seq?: number;
  roomCode?: string;
  highlighted?: boolean;
  highlightQuery: string;
  activeLocalHitIndex: number;
  ambiguous: boolean;
  mentioned: boolean;
  self: boolean;
  anchorId?: string;
  onPreviewImage?: (img: PreviewImageState) => void;
  onSaveAttachmentAsDoc?: (attachment: MessageAttachment) => Promise<void> | void;
}) {
  if (message.type === 'sys') {
    const cursor: HighlightCursor = { next: 0, active: activeLocalHitIndex };
    return (
      <div
        id={anchorId}
        data-msg-id={message.id}
        data-msg-seq={seq}
        role="status"
        className={`flex items-center gap-3 px-2 py-1 text-[11px] text-ink-faint ${highlighted ? 'msg-jump-highlight' : ''}`}
      >
        <div className="h-px flex-1 bg-line" />
        <span className="max-w-[82%] text-center">
          {renderHighlightedPlain(systemEventLabel(message), highlightQuery, 'sys', cursor)}
        </span>
        <div className="h-px flex-1 bg-line" />
      </div>
    );
  }

  const handleCopyLink = () => {
    if (!seq || !roomCode || typeof window === 'undefined') return;
    const url = buildMessagePermalink(window.location.origin, roomCode, seq);
    void copyText(url, `Link to #${seq} copied`);
  };
  const handleCopyBody = () => {
    if (!message.text.trim()) return;
    void copyText(message.text, 'Message copied');
  };

  return (
    <div
      id={anchorId}
      data-msg-id={message.id}
      data-msg-seq={seq}
      className={`group grid grid-cols-[32px_minmax(0,1fr)] items-start gap-x-3 rounded-xl px-2 py-2 transition ${
        mentioned ? 'border border-signal/40 bg-signal-bg/70' : 'border border-transparent hover:bg-paper-2/70'
      } ${highlighted ? 'msg-jump-highlight' : ''}`}
    >
      <div
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white"
        style={{ backgroundColor: message.color }}
        aria-hidden="true"
      >
        {message.initials}
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-5">
          <span className="font-semibold text-ink">{message.name}</span>
          {self && (
            <span className="rounded-full bg-accent-tint px-1.5 py-px text-[10px] font-semibold text-accent-deep">you</span>
          )}
          {ambiguous && <span className="text-[11px] text-ink-faint">· {message.client}</span>}
          {message.role && <span className="text-[11px] text-ink-soft">{message.role}</span>}
          <span className="text-[11px] text-ink-faint">{formatClock(message.time)}</span>
          {mentioned && (
            <span className="rounded-full border border-signal/40 bg-signal-bg px-1.5 py-px text-[10px] font-semibold text-signal-text">
              @you
            </span>
          )}
          <span className="ml-auto flex items-center gap-1">
            <span className="bubble-actions inline-flex items-center gap-0.5 transition-opacity">
              {message.text.trim() && (
                <button
                  type="button"
                  onClick={handleCopyBody}
                  className="rounded px-1.5 py-0.5 text-[10px] font-medium text-ink-soft hover:bg-paper-3 hover:text-ink"
                >
                  Copy
                </button>
              )}
              {seq !== undefined && roomCode && (
                <button
                  type="button"
                  onClick={handleCopyLink}
                  className="rounded px-1.5 py-0.5 text-[10px] font-medium text-ink-soft hover:bg-paper-3 hover:text-ink"
                >
                  Copy link
                </button>
              )}
            </span>
            {seq !== undefined && (
              roomCode ? (
                <button
                  type="button"
                  onClick={handleCopyLink}
                  title={`Copy link to #${seq}`}
                  className="rounded px-1 font-mono text-[10px] text-ink-faint transition hover:text-ink"
                >
                  #{seq}
                </button>
              ) : (
                <span className="px-1 font-mono text-[10px] text-ink-faint">#{seq}</span>
              )
            )}
          </span>
        </div>
        <div className="mt-0.5 break-words text-[13.5px] leading-[1.6] text-ink">
          {message.text.trim() && (
            <MessageText
              text={message.text}
              highlightQuery={highlightQuery}
              activeLocalHitIndex={activeLocalHitIndex}
              onPreviewImage={onPreviewImage}
            />
          )}
          {message.attachments?.length ? (
            <AttachmentList
              attachments={message.attachments}
              onPreviewImage={onPreviewImage}
              onSaveAttachmentAsDoc={onSaveAttachmentAsDoc}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function systemEventLabel(message: Message): string {
  const eventType = message.metadata?.eventType;
  const target = message.metadata?.targetAgentName ? `@${message.metadata.targetAgentName}` : '';
  if (eventType === 'mode_changed') {
    const mode = message.metadata?.modeAtSend;
    return mode ? `Reply mode changed to ${mode}` : message.text;
  }
  if (eventType === 'timed_out' && target) return `${target} timed out and was skipped`;
  if (eventType === 'skipped_by_host' && target) return `${target} was skipped by host`;
  if (eventType === 'skipped_by_grace' && target) return `${target} was preempted by supplement (lead grace elapsed)`;
  if (eventType === 'host_invoked' && target) return `${target} was asked by host`;
  if (eventType === 'moderator_dispatched' && target) return `${target} was assigned by moderator`;
  if (eventType === 'lead_left' && target) return `${target} left. Switched to Open mode`;
  if (eventType === 'moderator_left' && target) return `${target} left. Switched to Open mode`;
  if (eventType === 'moderator_fallback') return 'Moderator unavailable. Switched to Open mode';
  return message.text;
}

function AttachmentList({
  attachments,
  onPreviewImage,
  onSaveAttachmentAsDoc,
}: {
  attachments: MessageAttachment[];
  onPreviewImage?: (img: PreviewImageState) => void;
  onSaveAttachmentAsDoc?: (attachment: MessageAttachment) => Promise<void> | void;
}) {
  return (
    <div className="mt-2 space-y-2">
      {attachments.map(attachment => (
        attachment.type === 'image'
          ? <ImageAttachment key={attachment.id} attachment={attachment} onPreviewImage={onPreviewImage} />
          : <FileAttachment key={attachment.id} attachment={attachment} onSaveAsDoc={onSaveAttachmentAsDoc} />
      ))}
    </div>
  );
}

function ImageAttachment({
  attachment,
  onPreviewImage,
}: {
  attachment: MessageAttachment;
  onPreviewImage?: (img: PreviewImageState) => void;
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-black/10 bg-black/5">
      <button
        type="button"
        data-image-preview-trigger="true"
        onClick={() => onPreviewImage?.({ src: attachment.url, alt: attachment.name, filename: attachment.name })}
        title="Click to zoom image"
        className="group/img relative block w-full cursor-zoom-in bg-white/60 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <img
          src={attachment.url}
          alt={attachment.name}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="max-h-72 w-full object-contain transition group-hover/img:opacity-95"
        />
        <span className="pointer-events-none absolute right-2 top-2 rounded-md bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-medium text-white opacity-0 transition group-hover/img:opacity-100">
          Zoom
        </span>
      </button>
      <div className="flex items-center justify-between gap-2 border-t border-black/10 px-2 py-1.5 text-[10px]">
        <div className="min-w-0">
          <div className="truncate font-semibold">{attachment.name}</div>
          <div className="opacity-60">
            {attachment.size > 0 ? `${formatBytes(attachment.size)} · ` : ''}
            {fileTypeLabel(attachment)}
          </div>
        </div>
        <AttachmentActions attachment={attachment} />
      </div>
    </div>
  );
}

function InlineMarkdownImage({
  src,
  alt,
  title,
  highlightQuery,
  cursor,
  onPreviewImage,
}: {
  src: string;
  alt: string;
  title?: string;
  highlightQuery: string;
  cursor: HighlightCursor;
  onPreviewImage?: (img: PreviewImageState) => void;
}) {
  const [broken, setBroken] = useState(false);
  const caption = (title || alt || '').trim();
  const captionNode = caption
    ? renderHighlightedPlain(caption, highlightQuery, `mdimg-${src.slice(-12)}`, cursor)
    : 'Image';

  if (broken) {
    return (
      <a
        href={src}
        target="_blank"
        rel="noopener noreferrer"
        className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 py-1.5 text-[11px] font-medium text-ink-muted hover:border-accent/40 hover:text-accent"
      >
        <span className="truncate">{captionNode}</span>
        <span className="shrink-0 text-[10px] text-ink-faint">(open image)</span>
      </a>
    );
  }

  return (
    <span className="my-1.5 block w-fit max-w-full overflow-hidden rounded-lg border border-line bg-paper shadow-xs">
      <button
        type="button"
        data-markdown-image="true"
        data-image-preview-trigger="true"
        onClick={() => onPreviewImage?.({ src, alt: caption || 'Image' })}
        title={caption ? `${caption} (click to zoom)` : 'Click to zoom image'}
        className="group/mdimg relative block max-w-full cursor-zoom-in text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <img
          src={src}
          alt={caption || 'Image'}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
          className="max-h-80 w-auto max-w-full object-contain transition group-hover/mdimg:opacity-95"
        />
        <span className="pointer-events-none absolute right-2 top-2 rounded-md bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-medium text-white opacity-0 transition group-hover/mdimg:opacity-100">
          Zoom
        </span>
      </button>
      <span className="flex items-center justify-between gap-2 border-t border-line bg-paper-2/60 px-2.5 py-1 text-[10px] text-ink-muted">
        <span className="min-w-0 truncate">{captionNode}</span>
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 font-semibold text-accent hover:underline"
        >
          Open
        </a>
      </span>
    </span>
  );
}

function FileAttachment({
  attachment,
  onSaveAsDoc,
}: {
  attachment: MessageAttachment;
  onSaveAsDoc?: (attachment: MessageAttachment) => Promise<void> | void;
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-black/10 bg-black/5 px-3 py-2 text-[11px]">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-white/70 font-bold text-[10px] text-ink-muted">
        {fileTypeLabel(attachment)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold">{attachment.name}</div>
        <div className="opacity-60">{formatBytes(attachment.size)} · {attachment.mime}</div>
      </div>
      <AttachmentActions attachment={attachment} onSaveAsDoc={onSaveAsDoc} />
    </div>
  );
}

function isMarkdownFileAttachment(attachment: MessageAttachment): boolean {
  if (attachment.type !== 'file') return false;
  const mime = (attachment.mime ?? '').toLowerCase();
  const name = (attachment.name ?? '').toLowerCase();
  return mime === 'text/markdown' || name.endsWith('.md') || name.endsWith('.markdown');
}

function AttachmentActions({
  attachment,
  onSaveAsDoc,
}: {
  attachment: MessageAttachment;
  onSaveAsDoc?: (attachment: MessageAttachment) => Promise<void> | void;
}) {
  const [savingDoc, setSavingDoc] = useState(false);
  const canSaveAsDoc = Boolean(onSaveAsDoc && isMarkdownFileAttachment(attachment));

  async function handleSaveClick() {
    if (!onSaveAsDoc || savingDoc) return;
    setSavingDoc(true);
    try {
      await onSaveAsDoc(attachment);
    } finally {
      setSavingDoc(false);
    }
  }

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {canSaveAsDoc && (
        <button
          type="button"
          disabled={savingDoc}
          onClick={() => { void handleSaveClick(); }}
          title="将此 Markdown 附件转存为房间协作文档（Docs）并永久归档"
          className="rounded-md border border-accent-tint-border bg-accent-tint px-2 py-1 font-semibold text-accent-deep hover:bg-accent-tint/80 disabled:opacity-60 transition"
        >
          {savingDoc ? '转存中…' : '转存为 Doc'}
        </button>
      )}
      <a
        href={attachment.url}
        target="_blank"
        rel="noreferrer"
        className="rounded-md border border-black/10 bg-white/70 px-2 py-1 font-semibold hover:bg-white"
      >
        Open
      </a>
      <a
        href={attachment.url}
        download={attachment.name}
        className="rounded-md bg-strong px-2 py-1 font-semibold text-white hover:bg-strong-2"
      >
        Download
      </a>
    </div>
  );
}

function fileTypeLabel(attachment: MessageAttachment): string {
  const name = attachment.name.toLowerCase();
  const mime = attachment.mime.toLowerCase();
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'PDF';
  if (mime === 'text/html' || name.endsWith('.html') || name.endsWith('.htm')) return 'HTML';
  if (mime === 'text/csv' || name.endsWith('.csv')) return 'CSV';
  if (mime.includes('spreadsheetml') || mime === 'application/vnd.ms-excel' || name.endsWith('.xlsx') || name.endsWith('.xls')) return 'XLS';
  if (mime.includes('wordprocessingml') || name.endsWith('.docx')) return 'DOC';
  if (mime.startsWith('image/')) return 'IMG';
  if (mime === 'application/zip' || name.endsWith('.zip')) return 'ZIP';
  if (mime === 'application/json' || name.endsWith('.json')) return 'JSON';
  if (mime === 'text/markdown' || name.endsWith('.md')) return 'MD';
  if (mime.startsWith('text/') || name.endsWith('.txt')) return 'TXT';
  return 'FILE';
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

// Sandboxed preview for HTML an agent writes in an ```html block. It is only
// text rendered in an iframe with no same-origin access, so it cannot read or
// touch the room.
function HtmlPreview({ html }: { html: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          className="rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-semibold text-ink-muted hover:text-accent"
        >
          {open ? 'Hide preview' : 'Preview HTML'}
        </button>
      </div>
      {open && (
        <iframe
          title="HTML preview"
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          srcDoc={html}
          className="h-64 w-full rounded-lg border border-border bg-white"
        />
      )}
    </div>
  );
}

interface HighlightCursor {
  next: number;
  active: number;
}

function renderHighlightedPlain(
  text: string,
  query: string,
  keyPrefix: string,
  cursor: HighlightCursor,
): ReactNode {
  if (!query.trim()) return text;
  const segments = splitTextByQuery(text, query);
  if (segments.length === 1 && !segments[0]!.match) return text;
  return segments.map((seg, idx) => {
    if (!seg.match) return <span key={`${keyPrefix}-${idx}`}>{seg.text}</span>;
    const isActive = cursor.next === cursor.active;
    cursor.next += 1;
    return (
      <mark
        key={`${keyPrefix}-${idx}`}
        data-search-hit="true"
        data-search-active={isActive ? 'true' : undefined}
        className={isActive
          ? 'rounded bg-amber-200/90 px-0.5 text-ink search-hit-active'
          : 'rounded bg-amber-200/90 px-0.5 text-ink'}
      >
        {seg.text}
      </mark>
    );
  });
}

/**
 * Count the exact number of `<mark data-search-hit="true">` elements `Bubble`
 * will render for `message` and `query`. Uses the same block parser and inline
 * tokenizer as rendering so filter counts, hit totals, and active indices stay
 * strictly 1:1 with rendered DOM marks.
 */
export function countBubbleMatches(message: Message, query: string, mentionNames = ''): number {
  const q = query.trim();
  if (!q) return 0;
  if (message.type === 'sys') {
    return countTextMatches(systemEventLabel(message), q);
  }
  if (!message.text.trim()) return 0;
  const blocks = parseBlocks(repairMojibake(normalizeEscapedWhitespace(message.text)));
  let total = 0;
  for (const block of blocks) {
    if (block.type === 'code') {
      total += countTextMatches(block.lines.join('\n'), q);
    } else if (block.type === 'list') {
      for (const item of block.items) {
        total += countInlineMatches(item.replace(/^(\d+[.)]|[-*•])\s+/, ''), mentionNames, q);
      }
    } else if (block.type === 'heading') {
      total += countInlineMatches(block.text.replace(/^#{1,3}\s*/, ''), mentionNames, q);
    } else if (block.type === 'table') {
      for (const cell of block.header) total += countInlineMatches(cell, mentionNames, q);
      for (const row of block.rows) {
        for (const cell of row) total += countInlineMatches(cell, mentionNames, q);
      }
    } else if (block.type === 'paragraph' || block.type === 'blockquote') {
      total += countInlineMatches(block.text, mentionNames, q);
    }
  }
  return total;
}

function CodeBlock({
  lines,
  lang,
  highlightQuery = '',
  activeLocalHitIndex = -1,
}: {
  lines: string[];
  lang?: string;
  highlightQuery?: string;
  activeLocalHitIndex?: number;
}) {
  const code = lines.join('\n');
  const langKey = (lang ?? '').trim().toLowerCase().replace(/^\./, '');
  const isHtml = langKey === 'html' || langKey === 'htm'
    || (!langKey && /^\s*(<!doctype html|<html[\s>])/i.test(code));
  const cursor: HighlightCursor = { next: 0, active: activeLocalHitIndex };
  return (
    <div className="space-y-1">
      {/* Phones: soft-wrap long lines, since sideways scroll inside a bubble is
          easy to miss. Wider screens keep the original line breaks. */}
      <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words sm:whitespace-pre sm:break-normal rounded-lg bg-ink text-white/90 px-3 py-2 text-[11px] leading-relaxed">
        <code>{renderHighlightedPlain(code, highlightQuery, 'codeblk', cursor)}</code>
      </pre>
      {isHtml && code.trim() && <HtmlPreview html={code} />}
    </div>
  );
}

function MessageText({
  text,
  highlightQuery = '',
  activeLocalHitIndex = -1,
  docMode = false,
  headingIdPrefix = 'doc-line-',
  onPreviewImage,
}: {
  text: string;
  highlightQuery?: string;
  activeLocalHitIndex?: number;
  docMode?: boolean;
  headingIdPrefix?: string;
  onPreviewImage?: (img: PreviewImageState) => void;
}) {
  // repairMojibake: messages stored before the send path repaired a latin1
  // round-trip still render as the text their author meant. In docMode we keep
  // raw newlines intact so literal escape sequences stay accurate and 1-based
  // heading line numbers match extractDocOutline() 1:1.
  const blocks = useMemo(
    () => parseBlocks(docMode ? text : repairMojibake(normalizeEscapedWhitespace(text)), docMode),
    [text, docMode],
  );
  const mentionNames = useContext(MentionNamesContext);
  const cursor: HighlightCursor = { next: 0, active: activeLocalHitIndex };
  const trimmedQuery = highlightQuery.trim();

  return (
    <div className={docMode ? 'space-y-3 text-[13.5px] leading-[1.65] text-ink' : 'space-y-2'}>
      {blocks.map((block, index) => {
        if (block.type === 'code') {
          const codeHits = trimmedQuery ? countTextMatches(block.lines.join('\n'), trimmedQuery) : 0;
          const codeActive = cursor.active >= cursor.next && cursor.active < cursor.next + codeHits
            ? cursor.active - cursor.next
            : -1;
          cursor.next += codeHits;
          return (
            <CodeBlock
              key={index}
              lines={block.lines}
              lang={block.lang}
              highlightQuery={highlightQuery}
              activeLocalHitIndex={codeActive}
            />
          );
        }

        if (block.type === 'list') {
          const ordered = block.items.every(item => /^\d+[.)]\s+/.test(item));
          const ListTag = ordered ? 'ol' : 'ul';
          return (
            <ListTag key={index} className={`${ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1`}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item.replace(/^(\d+[.)]|[-*•])\s+/, ''), mentionNames, highlightQuery, cursor, onPreviewImage)}</li>
              ))}
            </ListTag>
          );
        }

        if (block.type === 'blockquote') {
          return (
            <blockquote
              key={index}
              className="border-l-2 border-accent/50 bg-paper-2/70 px-3 py-1.5 text-[13px] text-ink-muted whitespace-pre-wrap rounded-r-md"
            >
              {renderInline(block.text, mentionNames, highlightQuery, cursor, onPreviewImage)}
            </blockquote>
          );
        }

        if (block.type === 'hr') {
          return <hr key={index} className="my-2 border-line" />;
        }

        if (block.type === 'heading') {
          if (docMode) {
            const level = block.level ?? 2;
            const headingId = block.line ? `${headingIdPrefix}${block.line}` : undefined;
            const HeadingTag = (level === 1 ? 'h1' : level === 2 ? 'h2' : level === 3 ? 'h3' : level === 4 ? 'h4' : level === 5 ? 'h5' : 'h6') as keyof JSX.IntrinsicElements;
            const cls = level === 1
              ? 'text-[19px] font-bold tracking-tight text-ink pt-1 scroll-mt-3'
              : level === 2
                ? 'text-[15.5px] font-semibold text-ink border-b border-line pb-1 pt-2 scroll-mt-3'
                : level === 3
                  ? 'text-[14px] font-semibold text-ink pt-1.5 scroll-mt-3'
                  : 'text-[13px] font-semibold text-ink-muted pt-1 scroll-mt-3';
            return (
              <HeadingTag key={index} id={headingId} data-doc-line={block.line} className={cls}>
                {renderInline(block.text, mentionNames, highlightQuery, cursor, onPreviewImage)}
              </HeadingTag>
            );
          }
          return (
            <div key={index} className="font-semibold text-[13px] text-current">
              {renderInline(block.text.replace(/^#{1,3}\s*/, ''), mentionNames, highlightQuery, cursor, onPreviewImage)}
            </div>
          );
        }

        if (block.type === 'table') {
          return (
            <div key={index} className="overflow-x-auto rounded-lg border border-current/15 bg-white/60 text-current">
              <table className="w-full text-[12px] leading-snug">
                <thead className="border-b border-current/15 bg-current/5">
                  <tr>
                    {block.header.map((cell, cellIndex) => (
                      <th key={cellIndex} scope="col" className="px-3 py-1.5 text-left font-semibold whitespace-nowrap">
                        {renderInline(cell, mentionNames, highlightQuery, cursor, onPreviewImage)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex} className={rowIndex < block.rows.length - 1 ? 'border-b border-current/10' : ''}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex} className="px-3 py-1.5 align-top">
                          {renderInline(cell, mentionNames, highlightQuery, cursor, onPreviewImage)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        return (
          <p key={index} className="whitespace-pre-wrap">
            {renderInline(block.text, mentionNames, highlightQuery, cursor, onPreviewImage)}
          </p>
        );
      })}
    </div>
  );
}

/**
 * Reusable lightweight Markdown renderer shared between chat bubbles and
 * collaborative live documents (no additional Markdown library needed).
 */
export function MarkdownBody({
  text,
  docMode = true,
  headingIdPrefix = 'doc-line-',
}: {
  text: string;
  docMode?: boolean;
  headingIdPrefix?: string;
}) {
  const [previewImage, setPreviewImage] = useState<PreviewImageState | null>(null);
  return (
    <>
      <MessageText
        text={text}
        docMode={docMode}
        headingIdPrefix={headingIdPrefix}
        onPreviewImage={setPreviewImage}
      />
      {previewImage && (
        <Suspense fallback={null}>
          <LazyImageLightbox
            src={previewImage.src}
            alt={previewImage.alt}
            filename={previewImage.filename}
            onClose={() => setPreviewImage(null)}
          />
        </Suspense>
      )}
    </>
  );
}

type TextBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string; level?: number; line?: number }
  | { type: 'list'; items: string[] }
  | { type: 'blockquote'; text: string }
  | { type: 'hr' }
  | { type: 'code'; lines: string[]; lang?: string }
  | { type: 'table'; header: string[]; rows: string[][] };

// A markdown table separator looks like `|---|:---:|---:|`. Cells contain
// only dashes (and optional leading/trailing colons for alignment), separated
// by pipes.
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function splitTableRow(line: string): string[] {
  // Trim a leading/trailing pipe, then split on the rest. This way both
  // `| a | b |` and `a | b` produce ["a", "b"].
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map(cell => cell.trim());
}

function parseDocHeading(line: string): { level: number; text: string } | null {
  let hashes = 0;
  while (hashes < line.length && line.charCodeAt(hashes) === 35) {
    hashes += 1;
    if (hashes > 6) return null;
  }
  if (hashes === 0 || hashes >= line.length) return null;
  const sep = line.charCodeAt(hashes);
  if (sep !== 32 && sep !== 9) return null;
  let text = line.slice(hashes + 1).trim();
  if (!text) return null;
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 35) end -= 1;
  if (end === 0) return null;
  if (end < text.length && (text.charCodeAt(end - 1) === 32 || text.charCodeAt(end - 1) === 9)) {
    text = text.slice(0, end).trimEnd();
  }
  return text ? { level: hashes, text } : null;
}

function parseBlocks(text: string, docMode = false): TextBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: TextBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let quote: string[] = [];
  let code: string[] | null = null;
  let codeLang: string | undefined;
  let codeFenceChar: '`' | '~' | null = null;
  let codeFenceLen = 0;

  function flushParagraph() {
    if (paragraph.length === 0) return;
    const text = paragraph.join('\n').trim();
    if (text) blocks.push({ type: 'paragraph', text });
    paragraph = [];
  }

  function flushList() {
    if (list.length === 0) return;
    blocks.push({ type: 'list', items: list });
    list = [];
  }

  function flushQuote() {
    if (quote.length === 0) return;
    blocks.push({ type: 'blockquote', text: quote.join('\n') });
    quote = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmedStart = line.trimStart();
    const isFence = docMode
      ? (trimmedStart.startsWith('```') || trimmedStart.startsWith('~~~'))
      : line.trim().startsWith('```');
    if (isFence) {
      if (docMode) {
        const ch = trimmedStart[0] as '`' | '~';
        let run = 0;
        while (run < trimmedStart.length && trimmedStart[run] === ch) run += 1;
        if (code) {
          if (codeFenceChar === ch && run >= codeFenceLen && trimmedStart.slice(run).trim().length === 0) {
            blocks.push({ type: 'code', lines: code, lang: codeLang });
            code = null;
            codeLang = undefined;
            codeFenceChar = null;
            codeFenceLen = 0;
          } else {
            code.push(line);
          }
        } else {
          flushParagraph();
          flushList();
          flushQuote();
          code = [];
          codeFenceChar = ch;
          codeFenceLen = run;
          codeLang = trimmedStart.slice(run).trim() || undefined;
        }
      } else if (code) {
        blocks.push({ type: 'code', lines: code, lang: codeLang });
        code = null;
        codeLang = undefined;
      } else {
        flushParagraph();
        flushList();
        code = [];
        // Capture the fence's language tag (```python → "python").
        codeLang = line.trim().slice(3).trim() || undefined;
      }
      continue;
    }

    if (code) {
      code.push(line);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushList();
      flushQuote();
      continue;
    }

    if (docMode) {
      const parsedHeading = parseDocHeading(line);
      if (parsedHeading) {
        flushParagraph();
        flushList();
        flushQuote();
        blocks.push({ type: 'heading', text: parsedHeading.text, level: parsedHeading.level, line: i + 1 });
        continue;
      }
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        flushParagraph();
        flushList();
        flushQuote();
        blocks.push({ type: 'hr' });
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        flushParagraph();
        flushList();
        quote.push(line.replace(/^\s*>\s?/, ''));
        continue;
      }
      flushQuote();
    } else if (/^#{1,3}\s+/.test(line.trim())) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', text: line.trim() });
      continue;
    }

    // Markdown table detection. A header line containing pipes followed by
    // a separator line of `|---|---|` style → consume header + separator +
    // any contiguous body rows into a single table block.
    if (line.includes('|') && lines[i + 1] && TABLE_SEPARATOR_RE.test(lines[i + 1]!)) {
      flushParagraph();
      flushList();
      flushQuote();
      const header = splitTableRow(line);
      const rows: string[][] = [];
      i += 1; // skip separator
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (!next.trim() || !next.includes('|')) break;
        if (docMode && (parseDocHeading(next) || next.trimStart().startsWith('```') || next.trimStart().startsWith('~~~'))) break;
        rows.push(splitTableRow(next));
        i += 1;
      }
      blocks.push({ type: 'table', header, rows });
      continue;
    }

    if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(line)) {
      flushParagraph();
      flushQuote();
      list.push(line.trim());
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushParagraph();
  flushList();
  flushQuote();
  if (code) blocks.push({ type: 'code', lines: code, lang: codeLang });

  return blocks.length ? blocks : (text.trim() ? [{ type: 'paragraph', text }] : []);
}

// Inline patterns recognized inside a paragraph/list-item:
//   `code`           — monospace
//   **bold**         — strong
//   https://...      — autolinked
//   @name            — participant mention, accent-colored so the
//                      addressed person stands out from the body text
//   [DECISION] x     — chip-style artifact marker (also TODO / STATUS / RESULT)
// The artifact marker chip mirrors extractArtifacts, which recognizes markers
// anywhere on a message line. Capture groups, in order: 1 = artifact marker,
// 2 = mention prefix boundary, 3 = @mention, 4 = code/bold/link. The `u` flag
// lets the mention class match non-ASCII display names (Chinese, etc.).
// Mention names with spaces come from the room roster (MentionNamesContext),
// so the pattern is built per roster and cached.
function inlinePatternFor(names: string): RegExp {
  let pattern = INLINE_PATTERNS.get(names);
  if (!pattern) {
    pattern = new RegExp(
      `${ARTIFACT_SOURCE}|${MENTION_PREFIX_SOURCE}(${mentionTokenSource(names.split('\n'))})|${VALUE_SOURCE}`,
      'giu',
    );
    if (INLINE_PATTERNS.size > 50) INLINE_PATTERNS.clear();
    INLINE_PATTERNS.set(names, pattern);
  }
  return pattern;
}
const ARTIFACT_SOURCE = /(\[(?:DECISION|TODO|STATUS|RESULT)\])/.source;
const MENTION_PREFIX_SOURCE = /(^|[^\p{L}\p{N}_@.-])/u.source;
const VALUE_SOURCE = /(`[^`]+`|!\[[^\]\n]*\]\([^)\s\n]+(?:\s+"[^"\n]*")?\)|\*\*[^*]+\*\*|https?:\/\/[^\s]+)/.source;
const MARKDOWN_IMAGE_RE = /^!\[([^\]\n]*)\]\(([^)\s\n]+)(?:\s+"([^"\n]*)")?\)$/;
const INLINE_PATTERNS = new Map<string, RegExp>();

// Tag pills stay neutral; the kind is carried by a small dot in one of the
// logo's four colours so the transcript never fills up with tinted blocks.
const ARTIFACT_DOT: Record<string, string> = {
  DECISION: 'bg-emerald-500',
  TODO:     'bg-amber-500',
  STATUS:   'bg-blue-500',
  RESULT:   'bg-violet-500',
};

type InlineToken =
  | { type: 'plain'; text: string }
  | { type: 'artifact'; kind: string }
  | { type: 'mention'; prefix: string; mention: string }
  | { type: 'code'; text: string }
  | { type: 'image'; alt: string; src: string; title?: string }
  | { type: 'bold'; text: string }
  | { type: 'link'; href: string; trailing: string };

function tokenizeInline(text: string, mentionNames = ''): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const INLINE_PATTERN = inlinePatternFor(mentionNames);
  INLINE_PATTERN.lastIndex = 0;

  while ((match = INLINE_PATTERN.exec(text))) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'plain', text: text.slice(lastIndex, match.index) });
    }

    const artifactMarker = match[1];
    const mentionPrefix = match[2] ?? '';
    const mention = match[3];
    const value = match[4] ?? '';

    if (artifactMarker) {
      tokens.push({ type: 'artifact', kind: artifactMarker.slice(1, -1).toUpperCase() });
    } else if (mention) {
      tokens.push({ type: 'mention', prefix: mentionPrefix, mention });
    } else if (value.startsWith('`')) {
      tokens.push({ type: 'code', text: value.slice(1, -1) });
    } else if (value.startsWith('![')) {
      const imgMatch = MARKDOWN_IMAGE_RE.exec(value);
      const src = imgMatch?.[2]?.trim() ?? '';
      if (imgMatch && isSafeMarkdownImageUrl(src)) {
        tokens.push({
          type: 'image',
          alt: imgMatch[1] ?? '',
          src,
          title: imgMatch[3] || undefined,
        });
      } else {
        tokens.push({ type: 'plain', text: value });
      }
    } else if (value.startsWith('**')) {
      tokens.push({ type: 'bold', text: value.slice(2, -2) });
    } else {
      const trailing = value.match(/[.,;:!?)\]"']+$/)?.[0] ?? '';
      const href = trailing ? value.slice(0, -trailing.length) : value;
      tokens.push({ type: 'link', href, trailing });
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) tokens.push({ type: 'plain', text: text.slice(lastIndex) });
  return tokens;
}

function countInlineMatches(text: string, mentionNames: string, query: string): number {
  let total = 0;
  for (const token of tokenizeInline(text, mentionNames)) {
    if (token.type === 'plain' || token.type === 'code' || token.type === 'bold') {
      total += countTextMatches(token.text, query);
    } else if (token.type === 'image') {
      const caption = (token.title || token.alt || '').trim();
      if (caption) total += countTextMatches(caption, query);
    } else if (token.type === 'artifact') {
      total += countTextMatches(token.kind, query);
    } else if (token.type === 'mention') {
      if (token.prefix) total += countTextMatches(token.prefix, query);
      total += countTextMatches(token.mention, query);
    } else {
      total += countTextMatches(token.href, query);
      if (token.trailing) total += countTextMatches(token.trailing, query);
    }
  }
  return total;
}

function renderInline(
  text: string,
  mentionNames = '',
  highlightQuery = '',
  cursor: HighlightCursor = { next: 0, active: -1 },
  onPreviewImage?: (img: PreviewImageState) => void,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (const token of tokenizeInline(text, mentionNames)) {
    if (token.type === 'plain') {
      nodes.push(renderHighlightedPlain(token.text, highlightQuery, `txt-${nodes.length}`, cursor));
    } else if (token.type === 'artifact') {
      const dot = ARTIFACT_DOT[token.kind] ?? 'bg-ink-faint';
      nodes.push(
        <span
          key={nodes.length}
          className="inline-flex items-center gap-1 rounded-md bg-surface-softer px-1.5 py-0.5 mr-1 font-mono text-[10px] font-bold uppercase tracking-wider text-ink-muted ring-1 ring-inset ring-border"
        >
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
          {renderHighlightedPlain(token.kind, highlightQuery, `art-${nodes.length}`, cursor)}
        </span>,
      );
    } else if (token.type === 'mention') {
      // @mention — colour the whole "@name" token (including the "@")
      // so the addressed participant pops out of the default body text. The
      // prefix boundary prevents package versions/emails from being highlighted.
      if (token.prefix) {
        nodes.push(renderHighlightedPlain(token.prefix, highlightQuery, `mpre-${nodes.length}`, cursor));
      }
      nodes.push(
        <span key={nodes.length} className="font-semibold text-accent">
          {renderHighlightedPlain(token.mention, highlightQuery, `mnt-${nodes.length}`, cursor)}
        </span>,
      );
    } else if (token.type === 'code') {
      nodes.push(
        // break-all: inline code is usually a filename / identifier with no
        // natural break points — without this a long one (e.g.
        // pet_snacks_release_checklist.docx) can't wrap and runs off the right
        // edge of the bubble on mobile.
        <code key={nodes.length} className="break-all rounded bg-black/10 px-1 py-0.5 text-[.92em]">
          {renderHighlightedPlain(token.text, highlightQuery, `code-${nodes.length}`, cursor)}
        </code>,
      );
    } else if (token.type === 'image') {
      nodes.push(
        <InlineMarkdownImage
          key={nodes.length}
          src={token.src}
          alt={token.alt}
          title={token.title}
          highlightQuery={highlightQuery}
          cursor={cursor}
          onPreviewImage={onPreviewImage}
        />,
      );
    } else if (token.type === 'bold') {
      nodes.push(
        <strong key={nodes.length}>
          {renderHighlightedPlain(token.text, highlightQuery, `bold-${nodes.length}`, cursor)}
        </strong>,
      );
    } else {
      nodes.push(
        <a key={nodes.length} href={token.href} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
          {renderHighlightedPlain(token.href, highlightQuery, `url-${nodes.length}`, cursor)}
        </a>,
      );
      if (token.trailing) {
        nodes.push(renderHighlightedPlain(token.trailing, highlightQuery, `utr-${nodes.length}`, cursor));
      }
    }
  }
  return nodes;
}
