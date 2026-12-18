import { useCallback, useEffect, useRef, useState } from 'react';
import { ROOM_POLL_HIDDEN_MS, ROOM_POLL_MS } from '@agent-room/shared';
import { createAuthenticatedRoomClient } from '../lib/authSession.js';

/**
 * Lightweight badge counter for the Docs tab. Polls only a single integer
 * `SCARD room-docs-active:{code}` command while the Docs pane is closed,
 * avoiding importing or running any document list/body storage code in the
 * main room bundle until a user opens Docs.
 */
export function useRoomDocCount(code: string, paused: boolean) {
  const [count, setCount] = useState(0);
  const clientRef = useRef(createAuthenticatedRoomClient());
  const epochRef = useRef(0);

  const poll = useCallback(async () => {
    const epoch = epochRef.current;
    try {
      const n = Number(await clientRef.current.command<number | null>(['SCARD', `room-docs-active:${code}`]) ?? 0);
      if (epoch !== epochRef.current) return;
      setCount(Number.isFinite(n) && n > 0 ? n : 0);
    } catch {
      // Keep last known count; next poll retries.
    }
  }, [code]);

  useEffect(() => {
    epochRef.current += 1;
    setCount(0);
  }, [code]);

  useEffect(() => {
    if (paused) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = (slow: boolean) => {
      if (timer) return;
      void poll();
      timer = setInterval(() => void poll(), slow ? ROOM_POLL_HIDDEN_MS : ROOM_POLL_MS);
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
  }, [paused, poll]);

  return { count, setCount };
}
