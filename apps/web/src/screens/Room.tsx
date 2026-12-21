import { Suspense, lazy, useRef, useState, useEffect, useCallback, useMemo, useDeferredValue, type ClipboardEvent, type DragEvent } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useRoom } from '../hooks/useRoom.js';
import { useTaskBoard } from '../hooks/useTaskBoard.js';
import { useRoomDocCount } from '../hooks/useRoomDocCount.js';
import { Bubble, MentionNamesProvider, ambiguousParticipantNames, countBubbleMatches } from '../components/Bubble.js';
import { insertMentionText, mentionCandidates as findMentionCandidates, mentionQueryAt, mentionRoleLabel } from '../lib/mentions.js';
import { AgentCapabilities } from '../components/AgentCapabilities.js';
import { TaskBoard, canRuleOn } from '../components/TaskBoard.js';
import { VoiceButton } from '../components/VoiceButton.js';
import { MeetingCodePill } from '../components/MeetingCodePill.js';
import { Avatar } from '../components/Avatar.js';
import { TypingIndicator } from '../components/TypingIndicator.js';
import { useOwnerReactions } from '../components/taskMotion.js';
import { pendingThinkingAgents } from '../lib/thinkingIndicator.js';
import { AgentRoomLogo } from '../components/AgentRoomLogo.js';
import { AgentJoinNotice } from '../components/AgentJoinNotice.js';
import { RoomExportMenu } from '../components/RoomExportMenu.js';
import { colorForName, initialsFor } from '../lib/colors.js';
import { PRESENCE_STALE_MS, PRESENCE_DISCONNECTED_MS, extractArtifacts, type Message, type MessageAttachment, type Participant, type ReplyMode, type ReplyModeConfig, type SystemEventType } from '@agent-room/shared';
import { appendSystemMessage, directInvoke, getTurnState, hostSkipCurrent, setMuted, setReplyMode, updateRoomTopic, createRoomReport, endRoom as endRoomApi, reactivateRoom as reactivateRoomApi, removeParticipant, type TurnState } from '@agent-room/upstash-client';
import { createAuthenticatedRoomClient } from '../lib/authSession.js';
import { copyText } from '../lib/copy.js';
import { showToast } from '../components/Toast.js';
import {
  firstMessageSeq,
  isMessageSeqInRange,
  lastMessageSeq,
  parseFloorJumpInput,
  parseMessageSeqParam,
  preserveMsgQuery,
} from '../lib/messageLinks.js';
import {
  chatTrackWidthClass,
  desktopGridColsClass,
  loadRoomLayoutPrefs,
  saveRoomLayoutPrefs,
  type ChatWidthMode,
  type RoomLayoutPrefs,
} from '../lib/roomLayoutPrefs.js';
import { dedupeParticipantNames, stepMatchIndex } from '../lib/chatSearch.js';
import { countChatChips, mentionsViewer, messageMatchesChip, type ChatChip } from '../lib/chatChips.js';
import { MessageAlertStack, type MessageAlertItem } from '../components/MessageAlertStack.js';
import {
  collectNotifiableMessages,
  formatNotificationPreview,
  formatUnreadDocumentTitle,
  loadNotificationPrefs,
  playNotificationChime,
  primeNotificationAudio,
  restoreTabFavicon,
  saveNotificationPrefs,
  shouldFireMessageAlert,
  updateTabFaviconBadge,
  type NotificationPrefs,
} from '../lib/roomNotifications.js';
import { templateById } from '../lib/templates.js';
import { ALLOWED_ATTACHMENT_TYPES, MAX_ATTACHMENTS_PER_MESSAGE, deriveDocSlugAndTitle, fetchAttachmentText, formatBytes, uploadAttachment } from '../lib/upload.js';
import { DocConflictError, writeRoomDoc } from '@agent-room/upstash-client';
import { MAX_DOC_BYTES, utf8ByteLength } from '@agent-room/shared';

const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour — long enough that humans + agents discussing intermittently don't trip it
const AUTO_CLOSE_COUNTDOWN = 5;          // seconds
interface SelfIdentity { name: string; role: string }

const NO_TASKS: never[] = [];
const RoomDocsContainer = lazy(() =>
  import('../components/RoomDocsContainer.js').then(m => ({ default: m.RoomDocsContainer })),
);

function readStoredSelf(code: string): SelfIdentity | null {
  const stored = sessionStorage.getItem(`room:${code}:self`);
  if (!stored) return null;
  try {
    return JSON.parse(stored) as SelfIdentity;
  } catch {
    return null;
  }
}

// Cap auto-grow at ~8 lines so the input never eats the whole feed.
const TEXTAREA_MAX_HEIGHT = 200;
const TEXTAREA_MIN_HEIGHT = 42;

