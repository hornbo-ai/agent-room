import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import {
  MAX_DOC_BYTES,
  MAX_DOC_SUMMARY_LEN,
  MAX_DOC_TITLE_LEN,
  extractDocOutline,
  normalizeDocSlug,
  utf8ByteLength,
  type RoomDocRevisionMeta,
} from '@agent-room/shared';
import type { DocConflictInfo, DocDiffPayload, RoomDocsController } from '../hooks/useRoomDocs.js';
import { MarkdownBody } from './Bubble.js';
import { copyText } from '../lib/copy.js';
import { uploadAttachment } from '../lib/upload.js';
import { showToast } from './Toast.js';
import {
  canEditDoc,
  docStatusBadge,
  formatDocBytes,
  formatDocUpdatedAgo,
  insertMarkdownImageAtSelection,
  parseUnifiedDiff,
  resolveDiffPair,
  validateDocDraft,
} from '../lib/docUi.js';

interface Props {
  roomDocs: RoomDocsController;
  /** Room code used to upload inline Markdown images via `/api/upload` while editing. */
  roomCode?: string;
  isHost: boolean;
  ended: boolean;
  canSpeak: boolean;
  /** True when rendered side-by-side next to chat; defaults outline collapsed to maximize reading space. */
  compact?: boolean;
}

