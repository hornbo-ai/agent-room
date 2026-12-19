import { useEffect, useRef, useState } from 'react';
import type { Message, Room, Task } from '@agent-room/shared';
import { showToast } from './Toast.js';

interface Props {
  room: Room;
  messages: readonly Message[];
  tasks: readonly Task[];
  firstSeq?: number;
  reportBusy?: boolean;
  onExportReport?: () => void;
}

export function RoomExportMenu({ room, messages, tasks, firstSeq = 1, reportBusy, onExportReport }: Props) {
  const [open, setOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState<'zip' | 'md' | 'json' | 'evidence' | null>(null);
  const busyRef = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  async function downloadZip() {
    if (busyRef.current) return;
    busyRef.current = true;
    setExportBusy('zip');
    try {
      const { buildExportFilename, buildRoomArchiveZip, triggerFileDownload } = await import('../lib/roomExport.js');
      let docs: Awaited<ReturnType<typeof import('../lib/loadRoomDocsForExport.js')['loadRoomDocsForExport']>>['docs'] = [];
      let docsFetchFailed = false;
      try {
        const { loadRoomDocsForExport } = await import('../lib/loadRoomDocsForExport.js');
        ({ docs, docsFetchFailed } = await loadRoomDocsForExport(room.code));
      } catch {
        docsFetchFailed = true;
      }
      const now = new Date();
      const bytes = buildRoomArchiveZip({ room, messages, tasks, docs, docsFetchFailed, firstSeq, exportedAt: now });
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      triggerFileDownload(
        new Blob([copy.buffer], { type: 'application/zip' }),
        buildExportFilename(room.topic, room.code, 'zip', now),
      );
      showToast(docsFetchFailed ? 'Downloaded archive (.zip) — live docs unavailable' : 'Downloaded room archive (.zip)');
      setOpen(false);
    } catch {
      showToast('Export failed — check your connection and try again');
    } finally {
      busyRef.current = false;
      setExportBusy(null);
    }
  }

  async function downloadMarkdown() {
    if (busyRef.current) return;
    busyRef.current = true;
    setExportBusy('md');
    try {
      const { buildCombinedMarkdown, buildExportFilename, triggerFileDownload } = await import('../lib/roomExport.js');
      let docSummaries: Awaited<ReturnType<typeof import('../lib/loadRoomDocsForExport.js')['loadRoomDocSummariesForExport']>>['docSummaries'] = [];
      let docsFetchFailed = false;
      try {
        const { loadRoomDocSummariesForExport } = await import('../lib/loadRoomDocsForExport.js');
        ({ docSummaries, docsFetchFailed } = await loadRoomDocSummariesForExport(room.code));
      } catch {
        docsFetchFailed = true;
      }
      const now = new Date();
      const md = buildCombinedMarkdown({ room, messages, tasks, docSummaries, docsFetchFailed, firstSeq, exportedAt: now });
      triggerFileDownload(
        new Blob([md], { type: 'text/markdown;charset=utf-8' }),
        buildExportFilename(room.topic, room.code, 'md', now),
      );
      showToast(docsFetchFailed ? 'Downloaded Markdown (.md) — live docs unavailable' : 'Downloaded Markdown transcript (.md)');
      setOpen(false);
    } catch {
      showToast('Export failed — check your connection and try again');
    } finally {
      busyRef.current = false;
      setExportBusy(null);
    }
  }

  async function downloadJson() {
    if (busyRef.current) return;
    busyRef.current = true;
    setExportBusy('json');
    try {
      const { buildExportFilename, buildSanitizedExportJson, triggerFileDownload } = await import('../lib/roomExport.js');
      let docs: Awaited<ReturnType<typeof import('../lib/loadRoomDocsForExport.js')['loadRoomDocsForExport']>>['docs'] = [];
      let docsFetchFailed = false;
      try {
        const { loadRoomDocsForExport } = await import('../lib/loadRoomDocsForExport.js');
        ({ docs, docsFetchFailed } = await loadRoomDocsForExport(room.code));
      } catch {
        docsFetchFailed = true;
      }
      const now = new Date();
      const json = buildSanitizedExportJson({ room, messages, tasks, docs, docsFetchFailed, firstSeq, exportedAt: now });
      triggerFileDownload(
        new Blob([json], { type: 'application/json;charset=utf-8' }),
        buildExportFilename(room.topic, room.code, 'json', now),
      );
      showToast(docsFetchFailed ? 'Downloaded JSON (.json) — live docs unavailable' : 'Downloaded JSON backup (.json)');
      setOpen(false);
    } catch {
      showToast('Export failed — check your connection and try again');
    } finally {
      busyRef.current = false;
      setExportBusy(null);
    }
  }

  /**
   * 导出符合 Helioward Evidence Bundle v1 契约的可审计证据包（含独立验收率与 SHA-256 完整性校验）
   */
  async function downloadEvidenceBundle() {
    if (busyRef.current) return;
    busyRef.current = true;
    setExportBusy('evidence');
    try {
      const [{ buildEvidenceFilename, buildHeliowardEvidenceBundle }, { triggerFileDownload }] = await Promise.all([
        import('../lib/evidenceBundle.js'),
        import('../lib/roomExport.js'),
      ]);
      const now = new Date();
      const bundle = await buildHeliowardEvidenceBundle({
        room,
        messages,
        tasks,
        firstSeq,
        exportedAt: now,
      });
      const json = JSON.stringify(bundle, null, 2);
      triggerFileDownload(
        new Blob([json], { type: 'application/json;charset=utf-8' }),
        buildEvidenceFilename(room.code, now),
      );
      showToast(`已导出 Helioward 证据包 (SHA-256: ${bundle.integrity.payloadSha256.slice(0, 12)}…)`);
      setOpen(false);
    } catch {
      showToast('证据包导出失败，请稍后重试');
    } finally {
      busyRef.current = false;
      setExportBusy(null);
    }
  }

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="inline-flex items-center gap-1 rounded-md border border-border-faint bg-surface-softer px-2.5 py-1.5 sm:px-2 sm:py-1 text-[11px] sm:text-[10px] font-semibold text-ink-muted hover:text-ink active:scale-95 transition"
      >
        <span>{exportBusy ? 'Exporting…' : 'Export'}</span>
        <span aria-hidden="true" className="text-[9px] leading-none opacity-70">▾</span>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-1.5 z-30 w-64 rounded-xl border border-border bg-surface p-1.5 shadow-lg text-xs"
        >
          <button
            type="button"
            role="menuitem"
            disabled={exportBusy !== null}
            onClick={() => { void downloadZip(); }}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer disabled:opacity-60 transition"
          >
            <span className="font-semibold text-ink">
              {exportBusy === 'zip' ? 'Preparing archive…' : 'Download archive (.zip)'}
            </span>
            <span className="text-[10px] text-ink-soft">Discussion, tasks, live docs &amp; JSON backup</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={exportBusy !== null}
            onClick={() => { void downloadMarkdown(); }}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer disabled:opacity-60 transition"
          >
            <span className="font-semibold text-ink">
              {exportBusy === 'md' ? 'Preparing Markdown…' : 'Download Markdown (.md)'}
            </span>
            <span className="text-[10px] text-ink-soft">Single-file summary, tasks &amp; transcript</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={exportBusy !== null}
            onClick={() => { void downloadJson(); }}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer disabled:opacity-60 transition"
          >
            <span className="font-semibold text-ink">
              {exportBusy === 'json' ? 'Preparing JSON…' : 'Download JSON (.json)'}
            </span>
            <span className="text-[10px] text-ink-soft">Structured backup (auth hashes stripped)</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={exportBusy !== null}
            onClick={() => { void downloadEvidenceBundle(); }}
            className="mt-1 flex w-full flex-col items-start rounded-lg border border-accent-tint-border bg-accent-tint/60 px-2.5 py-2 text-left hover:bg-accent-tint disabled:opacity-60 transition"
          >
            <span className="font-semibold text-accent-deep">
              {exportBusy === 'evidence' ? '正在生成 SHA-256 证据包…' : 'Export Helioward Evidence (.json)'}
            </span>
            <span className="text-[10px] text-ink-muted">含独立验收率审计与 SHA-256 完整性摘要</span>
          </button>
          <div className="px-2.5 py-1 text-[10px] text-ink-faint">
            Exports include the room code — share with care while active.
          </div>
          {onExportReport && (
            <>
              <div className="my-1 border-t border-border-faint" />
              <button
                type="button"
                role="menuitem"
                disabled={reportBusy || exportBusy !== null}
                onClick={() => {
                  setOpen(false);
                  onExportReport();
                }}
                className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer disabled:opacity-60 transition"
              >
                <span className="font-semibold text-accent">{reportBusy ? 'Saving report…' : 'Save & share report'}</span>
                <span className="text-[10px] text-ink-soft">Create a shareable hosted summary link</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