export function Room() {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  // Identity is whatever Join wrote into sessionStorage. If it's missing
  // (visiting /r/CODE without going through Join — e.g. an invite link
  // someone forwarded after pruning the path), we redirect to /j/CODE
  // below. We previously "recovered" by becoming room.createdBy, which
  // silently impersonated the host for any unknown visitor.
  const [self, _setSelf] = useState<SelfIdentity | null>(() => readStoredSelf(code));
  useEffect(() => {
    if (!self) navigate(`/j/${code}${preserveMsgQuery(location.search)}`, { replace: true });
  }, [self, code, location.search, navigate]);
  const { room, messages, totalCount, messagesLoaded, error, offline, sendMessage, refreshRoom, forceRefresh } = useRoom(code, self?.name ?? '');
  const firstSeq = firstMessageSeq(totalCount, messages.length);
  const lastSeq = lastMessageSeq(totalCount, messages.length);
  const [text, setText] = useState('');
  // NOTE: 修复上游 `navigator.maxTouchPoints > 0` 误把带触屏/手写板/PWA 的 Windows 电脑判成手机导致回车失效的问题；
  // 同时提供可持久化的发送快捷键切换（默认桌面端 Enter 发送，纯触屏手机端 Ctrl+Enter 发送）。
  const [sendShortcut, setSendShortcut] = useState<'enter' | 'ctrl-enter'>(() => {
    if (typeof window === 'undefined') return 'enter';
    const saved = localStorage.getItem('helioward:sendShortcut');
    if (saved === 'enter' || saved === 'ctrl-enter') return saved;
    const isPhoneTouch = window.matchMedia?.('(pointer: coarse) and (hover: none)').matches ?? false;
    return isPhoneTouch ? 'ctrl-enter' : 'enter';
  });
  const toggleSendShortcut = useCallback(() => {
    setSendShortcut(prev => {
      const next = prev === 'enter' ? 'ctrl-enter' : 'enter';
      try { localStorage.setItem('helioward:sendShortcut', next); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [attachBusy, setAttachBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [turnState, setTurnState] = useState<TurnState | null>(null);
  const [now, setNow] = useState(Date.now());
  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  // @-mention picker: caret position, highlighted row, and whether the
  // composer has focus (the picker closes on blur and on Escape).
  const [mentionCursor, setMentionCursor] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [composerFocused, setComposerFocused] = useState(false);
  // Some IMEs fire the confirming Enter just after compositionend, when
  // isComposing is already false; that Enter must not send the message.
  const lastCompositionEndRef = useRef(0);
  // Follow the newest message only while the reader is already at the bottom.
  // Scrolled up to read history, they get a "new messages" pill instead of
  // being pulled down.
  const stickToBottomRef = useRef(true);
  const [unseenCount, setUnseenCount] = useState(0);
  const seenLengthRef = useRef(0);
  const [jumpInput, setJumpInput] = useState('');
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledDeepLinkRef = useRef<string | null>(null);
  const [editingTopic, setEditingTopic] = useState(false);
  const [topicDraft, setTopicDraft] = useState('');
  const [topicSaving, setTopicSaving] = useState(false);
  const topicInputRef = useRef<HTMLInputElement>(null);
  const topicCommittedRef = useRef(false);
  const [layoutPrefs, setLayoutPrefs] = useState<RoomLayoutPrefs>(loadRoomLayoutPrefs);
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [authorFilter, setAuthorFilter] = useState('');
  const [hideSystem, setHideSystem] = useState(false);
  const [chatChip, setChatChip] = useState<ChatChip>('all');
  // Pair the active match index with its query/filter key so changing the query
  // resets to match 0 during render without triggering a double scroll.
  const [activeHitState, setActiveHitState] = useState<{ key: string; index: number }>({ key: '', index: 0 });
  const [searchNavTick, setSearchNavTick] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [notifyPrefs, setNotifyPrefs] = useState<NotificationPrefs>(loadNotificationPrefs);
  const [notifyMenuOpen, setNotifyMenuOpen] = useState(false);
  const [messageAlerts, setMessageAlerts] = useState<MessageAlertItem[]>([]);
  const [tabUnreadCount, setTabUnreadCount] = useState(0);
  const seenMessageIdsRef = useRef<Set<number>>(new Set());
  const alertBaselineCodeRef = useRef<string | null>(null);
  const lastChimeAtRef = useRef(0);
  const alertTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const baseTitleRef = useRef<string>(typeof document !== 'undefined' ? document.title : 'Agent Room');

  // Auto-grow the textarea: shrink to min, then expand to scrollHeight up to max.
  // Runs after every value change (typed, pasted, Draft injected, voice transcript).
  function autoGrow(el: HTMLTextAreaElement | null) {
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight, TEXTAREA_MIN_HEIGHT), TEXTAREA_MAX_HEIGHT);
    el.style.height = `${next}px`;
  }
  useEffect(() => {
    autoGrow(textareaRef.current);
  }, [text]);

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(interval);
  }, []);

  // --- Share ---
  const joinUrl = `${window.location.origin}/j/${code}`;

  // --- End meeting ---
  const [ended, setEnded] = useState(false);
  const [showIdlePrompt, setShowIdlePrompt] = useState(false);
  const [countdown, setCountdown] = useState(AUTO_CLOSE_COUNTDOWN);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastMsgTimeRef = useRef(Date.now());

  // Sync ended state from room — both directions, so a server-side reactivation
  // (or another client reactivating) flips us back to active too.
  useEffect(() => {
    if (room?.status === 'ended') setEnded(true);
    else if (room?.status === 'active') setEnded(false);
  }, [room?.status]);

  useEffect(() => {
    if (!room || (room.replyMode ?? 'open') === 'open') {
      setTurnState(null);
      return;
    }
    let cancelled = false;
    async function pullTurnState() {
      try {
        const client = createAuthenticatedRoomClient();
        const next = await getTurnState(client, code);
        if (!cancelled) setTurnState(next);
      } catch {
        if (!cancelled) setTurnState(null);
      }
    }
    void pullTurnState();
    const id = window.setInterval(() => void pullTurnState(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [code, room?.replyMode, messages.length, room?.version]);

  // Template opener: if CreateMeeting stashed a template id for this room and
  // the host is opening an empty room, post the template's opening message
  // once and clear the marker. Guarded by `messages.length === 0` so a host
  // re-entering an active room doesn't re-post the opener.
  const openerSentRef = useRef(false);
  useEffect(() => {
    if (!room || !self || ended || openerSentRef.current) return;
    if (room.createdBy !== self.name) return;
    if (messages.length !== 0) return;
    const key = `room:pending-template:${code}`;
    const tplId = sessionStorage.getItem(key);
    const tpl = templateById(tplId);
    if (!tpl || !tpl.openingMessage) return;
    openerSentRef.current = true;
    sessionStorage.removeItem(key);
    const msg: Message = {
      id: Date.now(),
      type: 'msg',
      name: self.name,
      role: self.role || 'host',
      initials: initialsFor(self.name),
      color: colorForName(self.name),
      client: 'web',
      text: tpl.openingMessage,
      time: Date.now(),
    };
    sendMessage(msg).catch(() => {
      // If sending fails, give the user another shot on next mount by
      // clearing our local guard. The sessionStorage key is already gone,
      // so they'd need to re-create the room — acceptable miss for v1.
      openerSentRef.current = false;
    });
  }, [room, self, ended, messages.length, code, sendMessage]);

  // Detect being kicked: once we've seen ourselves in the participants list
  // (so we know the room poll is working), if we then disappear from it we
  // were removed. Redirect to /j/CODE so the user can rejoin if they want,
  // and show a toast to make it not feel like a network glitch.
  const sawSelfRef = useRef(false);
  useEffect(() => {
    if (!room || !self || ended || leavingRef.current) return;
    const presentNow = room.participants.some(p => p.name === self.name && p.client === 'web');
    if (presentNow) {
      sawSelfRef.current = true;
      return;
    }
    if (sawSelfRef.current) {
      // We were here, now we're not — host kicked us.
      sessionStorage.removeItem(`room:${code}:self`);
      (async () => {
        const { showToast } = await import('../components/Toast.js');
        showToast('You were removed from the meeting by the host');
      })();
      navigate(`/j/${code}`, { replace: true });
    }
  }, [room, self, ended, code, navigate]);

  // Track last message time for idle detection
  useEffect(() => {
    if (messages.length > 0) {
      lastMsgTimeRef.current = Date.now();
      // Reset idle prompt if new message arrives
      if (showIdlePrompt) {
        setShowIdlePrompt(false);
        setCountdown(AUTO_CLOSE_COUNTDOWN);
        if (countdownRef.current) { clearInterval(countdownRef.current); countdownRef.current = null; }
      }
    }
  }, [messages.length]);

  // Idle timer: show prompt after 5 min of no messages
  useEffect(() => {
    if (ended) return;

    function resetIdle() {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      idleTimerRef.current = setTimeout(() => {
        setShowIdlePrompt(true);
      }, IDLE_TIMEOUT_MS);
    }

    resetIdle();
    // Reset on new messages
    const interval = setInterval(() => {
      if (Date.now() - lastMsgTimeRef.current < IDLE_TIMEOUT_MS) return;
      if (!showIdlePrompt) setShowIdlePrompt(true);
    }, 10_000);

    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      clearInterval(interval);
    };
  }, [ended, messages.length]);

  // Auto-close countdown
  useEffect(() => {
    if (!showIdlePrompt || ended) return;

    setCountdown(AUTO_CLOSE_COUNTDOWN);
    countdownRef.current = setInterval(() => {
      setCountdown(prev => {
        if (prev <= 1) {
          handleEndMeeting();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (countdownRef.current) { clearInterval(countdownRef.current); countdownRef.current = null; }
    };
  }, [showIdlePrompt, ended]);

  const dismissIdlePrompt = useCallback(() => {
    setShowIdlePrompt(false);
    setCountdown(AUTO_CLOSE_COUNTDOWN);
    if (countdownRef.current) { clearInterval(countdownRef.current); countdownRef.current = null; }
    lastMsgTimeRef.current = Date.now(); // reset idle clock
  }, []);

  // Host-only. Toggle mute on a participant. Muted participants stay in
  // the room (presence + read access intact) but room_send is rejected
  // server-side until they're unmuted.
  async function handleToggleMute(p: { name: string; client: 'web' | 'cc'; canSpeak?: boolean }) {
    if (!room || !self || room.createdBy !== self.name) return;
    const wantMuted = p.canSpeak !== false; // currently can speak → going to mute
    try {
      const client = createAuthenticatedRoomClient();
      await setMuted(client, code, self.name, p.name, p.client, wantMuted);
      await refreshRoom();
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Mute toggle failed: ${e.message}` : 'Mute toggle failed');
    }
  }

  // Host-only. Removes (name, client) from the room. The kicked client will
  // notice it's gone on its next room poll / room_listen and can be told to
  // leave by their UI. Reconnection is not blocked — they'd need to be re-joined.
  async function handleKick(p: { name: string; client: 'web' | 'cc' }) {
    if (!room || !self || room.createdBy !== self.name) return;
    if (p.name === self.name && p.client === 'web') return; // host can't kick themselves
    if (!confirm(`Remove ${p.name} (${p.client}) from the room?`)) return;
    try {
      const client = createAuthenticatedRoomClient();
      await removeParticipant(client, code, self.name, p.name, p.client);
      await refreshRoom();
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Kick failed: ${e.message}` : 'Kick failed');
    }
  }

  async function handleEndMeeting() {
    try {
      const client = createAuthenticatedRoomClient();
      await endRoomApi(client, code);
      setEnded(true);
      setShowIdlePrompt(false);
      if (countdownRef.current) { clearInterval(countdownRef.current); countdownRef.current = null; }
      // NOTE: Helioward Room 启用 R2 附件永久留存策略，结束会议不再清理图片与文件，
      // 确保与 Neon Postgres 永久归档的会议记录和历史报告始终图文完整。
    } catch {
      // ignore — room may already be ended
      setEnded(true);
    }
  }

  const [mobilePanel, setMobilePanel] = useState<'chat' | 'docs' | 'tasks' | 'people'>('chat');
  const [desktopView, setDesktopView] = useState<'discussion' | 'docs' | 'split'>('discussion');
  const [isDesktop, setIsDesktop] = useState(() => (typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true));
  const [isWideDesktop, setIsWideDesktop] = useState(() => (typeof window !== 'undefined' ? window.matchMedia('(min-width: 1280px)').matches : true));
  const activeDesktopTab = desktopView === 'split' && !isWideDesktop ? 'discussion' : desktopView;
  const isSplit = isDesktop && isWideDesktop && desktopView === 'split';
  const showDocsPane = isDesktop ? (activeDesktopTab === 'docs' || isSplit) : mobilePanel === 'docs';
  const showChatPane = isDesktop ? (activeDesktopTab !== 'docs') : mobilePanel === 'chat';
  // Only load the lazy Docs chunk on first visit to Docs/Split, then keep it
  // mounted (CSS-hidden when closed) so drafts survive quick switches back to chat.
  const [docsActivated, setDocsActivated] = useState(false);
  useEffect(() => { setDocsActivated(false); }, [code]);
  useEffect(() => { if (showDocsPane) setDocsActivated(true); }, [showDocsPane]);
  const [reportBusy, setReportBusy] = useState(false);
  // Typing in the draft box re-renders this screen on every keystroke. Keep
  // what depends only on the history out of that path: with a few hundred
  // messages, rescanning and re-rendering them made the box lag.
  const artifacts = useMemo(() => extractArtifacts(messages), [messages]);
  // The room object is replaced on every poll; key the set on who is in it so
  // bubbles keep the same prop until the roster really changes.
  const rosterKey = (room?.participants ?? []).map(p => `${p.name}\u0000${p.client}`).join('\u0001');
  const ambiguousNames = useMemo(
    () => ambiguousParticipantNames((room?.participants ?? []).map(p => ({ name: p.name, client: p.client }))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rosterKey],
  );
  // Board lives here, not inside TaskBoard, so the tab strip can badge how
  // many deliveries are waiting on a ruling while the user is on Chat.
  const taskBoard = useTaskBoard(code);
  const docActor = useMemo(() => (self ? { name: self.name, client: 'web' as const } : null), [self]);
  const { count: activeDocCount, setCount: setActiveDocCount } = useRoomDocCount(code, showDocsPane);

  /**
   * 将聊天区中的 Markdown 附件一键转存为房间协作文档（Docs），同名冲突时自动追加后缀防覆盖
   */
  const handleSaveAttachmentAsDoc = useCallback(async (attachment: MessageAttachment) => {
    if (!docActor || !code) return;
    try {
      const content = await fetchAttachmentText(attachment);
      const byteSize = utf8ByteLength(content);
      if (byteSize > MAX_DOC_BYTES) {
        showToast(`文档大小 ${formatBytes(byteSize)} 超出房间 Docs 上限（128 KB）`);
        return;
      }
      const client = createAuthenticatedRoomClient();
      const { slug, title } = deriveDocSlugAndTitle(attachment);
      let savedTitle = title;
      try {
        const res = await writeRoomDoc(client, code, {
          slug,
          title,
          content,
          actor: docActor,
          summary: `从聊天附件「${attachment.name}」一键转存`,
        });
        savedTitle = res.doc.title;
      } catch (err) {
        if (err instanceof DocConflictError) {
          const suffix = (attachment.id || Date.now().toString(36)).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
          const uniqueSlug = `${slug.slice(0, 56)}-${suffix}`;
          const res = await writeRoomDoc(client, code, {
            slug: uniqueSlug,
            title,
            content,
            actor: docActor,
            summary: `从聊天附件「${attachment.name}」一键转存`,
          });
          savedTitle = res.doc.title;
        } else {
          throw err;
        }
      }
      setActiveDocCount(prev => Math.max(prev + 1, 1));
      setDocsActivated(true);
      if (isDesktop) {
        setDesktopView(isWideDesktop ? 'split' : 'docs');
      } else {
        setMobilePanel('docs');
      }
      showToast(`已转存为房间文档「${savedTitle}」并永久归档`);
    } catch (err) {
      showToast(err instanceof Error ? `转存失败：${err.message}` : '转存为 Doc 失败');
    }
  }, [code, docActor, isDesktop, isWideDesktop, setActiveDocCount]);
  // The owner's avatar hops when their task is verified and wobbles when it is blocked or rejected.
  const ownerReactions = useOwnerReactions(taskBoard.loaded ? taskBoard.board?.tasks ?? NO_TASKS : null);
  const openTaskCount = taskBoard.board?.tasks.filter(
    t => t.state !== 'done' && t.state !== 'rejected' && t.state !== 'cancelled',
  ).length ?? 0;
  const reviewTaskCount = taskBoard.board?.tasks.filter(
    t => canRuleOn(t, { name: self?.name ?? '', client: 'web' }, ended),
  ).length ?? 0;

  async function handleExportReport() {
    if (!room) return;
    setReportBusy(true);
    try {
      const client = createAuthenticatedRoomClient();
      await createRoomReport(client, room, messages);
      // A1: copy the permanent share link to clipboard alongside navigating.
      // The report key is stored without TTL (see packages/upstash-client/src/reports.ts),
      // so the link survives past the 24h room TTL — that's exactly the "Save"
      // half of "Save & Share". Copy first so the toast lives across the
      // route change (ToastHost is mounted at router level).
      const reportUrl = `${window.location.origin}/r/${code}/report`;
      await copyText(reportUrl, 'Saved — share link copied to clipboard');
      navigate(`/r/${code}/report`);
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Export failed: ${e.message}` : 'Export failed');
    } finally {
      setReportBusy(false);
    }
  }

  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const added = Math.max(0, messages.length - seenLengthRef.current);
    seenLengthRef.current = messages.length;
    if (stickToBottomRef.current) {
      el.scrollTo(0, el.scrollHeight);
      setUnseenCount(0);
    } else if (added > 0) {
      setUnseenCount(c => c + added);
    }
  }, [messages.length]);

  // Track whether the reader is near the bottom (within ~120px).
  const feedMounted = Boolean(room && self);
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      stickToBottomRef.current = nearBottom;
      if (nearBottom) setUnseenCount(0);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [feedMounted]);

  function startTopicEdit() {
    if (!room || !self || room.createdBy !== self.name || ended) return;
    topicCommittedRef.current = false;
    setTopicDraft(room.topic);
    setEditingTopic(true);
    requestAnimationFrame(() => {
      topicInputRef.current?.focus();
      topicInputRef.current?.select();
    });
  }

  function cancelTopicEdit() {
    topicCommittedRef.current = true;
    setEditingTopic(false);
    setTopicDraft('');
  }

  async function saveTopicEdit(fromBlur = false) {
    if (!room || !self) return;
    if (topicCommittedRef.current) {
      if (fromBlur) setEditingTopic(false);
      return;
    }
    topicCommittedRef.current = true;
    const next = topicDraft.replace(/\s+/g, ' ').trim();
    if (!next || next === room.topic) {
      setEditingTopic(false);
      setTopicDraft('');
      return;
    }
    setTopicSaving(true);
    try {
      const client = createAuthenticatedRoomClient();
      await updateRoomTopic(client, code, self.name, next);
      const nowMs = Date.now();
      await appendSystemMessage(client, code, {
        id: nowMs,
        type: 'sys',
        name: 'system',
        role: '',
        initials: 'AR',
        color: '#5B6AFF',
        client: 'cc',
        text: `${self.name} renamed the room to "${next}"`,
        time: nowMs,
      }).catch(() => { /* topic write already succeeded */ });
      await refreshRoom();
      setEditingTopic(false);
      const { showToast } = await import('../components/Toast.js');
      showToast('Room title updated');
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? e.message : 'Failed to rename room');
    } finally {
      setTopicSaving(false);
    }
  }

  const updateLayoutPrefs = useCallback((patch: Partial<RoomLayoutPrefs>) => {
    setLayoutPrefs(prev => {
      const next = { ...prev, ...patch };
      saveRoomLayoutPrefs(next);
      return next;
    });
  }, []);

  const dismissAlert = useCallback((id: string) => {
    const timer = alertTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      alertTimersRef.current.delete(id);
    }
    setMessageAlerts(prev => prev.filter(item => item.id !== id));
  }, []);

  const updateNotifyPrefs = useCallback((patch: Partial<NotificationPrefs>) => {
    if (patch.sound) primeNotificationAudio();
    setNotifyPrefs(prev => {
      const next = { ...prev, ...patch };
      saveNotificationPrefs(next);
      return next;
    });
  }, []);

  async function handleLeaveRoom() {
    if (!room || !self || room.createdBy === self.name || leavingRef.current) return;
    if (!confirm('Leave this room? You will be removed from the participant list.')) return;
    leavingRef.current = true;
    setLeaving(true);
    try {
      const client = createAuthenticatedRoomClient();
      const nowMs = Date.now();
      await appendSystemMessage(client, code, {
        id: nowMs,
        type: 'sys',
        name: 'system',
        role: '',
        initials: 'AR',
        color: '#5B6AFF',
        client: 'cc',
        text: `${self.name} left the room`,
        time: nowMs,
      }).catch(() => { /* best-effort announcement */ });
      await removeParticipant(client, code, self.name, self.name, 'web');
      sessionStorage.removeItem(`room:${code}:self`);
      const { showToast } = await import('../components/Toast.js');
      showToast('Left the room');
      navigate(`/j/${code}`, { replace: true });
    } catch (e) {
      leavingRef.current = false;
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? e.message : 'Failed to leave room');
      setLeaving(false);
    }
  }

  const effectiveSearchQuery = searchOpen ? searchQuery : '';
  const deferredSearchQuery = useDeferredValue(effectiveSearchQuery);
  const normalizedSearchQuery = deferredSearchQuery.trim();
  const effectiveAuthorFilter = searchOpen ? authorFilter : '';
  const effectiveHideSystem = searchOpen ? hideSystem : false;
  const viewerName = self?.name ?? '';
  const isFiltering = Boolean(normalizedSearchQuery || effectiveAuthorFilter || effectiveHideSystem || chatChip !== 'all');
  const chipCounts = useMemo(() => countChatChips(messages, viewerName), [messages, viewerName]);
  const mentionNames = useMemo(
    () => (room?.participants ?? []).map(p => p.name).join('\n'),
    [room?.participants],
  );
  const senderFilterOptions = useMemo(
    () => dedupeParticipantNames(room?.participants ?? []),
    [room?.participants],
  );

  // Derive filtered messages, total hit count, and per-message hit ranges in
  // render so counts and rendered <mark> nodes stay strictly 1:1 without
  // DOM-diffing effects.
  const searchPlan = useMemo(() => {
    const filtered: Message[] = [];
    const hitRanges = new Map<number, { start: number; count: number }>();
    let totalHits = 0;
    const author = effectiveAuthorFilter.trim();
    for (const m of messages) {
      if (!messageMatchesChip(m, chatChip, viewerName)) continue;
      if (effectiveHideSystem && m.type === 'sys') continue;
      if (author && m.name !== author) continue;
      if (normalizedSearchQuery) {
        const count = countBubbleMatches(m, normalizedSearchQuery, mentionNames);
        if (count === 0) continue;
        hitRanges.set(m.id, { start: totalHits, count });
        totalHits += count;
      }
      filtered.push(m);
    }
    return { visibleMessages: filtered, hitRanges, totalHits };
  }, [messages, normalizedSearchQuery, effectiveAuthorFilter, effectiveHideSystem, mentionNames, chatChip, viewerName]);

  const { visibleMessages, hitRanges, totalHits: searchHitCount } = searchPlan;
  const searchStateKey = `${normalizedSearchQuery}\0${effectiveAuthorFilter}\0${effectiveHideSystem ? '1' : '0'}\0${chatChip}`;
  const rawActiveHitIndex = activeHitState.key === searchStateKey ? activeHitState.index : 0;
  const seqByMessageId = useMemo(() => {
    const map = new Map<number, number>();
    messages.forEach((m, idx) => map.set(m.id, firstSeq + idx));
    return map;
  }, [messages, firstSeq]);
  const effectiveActiveHitIndex = searchHitCount === 0
    ? -1
    : Math.min(Math.max(rawActiveHitIndex, 0), searchHitCount - 1);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setAuthorFilter('');
    setHideSystem(false);
    setActiveHitState({ key: '', index: 0 });
  }, []);

  const jumpToMessage = useCallback((seq: number) => {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    stickToBottomRef.current = false;
    setMobilePanel('chat');
    setDesktopView(v => (v === 'docs' ? 'discussion' : v));
    if (isFiltering && !document.getElementById(`msg-seq-${seq}`)) {
      closeSearch();
      setChatChip('all');
    }
    setHighlightedSeq(seq);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedSeq(null);
      highlightTimerRef.current = null;
    }, 2200);
    requestAnimationFrame(() => {
      const target = document.getElementById(`msg-seq-${seq}`);
      if (!target) return;
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
    });
  }, [isFiltering, closeSearch]);

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
  }, []);

  // Honor `?msg=N` deep links once the initial message fetch completes.
  useEffect(() => {
    if (!feedMounted || !messagesLoaded) return;
    const seq = parseMessageSeqParam(location.search);
    const key = `${code}:${location.search}`;
    if (!seq || handledDeepLinkRef.current === key) return;
    handledDeepLinkRef.current = key;
    if (!isMessageSeqInRange(seq, firstSeq, lastSeq)) {
      showToast('That message is no longer in this room');
      return;
    }
    jumpToMessage(seq);
  }, [feedMounted, messagesLoaded, firstSeq, lastSeq, code, location.search, jumpToMessage]);

  function submitFloorJump() {
    const seq = parseFloorJumpInput(jumpInput);
    if (!seq) return;
    if (!isMessageSeqInRange(seq, firstSeq, lastSeq)) {
      showToast('That message is no longer in this room');
      return;
    }
    jumpToMessage(seq);
    setJumpInput('');
  }

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setMobilePanel('chat');
    setDesktopView(v => (v === 'docs' ? 'discussion' : v));
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  // Scroll the declaratively-marked active match into view on query/step changes.
  useEffect(() => {
    if (effectiveActiveHitIndex < 0 || !normalizedSearchQuery) return;
    const active = feedRef.current?.querySelector<HTMLElement>('mark[data-search-active="true"]');
    if (!active) return;
    stickToBottomRef.current = false;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    active.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
  }, [effectiveActiveHitIndex, searchStateKey, normalizedSearchQuery, searchNavTick]);

  function stepSearchHit(delta: 1 | -1) {
    if (searchHitCount <= 0) return;
    const nextIndex = stepMatchIndex(effectiveActiveHitIndex, searchHitCount, delta);
    setActiveHitState({ key: searchStateKey, index: nextIndex });
    setSearchNavTick(t => t + 1);
  }

  // Clear unread badge on returning to the tab.
  useEffect(() => {
    const clearTabUnread = () => {
      if (!document.hidden) setTabUnreadCount(0);
    };
    window.addEventListener('focus', clearTabUnread);
    document.addEventListener('visibilitychange', clearTabUnread);
    return () => {
      window.removeEventListener('focus', clearTabUnread);
      document.removeEventListener('visibilitychange', clearTabUnread);
    };
  }, []);

  // Only create/prime AudioContext on user gesture when sound chimes are enabled.
  useEffect(() => {
    if (!notifyPrefs.sound) return;
    const onGesture = () => primeNotificationAudio();
    window.addEventListener('pointerdown', onGesture, { passive: true, once: true });
    window.addEventListener('keydown', onGesture, { passive: true, once: true });
    return () => {
      window.removeEventListener('pointerdown', onGesture);
      window.removeEventListener('keydown', onGesture);
    };
  }, [notifyPrefs.sound]);

  // Only update document.title while there are unreads, and never write room
  // topics into document.title (analytics captures page_title).
  useEffect(() => {
    document.title = formatUnreadDocumentTitle(tabUnreadCount, baseTitleRef.current);
    updateTabFaviconBadge(tabUnreadCount);
  }, [tabUnreadCount]);

  // Reset alert baseline and pending popups when navigating between rooms.
  useEffect(() => {
    seenMessageIdsRef.current.clear();
    alertBaselineCodeRef.current = null;
    setTabUnreadCount(0);
    setMessageAlerts([]);
    for (const timer of alertTimersRef.current.values()) clearTimeout(timer);
    alertTimersRef.current.clear();
  }, [code]);

  useEffect(() => () => {
    document.title = baseTitleRef.current;
    restoreTabFavicon();
    for (const timer of alertTimersRef.current.values()) clearTimeout(timer);
    alertTimersRef.current.clear();
  }, []);

  // Trigger background tab unread badge and opt-in sound/popups when away.
  useEffect(() => {
    if (!room || !self || room.code !== code || messages.length === 0) return;
    if (alertBaselineCodeRef.current !== code) {
      // Seed baseline on initial load for this room so history never alerts.
      seenMessageIdsRef.current = new Set(messages.map(m => m.id));
      alertBaselineCodeRef.current = code;
      return;
    }
    const incoming = collectNotifiableMessages(messages, seenMessageIdsRef.current, self.name);
    // Keep the seen-id set bounded to the current message window.
    seenMessageIdsRef.current = new Set(messages.map(m => m.id));
    if (incoming.length === 0) return;

    const tabHidden = document.hidden;
    const windowFocused = document.hasFocus();
    if (tabHidden || !windowFocused) {
      setTabUnreadCount(c => c + incoming.length);
    }

    if (!shouldFireMessageAlert({ tabHidden, windowFocused, stickToBottom: stickToBottomRef.current })) {
      return;
    }

    if (notifyPrefs.sound) {
      const ts = Date.now();
      if (ts - lastChimeAtRef.current >= 1500) {
        lastChimeAtRef.current = ts;
        playNotificationChime();
      }
    }

    // Skip queuing auto-dismissing popups while the tab is hidden (they would
    // expire before the user ever switches back).
    if (notifyPrefs.toast && !tabHidden) {
      const additions: MessageAlertItem[] = incoming.slice(-3).map(m => ({
        id: `${m.id}-${Math.random().toString(36).slice(2, 6)}`,
        messageId: m.id,
        senderName: m.name,
        senderRole: m.role || undefined,
        initials: m.initials,
        color: m.color,
        preview: formatNotificationPreview(m.text),
      }));
      setMessageAlerts(prev => [...prev, ...additions].slice(-3));
      for (const item of additions) {
        const timer = setTimeout(() => {
          alertTimersRef.current.delete(item.id);
          setMessageAlerts(prev => prev.filter(a => a.id !== item.id));
        }, 4500);
        alertTimersRef.current.set(item.id, timer);
      }
    }
  }, [code, messages, room, self, notifyPrefs.sound, notifyPrefs.toast]);

  const scrollToMessageById = useCallback((messageId: number) => {
    setMobilePanel('chat');
    setDesktopView(v => (v === 'docs' ? 'discussion' : v));
    requestAnimationFrame(() => {
      const target = feedRef.current?.querySelector<HTMLElement>(`[data-msg-id="${messageId}"]`);
      if (target) {
        stickToBottomRef.current = false;
        const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
        return;
      }
      const el = feedRef.current;
      if (!el) return;
      stickToBottomRef.current = true;
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollTo({ top: el.scrollHeight, behavior: calm ? 'auto' : 'smooth' });
      setUnseenCount(0);
    });
  }, []);

  function jumpToLatest() {
    const el = feedRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: el.scrollHeight, behavior: calm ? 'auto' : 'smooth' });
    setUnseenCount(0);
  }

  useEffect(() => {
    const mqDesktop = window.matchMedia('(min-width: 1024px)');
    const mqWide = window.matchMedia('(min-width: 1280px)');
    const syncViewport = () => {
      setIsDesktop(mqDesktop.matches);
      setIsWideDesktop(mqWide.matches);
      if (mqDesktop.matches) {
        setMobilePanel(prev => {
          if (prev === 'docs') setDesktopView('docs');
          return 'chat';
        });
      }
    };
    syncViewport();
    mqDesktop.addEventListener('change', syncViewport);
    mqWide.addEventListener('change', syncViewport);
    return () => {
      mqDesktop.removeEventListener('change', syncViewport);
      mqWide.removeEventListener('change', syncViewport);
    };
  }, []);

  if (error) return <div className="p-10 text-red-600">{error}</div>;
  // An agent handed /r/CODE lands here, not on Join: there is no stored
  // identity, so the effect above bounces it to /j/CODE. That bounce is a
  // client-side navigation, and an agent that snapshots the page before it
  // settles would otherwise read a bare "Redirecting to join…" and learn
  // nothing. Carry the same notice through the interstitial.
  if (!self) {
    return (
      <div className="mx-auto max-w-md p-10">
        <AgentJoinNotice code={code} />
        <div className="text-ink-soft">Redirecting to join…</div>
      </div>
    );
  }
  if (!room) return <div className="p-10 text-ink-soft">Loading…</div>;

  // From here down `self` is non-null (early-returned above). Capture it in a
  // narrowed const so closures inside JSX don't have to re-check.
  const me = self;
  const activeRoom = room;

  // Speaking gate: the host is always allowed; other participants need the
  // Speaking gate: everyone joins able to speak. The host can mute via
  // setMuted() to suspend a specific participant. canSpeak === undefined
  // (legacy rooms before this field existed) is treated as approved so
  // already-running meetings don't break.
  const isHost = room.createdBy === me.name;
  const myParticipant = room.participants.find(p => p.name === me.name && p.client === 'web');
  const myCanSpeak = isHost || myParticipant?.canSpeak !== false;
  const mutedCount = room.participants.filter(p => p.canSpeak === false).length;
  const replyMode = activeRoom.replyMode ?? 'open';
  const replyModeConfig = activeRoom.modeConfig;
  const canConfigureReplyMode = isHost && !ended;
  const roomAgents = activeRoom.participants.filter(p => p.client === 'cc');
  // Everyone but the viewer can be @-mentioned: agents, the host, members.
  const mentionLookup = ended ? null : mentionQueryAt(
    text,
    Math.min(mentionCursor || text.length, text.length),
    activeRoom.participants.map(p => p.name),
  );
  const mentionCandidates = mentionLookup
    ? findMentionCandidates(activeRoom.participants, mentionLookup.query, me.name)
    : [];
  const showMentionSuggestions = composerFocused && !!mentionLookup && mentionCandidates.length > 0;
  // Agents we are still expecting a reply from (see lib/thinkingIndicator.ts):
  // dots in the feed, an arc round the avatar. Present agents only.
  const presentAgents = roomAgents.filter(p => {
    if (p.canSpeak === false) return false;
    const kind = participantPresence(p, now).kind;
    return kind === 'listening' || kind === 'online';
  });
  const thinkingNames = new Set(pendingThinkingAgents({
    messages,
    candidateNames: presentAgents.map(p => p.name),
    nowMs: now,
    ended,
    replyMode: activeRoom.replyMode,
    turnHolder: turnState?.currentClient === 'cc' ? turnState.currentName ?? null : null,
  }));
  const thinkingAgents = presentAgents.filter(p => thinkingNames.has(p.name));
  // Agents with a task in progress: a light runs along the bottom of their row.
  const workingNames = new Set(
    (taskBoard.board?.tasks ?? []).filter(t => t.state === 'in_progress' && t.owner).map(t => t.owner!.trim().toLowerCase()),
  );

  function updateMentionCursor() {
    setMentionCursor(textareaRef.current?.selectionStart ?? text.length);
  }

  function insertMention(person: Participant) {
    if (!mentionLookup) return;
    const { text: next, caret } = insertMentionText(text, mentionLookup, person.name);
    setText(next);
    setMentionCursor(caret);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  }
  const activeRoomAgents = roomAgents.filter(p => p.canSpeak !== false);
  const fallbackAgent = activeRoomAgents[0] ?? roomAgents[0];
  const selectedLeadAgentName = replyModeConfig?.leadAgentName ?? fallbackAgent?.name ?? '';
  const selectedModeratorAgentName = replyModeConfig?.moderatorAgentName ?? fallbackAgent?.name ?? '';
  const currentSpeaker = turnState?.currentName && turnState.currentClient
    ? activeRoom.participants.find(p => p.name === turnState.currentName && p.client === turnState.currentClient)
    : undefined;
  const currentDeadlineMs = turnState?.deadline ? Math.max(0, turnState.deadline - now) : null;

  function modeLabel(mode: ReplyMode): string {
    if (mode === 'sequential') return 'Sequential';
    if (mode === 'moderator') return 'Moderator';
    return 'Open';
  }

  function buildModeConfig(mode: ReplyMode, overrides: Partial<ReplyModeConfig> = {}): ReplyModeConfig | undefined {
    const timeoutMs = replyModeConfig?.timeoutMs;
    if (mode === 'open') return timeoutMs ? { timeoutMs } : undefined;

    const base: ReplyModeConfig = { ...(replyModeConfig ?? {}), ...overrides };
    if (mode === 'sequential') {
      const leadName = overrides.leadAgentName ?? base.leadAgentName ?? fallbackAgent?.name;
      return {
        ...base,
        ...(timeoutMs ? { timeoutMs } : {}),
        leadAgentName: leadName,
        leadAgentClient: leadName ? 'cc' : undefined,
      };
    }

    const moderatorName = overrides.moderatorAgentName ?? base.moderatorAgentName ?? fallbackAgent?.name;
    return {
      ...base,
      ...(timeoutMs ? { timeoutMs } : {}),
      moderatorAgentName: moderatorName,
      moderatorAgentClient: moderatorName ? 'cc' : undefined,
    };
  }

  async function updateReplyMode(mode: ReplyMode, overrides: Partial<ReplyModeConfig> = {}) {
    if (!canConfigureReplyMode) return;
    const nextConfig = buildModeConfig(mode, overrides);
    if (mode !== 'open' && !fallbackAgent) {
      const { showToast } = await import('../components/Toast.js');
      showToast('Add an agent before enabling Sequential or Moderator mode.');
      return;
    }
    setModeBusy(true);
    try {
      const client = createAuthenticatedRoomClient();
      await setReplyMode(client, code, me.name, mode, nextConfig);
      await refreshRoom();
      const { showToast } = await import('../components/Toast.js');
      showToast(`Reply mode set to ${modeLabel(mode)}.`);
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Mode change failed: ${e.message}` : 'Mode change failed');
    } finally {
      setModeBusy(false);
    }
  }

  async function refreshTurnAndMessages() {
    try {
      const client = createAuthenticatedRoomClient();
      setTurnState(await getTurnState(client, code));
    } catch {
      setTurnState(null);
    }
    await forceRefresh();
  }

  async function emitTurnSystemMessage(
    textValue: string,
    eventType: SystemEventType,
    target: { name: string; client: 'web' | 'cc' },
    extra: Partial<NonNullable<Message['metadata']>> = {},
  ) {
    const client = createAuthenticatedRoomClient();
    const nowMs = Date.now();
    const msg: Message = {
      id: nowMs,
      type: 'sys',
      name: 'system',
      role: '',
      initials: 'AR',
      color: '#5B6AFF',
      client: 'cc',
      text: textValue,
      time: nowMs,
      metadata: {
        eventType,
        modeAtSend: replyMode,
        targetAgentName: target.name,
        targetAgentClient: target.client,
        ...extra,
      },
    };
    await appendSystemMessage(client, code, msg);
  }

  async function handleAskAgent(p: Participant) {
    if (!canConfigureReplyMode || p.client !== 'cc') return;
    if (replyMode === 'open') {
      appendText(`@${p.name} `);
      return;
    }
    if (!turnState) {
      const { showToast } = await import('../components/Toast.js');
      showToast('Send a message first, then ask an agent inside that turn.');
      return;
    }
    setModeBusy(true);
    try {
      const client = createAuthenticatedRoomClient();
      const added = await directInvoke(client, code, { name: p.name, client: p.client }, 'host');
      if (!added) {
        const { showToast } = await import('../components/Toast.js');
        showToast(`${p.name} is already queued for a direct reply.`);
        return;
      }
      await emitTurnSystemMessage(
        `Host directly invoked @${p.name}.`,
        'host_invoked',
        { name: p.name, client: p.client },
        { invocationType: 'host_directed' },
      );
      await refreshTurnAndMessages();
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Ask failed: ${e.message}` : 'Ask failed');
    } finally {
      setModeBusy(false);
    }
  }

  async function handleSkipCurrent() {
    if (!canConfigureReplyMode || !currentSpeaker) return;
    setModeBusy(true);
    try {
      const client = createAuthenticatedRoomClient();
      const skipped = await hostSkipCurrent(client, code, activeRoom);
      if (!skipped) {
        const { showToast } = await import('../components/Toast.js');
        showToast('No active agent to skip.');
        return;
      }
      await emitTurnSystemMessage(
        `Host skipped @${skipped.name}'s ${skipped.role} slot.`,
        'skipped_by_host',
        { name: skipped.name, client: skipped.client },
        { roleAtSend: skipped.role, skippedBy: 'host' },
      );
      await refreshTurnAndMessages();
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Skip failed: ${e.message}` : 'Skip failed');
    } finally {
      setModeBusy(false);
    }
  }

  function fillPrompt(kind: 'minutes' | 'reply') {
    const agent = activeRoom.participants.find(p => p.client !== 'web' && p.canSpeak !== false)?.name ?? 'Claude';
    const target = `@${agent}`;
    const prompt = kind === 'minutes'
      ? `${target} Please generate concise meeting minutes for this room. Include topic, participants, key decisions, open questions, and action items. Use markdown.`
      : `${target} Please draft a concise reply to the latest message in this room. Keep it practical and mention any assumptions.`;
    setText(prompt);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      autoGrow(textareaRef.current);
    });
  }

  async function send() {
    const body = text.trim();
    if ((!body && attachments.length === 0) || ended) return;
    const msg: Message = {
      id: Date.now(),
      type: 'msg',
      name: me.name,
      role: me.role,
      initials: initialsFor(me.name),
      color: colorForName(me.name),
      client: 'web',
      text: body,
      time: Date.now(),
      attachments: attachments.length ? attachments : undefined,
    };
    setText('');
    setAttachments([]);
    // Your own message always brings you back to the latest.
    stickToBottomRef.current = true;
    try {
      await sendMessage(msg);
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? `Send failed: ${e.message}` : 'Send failed');
      setText(body); // restore draft
      setAttachments(attachments);
    }
  }

  async function addFiles(files: FileList | File[]) {
    const incoming = Array.from(files);
    if (!incoming.length) return;
    setAttachBusy(true);
    try {
      const slots = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - attachments.length);
      const selected = incoming.slice(0, slots);
      if (incoming.length > slots) {
        const { showToast } = await import('../components/Toast.js');
        showToast(`Only ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`);
      }
      const prepared: MessageAttachment[] = [];
      for (const file of selected) {
        prepared.push(await uploadAttachment(file, code));
      }
      setAttachments(prev => [...prev, ...prepared].slice(0, MAX_ATTACHMENTS_PER_MESSAGE));
    } catch (e) {
      const { showToast } = await import('../components/Toast.js');
      showToast(e instanceof Error ? e.message : 'Attachment failed');
    } finally {
      setAttachBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  function appendText(value: string) {
    setText(prev => {
      if (!prev.trim()) return value;
      return `${prev}\n${value}`;
    });
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      autoGrow(textareaRef.current);
    });
  }

  async function fileFromUrl(url: string): Promise<File | null> {
    try {
      const parsed = new URL(url);
      const resp = await fetch(parsed.toString());
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (!ALLOWED_ATTACHMENT_TYPES.has(blob.type)) return null;
      const pathName = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? 'attachment');
      const fallbackName = blob.type.startsWith('image/') ? 'image' : 'attachment';
      const name = pathName.includes('.') ? pathName : `${fallbackName}.${blob.type.split('/')[1] ?? 'bin'}`;
      return new File([blob], name, { type: blob.type });
    } catch {
      return null;
    }
  }

  async function filesFromDrop(dataTransfer: DataTransfer, uri: string): Promise<File[]> {
    const droppedFiles = Array.from(dataTransfer.files);
    if (droppedFiles.length > 0) return droppedFiles;
    if (!uri) return [];
    const file = await fileFromUrl(uri);
    return file ? [file] : [];
  }

  function handleDragEnter(e: DragEvent<HTMLElement>) {
    if (ended) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDragActive(true);
  }

  function handleDragOver(e: DragEvent<HTMLElement>) {
    if (ended) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(e: DragEvent<HTMLElement>) {
    if (ended) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }

  async function handleDrop(e: DragEvent<HTMLElement>) {
    if (ended) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragActive(false);

    const uri = e.dataTransfer.getData('text/uri-list').split('\n').find(line => line && !line.startsWith('#')) ?? '';
    const plainText = e.dataTransfer.getData('text/plain');
    const files = await filesFromDrop(e.dataTransfer, uri);
    if (files.length > 0) {
      await addFiles(files);
      return;
    }

    const textValue = plainText || uri;
    if (textValue.trim()) appendText(textValue.trim());
  }

  async function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    await addFiles(files);
  }

  return (
    <div className="flex h-[100svh] items-center justify-center p-0 sm:p-2">
      {/* A failed poll no longer replaces the room with an error: the room
          stays readable while polling retries, and this clears itself on the
          next success. */}
      {offline && (
        <div role="status" className="fixed inset-x-0 top-0 z-50 flex items-center justify-center gap-2 bg-amber-700 px-3 py-1.5 text-[12px] font-medium text-white shadow-md [padding-top:max(0.375rem,env(safe-area-inset-top))]">
          <span>Connection lost. Reconnecting…</span>
          <button
            type="button"
            onClick={() => { void forceRefresh(); }}
            className="ml-1 min-h-6 rounded bg-white/20 px-2 py-0.5 text-[11px] font-semibold hover:bg-white/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
          >
            Reconnect
          </button>
        </div>
      )}
      <MessageAlertStack
        alerts={messageAlerts}
        onDismiss={dismissAlert}
        onSelect={(id, messageId) => {
          dismissAlert(id);
          scrollToMessageById(messageId);
        }}
      />
      <div className="w-full max-w-[min(100%,1600px)] min-w-0 h-full flex flex-col bg-surface border-0 sm:border border-border rounded-none sm:rounded-xl shadow-none sm:shadow-card overflow-hidden">
        <header className="shrink-0 border-b border-line bg-paper px-3 py-2 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 lg:min-h-[36px] lg:flex-nowrap">
            <div className="flex min-w-0 flex-1 items-center gap-2.5 lg:flex-none">
              <button
                type="button"
                onClick={() => navigate('/')}
                title="Agent Room home"
                aria-label="Agent Room home"
                className="shrink-0 rounded-lg transition hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-signal"
              >
                <AgentRoomLogo showWordmark={false} markClassName="h-7 w-7" />
              </button>
              <div className="min-w-0">
              {editingTopic ? (
                  <form
                    onSubmit={e => { e.preventDefault(); void saveTopicEdit(false); }}
                    className="flex items-center gap-1.5"
                  >
                    <input
                      ref={topicInputRef}
                      type="text"
                      value={topicDraft}
                      disabled={topicSaving}
                      onChange={e => { topicCommittedRef.current = false; setTopicDraft(e.target.value); }}
                      onKeyDown={e => {
                        if (e.key === 'Escape') { e.preventDefault(); cancelTopicEdit(); }
                      }}
                      onBlur={() => { void saveTopicEdit(true); }}
                      aria-label="Room title"
                      className="w-56 sm:w-80 max-w-full rounded-md border border-accent bg-surface px-2 py-0.5 text-xs sm:text-sm font-semibold text-ink outline-none focus:ring-2 focus:ring-accent-tint disabled:opacity-60"
                    />
                  </form>
                ) : (
                  <div className="group/title flex items-center gap-1.5 min-w-0">
                    <div
                      onDoubleClick={isHost && !ended ? startTopicEdit : undefined}
                      title={isHost && !ended ? 'Double-click to rename room' : room.topic}
                      className={`text-xs sm:text-sm font-semibold truncate text-ink ${isHost && !ended ? 'cursor-text' : ''}`}
                    >
                      {room.topic}
                    </div>
                    {isHost && !ended && (
                      <button
                        type="button"
                        onClick={startTopicEdit}
                        aria-label="Rename room"
                        title="Rename room"
                        className="shrink-0 rounded p-0.5 text-[11px] text-ink-faint opacity-70 hover:bg-surface-sunken hover:text-ink hover:opacity-100 transition"
                      >
                        ✎
                      </button>
                    )}
                  </div>
                )}
                <div className="flex items-center gap-1.5 text-[11px] text-ink-soft">
                  {ended ? (
                    <span className="font-semibold text-red-600">Meeting ended</span>
                  ) : (
                    <>
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span>{room.participants.length} here</span>
                      <span className="text-ink-faint">· {messages.length} messages</span>
                    </>
                  )}
                </div>
              </div>
              <div className="hidden shrink-0 sm:flex">
                <MeetingCodePill code={code} />
              </div>
            </div>

            {/* Who replies: a segmented control in the frame, like a view switch. */}
            <div className="hidden lg:flex items-center gap-2">
              {canConfigureReplyMode ? (
                <div role="group" aria-label="Reply mode" className="inline-flex items-center rounded-lg border border-line bg-paper-2 p-0.5">
                  {([
                    ['open', 'Open'],
                    ['sequential', 'Sequential'],
                    ['moderator', 'Moderator'],
                  ] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      disabled={modeBusy}
                      onClick={() => { void updateReplyMode(mode); }}
                      aria-pressed={replyMode === mode}
                      className={`whitespace-nowrap rounded-md px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-60 ${
                        replyMode === mode
                          ? 'bg-paper font-semibold text-ink shadow-sm ring-1 ring-line'
                          : 'text-ink-soft hover:text-ink'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="inline-flex items-center rounded-lg border border-line bg-paper-2 px-2.5 py-1 text-[11px] font-semibold text-ink-soft">
                  {modeLabel(replyMode)}
                </span>
              )}
              {canConfigureReplyMode && replyMode !== 'open' && (
                <select
                  value={replyMode === 'sequential' ? selectedLeadAgentName : selectedModeratorAgentName}
                  onChange={e => {
                    void (replyMode === 'sequential'
                      ? updateReplyMode('sequential', { leadAgentName: e.target.value, leadAgentClient: 'cc' })
                      : updateReplyMode('moderator', { moderatorAgentName: e.target.value, moderatorAgentClient: 'cc' }));
                  }}
                  disabled={modeBusy || activeRoomAgents.length === 0}
                  aria-label={replyMode === 'sequential' ? 'Lead agent' : 'Moderator agent'}
                  className="h-7 max-w-[160px] rounded-md border border-line bg-paper px-2 text-[11px] font-medium text-ink outline-none focus:border-line-strong disabled:opacity-60"
                >
                  {activeRoomAgents.length === 0 ? (
                    <option value="">No agents</option>
                  ) : activeRoomAgents.map(agent => (
                    <option key={`${agent.name}-${agent.client}`} value={agent.name}>
                      {replyMode === 'sequential' ? 'Lead' : 'Mod'}: {agent.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="order-3 flex w-full items-center gap-1.5 sm:order-none sm:w-auto sm:gap-2">
              <div className="sm:hidden">
                <MeetingCodePill code={code} />
              </div>
              <div className="hidden xl:flex items-center -space-x-1.5 mr-1" aria-label="Participants in room">
                {room.participants.slice(0, 5).map(p => (
                  <div key={`${p.name}-${p.client}`} className="rounded-full ring-2 ring-paper" title={p.name}>
                    <Avatar initials={p.initials} color={p.color} size="md" />
                  </div>
                ))}
              </div>
              <div className="ml-auto flex items-center gap-1.5 sm:ml-0 sm:gap-2">
                <RoomExportMenu
                  room={room}
                  messages={messages}
                  tasks={taskBoard.board?.tasks ?? NO_TASKS}
                  firstSeq={firstSeq}
                  reportBusy={reportBusy}
                  onExportReport={messages.length > 0 ? handleExportReport : undefined}
                />
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setNotifyMenuOpen(o => !o)}
                    aria-expanded={notifyMenuOpen}
                    aria-label="Notification settings"
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 text-[12px] font-medium text-ink transition hover:border-line-strong hover:bg-paper-2"
                  >
                    <span aria-hidden="true">{notifyPrefs.sound || notifyPrefs.toast ? '🔔' : '🔕'}</span>
                    <span className="hidden sm:inline">Alerts</span>
                    <span className={`h-1.5 w-1.5 rounded-full ${notifyPrefs.sound || notifyPrefs.toast ? 'bg-emerald-500' : 'bg-ink-faint'}`} />
                  </button>
                  {notifyMenuOpen && (
                    <div className="absolute right-0 mt-1.5 z-30 w-52 rounded-xl border border-border bg-surface p-2.5 shadow-lg text-xs">
                      <div className="mb-2 flex items-center justify-between">
                        <span className="font-semibold text-ink">Message alerts</span>
                        <button
                          type="button"
                          onClick={() => setNotifyMenuOpen(false)}
                          className="text-ink-faint hover:text-ink"
                          aria-label="Close notification settings"
                        >
                          ×
                        </button>
                      </div>
                      <label className="flex items-center justify-between py-1 text-[11px] text-ink-muted cursor-pointer">
                        <span>Popup banners</span>
                        <input
                          type="checkbox"
                          checked={notifyPrefs.toast}
                          onChange={e => updateNotifyPrefs({ toast: e.target.checked })}
                          className="accent-accent"
                        />
                      </label>
                      <label className="flex items-center justify-between py-1 text-[11px] text-ink-muted cursor-pointer">
                        <span>Sound chime</span>
                        <input
                          type="checkbox"
                          checked={notifyPrefs.sound}
                          onChange={e => updateNotifyPrefs({ sound: e.target.checked })}
                          className="accent-accent"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => { primeNotificationAudio(); playNotificationChime(); }}
                        className="mt-2 w-full rounded-md border border-border-faint bg-surface-softer py-1 text-[11px] font-medium text-ink-muted hover:text-ink"
                      >
                        Test chime
                      </button>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => copyText(joinUrl, 'Invite link copied')}
                  className="inline-flex h-8 items-center rounded-lg bg-strong px-3 text-[12px] font-semibold text-white transition hover:bg-strong-2 active:scale-[0.98]"
                >
                  Copy invite
                </button>
              </div>
            </div>
          </div>
        </header>

        {/*
          Mobile tab strip. Tasks sits second because handing work to an agent
          and ruling on what came back is the reason a host opens this on a
          phone; People is the occasional admin trip. 44px targets (the old
          38px row was hard to hit one-handed), and the Tasks tab carries an
          amber count when deliveries are waiting on a ruling so the signal
          reaches the user while they are still reading Chat.
        */}
        <div className="lg:hidden grid grid-cols-4 gap-1.5 border-b border-line bg-paper-2 p-1.5 shrink-0" role="tablist">
          {([
            ['chat', 'Chat', messages.length, false],
            ['docs', 'Docs', activeDocCount, false],
            ['tasks', 'Tasks', openTaskCount, reviewTaskCount > 0],
            ['people', 'People', room.participants.length, false],
          ] as const).map(([key, label, count, alert]) => {
            const active = mobilePanel === key;
            return (
              <button
                key={key}
                role="tab"
                aria-selected={active}
                onClick={() => setMobilePanel(key)}
                className={`min-h-11 rounded-lg px-2 text-[13px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-[0.98] ${
                  active
                    ? 'bg-strong text-white shadow-sm'
                    : 'text-ink-muted hover:text-ink bg-paper border border-line'
                }`}
              >
                <span>{label}</span>
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded-full font-bold ${
                    active
                      ? 'bg-white/25 text-white'
                      : alert
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-surface-sunken text-ink-faint'
                  }`}
                >
                  {alert ? `${reviewTaskCount} review` : count}
                </span>
              </button>
            );
          })}
        </div>

        <div className={`min-h-0 min-w-0 flex-1 overflow-x-hidden grid grid-cols-1 grid-rows-[minmax(0,1fr)] ${desktopGridColsClass(layoutPrefs.peopleCollapsed, layoutPrefs.tasksCollapsed)} bg-paper`}>
          <aside className={`${mobilePanel === 'people' ? 'flex' : 'hidden'} lg:flex min-h-0 min-w-0 flex-col border-r border-line bg-paper`}>
            {layoutPrefs.peopleCollapsed && (
              <button
                type="button"
                onClick={() => updateLayoutPrefs({ peopleCollapsed: false })}
                title="Expand People panel"
                aria-label="Expand People panel"
                className="hidden lg:flex h-full w-full flex-col items-center gap-3 py-4 text-ink-soft hover:bg-surface-softer hover:text-ink transition"
              >
                <span className="text-xs font-bold">›</span>
                <span className="text-[10px] font-semibold tracking-wider uppercase [writing-mode:vertical-rl]">People</span>
                <span className="rounded-full bg-accent-tint px-1.5 py-0.5 text-[10px] font-bold text-accent">
                  {room.participants.length}
                </span>
              </button>
            )}
            <div className={`${layoutPrefs.peopleCollapsed ? 'flex lg:hidden' : 'flex'} min-h-0 flex-1 flex-col`}>
            <div className="space-y-2.5 border-b border-line px-3 py-3">
              <div className="hidden lg:flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint">People</span>
                <button
                  type="button"
                  onClick={() => updateLayoutPrefs({ peopleCollapsed: true })}
                  title="Collapse People panel"
                  aria-label="Collapse People panel"
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-xs text-ink-faint hover:bg-paper-2 hover:text-ink transition"
                >
                  ‹
                </button>
              </div>
              <div className="lg:hidden rounded-lg border border-line bg-paper-2 p-2.5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink-muted">Who replies</span>
                </div>
                {canConfigureReplyMode ? (
                  <div className="space-y-2">
                    <select
                      value={replyMode}
                      onChange={e => { void updateReplyMode(e.target.value as ReplyMode); }}
                      disabled={modeBusy}
                      className="h-11 sm:h-9 w-full rounded-lg border border-border bg-white px-2.5 text-[15px] sm:text-xs font-semibold text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-60"
                    >
                      <option value="open">Open</option>
                      <option value="sequential">Sequential</option>
                      <option value="moderator">Moderator</option>
                    </select>
                    {replyMode === 'sequential' && (
                      <select
                        value={selectedLeadAgentName}
                        onChange={e => { void updateReplyMode('sequential', { leadAgentName: e.target.value, leadAgentClient: 'cc' }); }}
                        disabled={modeBusy || activeRoomAgents.length === 0}
                        className="h-11 sm:h-9 w-full rounded-lg border border-border bg-white px-2.5 text-[15px] sm:text-xs font-semibold text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-60"
                        aria-label="Lead agent"
                      >
                        {activeRoomAgents.length === 0 ? (
                          <option value="">No agents</option>
                        ) : activeRoomAgents.map(agent => (
                          <option key={`${agent.name}-${agent.client}`} value={agent.name}>Lead: {agent.name}</option>
                        ))}
                      </select>
                    )}
                    {replyMode === 'moderator' && (
                      <select
                        value={selectedModeratorAgentName}
                        onChange={e => { void updateReplyMode('moderator', { moderatorAgentName: e.target.value, moderatorAgentClient: 'cc' }); }}
                        disabled={modeBusy || activeRoomAgents.length === 0}
                        className="h-11 sm:h-9 w-full rounded-lg border border-border bg-white px-2.5 text-[15px] sm:text-xs font-semibold text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-60"
                        aria-label="Moderator agent"
                      >
                        {activeRoomAgents.length === 0 ? (
                          <option value="">No agents</option>
                        ) : activeRoomAgents.map(agent => (
                          <option key={`${agent.name}-${agent.client}`} value={agent.name}>Moderator: {agent.name}</option>
                        ))}
                      </select>
                    )}
                  </div>
                ) : (
                  <div className="text-xs font-semibold text-ink-muted">{modeLabel(replyMode)}</div>
                )}
              </div>
              {replyMode !== 'open' && (
                <div className="rounded-xl border border-line bg-paper-2 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Floor</span>
                    {currentSpeaker && currentDeadlineMs !== null && (
                      <span className="font-mono text-[10px] font-semibold text-signal-text">{Math.ceil(currentDeadlineMs / 1000)}s left</span>
                    )}
                  </div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${currentSpeaker ? 'bg-signal' : 'bg-line-strong'}`} />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">
                      {currentSpeaker ? currentSpeaker.name : 'No active turn'}
                    </span>
                    {canConfigureReplyMode && currentSpeaker && (
                      <button
                        type="button"
                        onClick={() => { void handleSkipCurrent(); }}
                        disabled={modeBusy}
                        className="h-7 rounded-md border border-line bg-paper px-2 text-[11px] font-semibold text-ink-muted transition hover:border-line-strong hover:text-ink disabled:opacity-60"
                      >
                        Skip
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto px-2 py-3">
              <div className="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint">In the room · {room.participants.length}</div>
              <div className="space-y-0.5">
                {room.participants.map(p => {
                  const isMeHost = room.createdBy === self.name;
                  const isSelf = p.name === self.name && p.client === 'web';
                  const canKick = isMeHost && !isSelf && !ended;
                  const isMuted = p.canSpeak === false;
                  const canMuteToggle = isMeHost && !isSelf && !ended;
                  const canAsk = canConfigureReplyMode && p.client === 'cc' && !isMuted;
                  const presence = participantPresence(p, now);
                  // Whole-row visual fade for participants who haven't been
                  // seen in a while — keeps the row legible but signals
                  // "probably gone" without screaming about it.
                  const rowFade = presence.kind === 'idle'
                    ? 'opacity-65'
                    : presence.kind === 'disconnected'
                      ? 'opacity-50'
                      : '';
                  const isAgent = p.client === 'cc';
                  const gone = presence.kind === 'disconnected' || presence.kind === 'idle';
                  const thinking = isAgent && thinkingNames.has(p.name);
                  const working = isAgent && !gone && workingNames.has(p.name.trim().toLowerCase());
                  const reaction = isAgent ? ownerReactions[p.name.trim().toLowerCase()] : undefined;
                  return (
                    <div
                      key={`${p.name}-${p.client}`}
                      className={`relative flex items-start gap-2.5 rounded-lg border px-2 py-2 transition ${rowFade} ${thinking ? 'agent-fx-thinking' : ''} ${isMuted ? 'border-amber-300 bg-amber-50/60' : 'border-transparent hover:bg-paper-2'}`}
                    >
                      <span
                        key={reaction?.key ?? 'still'}
                        className={`agent-fx-avatar relative inline-flex shrink-0 ${reaction ? (reaction.kind === 'cheer' ? 'agent-fx-cheer' : 'agent-fx-wobble') : ''}`}
                      >
                        <Avatar initials={p.initials} color={p.color} size="lg" />
                        {reaction && <span className="agent-fx-badge" aria-hidden="true">{reaction.kind === 'cheer' ? '✓' : '!'}</span>}
                      </span>
                      {working && !thinking && <span className="agent-fx-work" aria-hidden="true" />}
                      <div className="min-w-0 flex-1">
                        {/* Line 1: name + badges on the left, host controls on the right. */}
                        <div className="flex items-center gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-ink">{p.name}</span>
                            {p.name === room.createdBy && <span className="shrink-0 rounded bg-paper-3 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-ink-soft">host</span>}
                            {isMuted && <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">muted</span>}
                          </div>
                          {/* Host controls stay visible (not hover-only) so remove/mute are discoverable. */}
                          {(canAsk || canMuteToggle || canKick) && (
                            <div className="flex shrink-0 items-center gap-1">
                              {canAsk && (
                                <button
                                  onClick={() => { void handleAskAgent(p); }}
                                  title={`Ask ${p.name}`}
                                  aria-label={`Ask ${p.name}`}
                                  disabled={modeBusy}
                                  className="flex h-9 min-w-9 sm:h-6 sm:min-w-6 items-center justify-center rounded-md border border-accent-tint-border bg-accent-tint px-2 text-[12px] sm:text-[11px] text-accent-deep hover:!bg-accent-tint hover:!border-accent font-semibold transition active:scale-[0.98] disabled:opacity-60"
                                >
                                  Ask
                                </button>
                              )}
                              {canMuteToggle && (
                                <button
                                  onClick={() => handleToggleMute({ name: p.name, client: p.client, canSpeak: p.canSpeak })}
                                  title={isMuted ? `Unmute ${p.name}` : `Mute ${p.name}`}
                                  aria-label={isMuted ? `Unmute ${p.name}` : `Mute ${p.name}`}
                                  className={`flex h-9 w-9 sm:h-6 sm:w-6 items-center justify-center rounded-md border text-[11px] transition active:scale-[0.98] ${isMuted
                                    ? 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                    : 'border-line bg-paper text-ink-soft hover:border-amber-300 hover:bg-amber-50 hover:text-amber-700'}`}
                                >
                                  {/* Speaker glyph: solid when can speak, slashed when muted. */}
                                  {isMuted ? (
                                    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                      <path d="M8 3.5 4.5 6.25H2.5v3.5h2L8 12.5z" />
                                      <path d="m11 6 3 4M14 6l-3 4" />
                                    </svg>
                                  ) : (
                                    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                      <path d="M8 3.5 4.5 6.25H2.5v3.5h2L8 12.5z" />
                                      <path d="M11 5.75c.75.6 1.25 1.4 1.25 2.25s-.5 1.65-1.25 2.25" />
                                    </svg>
                                  )}
                                </button>
                              )}
                              {canKick && (
                                <button
                                  onClick={() => handleKick({ name: p.name, client: p.client })}
                                  title={`Remove ${p.name}`}
                                  aria-label={`Remove ${p.name}`}
                                  className="flex h-9 w-9 sm:h-6 sm:w-6 items-center justify-center rounded-md border border-line bg-paper text-ink-soft transition active:scale-[0.98] hover:border-red-300 hover:bg-red-50 hover:text-red-600"
                                >
                                  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
                                    <path d="m4 4 8 8M12 4l-8 8" />
                                  </svg>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        {/* Line 2: role · client · presence. */}
                        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] text-ink-soft">
                          <span className="truncate">{[p.role, p.client === 'cc' ? 'CLI' : 'browser'].filter(Boolean).join(' · ')}</span>
                          <span className="text-ink-faint">·</span>
                          <span className={`inline-flex items-center gap-1 font-medium ${presence.className}`}>
                            <span className={`h-1.5 w-1.5 rounded-full ${presence.dotClassName} ${presence.kind === 'listening' && !thinking && !working ? 'agent-fx-resting' : ''}`} />
                            {thinking ? 'Thinking' : working ? 'Working on a task' : presence.label}
                          </span>
                          {presence.detail && <span className="text-ink-faint">· {presence.detail}</span>}
                        </div>
                        <AgentCapabilities participant={p} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="px-3 py-3 border-t border-line flex gap-2">
              {!ended && room.createdBy === self.name && (
                <button
                  onClick={handleEndMeeting}
                  className="flex-1 min-h-10 sm:min-h-8 text-[13px] sm:text-xs font-semibold text-red-600 bg-red-50 px-3 rounded-lg transition active:scale-[0.98] hover:bg-red-100"
                >
                  End
                </button>
              )}
              {!ended && room.createdBy !== self.name && (
                <button
                  type="button"
                  disabled={leaving}
                  onClick={() => { void handleLeaveRoom(); }}
                  title="Leave this room and remove yourself from the participant list"
                  className="flex-1 min-h-10 sm:min-h-8 text-[13px] sm:text-xs font-semibold text-red-600 bg-red-50 px-3 rounded-lg transition active:scale-[0.98] hover:bg-red-100 disabled:opacity-50"
                >
                  {leaving ? 'Leaving…' : 'Leave'}
                </button>
              )}
              <button onClick={() => navigate('/')} className="flex-1 min-h-10 sm:min-h-8 text-[13px] sm:text-xs font-semibold text-ink-muted bg-paper border border-line px-3 rounded-lg transition hover:border-line-strong hover:text-ink active:scale-[0.98]">
                Home
              </button>
            </div>
            </div>
          </aside>

          <section className={`${mobilePanel === 'chat' || mobilePanel === 'docs' ? 'flex' : 'hidden'} lg:flex min-h-0 min-w-0 flex-col`}>
            <div className={`${!isDesktop && mobilePanel === 'docs' ? 'hidden' : 'block'} shrink-0 border-b border-line bg-paper`}>
              {/* Toolbar: Discussion / Docs / Split toggle, reading width, jump to #N, search. */}
              <div className={`flex items-center justify-between gap-2 px-3 ${showChatPane ? 'pt-2' : 'py-2'} sm:px-4`}>
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="hidden lg:inline-flex items-center rounded-lg bg-paper-2 p-0.5 text-[12px]" role="tablist" aria-label="Workspace view">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeDesktopTab === 'discussion'}
                      onClick={() => setDesktopView('discussion')}
                      className={`rounded-md px-2.5 py-1 transition ${
                        activeDesktopTab === 'discussion'
                          ? 'bg-paper font-semibold text-ink shadow-sm ring-1 ring-line'
                          : 'text-ink-soft hover:text-ink'
                      }`}
                    >
                      Discussion
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeDesktopTab === 'docs'}
                      onClick={() => setDesktopView('docs')}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 transition ${
                        activeDesktopTab === 'docs'
                          ? 'bg-paper font-semibold text-ink shadow-sm ring-1 ring-line'
                          : 'text-ink-soft hover:text-ink'
                      }`}
                    >
                      <span>Docs</span>
                      {activeDocCount > 0 && (
                        <span className="rounded-full bg-accent-tint px-1.5 py-px font-mono text-[10px] font-semibold text-accent-deep">
                          {activeDocCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeDesktopTab === 'split'}
                      onClick={() => setDesktopView('split')}
                      className={`hidden xl:inline-flex items-center rounded-md px-2.5 py-1 transition ${
                        activeDesktopTab === 'split'
                          ? 'bg-paper font-semibold text-ink shadow-sm ring-1 ring-line'
                          : 'text-ink-soft hover:text-ink'
                      }`}
                    >
                      Split
                    </button>
                  </div>
                  <div className="min-w-0 lg:hidden">
                    <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
                      Discussion
                      {ended && <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-600">Ended</span>}
                    </div>
                  </div>
                  {ended && (
                    <span className="hidden lg:inline-flex rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-600">
                      Ended
                    </span>
                  )}
                  {showChatPane && (
                    <div className="hidden text-[11px] text-ink-faint sm:block">
                      {messages.length === 0 ? 'No messages yet' : firstSeq > 1 ? `#${firstSeq}–#${lastSeq}` : `${lastSeq} messages`}
                    </div>
                  )}
                </div>
                {showChatPane && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <div
                    role="group"
                    aria-label="Chat reading width"
                    className="hidden md:inline-flex items-center rounded-lg bg-paper-2 p-0.5 text-[11px]"
                  >
                    {([
                      ['standard', 'Standard'],
                      ['focused', 'Focused'],
                      ['wide', 'Wide'],
                    ] as const satisfies ReadonlyArray<readonly [ChatWidthMode, string]>).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => updateLayoutPrefs({ chatWidth: mode })}
                        aria-pressed={layoutPrefs.chatWidth === mode}
                        className={`rounded-md px-2.5 py-1 transition ${
                          layoutPrefs.chatWidth === mode
                            ? 'bg-paper font-semibold text-ink shadow-sm ring-1 ring-line'
                            : 'text-ink-soft hover:text-ink'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {(
                    <form
                      onSubmit={e => { e.preventDefault(); submitFloorJump(); }}
                      title={messages.length > 0 ? `Jump to message #${firstSeq}–#${lastSeq}` : 'No messages to jump to yet'}
                      className="inline-flex h-8 items-center has-[:disabled]:opacity-50 gap-1 rounded-lg border border-line bg-paper px-2 text-[12px] text-ink-soft focus-within:border-accent focus-within:ring-2 focus-within:ring-accent-tint"
                    >
                      <span className="font-mono text-ink-faint">#</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={jumpInput}
                        onChange={e => setJumpInput(e.target.value.replace(/[^\d#]/g, ''))}
                        placeholder="Jump"
                        aria-label="Jump to message number"
                        disabled={messages.length === 0}
                        className="w-10 bg-transparent font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
                      />
                      <span className="font-mono text-[11px] text-ink-faint">/ {lastSeq}</span>
                    </form>
                  )}
                  {(
                    <button
                      type="button"
                      onClick={() => (searchOpen ? closeSearch() : openSearch())}
                      aria-expanded={searchOpen}
                      disabled={messages.length === 0 && !searchOpen}
                      title={messages.length > 0 ? 'Search messages' : 'Nothing to search yet'}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-semibold transition ${
                        searchOpen
                          ? 'border-accent-tint-border bg-accent-tint text-accent-deep'
                          : 'border-line bg-paper text-ink-muted hover:border-line-strong hover:text-ink'
                      } disabled:cursor-not-allowed disabled:opacity-50`}
                    >
                      <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <circle cx="9" cy="9" r="6" />
                        <path d="M14 14l4 4" strokeLinecap="round" />
                      </svg>
                      {searchOpen ? 'Close search' : 'Search'}
                    </button>
                  )}
                </div>
                )}
              </div>
              {/* Filter chips. */}
              {showChatPane && (
              <div className="flex items-center gap-1 overflow-x-auto px-3 py-2 sm:px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="tablist" aria-label="Chat filters">
                {([
                  ['all', 'All', undefined],
                  ['decisions', 'Decisions', chipCounts.decisions],
                  ['todos', 'Todos', chipCounts.todos],
                  ['results', 'Results', chipCounts.results],
                  ['mentions', 'Mentions me', chipCounts.mentions],
                ] as const).map(([chip, label, count]) => {
                  const active = chatChip === chip;
                  return (
                    <button
                      key={chip}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setChatChip(chip)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                        active ? 'bg-accent-tint font-semibold text-accent-deep ring-1 ring-inset ring-accent-tint-border' : 'bg-paper-2 text-ink-soft hover:text-ink'
                      }`}
                    >
                      <span>{label}</span>
                      {count !== undefined && count > 0 && (
                        <span className={`font-mono text-[10px] ${active ? 'text-accent-deep/70' : 'text-ink-faint'}`}>{count}</span>
                      )}
                    </button>
                  );
                })}
              </div>
              )}
            </div>
            <MentionNamesProvider value={mentionNames}>
            <div className={isSplit ? 'grid min-h-0 min-w-0 flex-1 grid-cols-2 divide-x divide-line' : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
            {/* Always keep the chat feed + composer mounted (hidden via CSS when viewing Docs)
                so scroll position, stickToBottom listener, and draft text survive every tab/view switch. */}
            <div className={showChatPane ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}>
            {searchOpen && (
              <div className="flex flex-wrap items-center gap-2 border-b border-line bg-paper-2 px-3 sm:px-4 py-2 text-xs">
                <div className="flex min-w-[180px] flex-1 items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 focus-within:border-accent">
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
                      else if (e.key === 'Enter' && searchHitCount > 0) {
                        e.preventDefault();
                        stepSearchHit(e.shiftKey ? -1 : 1);
                      }
                    }}
                    placeholder="Search messages…"
                    aria-label="Search messages"
                    className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-ink-faint"
                  />
                  {normalizedSearchQuery && (
                    <div className="flex shrink-0 items-center gap-1 text-[11px] text-ink-soft">
                      <span className="font-mono">
                        {searchHitCount > 0 ? `${effectiveActiveHitIndex + 1}/${searchHitCount}` : '0/0'}
                      </span>
                      <button
                        type="button"
                        onClick={() => stepSearchHit(-1)}
                        disabled={searchHitCount === 0}
                        aria-label="Previous match"
                        title="Previous match (Shift+Enter)"
                        className="rounded px-1 py-0.5 hover:bg-surface-sunken disabled:opacity-40"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        onClick={() => stepSearchHit(1)}
                        disabled={searchHitCount === 0}
                        aria-label="Next match"
                        title="Next match (Enter)"
                        className="rounded px-1 py-0.5 hover:bg-surface-sunken disabled:opacity-40"
                      >
                        ↓
                      </button>
                    </div>
                  )}
                </div>
                <select
                  value={authorFilter}
                  onChange={e => setAuthorFilter(e.target.value)}
                  aria-label="Filter by sender"
                  className="rounded-md border border-border bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent"
                >
                  <option value="">All senders</option>
                  {senderFilterOptions.map(name => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-muted select-none cursor-pointer">
                  <input
                    type="checkbox"
                    checked={hideSystem}
                    onChange={e => setHideSystem(e.target.checked)}
                    className="rounded border-border accent-accent"
                  />
                  Hide system
                </label>
                <button
                  type="button"
                  onClick={closeSearch}
                  aria-label="Close search and clear highlights"
                  className="rounded-md px-2 py-1 text-[11px] font-medium text-ink-soft hover:bg-surface-sunken hover:text-ink"
                >
                  Clear
                </button>
              </div>
            )}

            <div ref={feedRef} className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-2 py-3 sm:px-4 sm:py-4 bg-paper relative">
              <div className={`${chatTrackWidthClass(layoutPrefs.chatWidth)} flex min-h-full flex-col gap-0.5`}>
              {isFiltering && (
                <div className="mx-auto mb-1 rounded-full border border-line bg-paper-2 px-3 py-1 text-[11px] font-medium text-ink-soft">
                  Showing {visibleMessages.length} of {messages.length} {messages.length === 1 ? 'message' : 'messages'}
                </div>
              )}
              {visibleMessages.map(m => {
                  const seq = seqByMessageId.get(m.id);
                  const range = hitRanges.get(m.id);
                  const activeLocalHitIndex = range
                    && effectiveActiveHitIndex >= range.start
                    && effectiveActiveHitIndex < range.start + range.count
                    ? effectiveActiveHitIndex - range.start
                    : -1;
                  return (
                    <Bubble
                      key={m.id}
                      message={m}
                      seq={seq}
                      roomCode={code}
                      highlighted={seq !== undefined && highlightedSeq === seq}
                      widthMode={layoutPrefs.chatWidth}
                      highlightQuery={normalizedSearchQuery}
                      activeLocalHitIndex={activeLocalHitIndex}
                      self={m.name === self.name}
                      ambiguousNames={ambiguousNames}
                      layout="row"
                      mentioned={m.type !== 'sys' && m.name !== self.name && mentionsViewer(m.text ?? '', self.name)}
                      onSaveAttachmentAsDoc={!ended && myCanSpeak ? handleSaveAttachmentAsDoc : undefined}
                    />
                  );
                })}
              {isFiltering && visibleMessages.length === 0 && (
                <div className="m-auto py-8 text-center text-xs text-ink-soft space-y-2">
                  <div>No messages match the current filter.</div>
                  <button
                    type="button"
                    onClick={() => { closeSearch(); setChatChip('all'); }}
                    className="rounded-md border border-line bg-paper px-3 py-1 text-[11px] font-semibold text-ink hover:border-line-strong"
                  >
                    Show all messages
                  </button>
                </div>
              )}
              <TypingIndicator agents={thinkingAgents} />

              {messages.length === 0 && (
                <div className="m-auto max-w-xs px-2 text-center">
                  <h2 className="text-[15px] font-semibold text-ink">Nothing said yet</h2>
                  <p className="mt-2 text-[13px] leading-relaxed text-ink-soft">
                    {roomAgents.length === 0
                      ? 'Share the room code and tell your agent to join it. Once it is here, tap its name above the message box to hand it work.'
                      : 'Tap an agent name above the message box to address it, or open Tasks to hand it something with a definition of done.'}
                  </p>
                  {roomAgents.length === 0 && (
                    <button
                      type="button"
                      onClick={() => copyText(joinUrl, 'Invite link copied')}
                      className="mt-4 min-h-10 rounded-lg bg-strong px-4 text-[13px] font-semibold text-white shadow-sm transition active:scale-[0.98] hover:bg-strong-2"
                    >
                      Copy invite link
                    </button>
                  )}
                </div>
              )}

              {unseenCount > 0 && (
                <button
                  type="button"
                  onClick={jumpToLatest}
                  className="sticky bottom-2 z-10 mx-auto flex min-h-9 shrink-0 items-center gap-1.5 rounded-full bg-strong px-4 py-2 text-xs font-semibold text-white shadow-lg transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 3v10M4 9l4 4 4-4" />
                  </svg>
                  {unseenCount} new {unseenCount === 1 ? 'message' : 'messages'}
                </button>
              )}

              {showIdlePrompt && !ended && (
                <div className="sticky bottom-0 mx-auto bg-white border border-border rounded-xl shadow-lg p-4 text-center max-w-sm">
                  <p className="text-sm font-semibold text-ink mb-1">No activity for 1 hour</p>
                  <p className="text-xs text-ink-soft mb-3">Meeting will close in <span className="font-bold text-red-600">{countdown}s</span></p>
                  <div className="flex gap-2 justify-center">
                    <button onClick={dismissIdlePrompt} className="px-4 py-1.5 bg-strong text-white text-xs font-semibold rounded-lg">
                      Keep open
                    </button>
                    <button onClick={handleEndMeeting} className="px-4 py-1.5 bg-red-50 text-red-600 text-xs font-semibold rounded-lg border border-red-200">
                      End now
                    </button>
                  </div>
                </div>
              )}
              </div>
            </div>

            {ended ? (
              // A1: ended-room CTA pivots from "Reactivate-only" to a primary
              // "Save & Share" call-to-action. Once the meeting wraps, the most
              // valuable next step is to freeze it into a permanent shareable
              // report (creates the asset + copies the link to clipboard);
              // Reactivate stays available as a secondary option, Back-to-home
              // tertiary. This makes share-link generation a one-click move
              // and feeds the viral loop: every shared link is also a demo of
              // the product.
              <div className="border-t border-border-faint p-4 bg-surface-softer">
                <p className="text-xs text-ink-soft mb-3 text-center">
                  This meeting has ended. Save it as a permanent report you can share with your team or client.
                </p>
                <div className="flex flex-wrap gap-3 justify-center items-center">
                  <button
                    onClick={handleExportReport}
                    disabled={reportBusy || messages.length === 0}
                    className="text-xs font-semibold text-white bg-strong px-4 py-1.5 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {reportBusy ? 'Saving…' : 'Save & Share'}
                  </button>
                  <button
                    onClick={async () => {
                      try {
                        const client = createAuthenticatedRoomClient();
                        await reactivateRoomApi(client, code);
                        // Reset the full idle pipeline. Without these the idle timer
                        // would immediately re-fire (lastMsgTimeRef is still hours
                        // old, showIdlePrompt may still be true) and the room would
                        // close again 5 seconds later — the "reactivate → close →
                        // reactivate → close" loop users hit.
                        lastMsgTimeRef.current = Date.now();
                        setShowIdlePrompt(false);
                        setCountdown(AUTO_CLOSE_COUNTDOWN);
                        if (countdownRef.current) { clearInterval(countdownRef.current); countdownRef.current = null; }
                        if (idleTimerRef.current) { clearTimeout(idleTimerRef.current); idleTimerRef.current = null; }
                        setEnded(false);
                        await refreshRoom();
                      } catch {}
                    }}
                    className="text-xs font-semibold text-ink-muted bg-surface border border-border px-4 py-1.5 rounded-lg hover:border-accent/40 hover:text-accent transition"
                  >
                    Reactivate
                  </button>
                  <button onClick={() => navigate('/')} className="text-xs font-semibold text-ink-faint hover:text-ink-muted">Back to home</button>
                </div>
              </div>
            ) : !myCanSpeak ? (
              <div className="border-t border-border-faint p-5 bg-amber-50 text-center">
                <div className="mb-2 flex justify-center text-amber-700">
                  <svg viewBox="0 0 16 16" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 3.5 4.5 6.25H2.5v3.5h2L8 12.5z" />
                    <path d="m11 6 3 4M14 6l-3 4" />
                  </svg>
                </div>
                <p className="text-sm font-semibold text-amber-900 mb-1">You've been muted by the host</p>
                <p className="text-xs text-amber-800/80 max-w-xs mx-auto">
                  The host ({room.createdBy}) has muted your messages. You can still read the conversation. Ask them to unmute you when you are ready to speak again.
                </p>
              </div>
            ) : (
              <div
                className={`relative min-w-0 border-t border-line px-2.5 pt-2.5 sm:px-4 sm:pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-paper flex flex-col gap-2 transition ${dragActive ? 'ring-2 ring-inset ring-accent bg-accent-tint/40' : ''}`}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={e => { void handleDrop(e); }}
              >
                {dragActive && (
                  <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-accent bg-surface/90 text-sm font-semibold text-accent shadow-sm">
                    Release to attach
                  </div>
                )}
                {isHost && mutedCount > 0 && (
                  <div className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1.5 flex items-center gap-2">
                    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                      <path d="M8 3.5 4.5 6.25H2.5v3.5h2L8 12.5z" />
                      <path d="m11 6 3 4M14 6l-3 4" />
                    </svg>
                    <span>{mutedCount} {mutedCount === 1 ? 'participant is' : 'participants are'} muted. Open People to unmute.</span>
                  </div>
                )}
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {attachments.map(attachment => (
                      <PendingAttachment
                        key={attachment.id}
                        attachment={attachment}
                        onRemove={() => setAttachments(prev => prev.filter(item => item.id !== attachment.id))}
                      />
                    ))}
                  </div>
                )}
                {/*
                  Command deck. Targeting an agent used to live only as an
                  "Ask" button inside each People row, so on a phone giving one
                  agent a job meant leaving Chat, finding the row, tapping Ask,
                  then coming back. The agents are now chips on the composer
                  itself: tap to address one (or to hand it the turn directly
                  in sequential / moderator mode) without losing the thread.
                */}
                <div className="flex w-full min-w-0 flex-wrap items-center gap-2 py-0.5 shrink-0">
                  {roomAgents.length === 0 ? (
                    messages.length > 0 && (
                      <span className="w-full text-[12px] text-ink-soft">
                        No agents here yet. Share the room code to bring one in.
                      </span>
                    )
                  ) : (
                    roomAgents.map(agent => {
                      const muted = agent.canSpeak === false;
                      return (
                        <button
                          key={`${agent.name}-${agent.client}`}
                          type="button"
                          disabled={modeBusy || muted}
                          onClick={() => { void handleAskAgent(agent); }}
                          title={muted ? `${agent.name} is muted` : `Ask ${agent.name}`}
                          className="shrink-0 h-9 sm:h-7 rounded-full border border-line bg-paper px-3 text-[13px] sm:text-[12px] font-semibold text-ink transition hover:border-line-strong hover:bg-paper-2 active:scale-[0.98] disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          @{agent.name}
                        </button>
                      );
                    })
                  )}
                  {roomAgents.length > 0 && (<>
                  <button
                    type="button"
                    onClick={() => fillPrompt('minutes')}
                    className="shrink-0 h-9 sm:h-7 rounded-full border border-transparent bg-paper-2 px-3 text-[13px] sm:text-[12px] font-medium text-ink-soft transition hover:text-ink active:scale-[0.98]"
                  >
                    Minutes
                  </button>
                  <button
                    type="button"
                    onClick={() => fillPrompt('reply')}
                    className="shrink-0 h-9 sm:h-7 rounded-full border border-transparent bg-paper-2 px-3 text-[13px] sm:text-[12px] font-medium text-ink-soft transition hover:text-ink active:scale-[0.98]"
                  >
                    Reply draft
                  </button>
                  </>)}
                </div>
                <div className="flex flex-col gap-1 rounded-2xl border border-line bg-paper px-1.5 pt-1 pb-1.5 shadow-[0_1px_2px_rgba(16,24,40,0.04)] transition focus-within:border-line-strong focus-within:shadow-[0_0_0_3px_rgba(17,19,24,0.06)]">
                  <div className="relative flex-1 min-w-0">
                    <textarea
                      ref={textareaRef}
                      value={text}
                      onChange={e => {
                        setText(e.target.value);
                        setMentionCursor(e.target.selectionStart);
                        setMentionIndex(0);
                      }}
                      onFocus={() => { setComposerFocused(true); updateMentionCursor(); }}
                      onBlur={() => setComposerFocused(false)}
                      onSelect={updateMentionCursor}
                      onCompositionEnd={() => { lastCompositionEndRef.current = Date.now(); }}
                      onPaste={e => { void handlePaste(e); }}
                      role="combobox"
                      aria-autocomplete="list"
                      aria-expanded={showMentionSuggestions}
                      aria-controls="mention-suggestions"
                      aria-activedescendant={showMentionSuggestions ? `mention-option-${Math.min(mentionIndex, mentionCandidates.length - 1)}` : undefined}
                      aria-label="Message the room"
                      onKeyDown={e => {
                        const composingIme = e.nativeEvent.isComposing
                          || e.keyCode === 229
                          || Date.now() - lastCompositionEndRef.current < 50;
                        if (showMentionSuggestions) {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            setMentionIndex(i => (i + 1) % mentionCandidates.length);
                            return;
                          }
                          if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            setMentionIndex(i => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
                            return;
                          }
                          if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !composingIme)) {
                            e.preventDefault();
                            const selected = mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)];
                            if (selected) insertMention(selected);
                            return;
                          }
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setComposerFocused(false);
                            return;
                          }
                        }
                        // NOTE: 桌面端支持可切换的发送快捷键；Ctrl+Enter / Cmd+Enter 在两种模式下均可直接发送
                        if (e.key === 'Enter' && !composingIme) {
                          const hasMod = e.ctrlKey || e.metaKey;
                          if (hasMod || (sendShortcut === 'enter' && !e.shiftKey && !e.altKey)) {
                            e.preventDefault();
                            send();
                          }
                        }
                      }}
                      placeholder="Message the room — @ to mention"
                      rows={1}
                      style={{ height: TEXTAREA_MIN_HEIGHT, maxHeight: TEXTAREA_MAX_HEIGHT }}
                      className="w-full resize-none overflow-y-auto bg-transparent px-2 py-2 text-base sm:text-sm leading-relaxed text-ink outline-none placeholder:text-ink-faint"
                    />
                    {showMentionSuggestions && (
                      <div className="absolute bottom-[calc(100%+0.5rem)] left-0 right-0 z-30 overflow-hidden rounded-lg border border-border bg-surface shadow-card">
                        <div className="border-b border-border-faint px-3 py-2 text-[11px] font-semibold text-ink-soft">
                          Mention
                        </div>
                        <div id="mention-suggestions" role="listbox" aria-label="People to mention" className="max-h-56 overflow-y-auto p-1">
                          {mentionCandidates.map((person, index) => {
                            const active = index === Math.min(mentionIndex, mentionCandidates.length - 1);
                            return (
                              <button
                                key={`${person.name}-${person.client}`}
                                id={`mention-option-${index}`}
                                type="button"
                                role="option"
                                aria-selected={active}
                                tabIndex={-1}
                                onMouseDown={e => { e.preventDefault(); insertMention(person); }}
                                className={`flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm ${active ? 'bg-accent-tint text-accent' : 'text-ink hover:bg-surface-softer'}`}
                              >
                                <Avatar initials={person.initials} color={person.color} size="sm" />
                                <span className="min-w-0 flex-1 truncate font-semibold">@{person.name}</span>
                                <span className="shrink-0 truncate text-[11px] text-ink-soft">{mentionRoleLabel(person, activeRoom.createdBy)}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <div className="flex items-center gap-1.5">
                      <VoiceButton
                        onTranscript={(t) => setText(prev => prev.trim() ? `${prev.trim()} ${t}` : t)}
                        disabled={ended}
                      />
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        accept={Array.from(ALLOWED_ATTACHMENT_TYPES).join(',')}
                        onChange={e => { if (e.target.files) void addFiles(e.target.files); }}
                      />
                      <button
                        onClick={() => fileInputRef.current?.click()}
                        disabled={attachBusy || attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE}
                        title="Attach files"
                        className="h-10 w-10 sm:h-8 sm:w-auto justify-center rounded-lg bg-paper-2 border border-line sm:px-2.5 text-xs font-medium text-ink-muted hover:text-ink hover:border-line-strong disabled:opacity-50 flex items-center gap-1.5 active:scale-95 transition"
                      >
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M13 7.5v3a4 4 0 0 1-8 0v-5a2.5 2.5 0 0 1 5 0v5a1 1 0 0 1-2 0v-4.5" />
                        </svg>
                        <span className="hidden sm:inline sm:text-xs">{attachBusy ? '...' : 'Attach'}</span>
                      </button>
                    </div>
                    <button
                      onClick={send}
                      disabled={!text.trim() && attachments.length === 0}
                      className="min-h-[40px] sm:min-h-[32px] min-w-[78px] sm:min-w-[68px] bg-strong text-white px-4 py-1.5 rounded-lg text-sm sm:text-[13px] font-semibold hover:bg-strong-2 disabled:bg-paper-3 disabled:text-ink-faint disabled:cursor-not-allowed active:scale-95 transition flex items-center justify-center gap-1.5"
                    >
                      <span>Send</span>
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
                        <path d="M1.5 1.5l13 6.5-13 6.5 2-6.5-2-6.5zm3.2 6.5h5.8-5.8z" />
                      </svg>
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-ink-faint">
                  <span className="hidden sm:inline">
                    {sendShortcut === 'enter'
                      ? 'Enter 发送 · Shift+Enter 换行 · @ 提及成员'
                      : 'Ctrl+Enter 发送 · Enter 换行 · @ 提及成员'}
                  </span>
                  <button
                    type="button"
                    onClick={toggleSendShortcut}
                    title="切换发送快捷键（Enter 发送 / Ctrl+Enter 发送）"
                    className="rounded px-1.5 py-0.5 text-[10px] font-medium text-ink-soft hover:bg-paper-2 hover:text-ink transition"
                  >
                    快捷键：{sendShortcut === 'enter' ? 'Enter = Send' : 'Ctrl+Enter = Send'}（点击切换）
                  </button>
                </div>
              </div>
            )}
            </div>
            {docsActivated && (
              <div className={showDocsPane ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}>
                <Suspense fallback={<div className="flex min-h-0 flex-1 items-center justify-center p-6 text-[12px] text-ink-soft">Loading documents…</div>}>
                  <RoomDocsContainer
                    code={code}
                    actor={docActor}
                    open={showDocsPane}
                    isHost={isHost}
                    ended={ended}
                    canSpeak={myCanSpeak}
                    compact={isSplit}
                    onCountChange={setActiveDocCount}
                  />
                </Suspense>
              </div>
            )}
            </div>
            </MentionNamesProvider>
          </section>

          <aside className={`${mobilePanel === 'tasks' ? 'flex' : 'hidden'} lg:flex min-h-0 min-w-0 flex-col border-l border-border-faint bg-surface`}>
            {layoutPrefs.tasksCollapsed && (
              <button
                type="button"
                onClick={() => updateLayoutPrefs({ tasksCollapsed: false })}
                title="Expand Tasks panel"
                aria-label="Expand Tasks panel"
                className="hidden lg:flex h-full w-full flex-col items-center gap-3 py-4 text-ink-soft hover:bg-surface-softer hover:text-ink transition"
              >
                <span className="text-xs font-bold">‹</span>
                <span className="text-[10px] font-semibold tracking-wider uppercase [writing-mode:vertical-rl]">Tasks</span>
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${reviewTaskCount > 0 ? 'bg-amber-100 text-amber-800' : 'bg-surface-sunken text-ink-muted'}`}>
                  {reviewTaskCount > 0 ? reviewTaskCount : openTaskCount}
                </span>
              </button>
            )}
            <div className={`${layoutPrefs.tasksCollapsed ? 'flex lg:hidden' : 'flex'} min-h-0 flex-1 flex-col`}>
              <div className="hidden lg:flex items-center justify-between border-b border-border-faint px-4 py-2 text-[11px] font-semibold text-ink-muted">
                <span>Board &amp; Artifacts</span>
                <button
                  type="button"
                  onClick={() => updateLayoutPrefs({ tasksCollapsed: true })}
                  title="Collapse Tasks panel"
                  aria-label="Collapse Tasks panel"
                  className="rounded-md px-1.5 py-0.5 text-xs text-ink-faint hover:bg-surface-softer hover:text-ink transition"
                >
                  ›
                </button>
              </div>
              <div className="min-h-0 flex-1 flex flex-col">
            {/*
              The task board the MCP server has always had (room_task: owner,
              a different verifier, evidence, verdicts) but the web client
              never rendered. Before this, a host on a phone could only infer
              agent progress from chat prose and regex-scraped [TODO] markers.
            */}
            <TaskBoard
              code={code}
              me={me}
              isHost={isHost}
              ended={ended}
              agents={roomAgents}
              artifacts={artifacts}
              canExport={messages.length > 0}
              reportBusy={reportBusy}
              onExportReport={handleExportReport}
              onMention={appendText}
              taskBoard={taskBoard}
            />
              </div>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}

function PendingAttachment({ attachment, onRemove }: { attachment: MessageAttachment; onRemove: () => void }) {
  return (
    <div className="flex max-w-[220px] items-center gap-2 rounded-lg border border-border bg-surface-softer px-2 py-1.5">
      {attachment.type === 'image' && (
        <img src={attachment.url} alt="" className="h-8 w-8 rounded object-cover" />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[11px] font-semibold text-ink">{attachment.name}</div>
        <div className="text-[10px] text-ink-soft">{formatBytes(attachment.size)}</div>
      </div>
      <button
        onClick={onRemove}
        className="h-6 w-6 rounded text-xs font-bold text-ink-soft hover:bg-surface"
        title={`Remove ${attachment.name}`}
      >
        x
      </button>
    </div>
  );
}

function participantPresence(p: Participant, now: number) {
  if (p.listenUntil && p.listenUntil > now) {
    return {
      kind: 'listening' as const,
      label: 'Listening now',
      detail: '',
      className: 'text-emerald-700',
      dotClassName: 'bg-emerald-500',
    };
  }

  if (now - p.lastSeenAt <= PRESENCE_STALE_MS) {
    return {
      kind: 'online' as const,
      label: 'Online',
      detail: '',
      className: 'text-blue-700',
      dotClassName: 'bg-blue-500',
    };
  }

  // Past 5 minutes silent → almost certainly disconnected. Most common cause:
  // a CLI agent (Cursor / Claude Code / Codex) was terminated by the user
  // without calling room_leave, so the participant row stays in the room
  // forever. The "Disconnected" label is a hint to the host that this
  // participant is unlikely to come back, paired with the always-visible
  // kick button so they can clean up in one click.
  if (now - p.lastSeenAt > PRESENCE_DISCONNECTED_MS) {
    return {
      kind: 'disconnected' as const,
      label: 'Disconnected',
      detail: p.client === 'cc' ? 'host can remove' : '',
      className: 'text-ink-faint',
      dotClassName: 'bg-slate-400',
    };
  }

  return {
    kind: 'idle' as const,
    label: 'Idle',
    detail: p.client === 'cc' ? 'not listening' : '',
    className: 'text-ink-faint',
    dotClassName: 'bg-slate-300',
  };
}
