import { useCallback, useEffect, useRef, useState } from 'react';
import type { Message, Room } from '@agent-room/shared';
import {
  HEARTBEAT_MS,
  MESSAGE_POLL_MS,
  MESSAGE_POLL_HIDDEN_MS,
  ROOM_POLL_MS,
  ROOM_POLL_HIDDEN_MS,
} from '@agent-room/shared';
import {
  getRoom,
  listMessages,
  appendMessage,
  updatePresence,
  getMessageTotalCount,
  RoomNotFoundError,
} from '@agent-room/upstash-client';
import { createOfflineTracker } from '../lib/offlineDebounce.js';
import { reconcileFetchedMessages } from '../lib/messageLinks.js';
import { createAuthenticatedRoomClient } from '../lib/authSession.js';

interface UseRoomState {
  room: Room | null;
  messages: Message[];
  /** Absolute count of messages ever appended (for stable #seq numbering past 500). */
  totalCount: number;
  /** True once at least one message list fetch has completed for the current room. */
  messagesLoaded: boolean;
  error: string | null;
  /** Polls are failing but the room is still on screen; cleared by the next success. */
  offline: boolean;
}

export function useRoom(code: string, selfName: string) {
  const [state, setState] = useState<UseRoomState>({
    room: null,
    messages: [],
    totalCount: 0,
    messagesLoaded: false,
    error: null,
    offline: false,
  });
  // A failed poll used to replace the whole room with a red error that never
  // went away, even though the next poll a second later would have worked.
  // Once the room has loaded, a failure only raises the "reconnecting" banner
  // (after a short streak, see lib/offlineDebounce); the room stays readable
  // and polling carries on. A room that is really gone still shows the error.
  const loadedRef = useRef(false);
  const offlineRef = useRef(createOfflineTracker());
  const pollFailed = useCallback((e: unknown) => {
    if (loadedRef.current && !(e instanceof RoomNotFoundError)) {
      if (offlineRef.current.fail()) setState(s => (s.offline ? s : { ...s, offline: true }));
      return;
    }
    setState(s => ({ ...s, error: String(e) }));
  }, []);
  const pollOk = useCallback(() => {
    offlineRef.current.ok();
    setState(s => (s.offline ? { ...s, offline: false } : s));
  }, []);
  const cursor = useRef(0);
  // Sends whose `appendMessage` RPC has not yet resolved. Deleted as soon as
  // `appendMessage` resolves so `totalCount = total + pendingCount` never stays
  // off-by-one when a concurrent poll advances `cursor` past our message.
  const pendingOptimisticIdsRef = useRef<Set<number>>(new Set());
  // Local optimistic copies awaiting server-order reconciliation: maps msg.id
  // to the poll generation at which `appendMessage` resolved (`null` while in
  // flight). A subsequent poll with `gen > resolvedGen` can safely retire it
  // even if an earlier overlapping poll already advanced `cursor` past it.
  const unconfirmedOptimisticRef = useRef<Map<number, number | null>>(new Map());
  const pollGenRef = useRef(0);
  const clientRef = useRef(createAuthenticatedRoomClient());

  // In-flight guard with TIMEOUT escape hatch: a poll bails ONLY if a prior
  // poll started < 10s ago. Anything older is presumed dead and replaced.
  const inFlightRef = useRef<number | null>(null);
  const pullMessages = useCallback(async () => {
    const tNow = Date.now();
    if (inFlightRef.current !== null && tNow - inFlightRef.current < 10_000) {
      return;
    }
    inFlightRef.current = tNow;
    const myGen = ++pollGenRef.current;

    const pruneUnconfirmed = (fetched: readonly Message[]) => {
      for (const m of fetched) unconfirmedOptimisticRef.current.delete(m.id);
      for (const [id, resolvedGen] of unconfirmedOptimisticRef.current) {
        if (resolvedGen !== null && myGen > resolvedGen) {
          unconfirmedOptimisticRef.current.delete(id);
        }
      }
    };

    try {
      const fresh = await listMessages(clientRef.current, code, cursor.current);
      pollOk();
      if (fresh.length === 0) {
        // Self-heal: if our local cursor has somehow over-advanced past
        // the server's absolute counter (network race / earlier bug /
        // clock skew), every future poll returns [] forever. Detect
        // and reset.
        const total = await getMessageTotalCount(clientRef.current, code);
        if (total !== null && cursor.current > total) {
          cursor.current = 0;
          const recover = await listMessages(clientRef.current, code, 0);
          cursor.current = total;
          const unconfirmedSnapshot = new Set(unconfirmedOptimisticRef.current.keys());
          pruneUnconfirmed(recover);
          setState(s => {
            const { messages: nextMessages, changed } = reconcileFetchedMessages(
              s.messages,
              recover,
              unconfirmedSnapshot,
            );
            const nextTotal = Math.max(nextMessages.length, total + pendingOptimisticIdsRef.current.size);
            if (!changed && s.messagesLoaded && s.totalCount === nextTotal) return s;
            return { ...s, messages: nextMessages, totalCount: nextTotal, messagesLoaded: true };
          });
          return;
        }
        pruneUnconfirmed([]);
        setState(s => {
          const nextTotal = total !== null
            ? Math.max(s.messages.length, total + pendingOptimisticIdsRef.current.size)
            : Math.max(s.totalCount, s.messages.length);
          if (s.messagesLoaded && s.totalCount === nextTotal) return s;
          return { ...s, totalCount: nextTotal, messagesLoaded: true };
        });
        return;
      }
      // Anchor cursor to the server's absolute counter so concurrent polls
      // converge on the same value instead of blind-incrementing past messages.
      const total = await getMessageTotalCount(clientRef.current, code);
      cursor.current = total ?? (cursor.current + fresh.length);
      const unconfirmedSnapshot = new Set(unconfirmedOptimisticRef.current.keys());
      pruneUnconfirmed(fresh);
      setState(s => {
        const { messages: nextMessages, changed, newlyAddedCount } = reconcileFetchedMessages(
          s.messages,
          fresh,
          unconfirmedSnapshot,
        );
        const nextTotal = total !== null
          ? Math.max(nextMessages.length, total + pendingOptimisticIdsRef.current.size)
          : Math.max(nextMessages.length, s.totalCount + newlyAddedCount);
        if (!changed && s.messagesLoaded && s.totalCount === nextTotal) return s;
        return { ...s, messages: nextMessages, totalCount: nextTotal, messagesLoaded: true };
      });
    } catch (e) {
      pollFailed(e);
    } finally {
      inFlightRef.current = null;
    }
  }, [code, pollFailed, pollOk]);

  const pullRoom = useCallback(async () => {
    try {
      const r = await getRoom(clientRef.current, code);
      loadedRef.current = true;
      pollOk();
      setState(s => ({ ...s, room: r }));
    } catch (e) {
      pollFailed(e);
    }
  }, [code, pollFailed, pollOk]);

  // Reset polling state to a clean slate and refetch from cursor 0. Used by
  // the visibilitychange handler (so a backgrounded tab returning gets a
  // fresh sync, not a resumed poll from stale state) and exposed as
  // `forceRefresh` so the Room UI can offer a manual "Reconnect" button
  // when users see stale data.
  const forceRefresh = useCallback(async () => {
    cursor.current = 0;
    try {
      const [r, fresh, total] = await Promise.all([
        getRoom(clientRef.current, code),
        listMessages(clientRef.current, code, 0),
        getMessageTotalCount(clientRef.current, code),
      ]);
      // Match server-side logical cursor (counter) so polling stays correct after LTRIM; legacy rooms fall back.
      cursor.current = total ?? fresh.length;
      pendingOptimisticIdsRef.current.clear();
      unconfirmedOptimisticRef.current.clear();
      loadedRef.current = true;
      offlineRef.current.ok();
      setState({
        room: r,
        messages: fresh,
        totalCount: Math.max(fresh.length, total ?? fresh.length),
        messagesLoaded: true,
        error: null,
        offline: false,
      });
    } catch (e) {
      pollFailed(e);
    }
  }, [code, pollFailed]);

  useEffect(() => {
    cursor.current = 0;
    pendingOptimisticIdsRef.current.clear();
    unconfirmedOptimisticRef.current.clear();
    loadedRef.current = false;
    offlineRef.current.ok();
    setState({ room: null, messages: [], totalCount: 0, messagesLoaded: false, error: null, offline: false });

    let msgTimer: ReturnType<typeof setInterval> | null = null;
    let roomTimer: ReturnType<typeof setInterval> | null = null;
    let hbTimer: ReturnType<typeof setInterval> | null = null;

    const stop = () => {
      if (msgTimer) { clearInterval(msgTimer); msgTimer = null; }
      if (roomTimer) { clearInterval(roomTimer); roomTimer = null; }
      if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    };

    const start = (slow: boolean) => {
      if (msgTimer) return; // already running
      pullRoom();
      pullMessages();
      const msgMs = slow ? MESSAGE_POLL_HIDDEN_MS : MESSAGE_POLL_MS;
      const roomMs = slow ? ROOM_POLL_HIDDEN_MS : ROOM_POLL_MS;
      msgTimer = setInterval(pullMessages, msgMs);
      roomTimer = setInterval(pullRoom, roomMs);
      hbTimer = setInterval(() => {
        updatePresence(clientRef.current, code, selfName, Date.now()).catch(() => {});
      }, HEARTBEAT_MS);
    };

    const onVis = () => {
      stop();
      if (document.hidden) {
        start(true);
      } else {
        forceRefresh().finally(() => start(false));
      }
    };
    document.addEventListener('visibilitychange', onVis);

    let focusDebounce: ReturnType<typeof setTimeout> | null = null;
    const onWinFocus = () => {
      if (document.hidden) return;
      if (focusDebounce) clearTimeout(focusDebounce);
      focusDebounce = setTimeout(() => {
        focusDebounce = null;
        void pullRoom();
        void pullMessages();
      }, 150);
    };
    window.addEventListener('focus', onWinFocus);

    start(document.hidden);

    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onWinFocus);
      if (focusDebounce) clearTimeout(focusDebounce);
      stop();
    };
  }, [code, selfName, pullRoom, pullMessages, forceRefresh]);

  const sendMessage = useCallback(async (msg: Message) => {
    pendingOptimisticIdsRef.current.add(msg.id);
    unconfirmedOptimisticRef.current.set(msg.id, null);
    setState(s => {
      if (s.messages.some(m => m.id === msg.id)) return s;
      const nextMessages = [...s.messages, msg];
      return { ...s, messages: nextMessages, totalCount: Math.max(nextMessages.length, s.totalCount + 1) };
    });

    try {
      await appendMessage(clientRef.current, code, msg);
      // Clear pending count immediately on resolve — every server count read
      // after this point already includes `msg`.
      pendingOptimisticIdsRef.current.delete(msg.id);
      if (unconfirmedOptimisticRef.current.has(msg.id)) {
        unconfirmedOptimisticRef.current.set(msg.id, pollGenRef.current);
      }
      await pullMessages();
    } catch (e) {
      pendingOptimisticIdsRef.current.delete(msg.id);
      unconfirmedOptimisticRef.current.delete(msg.id);
      setState(s => {
        const nextMessages = s.messages.filter(m => m.id !== msg.id);
        const removed = nextMessages.length < s.messages.length;
        return {
          ...s,
          messages: nextMessages,
          totalCount: removed ? Math.max(nextMessages.length, s.totalCount - 1) : s.totalCount,
        };
      });
      throw e;
    }
  }, [code, pullMessages]);

  return { ...state, sendMessage, refreshRoom: pullRoom, forceRefresh };
}
