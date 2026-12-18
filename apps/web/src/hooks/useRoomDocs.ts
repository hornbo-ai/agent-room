import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ROOM_POLL_HIDDEN_MS,
  ROOM_POLL_MS,
  type Message,
  type RoomDoc,
  type RoomDocRevisionMeta,
  type RoomDocStatus,
  type RoomDocSummary,
} from '@agent-room/shared';
import {
  DocConflictError,
  appendSystemMessage,
  deleteRoomDoc,
  diffRoomDocRevisions,
  getRoomDoc,
  listRoomDocHistory,
  listRoomDocs,
  setRoomDocStatus,
  writeRoomDoc,
  type DocActor,
  type UpstashClient,
} from '@agent-room/upstash-client';
import { createAuthenticatedRoomClient } from '../lib/authSession.js';
import { resolveSelectedDocSlug } from '../lib/docUi.js';

export interface DocConflictInfo {
  slug: string;
  expectedRev: number | undefined;
  currentRev: number;
  updatedBy?: string;
}

export interface DocSaveOutcome {
  ok: boolean;
  doc?: RoomDocSummary;
  error?: string;
  conflict?: DocConflictInfo;
}

export interface DocDiffPayload {
  slug: string;
  fromRev: number;
  toRev: number;
  diff: string;
  changed: boolean;
  truncated: boolean;
  hint?: string;
}

async function postDocSystemAnnouncement(
  client: UpstashClient,
  code: string,
  text: string,
  slug: string,
  rev: number,
  actorName: string,
): Promise<void> {
  try {
    const now = Date.now();
    const message: Message = {
      id: now,
      type: 'sys',
      name: 'system',
      client: 'cc',
      initials: '📄',
      color: '#6366F1',
      role: '',
      time: now,
      text,
      metadata: { eventType: 'doc_updated', docSlug: slug, docRev: rev, docActor: actorName },
    };
    await appendSystemMessage(client, code, message);
  } catch { /* best-effort announcement; the doc mutation already committed */ }
}

/**
 * Tracks collaborative live documents in a room:
 * - While the Docs pane is closed (`open: false`), polls only a single cheap
 *   `SCARD room-docs-active:{code}` integer for the tab badge — never pulling
 *   document lists or bodies.
 * - While the Docs pane is open (`open: true`), polls metadata-only
 *   `listRoomDocs` and hydrates the selected document body on selection or
 *   revision/status change.
 */