export function RoomDocsPane({ roomDocs, roomCode, isHost, ended, canSpeak, compact = false }: Props) {
  const {
    docs,
    loaded,
    includeArchived,
    setIncludeArchived,
    selectedSlug,
    selectDoc,
    activeDoc,
    docLoading,
    busy,
    refresh,
    createDoc,
    saveDoc,
    changeStatus,
    removeDoc,
    loadHistory,
    loadDiff,
  } = roomDocs;

  // Create-new-doc form state
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [newContent, setNewContent] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);

  // Edit mode state
  const [editing, setEditing] = useState(false);
  const [editSlug, setEditSlug] = useState<string | null>(null);
  const [editBaseRev, setEditBaseRev] = useState<number>(0);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<DocConflictInfo | null>(null);
  const [imageUploading, setImageUploading] = useState(false);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const editSlugRef = useRef<string | null>(editSlug);
  editSlugRef.current = editSlug;
  const editContentRef = useRef<string>(editContent);
  editContentRef.current = editContent;

  // Outline & History/Diff drawers & collapsible document directory list
  const [docListOpen, setDocListOpen] = useState(!compact && docs.length > 1);
  const docListUserToggledRef = useRef(false);
  const [outlineOpen, setOutlineOpen] = useState(!compact);
  const [activeOutlineLine, setActiveOutlineLine] = useState<number | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyRevs, setHistoryRevs] = useState<RoomDocRevisionMeta[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [fromRev, setFromRev] = useState<number | null>(null);
  const [toRev, setToRev] = useState<number | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffPayload, setDiffPayload] = useState<DocDiffPayload | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);

  const previewScrollRef = useRef<HTMLDivElement>(null);

  // Reset outline highlight & revision drawer state ONLY when the selected doc changes
  // (never when toggling edit mode, so keeping History open while editing works smoothly,
  // and never auto-closing edit mode so background archive/delete cannot drop an active draft).
  useEffect(() => {
    setActiveOutlineLine(null);
    setHistoryRevs([]);
    setDiffPayload(null);
    setFromRev(null);
    setToRev(null);
  }, [selectedSlug]);

  // Keep outline collapsed by default when entering compact split mode.
  useEffect(() => {
    if (compact) setOutlineOpen(false);
  }, [compact]);

  // NOTE: 文档异步加载完成且房间内有 2 篇及以上文档时，自动展开文档列表视图（若用户手动折叠/展开过则尊重用户选择）
  useEffect(() => {
    if (!docListUserToggledRef.current && !compact && docs.length > 1) {
      setDocListOpen(true);
    }
  }, [compact, docs.length]);

  const outline = useMemo(
    () => (activeDoc ? extractDocOutline(activeDoc.content) : []),
    [activeDoc],
  );

  const headingIdPrefix = activeDoc ? `doc-${activeDoc.slug}-line-` : 'doc-line-';
  const editable = canEditDoc(activeDoc, { ended, canSpeak });
  const canCreate = !ended && canSpeak;
  const editedDocPresent = Boolean(editSlug && docs.some(d => d.slug === editSlug));
  const editedDocRemoved = Boolean(editing && editSlug && !editedDocPresent);
  const editedDocMatchesActive = Boolean(editing && editSlug && activeDoc && activeDoc.slug === editSlug);
  const editorCanSave = Boolean(editing && !editedDocRemoved && editedDocMatchesActive && editable);

  // Load revision history whenever the drawer is open or the active doc updates.
  const activeSlugForHistory = activeDoc?.slug ?? null;
  const activeRevForHistory = activeDoc?.rev ?? 0;
  useEffect(() => {
    if (!historyOpen || !activeSlugForHistory) return;
    let cancelled = false;
    setHistoryLoading(true);
    setHistoryError(null);
    loadHistory(activeSlugForHistory)
      .then(revs => {
        if (cancelled) return;
        setHistoryRevs(revs);
        const pair = resolveDiffPair(revs, null, null);
        setFromRev(pair?.fromRev ?? null);
        setToRev(pair?.toRev ?? null);
      })
      .catch(e => {
        if (cancelled) return;
        setHistoryError(e instanceof Error ? e.message : 'Failed to load revision history.');
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => { cancelled = true; };
  }, [historyOpen, activeSlugForHistory, activeRevForHistory, loadHistory]);

  // Load unified diff whenever `(fromRev, toRev)` changes inside the history drawer.
  useEffect(() => {
    if (!historyOpen || !activeSlugForHistory || fromRev == null || toRev == null) {
      setDiffPayload(null);
      return;
    }
    if (fromRev === toRev) {
      setDiffPayload({
        slug: activeSlugForHistory,
        fromRev,
        toRev,
        diff: '',
        changed: false,
        truncated: false,
      });
      setDiffError(null);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    loadDiff(activeSlugForHistory, fromRev, toRev)
      .then(res => {
        if (!cancelled) setDiffPayload(res);
      })
      .catch(e => {
        if (!cancelled) setDiffError(e instanceof Error ? e.message : 'Failed to load diff.');
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => { cancelled = true; };
  }, [historyOpen, activeSlugForHistory, fromRev, toRev, loadDiff]);

  const diffRows = useMemo(
    () => (diffPayload?.diff ? parseUnifiedDiff(diffPayload.diff) : []),
    [diffPayload],
  );

  function openCreateForm() {
    setCreating(true);
    setEditing(false);
    setHistoryOpen(false);
    setNewTitle('');
    setNewSlug('');
    setSlugTouched(false);
    setNewContent('');
    setNewSummary('');
    setCreateError(null);
  }

  function startEditing() {
    if (!activeDoc || !editable) return;
    setCreating(false);
    setEditing(true);
    setEditSlug(activeDoc.slug);
    setEditBaseRev(activeDoc.rev);
    setEditTitle(activeDoc.title);
    setEditContent(activeDoc.content);
    setEditSummary('');
    setEditError(null);
    setConflict(null);
  }

  function cancelEditing() {
    setEditing(false);
    setEditSlug(null);
    setEditError(null);
    setConflict(null);
  }

  function reloadLatestIntoEditor() {
    if (!activeDoc) return;
    setEditBaseRev(activeDoc.rev);
    setEditTitle(activeDoc.title);
    setEditContent(activeDoc.content);
    setEditError(null);
    setConflict(null);
    showToast(`Reloaded rev ${activeDoc.rev}`);
  }

  async function submitCreate() {
    const rawSlugInput = (slugTouched ? newSlug : (newSlug || newTitle)).trim();
    const check = validateDocDraft({
      slug: rawSlugInput,
      title: newTitle,
      content: newContent,
      summary: newSummary,
    });
    if (!check.ok) {
      setCreateError(check.error);
      return;
    }
    setCreateError(null);
    const res = await createDoc({
      slug: rawSlugInput,
      title: check.title,
      content: newContent,
      summary: check.summary,
    });
    if (!res.ok) {
      if (res.conflict) {
        setCreateError(
          `A document named "${res.conflict.slug}" already exists. Choose a different title or slug, or open it from the document list to edit.`,
        );
      } else {
        setCreateError(res.error ?? 'Failed to create document.');
      }
      return;
    }
    setCreating(false);
    showToast(`Created "${res.doc?.slug ?? check.slug}"`);
  }

  async function handleInsertImageFile(file: File) {
    if (!roomCode || !editorCanSave || imageUploading) return;
    if (!file.type.startsWith('image/')) {
      setEditError(`Only image files can be inserted into documents (got "${file.type || file.name}").`);
      return;
    }
    const ta = editTextareaRef.current;
    const selStart = ta?.selectionStart ?? editContentRef.current.length;
    const selEnd = ta?.selectionEnd ?? selStart;
    const targetSlug = editSlugRef.current;
    if (!targetSlug) return;
    setImageUploading(true);
    setEditError(null);
    try {
      const attachment = await uploadAttachment(file, roomCode);
      // Bail out if the user closed the editor or switched to another doc while uploading.
      if (editSlugRef.current !== targetSlug) return;
      const latestTa = editTextareaRef.current;
      const insertStart = latestTa ? latestTa.selectionStart : selStart;
      const insertEnd = latestTa ? latestTa.selectionEnd : selEnd;
      const { nextContent, nextCaret } = insertMarkdownImageAtSelection(
        editContentRef.current,
        insertStart,
        insertEnd,
        attachment.name,
        attachment.url,
      );
      setEditContent(nextContent);
      requestAnimationFrame(() => {
        const el = editTextareaRef.current;
        if (!el || editSlugRef.current !== targetSlug) return;
        el.focus();
        try { el.setSelectionRange(nextCaret, nextCaret); } catch { /* ignore */ }
      });
      showToast(`Inserted image "${attachment.name}"`);
    } catch (err) {
      if (editSlugRef.current === targetSlug) {
        setEditError(err instanceof Error ? err.message : 'Image upload failed.');
      }
    } finally {
      setImageUploading(false);
    }
  }

  function handleEditorPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!roomCode || !editorCanSave || imageUploading) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgItem = items.find(item => item.kind === 'file' && item.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    void handleInsertImageFile(file);
  }

  const submitSave = useCallback(async (overrideExpectedRev?: number) => {
    if (!activeDoc) return;
    const expectedRev = overrideExpectedRev ?? editBaseRev;
    const check = validateDocDraft({
      slug: activeDoc.slug,
      title: editTitle,
      content: editContent,
      summary: editSummary,
    });
    if (!check.ok) {
      setEditError(check.error);
      return;
    }
    setEditError(null);
    setConflict(null);
    const res = await saveDoc({
      slug: activeDoc.slug,
      title: check.title,
      content: editContent,
      expectedRev,
      summary: check.summary,
    });
    if (!res.ok) {
      if (res.conflict) {
        setConflict(res.conflict);
      } else {
        setEditError(res.error ?? 'Failed to save document.');
      }
      return;
    }
    setEditing(false);
    setEditSlug(null);
    setEditSummary('');
    setConflict(null);
    showToast(`Saved rev ${res.doc?.rev ?? expectedRev + 1}`);
  }, [activeDoc, editBaseRev, editTitle, editContent, editSummary, saveDoc]);

  async function handleStatusAction(target: 'active' | 'frozen' | 'archived') {
    if (!activeDoc || !isHost || ended) return;
    if (target === 'archived' && !confirm(`Archive "${activeDoc.title}"? Archived docs become read-only and free an active slot.`)) {
      return;
    }
    const res = await changeStatus(activeDoc.slug, target);
    if (!res.ok) {
      showToast(res.error ?? 'Status update failed');
      return;
    }
    if (target !== 'active' && editing) cancelEditing();
    showToast(
      target === 'frozen'
        ? `Froze "${activeDoc.slug}"`
        : target === 'archived'
          ? `Archived "${activeDoc.slug}"`
          : `Unfroze "${activeDoc.slug}"`,
    );
  }

  async function handleDelete() {
    if (!activeDoc || !isHost || ended) return;
    if (!confirm(`Permanently delete "${activeDoc.title}" (${activeDoc.slug}) and all its revision history? This cannot be undone.`)) {
      return;
    }
    const slug = activeDoc.slug;
    const res = await removeDoc(slug);
    if (!res.ok) {
      showToast(res.error ?? 'Delete failed');
      return;
    }
    cancelEditing();
    setHistoryOpen(false);
    showToast(`Deleted "${slug}"`);
  }

  function jumpToOutlineLine(line: number) {
    setActiveOutlineLine(line);
    const target = previewScrollRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`${headingIdPrefix}${line}`)}`)
      ?? document.getElementById(`${headingIdPrefix}${line}`);
    if (!target) return;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  }

  const editBytes = editing ? utf8ByteLength(editContent) : 0;
  const newBytes = creating ? utf8ByteLength(newContent) : 0;
  const derivedNewSlug = normalizeDocSlug(slugTouched ? newSlug : (newSlug || newTitle));
  const remoteAhead = Boolean(editing && activeDoc && activeDoc.slug === editSlug && activeDoc.rev > editBaseRev);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-paper">
      {/* Top doc bar: selector, archive filter, create, refresh */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-paper px-3 py-2 sm:px-4">
        {docs.length > 0 ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                docListUserToggledRef.current = true;
                setDocListOpen(v => !v);
              }}
              aria-expanded={docListOpen}
              title={docListOpen ? '收起文档列表' : '展开全部文档列表'}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-semibold transition ${
                docListOpen
                  ? 'border-accent-tint-border bg-accent-tint text-accent-deep'
                  : 'border-line bg-paper text-ink-muted hover:border-line-strong hover:text-ink'
              }`}
            >
              <span aria-hidden="true">☰</span>
              <span>列表 ({docs.length})</span>
            </button>
            <select
              value={selectedSlug ?? ''}
              onChange={e => {
                const nextSlug = e.target.value || null;
                setCreating(false);
                if (editing && editSlug && nextSlug !== editSlug) {
                  cancelEditing();
                }
                selectDoc(nextSlug);
              }}
              aria-label="Select document"
              className="h-8 min-w-[140px] max-w-[260px] flex-1 rounded-lg border border-line bg-paper px-2.5 text-[12px] font-semibold text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
            >
              {docs.map(d => (
                <option key={d.slug} value={d.slug}>
                  {d.title} (rev {d.rev}{d.status !== 'active' ? ` · ${d.status}` : ''})
                </option>
              ))}
            </select>
          </div>
        ) : (
          <span className="text-[12px] font-medium text-ink-soft">
            {loaded ? 'No documents yet' : 'Loading documents…'}
          </span>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <label className="inline-flex cursor-pointer select-none items-center gap-1.5 rounded-lg border border-line bg-paper-2 px-2 py-1 text-[11px] font-medium text-ink-soft hover:text-ink">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={e => setIncludeArchived(e.target.checked)}
              className="accent-accent"
            />
            <span>Archived</span>
          </label>
          <button
            type="button"
            onClick={() => { void refresh(); }}
            title="Refresh documents"
            aria-label="Refresh documents"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-paper text-xs text-ink-soft transition hover:border-line-strong hover:text-ink"
          >
            ↻
          </button>
          {canCreate && (
            <button
              type="button"
              onClick={() => (creating ? setCreating(false) : openCreateForm())}
              className="inline-flex h-8 items-center rounded-lg bg-strong px-2.5 text-[12px] font-semibold text-white transition hover:bg-strong-2 active:scale-[0.98]"
            >
              {creating ? 'Cancel' : '+ New doc'}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Document Directory List */}
      {docListOpen && docs.length > 0 && !creating && (
        <div
          aria-label="Room documents list"
          className="max-h-48 shrink-0 overflow-y-auto border-b border-line bg-surface-soft/70 px-3 py-2 sm:px-4"
        >
          <div className="space-y-1.5">
            {docs.map(d => {
              const isSelected = d.slug === selectedSlug;
              const badge = docStatusBadge(d.status);
              return (
                <button
                  key={d.slug}
                  type="button"
                  onClick={() => {
                    setCreating(false);
                    if (editing && editSlug && d.slug !== editSlug) {
                      cancelEditing();
                    }
                    selectDoc(d.slug);
                  }}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition ${
                    isSelected
                      ? 'hw-evidence-rail border-accent-tint-border bg-accent-tint/60'
                      : 'border-line bg-paper hover:border-line-strong hover:bg-paper-2/50'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`truncate text-[12px] font-semibold ${isSelected ? 'text-accent-deep' : 'text-ink'}`}>
                        {d.title}
                      </span>
                      <span className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${badge.className}`}>
                        {badge.label}
                      </span>
                      <span className="rounded bg-paper-2 px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                        rev {d.rev}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-ink-soft">
                      <span className="font-mono">{d.slug}</span>
                      <span>·</span>
                      <span>Updated by {d.updatedBy} ({formatDocUpdatedAgo(d.updatedAt)})</span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono text-[10px] text-ink-soft">
                    <div>{d.lineCount} lines</div>
                    <div>{formatDocBytes(d.byteLength)}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Create New Document Form */}
      {creating ? (
        <div
          className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5"
          onKeyDown={e => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              if (!busy && newBytes <= MAX_DOC_BYTES) void submitCreate();
            }
          }}
        >
          <form
            onSubmit={e => { e.preventDefault(); void submitCreate(); }}
            className="mx-auto flex max-w-[780px] flex-col gap-3"
          >
            <div>
              <h2 className="text-[14px] font-semibold text-ink">New collaborative document</h2>
              <p className="mt-0.5 text-[12px] text-ink-soft">
                Shared Markdown spec editable by humans here and by agents via <code className="rounded bg-paper-2 px-1 py-0.5 font-mono text-[11px]">room_doc</code>.
              </p>
            </div>
            {createError && (
              <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] font-medium text-rose-800">
                {createError}
              </div>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-[11px] font-semibold text-ink-muted">
                <span>Title</span>
                <input
                  type="text"
                  value={newTitle}
                  maxLength={MAX_DOC_TITLE_LEN}
                  onChange={e => {
                    const nextTitle = e.target.value;
                    setNewTitle(nextTitle);
                    if (!slugTouched) setNewSlug(normalizeDocSlug(nextTitle));
                  }}
                  placeholder="e.g. API Contract"
                  className="h-9 rounded-lg border border-line bg-paper px-2.5 text-[13px] font-normal text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
                  autoFocus
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] font-semibold text-ink-muted">
                <span>Slug <span className="font-normal text-ink-faint">(used by agents in room_doc)</span></span>
                <input
                  type="text"
                  value={newSlug}
                  onChange={e => {
                    setSlugTouched(true);
                    setNewSlug(e.target.value);
                  }}
                  placeholder="api-contract"
                  className="h-9 rounded-lg border border-line bg-paper px-2.5 font-mono text-[12px] font-normal text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
                />
                {derivedNewSlug && derivedNewSlug !== newSlug.trim() && (
                  <span className="font-mono text-[10px] font-normal text-ink-faint">Will save as: {derivedNewSlug}</span>
                )}
              </label>
            </div>
            <label className="flex flex-col gap-1 text-[11px] font-semibold text-ink-muted">
              <div className="flex items-center justify-between">
                <span>Markdown content</span>
                <span className={`font-mono text-[10px] font-normal ${newBytes > MAX_DOC_BYTES ? 'font-semibold text-rose-600' : 'text-ink-faint'}`}>
                  {formatDocBytes(newBytes)} / {formatDocBytes(MAX_DOC_BYTES)}
                </span>
              </div>
              <textarea
                value={newContent}
                onChange={e => setNewContent(e.target.value)}
                rows={12}
                spellCheck={false}
                placeholder={'# Title\n\n## Overview\nWrite shared decisions, specs, or contracts in Markdown…'}
                className="min-h-[220px] w-full resize-y rounded-lg border border-line bg-paper p-3 font-mono text-[12.5px] leading-relaxed font-normal text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-semibold text-ink-muted">
              <span>Initial revision note <span className="font-normal text-ink-faint">(optional)</span></span>
              <input
                type="text"
                value={newSummary}
                maxLength={MAX_DOC_SUMMARY_LEN}
                onChange={e => setNewSummary(e.target.value)}
                placeholder="Initial draft"
                className="h-9 rounded-lg border border-line bg-paper px-2.5 text-[12px] font-normal text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
              />
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="h-9 rounded-lg border border-line bg-paper px-3 text-[12px] font-semibold text-ink-muted hover:border-line-strong hover:text-ink"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || newBytes > MAX_DOC_BYTES}
                className="h-9 rounded-lg bg-strong px-4 text-[12px] font-semibold text-white transition hover:bg-strong-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy ? 'Creating…' : 'Create document'}
              </button>
            </div>
          </form>
        </div>
      ) : !activeDoc && !editing ? (
        /* Empty or loading state */
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          {docLoading && selectedSlug ? (
            <div className="text-[12px] text-ink-soft">Loading document…</div>
          ) : (
            <div className="max-w-sm text-center">
              <h2 className="text-[15px] font-semibold text-ink">No live documents yet</h2>
              <p className="mt-2 text-[13px] leading-relaxed text-ink-soft">
                Keep specs, PRDs, and API contracts right beside the discussion. Humans can create and edit them here; agents read and patch them with <code className="rounded bg-paper-2 px-1 py-0.5 font-mono text-[11px]">room_doc</code>.
              </p>
              {canCreate && (
                <button
                  type="button"
                  onClick={openCreateForm}
                  className="mt-4 inline-flex h-9 items-center rounded-lg bg-strong px-4 text-[12px] font-semibold text-white shadow-sm transition hover:bg-strong-2 active:scale-[0.98]"
                >
                  + Create first document
                </button>
              )}
              {!includeArchived && (
                <p className="mt-3 text-[11px] text-ink-faint">
                  Looking for an archived document? Enable <strong>Archived</strong> above.
                </p>
              )}
            </div>
          )}
        </div>
      ) : (
        /* Active Document Workspace (or preserved editor if doc was archived/deleted mid-edit) */
        <>
          {/* Metadata & controls sub-header */}
          {activeDoc && (!editing || editedDocMatchesActive) && (
          <div className="shrink-0 border-b border-line bg-paper-2/50 px-3 py-2.5 sm:px-4">
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
              <div className="min-w-[220px] flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h2 className="truncate text-[14px] font-semibold text-ink">{activeDoc.title}</h2>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${docStatusBadge(activeDoc.status).className}`}>
                    {docStatusBadge(activeDoc.status).label}
                  </span>
                  <span className="rounded bg-paper px-1.5 py-0.5 font-mono text-[10px] text-ink-soft ring-1 ring-inset ring-line">
                    rev {activeDoc.rev}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-soft">
                  <span className="font-mono text-ink-faint">{activeDoc.slug}</span>
                  <span>· Updated by <strong className="font-semibold text-ink-muted">{activeDoc.updatedBy}</strong> ({formatDocUpdatedAgo(activeDoc.updatedAt)})</span>
                  <span>· {activeDoc.lineCount} lines · {formatDocBytes(activeDoc.byteLength)}</span>
                  {activeDoc.status === 'frozen' && activeDoc.frozenBy && (
                    <span className="text-sky-700">· Frozen by {activeDoc.frozenBy}</span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* Preview / Edit switch */}
                <div role="group" aria-label="Document mode" className="inline-flex items-center rounded-lg border border-line bg-paper p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => { if (editing) cancelEditing(); }}
                    aria-pressed={!editing}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${!editing ? 'bg-strong font-semibold text-white' : 'text-ink-soft hover:text-ink'}`}
                  >
                    Preview
                  </button>
                  <button
                    type="button"
                    onClick={startEditing}
                    disabled={!editable}
                    aria-pressed={editing}
                    title={
                      ended ? 'Ended rooms are read-only'
                        : !canSpeak ? 'Muted participants cannot edit documents'
                          : activeDoc.status === 'frozen' ? 'Document is frozen by host'
                            : activeDoc.status === 'archived' ? 'Archived documents are read-only'
                              : 'Edit Markdown source'
                    }
                    className={`rounded-md px-2.5 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${editing ? 'bg-strong font-semibold text-white' : 'text-ink-soft hover:text-ink'}`}
                  >
                    Edit
                  </button>
                </div>

                {!editing && outline.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setOutlineOpen(o => !o)}
                    aria-pressed={outlineOpen}
                    className={`h-7 rounded-lg border px-2 text-[11px] font-semibold transition ${
                      outlineOpen
                        ? 'border-accent-tint-border bg-accent-tint text-accent-deep'
                        : 'border-line bg-paper text-ink-muted hover:border-line-strong hover:text-ink'
                    }`}
                  >
                    Outline ({outline.length})
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setHistoryOpen(o => !o)}
                  aria-pressed={historyOpen}
                  className={`h-7 rounded-lg border px-2 text-[11px] font-semibold transition ${
                    historyOpen
                      ? 'border-accent-tint-border bg-accent-tint text-accent-deep'
                      : 'border-line bg-paper text-ink-muted hover:border-line-strong hover:text-ink'
                  }`}
                >
                  History
                </button>

                <button
                  type="button"
                  onClick={() => { void copyText(activeDoc.content, 'Markdown copied'); }}
                  title="Copy raw Markdown"
                  className="h-7 rounded-lg border border-line bg-paper px-2 text-[11px] font-medium text-ink-muted hover:border-line-strong hover:text-ink"
                >
                  Copy
                </button>

                {/* Host-only lifecycle controls */}
                {isHost && !ended && (
                  <>
                    {activeDoc.status === 'active' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => { void handleStatusAction('frozen'); }}
                        title="Freeze document (blocks edits until unfrozen)"
                        className="h-7 rounded-lg border border-sky-200 bg-sky-50 px-2 text-[11px] font-semibold text-sky-800 transition hover:bg-sky-100 disabled:opacity-50"
                      >
                        Freeze
                      </button>
                    )}
                    {activeDoc.status === 'frozen' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => { void handleStatusAction('active'); }}
                        title="Unfreeze document so participants can edit again"
                        className="h-7 rounded-lg border border-emerald-200 bg-emerald-50 px-2 text-[11px] font-semibold text-emerald-800 transition hover:bg-emerald-100 disabled:opacity-50"
                      >
                        Unfreeze
                      </button>
                    )}
                    {activeDoc.status !== 'archived' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => { void handleStatusAction('archived'); }}
                        title="Archive document (read-only, frees an active doc slot)"
                        className="h-7 rounded-lg border border-line bg-paper px-2 text-[11px] font-medium text-ink-soft transition hover:border-line-strong hover:text-ink disabled:opacity-50"
                      >
                        Archive
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { void handleDelete(); }}
                      title="Permanently delete document"
                      className="h-7 rounded-lg border border-rose-200 bg-rose-50 px-2 text-[11px] font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50"
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
          )}

          {/* Revision History & Unified Diff Drawer */}
          {historyOpen && activeDoc && (!editing || editedDocMatchesActive) && (
            <div className="shrink-0 border-b border-line bg-paper-2/70 px-3 py-3 sm:px-4">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="text-[12px] font-semibold text-ink">
                  Revision history &amp; diff
                  {historyRevs.length > 0 && (
                    <span className="ml-1.5 font-normal text-ink-faint">({historyRevs.length} retained)</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setHistoryOpen(false)}
                  aria-label="Close revision history"
                  className="rounded px-1.5 py-0.5 text-xs text-ink-soft hover:bg-paper-3 hover:text-ink"
                >
                  ×
                </button>
              </div>

              {historyLoading ? (
                <div className="py-2 text-[12px] text-ink-soft">Loading history…</div>
              ) : historyError ? (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[12px] text-rose-700">{historyError}</div>
              ) : historyRevs.length === 0 ? (
                <div className="py-2 text-[12px] text-ink-soft">No revision snapshots retained yet.</div>
              ) : (
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-[240px_minmax(0,1fr)]">
                  {/* Revision list */}
                  <div className="max-h-52 space-y-1 overflow-y-auto pr-1">
                    {historyRevs.map((r, idx) => {
                      const isSelected = r.rev === fromRev || r.rev === toRev;
                      return (
                        <button
                          key={r.rev}
                          type="button"
                          onClick={() => {
                            if (idx === 0) {
                              const prev = historyRevs[1]?.rev ?? r.rev;
                              setFromRev(prev);
                              setToRev(r.rev);
                            } else {
                              setFromRev(r.rev);
                              setToRev(historyRevs[0]!.rev);
                            }
                          }}
                          className={`w-full rounded-lg border px-2.5 py-1.5 text-left transition ${
                            isSelected
                              ? 'border-accent-tint-border bg-accent-tint/70'
                              : 'border-line bg-paper hover:border-line-strong'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-mono font-semibold text-ink">rev {r.rev}</span>
                            <span className="text-[10px] text-ink-faint">{formatDocUpdatedAgo(r.updatedAt)}</span>
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-ink-muted">
                            {r.updatedBy} <span className="text-ink-faint">· {r.updatedClient === 'cc' ? 'CLI' : 'web'}</span>
                          </div>
                          {r.summary && (
                            <div className="mt-0.5 truncate text-[10px] text-ink-soft">{r.summary}</div>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Unified diff viewer */}
                  <div className="flex min-w-0 flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <span className="font-semibold text-ink-muted">Compare</span>
                      <select
                        value={fromRev ?? ''}
                        onChange={e => setFromRev(Number(e.target.value))}
                        aria-label="Base revision"
                        className="h-7 rounded-md border border-line bg-paper px-2 font-mono text-[11px] text-ink outline-none focus:border-accent"
                      >
                        {historyRevs.map(r => (
                          <option key={r.rev} value={r.rev}>rev {r.rev}</option>
                        ))}
                      </select>
                      <span className="text-ink-faint">→</span>
                      <select
                        value={toRev ?? ''}
                        onChange={e => setToRev(Number(e.target.value))}
                        aria-label="Target revision"
                        className="h-7 rounded-md border border-line bg-paper px-2 font-mono text-[11px] text-ink outline-none focus:border-accent"
                      >
                        {historyRevs.map(r => (
                          <option key={r.rev} value={r.rev}>rev {r.rev}</option>
                        ))}
                      </select>
                    </div>

                    <div className="max-h-52 overflow-auto rounded-lg border border-line bg-paper font-mono text-[11px] leading-relaxed">
                      {diffLoading ? (
                        <div className="p-3 text-ink-soft">Computing diff…</div>
                      ) : diffError ? (
                        <div className="p-3 text-rose-700">{diffError}</div>
                      ) : !diffPayload || !diffPayload.changed ? (
                        <div className="p-3 text-ink-faint">
                          {fromRev === toRev ? 'Select two different revisions to view changes.' : 'No textual differences between these revisions.'}
                        </div>
                      ) : (
                        <div className="divide-y divide-transparent py-1">
                          {diffRows.map((row, idx) => (
                            <div
                              key={idx}
                              className={`whitespace-pre-wrap break-words px-2.5 py-px ${
                                row.kind === 'add'
                                  ? 'bg-emerald-50 text-emerald-900'
                                  : row.kind === 'del'
                                    ? 'bg-rose-50 text-rose-900'
                                    : row.kind === 'hunk'
                                      ? 'bg-accent-tint/60 font-semibold text-accent-deep'
                                      : row.kind === 'meta'
                                        ? 'text-ink-faint'
                                        : 'text-ink-muted'
                              }`}
                            >
                              {row.text || ' '}
                            </div>
                          ))}
                          {diffPayload.truncated && diffPayload.hint && (
                            <div className="mt-1 border-t border-line bg-amber-50 px-2.5 py-1.5 font-sans text-[11px] text-amber-800">
                              {diffPayload.hint}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Body: either Raw Markdown Editor OR Outline + Reused Bubble MarkdownBody Preview */}
          {editing ? (
            <div
              className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3 sm:px-4"
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (editorCanSave && !busy && editBytes <= MAX_DOC_BYTES) {
                    void submitSave();
                  }
                }
              }}
            >
              {/* Preserved draft banner when the document is archived or deleted mid-edit */}
              {editedDocRemoved && (
                <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-[12px] text-amber-900">
                  <div className="font-semibold">
                    Document &ldquo;{editSlug}&rdquo; was archived or deleted while you were editing.
                  </div>
                  <p className="mt-1 text-[11px] text-amber-800">
                    Your unsaved draft is preserved below so nothing is lost. Copy your draft before closing the editor.
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => { void copyText(editContent, 'Draft copied'); }}
                      className="h-7 rounded-md border border-amber-300 bg-white px-2.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                    >
                      Copy draft
                    </button>
                    <button
                      type="button"
                      onClick={cancelEditing}
                      className="h-7 rounded-md bg-amber-900 px-2.5 text-[11px] font-semibold text-white hover:bg-amber-800"
                    >
                      Close editor
                    </button>
                  </div>
                </div>
              )}

              {/* Explicit expectedRev conflict banner — never clobbers the user's draft */}
              {conflict && !editedDocRemoved && activeDoc && (
                <div role="alert" className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-[12px] text-rose-900">
                  <div className="font-semibold">
                    Save conflict: your draft is based on rev {conflict.expectedRev ?? editBaseRev}, but rev {conflict.currentRev} was saved
                    {conflict.updatedBy ? ` by ${conflict.updatedBy}` : ''}.
                  </div>
                  <p className="mt-1 text-[11px] text-rose-800/90">
                    Your unsaved edits are still intact below. Reload the latest revision or explicitly overwrite rev {conflict.currentRev} with your draft.
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={reloadLatestIntoEditor}
                      className="h-7 rounded-md border border-rose-300 bg-white px-2.5 text-[11px] font-semibold text-rose-900 hover:bg-rose-100"
                    >
                      Reload rev {activeDoc.rev} (discard draft)
                    </button>
                    <button
                      type="button"
                      disabled={busy || !editorCanSave}
                      onClick={() => { void submitSave(conflict.currentRev); }}
                      className="h-7 rounded-md bg-rose-700 px-2.5 text-[11px] font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
                    >
                      Overwrite rev {conflict.currentRev} with my draft
                    </button>
                  </div>
                </div>
              )}

              {/* Proactive remote update notice while user is typing */}
              {remoteAhead && !conflict && !editedDocRemoved && activeDoc && (
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
                  <span>
                    Updated to <strong>rev {activeDoc.rev}</strong> by {activeDoc.updatedBy} while you were editing.
                  </span>
                  <button
                    type="button"
                    onClick={reloadLatestIntoEditor}
                    className="h-7 rounded-md border border-amber-300 bg-white px-2.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                  >
                    Reload rev {activeDoc.rev}
                  </button>
                </div>
              )}

              {!editedDocRemoved && !editorCanSave && activeDoc && (
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
                  <span>
                    This document became read-only ({ended ? 'meeting ended' : activeDoc.status}). Your draft is preserved below — copy any unsaved notes before closing the editor.
                  </span>
                  <button
                    type="button"
                    onClick={() => { void copyText(editContent, 'Draft copied'); }}
                    className="h-7 rounded-md border border-amber-300 bg-white px-2.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                  >
                    Copy draft
                  </button>
                </div>
              )}

              {editError && (
                <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] font-medium text-rose-800">
                  {editError}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={editTitle}
                  maxLength={MAX_DOC_TITLE_LEN}
                  onChange={e => setEditTitle(e.target.value)}
                  aria-label="Document title"
                  placeholder="Document title"
                  className="h-8 min-w-[180px] flex-1 rounded-lg border border-line bg-paper px-2.5 text-[13px] font-semibold text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
                />
                {roomCode && editorCanSave && (
                  <>
                    <input
                      ref={imageInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                      className="hidden"
                      onChange={e => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) void handleInsertImageFile(file);
                      }}
                    />
                    <button
                      type="button"
                      disabled={imageUploading || busy}
                      onClick={() => imageInputRef.current?.click()}
                      title="Upload an image and insert Markdown at cursor (or paste a screenshot)"
                      className="h-8 rounded-lg border border-line bg-paper px-2.5 text-[11.5px] font-semibold text-ink-muted transition hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {imageUploading ? 'Uploading…' : 'Insert image'}
                    </button>
                  </>
                )}
                <span className={`font-mono text-[11px] ${editBytes > MAX_DOC_BYTES ? 'font-semibold text-rose-600' : 'text-ink-faint'}`}>
                  {formatDocBytes(editBytes)} / {formatDocBytes(MAX_DOC_BYTES)}
                </span>
              </div>

              <textarea
                ref={editTextareaRef}
                value={editContent}
                onChange={e => setEditContent(e.target.value)}
                onPaste={handleEditorPaste}
                aria-label="Markdown document content"
                spellCheck={false}
                className="min-h-[260px] flex-1 w-full resize-none rounded-xl border border-line bg-paper p-3 font-mono text-[12.5px] leading-relaxed text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
              />

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <input
                  type="text"
                  value={editSummary}
                  maxLength={MAX_DOC_SUMMARY_LEN}
                  onChange={e => setEditSummary(e.target.value)}
                  placeholder="Optional change summary (shown in revision history)"
                  aria-label="Change summary"
                  className="h-8 min-w-[180px] flex-1 rounded-lg border border-line bg-paper px-2.5 text-[12px] text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint"
                />
                <button
                  type="button"
                  onClick={cancelEditing}
                  className="h-8 rounded-lg border border-line bg-paper px-3 text-[12px] font-semibold text-ink-muted hover:border-line-strong hover:text-ink"
                >
                  {editedDocRemoved ? 'Close editor' : 'Cancel'}
                </button>
                <button
                  type="button"
                  disabled={busy || !editorCanSave || editBytes > MAX_DOC_BYTES}
                  onClick={() => { void submitSave(); }}
                  className="h-8 rounded-lg bg-strong px-3.5 text-[12px] font-semibold text-white transition hover:bg-strong-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy ? 'Saving…' : `Save (rev ${editBaseRev + 1})`}
                </button>
              </div>
            </div>
          ) : activeDoc ? (
            /* Preview View: Outline Sidebar + MarkdownBody */
            <div className="flex min-h-0 flex-1 flex-col md:flex-row">
              {outlineOpen && outline.length > 0 && (
                <nav
                  aria-label="Document outline"
                  className="max-h-44 shrink-0 overflow-y-auto border-b border-line bg-paper-2/40 p-2.5 md:max-h-none md:w-52 md:border-b-0 md:border-r"
                >
                  <div className="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                    Outline
                  </div>
                  <div className="space-y-0.5">
                    {outline.map(item => {
                      const indent = Math.min(item.level - 1, 4) * 10;
                      const isActive = activeOutlineLine === item.startLine;
                      return (
                        <button
                          key={`${item.startLine}-${item.heading}`}
                          type="button"
                          onClick={() => jumpToOutlineLine(item.startLine)}
                          style={{ paddingLeft: `${8 + indent}px` }}
                          className={`flex w-full items-center justify-between gap-2 rounded-md py-1 pr-2 text-left text-[11.5px] transition ${
                            isActive
                              ? 'bg-accent-tint font-semibold text-accent-deep'
                              : 'text-ink-muted hover:bg-paper-2 hover:text-ink'
                          }`}
                        >
                          <span className="truncate">{item.heading}</span>
                          <span className="shrink-0 font-mono text-[10px] text-ink-faint">L{item.startLine}</span>
                        </button>
                      );
                    })}
                  </div>
                </nav>
              )}

              <div ref={previewScrollRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
                <div className="mx-auto max-w-[760px]">
                  {activeDoc.content.trim() ? (
                    <MarkdownBody text={activeDoc.content} docMode headingIdPrefix={headingIdPrefix} />
                  ) : (
                    <p className="text-[13px] italic text-ink-faint">This document is empty.</p>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