export function useRoomDocs(
  code: string,
  actor: DocActor | null,
  opts?: { open?: boolean },
) {
  const open = opts?.open ?? true;
  const [docs, setDocs] = useState<RoomDocSummary[]>([]);
  const [activeDocCount, setActiveDocCount] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [activeDoc, setActiveDoc] = useState<RoomDoc | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const clientRef = useRef(createAuthenticatedRoomClient());
  const epochRef = useRef(0);
  const docEpochRef = useRef(0);
  const busyRef = useRef(false);
  const activeDocRef = useRef<RoomDoc | null>(null);
  activeDocRef.current = activeDoc;
  const selectedSlugRef = useRef<string | null>(null);
  selectedSlugRef.current = selectedSlug;

  const fetchDocBody = useCallback(async (slug: string) => {
    const epoch = epochRef.current;
    const docEpoch = ++docEpochRef.current;
    setDocLoading(true);
    try {
      const full = await getRoomDoc(clientRef.current, code, slug);
      if (epoch !== epochRef.current || docEpoch !== docEpochRef.current) return null;
      setActiveDoc(full);
      return full;
    } catch {
      if (epoch === epochRef.current && docEpoch === docEpochRef.current && activeDocRef.current?.slug !== slug) {
        setActiveDoc(null);
      }
      return null;
    } finally {
      if (epoch === epochRef.current && docEpoch === docEpochRef.current) {
        setDocLoading(false);
      }
    }
  }, [code]);

  const reloadList = useCallback(async () => {
    const epoch = epochRef.current;
    try {
      const next = await listRoomDocs(clientRef.current, code, { includeArchived });
      if (epoch !== epochRef.current) return;
      setDocs(next);
      setActiveDocCount(next.filter(d => d.status !== 'archived').length);
      const nextSlug = resolveSelectedDocSlug(next, selectedSlugRef.current);
      if (nextSlug !== selectedSlugRef.current) {
        setSelectedSlug(nextSlug);
      }
      if (!nextSlug) {
        setActiveDoc(null);
      } else {
        const summary = next.find(d => d.slug === nextSlug);
        const cur = activeDocRef.current;
        if (
          !cur
          || cur.slug !== nextSlug
          || (summary && (
            summary.rev !== cur.rev
            || summary.status !== cur.status
            || summary.updatedAt !== cur.updatedAt
            || summary.title !== cur.title
          ))
        ) {
          void fetchDocBody(nextSlug);
        }
      }
    } catch {
      // Keep the last known doc list on screen; next poll retries.
    } finally {
      if (epoch === epochRef.current) setLoaded(true);
    }
  }, [code, includeArchived, fetchDocBody]);

  useEffect(() => {
    epochRef.current += 1;
    docEpochRef.current += 1;
    setDocs([]);
    setActiveDocCount(0);
    setIncludeArchived(false);
    setSelectedSlug(null);
    setActiveDoc(null);
    setLoaded(false);
    setDocLoading(false);
  }, [code]);

  useEffect(() => {
    if (!open) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = (slow: boolean) => {
      if (timer) return;
      void reloadList();
      timer = setInterval(() => void reloadList(), slow ? ROOM_POLL_HIDDEN_MS : ROOM_POLL_MS);
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVis = () => {
      stop();
      start(document.hidden);
    };
    document.addEventListener('visibilitychange', onVis);
    start(document.hidden);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      stop();
    };
  }, [open, reloadList]);

  const selectDoc = useCallback((slug: string | null) => {
    setSelectedSlug(slug);
    if (!slug) {
      setActiveDoc(null);
      return;
    }
    if (activeDocRef.current?.slug !== slug) {
      void fetchDocBody(slug);
    }
  }, [fetchDocBody]);

  const refresh = useCallback(async () => {
    await reloadList();
    const slug = selectedSlugRef.current;
    if (slug) await fetchDocBody(slug);
  }, [reloadList, fetchDocBody]);

  const createDoc = useCallback(async (input: {
    slug: string;
    title?: string;
    content: string;
    summary?: string;
  }): Promise<DocSaveOutcome> => {
    if (!actor) return { ok: false, error: 'Join the room before creating a document.' };
    if (busyRef.current) return { ok: false, error: 'Another save is already in progress.' };
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await writeRoomDoc(clientRef.current, code, {
        slug: input.slug,
        ...(input.title ? { title: input.title } : {}),
        content: input.content,
        ...(input.summary ? { summary: input.summary } : {}),
        actor,
      });
      await postDocSystemAnnouncement(
        clientRef.current,
        code,
        `${actor.name} created "${res.doc.slug}" (rev ${res.doc.rev})`,
        res.doc.slug,
        res.doc.rev,
        actor.name,
      );
      setSelectedSlug(res.doc.slug);
      await reloadList();
      await fetchDocBody(res.doc.slug);
      return { ok: true, doc: res.doc };
    } catch (e) {
      if (e instanceof DocConflictError) {
        return {
          ok: false,
          error: e.message,
          conflict: { slug: e.slug, expectedRev: e.expectedRev, currentRev: e.currentRev, updatedBy: e.updatedBy },
        };
      }
      return { ok: false, error: e instanceof Error ? e.message : 'Failed to create document.' };
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [actor, code, reloadList, fetchDocBody]);

  const saveDoc = useCallback(async (input: {
    slug: string;
    title?: string;
    content: string;
    expectedRev: number;
    summary?: string;
  }): Promise<DocSaveOutcome> => {
    if (!actor) return { ok: false, error: 'Join the room before editing a document.' };
    if (busyRef.current) return { ok: false, error: 'Another save is already in progress.' };
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await writeRoomDoc(clientRef.current, code, {
        slug: input.slug,
        ...(input.title ? { title: input.title } : {}),
        content: input.content,
        expectedRev: input.expectedRev,
        ...(input.summary ? { summary: input.summary } : {}),
        actor,
      });
      await postDocSystemAnnouncement(
        clientRef.current,
        code,
        `${actor.name} updated "${res.doc.slug}" to rev ${res.doc.rev}`,
        res.doc.slug,
        res.doc.rev,
        actor.name,
      );
      await reloadList();
      await fetchDocBody(res.doc.slug);
      return { ok: true, doc: res.doc };
    } catch (e) {
      if (e instanceof DocConflictError) {
        // Refresh the latest server doc in background so the editor can offer
        // one-click reload or intentional overwrite without clobbering the draft.
        void fetchDocBody(e.slug);
        void reloadList();
        return {
          ok: false,
          error: e.message,
          conflict: { slug: e.slug, expectedRev: e.expectedRev, currentRev: e.currentRev, updatedBy: e.updatedBy },
        };
      }
      return { ok: false, error: e instanceof Error ? e.message : 'Failed to save document.' };
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [actor, code, reloadList, fetchDocBody]);

  const changeStatus = useCallback(async (
    slug: string,
    targetStatus: RoomDocStatus,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!actor) return { ok: false, error: 'Join the room first.' };
    if (busyRef.current) return { ok: false, error: 'Another action is already in progress.' };
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await setRoomDocStatus(clientRef.current, code, slug, targetStatus, actor);
      if (res.changed) {
        const text = targetStatus === 'frozen'
          ? `${actor.name} froze "${res.doc.slug}" at rev ${res.doc.rev}`
          : targetStatus === 'archived'
            ? `${actor.name} archived "${res.doc.slug}"`
            : `${actor.name} unfroze "${res.doc.slug}" (rev ${res.doc.rev})`;
        await postDocSystemAnnouncement(clientRef.current, code, text, res.doc.slug, res.doc.rev, actor.name);
      }
      await reloadList();
      if (selectedSlugRef.current === slug && (targetStatus !== 'archived' || includeArchived)) {
        await fetchDocBody(slug);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Failed to update document status.' };
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [actor, code, includeArchived, reloadList, fetchDocBody]);

  const removeDoc = useCallback(async (slug: string): Promise<{ ok: boolean; error?: string }> => {
    if (!actor) return { ok: false, error: 'Join the room first.' };
    if (busyRef.current) return { ok: false, error: 'Another action is already in progress.' };
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await deleteRoomDoc(clientRef.current, code, slug, actor);
      await postDocSystemAnnouncement(clientRef.current, code, `${actor.name} deleted "${res.slug}"`, res.slug, 0, actor.name);
      if (selectedSlugRef.current === slug) {
        setSelectedSlug(null);
        setActiveDoc(null);
      }
      await reloadList();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Failed to delete document.' };
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [actor, code, reloadList]);

  const loadHistory = useCallback(async (slug: string): Promise<RoomDocRevisionMeta[]> => {
    const res = await listRoomDocHistory(clientRef.current, code, slug);
    return res.revisions;
  }, [code]);

  const loadDiff = useCallback(async (slug: string, fromRev: number, toRev?: number): Promise<DocDiffPayload> => {
    return await diffRoomDocRevisions(clientRef.current, code, slug, fromRev, toRev);
  }, [code]);

  return {
    docs,
    activeDocCount,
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
  };
}

export type RoomDocsController = ReturnType<typeof useRoomDocs>;
