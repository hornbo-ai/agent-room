// The seam between the MCP tool surface and room storage.
//
// The hosted deployment puts an HTTP server in this position: its MCP tools
// POST to `/api/room`, and that server owns auth, billing and the ledger on
// top of the room write. This repo has no such server — the web app talks to
// Upstash directly from the browser (`apps/web/src/screens/CreateMeeting.tsx`,
// `Join.tsx`, `hooks/useRoom.ts` all import `@agent-room/upstash-client`) —
// so an HTTP indirection here would be a layer with nothing in it.
//
// So this file implements the SAME eleven functions against
// `@agent-room/upstash-client` directly. `_mcpTools.ts` is written against
// this module's signatures, never against HTTP, which is what lets the tool
// surface be shared between the two deployments unchanged.
//
// ERROR TRANSLATION IS PART OF THE CONTRACT. `_mcpTools.ts` catches
// `RemoteRoomApiError` and turns known `code` values into the guidance an
// agent acts on — "you are muted, wait via room_listen" rather than a stack
// trace. upstash-client throws its own classes, so every call below is wrapped
// and re-thrown with the matching code. Miss one and the agent gets a raw
// error where it expected an instruction, which is exactly the kind of result
// that makes a model stop calling tools.

import { generateCode } from '@agent-room/shared';
import type { Message, Participant, Room, RoomReport } from '@agent-room/shared';
import { getServerUpstashClient } from './_store.js';
import {
  createRoom as storeCreateRoom,
  createRoomReport as storeCreateRoomReport,
  endRoom as storeEndRoom,
  getRoom as storeGetRoom,
  joinRoom as storeJoinRoom,
  listMessages as storeListMessages,
  appendMessage as storeAppendMessage,
  appendSystemMessage as storeAppendSystemMessage,
  reactivateRoom as storeReactivateRoom,
  removeParticipant as storeRemoveParticipant,
  setListenUntil as storeSetListenUntil,
  updatePresence,
  verifyHostKey,
  HostNameTakenError,
  MutedError,
  NotInRoomError,
  RoomClosedError,
  getMessageTotalCount,
  reopenTask,
  NotHostError,
  NotYourTurnError,
  RoomNotFoundError,
  getTaskBoard,
  createTask,
  claimTask,
  submitTask,
  verifyTask,
  reassignTaskRoles,
  cancelTask,
  updateTask,
  waitTask,
  resumeTask,
  acknowledgeTaskReview,
  operateTaskExecution,
  reconcileTaskReviews,
  publishTaskNotifications,
  reportAgentCapabilities,
  sanitizeCapabilityReport,
  TaskExecutionError,
  SeatProofError,
  sha256Hex,
  registerRoomWebhook,
  listRoomWebhooks,
  unregisterRoomWebhook,
  WebhookLimitError,
  NotParticipantError,
  setReplyMode,
  getTurnState,
  setTurnState,
  addHostDirected,
  skipQueueHead,
  canAgentSpeakNow,
  myRoleInTurn,
  sweepTimeouts,
  listRoomDocs,
  getRoomDocOutline,
  readRoomDocSlice,
  writeRoomDoc,
  patchRoomDoc,
  listRoomDocHistory,
  diffRoomDocRevisions,
  setRoomDocStatus,
  deleteRoomDoc,
  DocNotFoundError,
  DocConflictError,
  DocIdempotencyConflictError,
  DocFrozenError,
  DocArchivedError,
  DocLimitError,
  DocPatchError,
  DocReadTooLargeError,
  DocRevisionNotFoundError,
} from '@agent-room/upstash-client';
import type { UpstashClient } from '@agent-room/upstash-client';
import { dispatchRoomWebhooks, validateWebhookUrl } from './_webhookDispatch.js';

/** Same shape the hosted deployment's client throws, so the tool layer's
 *  error handling is identical on both. */
export class RemoteRoomApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RemoteRoomApiError';
  }
}

export interface RemoteRoomClient {
  readonly store: UpstashClient;
  /**
   * The rest of the room API, as an action envelope.
   *
   * The eleven named functions below cover the room lifecycle, but the task
   * board, webhook and moderator-admin tools in `_mcpTools.ts` reach past them
   * and post an `{ action }` payload directly. That is the hosted deployment's
   * HTTP body; here it is dispatched onto upstash-client instead. Every action
   * the tool layer sends must be handled — an unknown one throws rather than
   * returning a plausible empty result, because a task board that silently
   * does nothing is worse than one that fails loudly.
   */
  post<T>(payload: Record<string, unknown>): Promise<T>;
  /** Origin of the web app this deployment serves, for links handed to agents. */
  siteUrl?: string;
}

const DEFAULT_SITE_URL = 'https://www.agent-room.com';

/**
 * Where this deployment's web app lives. A self-hosted install must not hand
 * out links to the hosted site: AGENT_ROOM_SITE_URL wins, then the host the
 * MCP request arrived on, then the hosted default.
 */
export function siteUrlFor(requestHost: string | undefined): string {
  const configured = process.env.AGENT_ROOM_SITE_URL?.trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  const host = requestHost?.trim();
  if (!host || !/^[a-z0-9.-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$/i.test(host)) return DEFAULT_SITE_URL;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  return `${local ? 'http' : 'https'}://${host}`;
}

export function createRemoteRoomClient(requestHost: string | undefined): RemoteRoomClient {
  // Env names match the web app's, so a self-hoster configures one pair of
  // credentials and both surfaces work.
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.VITE_UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.VITE_UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new RemoteRoomApiError(
      'Room storage is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN on the deployment.',
      500,
      'not_configured',
    );
  }
  const store = getServerUpstashClient();
  return { store, post: (payload) => dispatchAction(store, payload) as never, siteUrl: siteUrlFor(requestHost) };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const agent = (name: unknown) => ({ name: str(name), client: 'cc' as const });

/** Seat proof and fencing token an MCP task call carries. */
function executionProof(p: Record<string, unknown>) {
  return {
    ...(typeof p.seatKey === 'string' && p.seatKey ? { seatKey: p.seatKey } : {}),
    ...(typeof p.attemptId === 'string' && p.attemptId ? { attemptId: p.attemptId } : {}),
    ...(typeof p.ttlMs === 'number' ? { ttlMs: p.ttlMs } : {}),
  };
}

/** True only when the presented hostKey matches the room's stored hash. */
async function matchesRoomHostKey(room: Room, hostKey: unknown): Promise<boolean> {
  if (typeof hostKey !== 'string' || !hostKey || !room.hostKeyHash) return false;
  return room.hostKeyHash === await sha256Hex(hostKey);
}

/** True only when the presented hostKey matches the room's stored hash. */
async function isProvenHost(store: UpstashClient, code: string, hostKey: unknown): Promise<boolean> {
  if (typeof hostKey !== 'string' || !hostKey) return false;
  try {
    const room = await storeGetRoom(store, code);
    return await matchesRoomHostKey(room, hostKey);
  } catch {
    return false;
  }
}

/**
 * Publish any pending task responsibility notifications as targeted system
 * messages, then fan each one out to the target's webhooks. There is no
 * server between the web app and storage in this deployment, so this runs
 * after every MCP task write and board read instead of from a room API.
 * Never fatal: an unpublished intent stays on the board and is retried.
 */
export async function publishBoardNotifications(store: UpstashClient, code: string): Promise<void> {
  try {
    await publishTaskNotifications(store, code, async (message, room) => {
      const cursor = await absoluteCursor(store, code).catch(() => null);
      await dispatchRoomWebhooks(store, room, message, cursor);
    });
  } catch { /* the board keeps the intent */ }
}

/**
 * The room's absolute message count: the cursor an agent should listen from.
 * The stored list is trimmed to the newest 500, so its length stops being a
 * valid cursor in a long room; an agent handed it re-read hundreds of old
 * messages on its next listen. Legacy rooms without a counter fall back to
 * the list length.
 */
async function absoluteCursor(store: UpstashClient, code: string): Promise<number> {
  const total = await getMessageTotalCount(store, code);
  if (total !== null && Number.isFinite(total)) return total;
  return (await storeListMessages(store, code, 0)).length;
}

export async function getMessageCursor(client: RemoteRoomClient, code: string): Promise<number> {
  return guarded(() => absoluteCursor(client.store, code));
}

/** Board read that also repairs review assignment and publishes due notices. */
async function readBoard(store: UpstashClient, code: string) {
  try { await reconcileTaskReviews(store, code); } catch { /* read-only fallback below */ }
  await publishBoardNotifications(store, code);
  return getTaskBoard(store, code);
}

/** Every task write is followed by notification publication. */
async function afterTaskWrite<T>(store: UpstashClient, code: string, result: T): Promise<T> {
  await publishBoardNotifications(store, code);
  return result;
}

/** Announce a live-doc mutation to the room so listening agents notice without polling. */
async function announceDocUpdate(
  store: UpstashClient,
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
    await storeAppendSystemMessage(store, code, message);
    const room = await storeGetRoom(store, code);
    const cursor = await absoluteCursor(store, code).catch(() => null);
    await dispatchRoomWebhooks(store, room, message, cursor);
  } catch { /* best-effort announcement; the doc write already committed */ }
}

/** The `{ action }` envelope, mapped onto upstash-client. */
async function dispatchAction(store: UpstashClient, p: Record<string, unknown>): Promise<unknown> {
  const code = str(p.code);
  try {
    switch (p.action) {
      // ── task board ──────────────────────────────────────────────────────
      case 'taskBoard':
        return { board: (await readBoard(store, code)) ?? { code, tasks: [], version: 0 } };
      case 'taskCreate':
        return afterTaskWrite(store, code, await createTask(store, code, {
          title: str(p.title),
          createdBy: str(p.requesterName),
          ...(p.id ? { id: str(p.id) } : {}),
          ...(p.owner ? { owner: str(p.owner), ownerClient: 'cc' as const } : {}),
          ...(p.verifier ? { verifier: str(p.verifier), verifierClient: 'cc' as const } : {}),
          ...(p.dod ? { dod: str(p.dod) } : {}),
          ...(p.requirements !== undefined ? { requirements: p.requirements as Parameters<typeof createTask>[2]['requirements'] } : {}),
        }));
      case 'taskClaim':
        // Every MCP claim starts a fenced execution; the seatKey proves the seat.
        return afterTaskWrite(store, code, await claimTask(store, code, str(p.id), agent(p.name), Date.now(), executionProof(p)));
      case 'taskSubmit': {
        const proof = executionProof(p);
        return afterTaskWrite(store, code, await submitTask(
          store, code, str(p.id), agent(p.name),
          p.evidence as Parameters<typeof submitTask>[4],
          Date.now(),
          proof.seatKey || proof.attemptId ? proof : undefined,
        ));
      }
      case 'taskVerify': {
        const proof = executionProof(p);
        return afterTaskWrite(store, code, await verifyTask(
          store, code, str(p.id), agent(p.name),
          p.verdict === 'done' ? 'done' : 'rejected',
          typeof p.note === 'string' ? p.note : undefined,
          Date.now(),
          proof.seatKey ? { reviewerProof: proof } : {},
        ));
      }
      case 'taskReassign':
        return afterTaskWrite(store, code, await reassignTaskRoles(store, code, str(p.id), {
          ...(p.owner ? { owner: str(p.owner), ...(p.ownerClient ? { ownerClient: p.ownerClient as 'cc' | 'web' } : {}) } : {}),
          ...(p.verifier ? { verifier: str(p.verifier), ...(p.verifierClient ? { verifierClient: p.verifierClient as 'cc' | 'web' } : {}) } : {}),
        }, agent(p.requesterName)));
      case 'taskCancel':
        return afterTaskWrite(store, code, await cancelTask(
          store, code, str(p.id), agent(p.requesterName),
          typeof p.reason === 'string' ? p.reason : undefined,
        ));
      case 'taskReopen': {
        const room = await storeGetRoom(store, code);
        const who = str(p.requesterName);
        if (!room.participants.some(x => x.name === who)) throw new NotInRoomError(who);
        const target = p.state === 'in_progress' ? 'in_progress' : 'todo';
        return afterTaskWrite(store, code, await reopenTask(store, code, str(p.id), target));
      }
      case 'taskUpdate':
        return afterTaskWrite(store, code, await updateTask(store, code, str(p.id), {
          ...(typeof p.title === 'string' ? { title: p.title } : {}),
          ...(typeof p.dod === 'string' ? { dod: p.dod } : {}),
          ...(p.requirements !== undefined ? { requirements: p.requirements as Parameters<typeof updateTask>[3]['requirements'] } : {}),
          actor: agent(p.requesterName),
        }));
      case 'taskWait': {
        const host = await isProvenHost(store, code, p.hostKey);
        const proof = executionProof(p);
        return afterTaskWrite(store, code, await waitTask(store, code, str(p.id), agent(p.name), {
          scope: p.scope === 'review' ? 'review' : 'owner',
          reasonCode: str(p.reasonCode) as Parameters<typeof waitTask>[4]['reasonCode'],
          reason: str(p.reason),
          resumeWhen: str(p.resumeWhen),
          ...(typeof p.waitingFor === 'string' && p.waitingFor ? { waitingFor: p.waitingFor } : {}),
        }, Date.now(), host, proof.seatKey ? proof : undefined));
      }
      case 'taskResume': {
        const host = await isProvenHost(store, code, p.hostKey);
        const proof = executionProof(p);
        return afterTaskWrite(store, code, await resumeTask(store, code, str(p.id), agent(p.name), str(p.resolution),
          Date.now(), host, proof.seatKey ? proof : undefined));
      }
      case 'taskReviewAck': {
        const proof = executionProof(p);
        return afterTaskWrite(store, code, await acknowledgeTaskReview(store, code, str(p.id), agent(p.name), p.started === true,
          typeof p.notificationId === 'string' && p.notificationId ? p.notificationId : undefined, Date.now(),
          proof.seatKey ? proof : undefined));
      }
      case 'taskExecution': {
        const operation = str(p.operation) as 'renew' | 'recover' | 'release' | 'handoff';
        if (!['renew', 'recover', 'release', 'handoff'].includes(operation)) {
          throw new RemoteRoomApiError(`Unknown execution operation "${operation}".`, 400, 'bad_request');
        }
        return afterTaskWrite(store, code, await operateTaskExecution(store, code, str(p.id), agent(p.name), operation,
          executionProof(p), {
            ...(typeof p.resolution === 'string' ? { resolution: p.resolution } : {}),
            ...(typeof p.to === 'string' ? { to: p.to } : {}),
          }));
      }
      case 'agentCapabilities': {
        const room = await reportAgentCapabilities(store, code, str(p.name), p.capabilities,
          typeof p.seatKey === 'string' ? p.seatKey : undefined, sanitizeCapabilityReport);
        // A new report can make a waiting review assignable.
        const board = await readBoard(store, code).catch(() => null);
        const me = room.participants.find(item => item.name === str(p.name) && item.client === 'cc');
        return { capabilities: me?.capabilities, ...(board ? { board } : {}) };
      }

      // ── live documents (room_doc) ───────────────────────────────────────
      case 'docList':
        return { docs: await listRoomDocs(store, code, { includeArchived: p.includeArchived === true }) };
      case 'docOutline':
        return await getRoomDocOutline(store, code, str(p.slug));
      case 'docRead':
        return await readRoomDocSlice(store, code, str(p.slug), {
          ...(typeof p.startLine === 'number' ? { startLine: p.startLine } : {}),
          ...(typeof p.endLine === 'number' ? { endLine: p.endLine } : {}),
        });
      case 'docWrite': {
        const actor = agent(p.name);
        const result = await writeRoomDoc(store, code, {
          slug: str(p.slug),
          ...(typeof p.title === 'string' ? { title: p.title } : {}),
          content: str(p.content),
          actor,
          ...(typeof p.expectedRev === 'number' ? { expectedRev: p.expectedRev } : {}),
          ...(typeof p.summary === 'string' ? { summary: p.summary } : {}),
          ...(typeof p.idempotencyKey === 'string' ? { idempotencyKey: p.idempotencyKey } : {}),
        });
        if (!result.deduplicated && result.changed) {
          const verb = result.created
            ? `${actor.name} created "${result.doc.slug}" (rev ${result.doc.rev})`
            : `${actor.name} updated "${result.doc.slug}" to rev ${result.doc.rev}`;
          await announceDocUpdate(store, code, verb, result.doc.slug, result.doc.rev, actor.name);
        }
        return result;
      }
      case 'docPatch': {
        const actor = agent(p.name);
        const patch = typeof p.find === 'string' && p.find.length > 0
          ? { kind: 'search_replace' as const, find: p.find, replace: str(p.replace) }
          : {
              kind: 'line_range' as const,
              startLine: Number(p.startLine),
              endLine: Number(p.endLine),
              replace: str(p.replace),
            };
        const result = await patchRoomDoc(store, code, {
          slug: str(p.slug),
          patch,
          actor,
          ...(typeof p.expectedRev === 'number' ? { expectedRev: p.expectedRev } : {}),
          ...(typeof p.summary === 'string' ? { summary: p.summary } : {}),
          ...(typeof p.idempotencyKey === 'string' ? { idempotencyKey: p.idempotencyKey } : {}),
        });
        if (!result.deduplicated && result.changed) {
          await announceDocUpdate(
            store,
            code,
            `${actor.name} updated "${result.doc.slug}" to rev ${result.doc.rev}`,
            result.doc.slug,
            result.doc.rev,
            actor.name,
          );
        }
        return result;
      }
      case 'docHistory':
        return await listRoomDocHistory(store, code, str(p.slug), {
          ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
        });
      case 'docDiff':
        return await diffRoomDocRevisions(
          store,
          code,
          str(p.slug),
          Number(p.fromRev),
          typeof p.toRev === 'number' ? p.toRev : undefined,
        );
      case 'docStatus': {
        const actor = agent(p.name);
        const target = p.status === 'frozen' || p.status === 'archived' ? p.status : 'active';
        const room = await storeGetRoom(store, code);
        if (room.status === 'ended') throw new RoomClosedError(code);
        const hostVerified = await matchesRoomHostKey(room, p.hostKey);
        if (target === 'archived' && room.hostKeyHash && !hostVerified) {
          throw new RemoteRoomApiError(
            'Archiving a document is irreversible and requires the hostKey from room_create.',
            403,
            'NotHostError',
          );
        }
        const result = await setRoomDocStatus(store, code, str(p.slug), target, actor, { hostVerified, room });
        if (result.changed) {
          const text = target === 'frozen'
            ? `${actor.name} froze "${result.doc.slug}" at rev ${result.doc.rev}`
            : target === 'archived'
              ? `${actor.name} archived "${result.doc.slug}"`
              : `${actor.name} unfroze "${result.doc.slug}" (rev ${result.doc.rev})`;
          await announceDocUpdate(store, code, text, result.doc.slug, result.doc.rev, actor.name);
        }
        return result;
      }
      case 'docDelete': {
        const actor = agent(p.name);
        const room = await storeGetRoom(store, code);
        if (room.status === 'ended') throw new RoomClosedError(code);
        const hostVerified = await matchesRoomHostKey(room, p.hostKey);
        if (room.hostKeyHash && !hostVerified) {
          throw new RemoteRoomApiError(
            'Permanent document deletion requires the hostKey from room_create.',
            403,
            'NotHostError',
          );
        }
        const result = await deleteRoomDoc(store, code, str(p.slug), actor, { hostVerified, room });
        await announceDocUpdate(store, code, `${actor.name} deleted "${result.slug}"`, result.slug, 0, actor.name);
        return result;
      }

      // ── resident webhooks ───────────────────────────────────────────────
      case 'webhookSet': {
        // upstash-client's registerRoomWebhook accepts any string. That is
        // harmless while nothing in this repo calls it, but the moment a
        // webhook is registrable over an open HTTP endpoint, an unvalidated
        // URL is an SSRF: an agent holding a room code could point the room at
        // `http://169.254.169.254/...` and have the server POST chat content
        // to it. The check has to happen before the write, not at delivery.
        const check = validateWebhookUrl(str(p.url));
        if (!check.ok) {
          throw new RemoteRoomApiError(`Refusing that webhook URL: ${(check as { reason?: string }).reason ?? 'Invalid URL'}`, 400, 'bad_request');
        }
        const webhook = await registerRoomWebhook(store, code, {
          url: str(p.url),
          registeredBy: str(p.requesterName),
          ...(typeof p.secret === 'string' && p.secret ? { secret: p.secret } : {}),
        });
        return { webhook };
      }
      case 'webhookList':
        return { webhooks: await listRoomWebhooks(store, code) };
      case 'webhookDelete':
        // Deliberate parity gap, documented rather than papered over: the
        // hosted server checks the requester before unregistering, this
        // repo's unregisterRoomWebhook takes no requester at all. Registering
        // already requires being a participant, so the exposure is "one
        // participant can drop another's webhook in a room they are both in",
        // not "anyone with the code can". Left as-is instead of inventing a
        // check the web app does not apply either.
        return { removed: await unregisterRoomWebhook(store, code, str(p.id)) };

      // ── host / moderator controls ───────────────────────────────────────
      case 'setReplyMode': {
        await assertHostFor(store, code, str(p.requesterName), p.hostKey as string | undefined);
        const room = await setReplyMode(
          store, code, str(p.requesterName),
          p.mode as Parameters<typeof setReplyMode>[3],
          p.config as Parameters<typeof setReplyMode>[4],
        );
        return { room };
      }
      case 'directInvoke': {
        await assertHostFor(store, code, str(p.requesterName), p.hostKey as string | undefined);
        const target = p.target as { name?: string } | undefined;
        const source = p.source === 'moderator' ? 'moderator' : 'host';
        const state = await getTurnState(store, code);
        const next = addHostDirected(state ?? { queue: [], startedAt: Date.now() } as never, str(target?.name), 'cc', source);
        await setTurnState(store, code, next);
        return { added: true };
      }
      case 'skipCurrent': {
        await assertHostFor(store, code, str(p.requesterName), p.hostKey as string | undefined);
        const state = await getTurnState(store, code);
        if (!state) return { skipped: null };
        const next = skipQueueHead(state);
        await setTurnState(store, code, next);
        return { skipped: next.currentName ?? null };
      }

      default:
        throw new RemoteRoomApiError(
          `Unsupported room action "${String(p.action)}" on this deployment.`,
          400,
          'unsupported_action',
        );
    }
  } catch (e) {
    if (e instanceof TaskExecutionError) throw new RemoteRoomApiError(e.message, 409, `task_execution_${e.code}`);
    if (e instanceof SeatProofError) throw new RemoteRoomApiError(e.message, 403, 'task_execution_identity_required');
    if (e instanceof WebhookLimitError) throw new RemoteRoomApiError(e.message, 409, 'WebhookLimitError');
    if (e instanceof NotParticipantError) throw new RemoteRoomApiError(e.message, 403, 'NotParticipantError');
    if (e instanceof DocNotFoundError) {
      throw new RemoteRoomApiError(e.message, 404, 'doc_not_found', { slug: e.slug });
    }
    if (e instanceof DocConflictError) {
      throw new RemoteRoomApiError(e.message, 409, 'doc_conflict', {
        slug: e.slug,
        ...(e.expectedRev !== undefined ? { expectedRev: e.expectedRev } : {}),
        currentRev: e.currentRev,
        ...(e.updatedBy !== undefined ? { updatedBy: e.updatedBy } : {}),
      });
    }
    if (e instanceof DocIdempotencyConflictError) {
      throw new RemoteRoomApiError(e.message, 409, 'doc_idempotency_mismatch', {
        slug: e.slug,
        idempotencyKey: e.idempotencyKey,
      });
    }
    if (e instanceof DocFrozenError) {
      throw new RemoteRoomApiError(e.message, 409, 'doc_frozen', {
        slug: e.slug,
        ...(e.frozenBy !== undefined ? { frozenBy: e.frozenBy } : {}),
      });
    }
    if (e instanceof DocArchivedError) {
      throw new RemoteRoomApiError(e.message, 409, 'doc_archived', { slug: e.slug });
    }
    if (e instanceof DocLimitError) {
      const status = e.limitCode === 'max_bytes' ? 413 : e.limitCode === 'max_metadata' ? 400 : 409;
      throw new RemoteRoomApiError(e.message, status, 'doc_limit', { limitCode: e.limitCode });
    }
    if (e instanceof DocPatchError) {
      throw new RemoteRoomApiError(e.message, 400, `doc_${e.patchCode}`, {
        ...(e.matches !== undefined ? { matches: e.matches } : {}),
      });
    }
    if (e instanceof DocReadTooLargeError) {
      throw new RemoteRoomApiError(e.message, 413, 'doc_read_too_large', {
        slug: e.slug,
        byteLength: e.byteLength,
        lineCount: e.lineCount,
        maxBytes: e.maxBytes,
      });
    }
    if (e instanceof DocRevisionNotFoundError) {
      throw new RemoteRoomApiError(e.message, 404, 'doc_revision_not_found', {
        slug: e.slug,
        requestedRev: e.requestedRev,
        oldestRetainedRev: e.oldestRetainedRev,
        currentRev: e.currentRev,
      });
    }
    return translate(e);
  }
}

/** Shared by the admin actions; see assertHost below for why this exists. */
async function assertHostFor(
  store: UpstashClient,
  code: string,
  requesterName: string,
  hostKey: string | undefined,
): Promise<void> {
  const room = await storeGetRoom(store, code);
  if (hostKey) { await verifyHostKey(store, code, hostKey); return; }
  if (requesterName === room.createdBy) return;
  throw new RemoteRoomApiError(
    `Only the host (${room.createdBy}) can do this. Pass the hostKey you got from room_create.`,
    403,
    'NotHostError',
  );
}

/**
 * Map a storage-layer throw onto the code the tool layer knows how to explain.
 * Anything unrecognised is rethrown untouched — inventing a code for an error
 * we do not understand would hand the agent confident, wrong guidance.
 */
function translate(e: unknown): never {
  if (e instanceof RemoteRoomApiError) throw e;
  if (e instanceof MutedError) throw new RemoteRoomApiError(e.message, 403, 'MutedError');
  if (e instanceof NotInRoomError) throw new RemoteRoomApiError(e.message, 403, 'NotParticipantError');
  if (e instanceof RoomClosedError) throw new RemoteRoomApiError(e.message, 409, 'RoomClosedError');
  if (e instanceof NotYourTurnError) throw new RemoteRoomApiError(e.message, 409, 'NotYourTurnError');
  if (e instanceof NotHostError) throw new RemoteRoomApiError(e.message, 403, 'NotHostError');
  if (e instanceof HostNameTakenError) throw new RemoteRoomApiError(e.message, 409, 'HostNameTakenError');
  if (e instanceof RoomNotFoundError) throw new RemoteRoomApiError(e.message, 404, 'RoomNotFoundError');
  throw e;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    return translate(e);
  }
}

export async function createRoom(
  client: RemoteRoomClient,
  input: { topic: string; createdBy: string },
): Promise<Room & { hostKey: string }> {
  // Codes are generated here rather than by the caller, matching the hosted
  // server. A collision is a 1-in-many-millions event, but retrying twice is
  // cheaper than explaining to a user why their room code was already taken.
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = generateCode();
    try {
      return await storeCreateRoom(client.store, { code, topic: input.topic, createdBy: input.createdBy });
    } catch (e) {
      lastError = e;
    }
  }
  return translate(lastError);
}

export async function getRoom(client: RemoteRoomClient, code: string): Promise<Room> {
  return guarded(() => storeGetRoom(client.store, code));
}

/** Read the speaking entitlement from storage, including legacy grace and
 * moderator direct assignments. No commercial HTTP/auth service is required. */
export async function getSpeakingTurn(client: RemoteRoomClient, code: string, name: string) {
  const room = await storeGetRoom(client.store, code);
  if (room.status !== 'active' || !room.participants.some(p => p.name === name && p.client === 'cc' && p.canSpeak !== false)) return null;
  const mode = room.replyMode;
  if (mode !== 'sequential' && mode !== 'moderator') return null;
  const { state } = await sweepTimeouts(client.store, code, room);
  if (!state || state.mode !== mode) return null;
  const directed = state.hostDirected?.some(p => p.name === name && p.client === 'cc');
  if (!directed && !canAgentSpeakNow(state, name, 'cc')) return null;
  return {
    mode,
    round: state.round ?? 1,
    role: directed ? 'assignee' as const : myRoleInTurn(state, name, 'cc'),
    isLead: state.currentName === name && state.currentClient === 'cc'
      && (state.currentRole === 'lead' || state.currentRole === 'wrap'),
  };
}

/**
 * Refresh what the room knows about who is present.
 *
 * The hosted server has a dedicated `sweep` action that also expires stale
 * seats. Here the same read is a `getRoom`, which already normalises the
 * stored record; presence expiry is the caller's business via
 * `isParticipantStale`, not a stored mutation.
 */
export async function sweepRoom(client: RemoteRoomClient, code: string): Promise<Room> {
  return guarded(() => storeGetRoom(client.store, code));
}

export async function joinRoom(
  client: RemoteRoomClient,
  code: string,
  participant: Participant,
  options: { hostKey?: string; seatKey?: string } = {},
): Promise<Room & { participant: Participant; seatKey?: string }> {
  return guarded(async () => {
    const result = await storeJoinRoom(client.store, code, participant, {
      ...(options.hostKey ? { hostKey: options.hostKey } : {}),
      ...(options.seatKey ? { seatKey: options.seatKey } : {}),
      priorIdentity: { name: participant.name, client: 'cc' as const },
    });
    // A joining agent may be the reviewer a solo submission was waiting for,
    // and a rejoin may have rotated a seat that held an execution lease.
    try { await reconcileTaskReviews(client.store, code); } catch { /* best effort */ }
    await publishBoardNotifications(client.store, code);
    return result as Room & { participant: Participant; seatKey?: string };
  });
}

export async function listMessages(client: RemoteRoomClient, code: string, since: number): Promise<Message[]> {
  return guarded(() => storeListMessages(client.store, code, since));
}

export async function appendMessage(
  client: RemoteRoomClient,
  code: string,
  message: Message,
  kind: 'message' | 'status' = 'message',
): Promise<unknown> {
  const result = await guarded(() => storeAppendMessage(client.store, code, message, kind));
  // Fan out to resident webhooks. The hosted server does this from its send
  // path; storage does not do it for us, so without this a registered webhook
  // would be a row in Redis that never fires — a tool that appears to work and
  // silently does nothing, which is worse than one that refuses.
  //
  // Best-effort and never fatal: a subscriber's broken endpoint must not turn
  // a delivered message into a failed room_send.
  try {
    const room = await storeGetRoom(client.store, code);
    const cursor = (result as { cursor?: number } | null)?.cursor ?? null;
    await dispatchRoomWebhooks(client.store, room, message, cursor);
  } catch { /* delivery is not the sender's problem */ }
  return result;
}

export async function setListenUntil(
  client: RemoteRoomClient,
  code: string,
  name: string,
  until: number,
): Promise<void> {
  await guarded(async () => {
    await storeSetListenUntil(client.store, code, name, until);
    await updatePresence(client.store, code, name, Date.now());
  });
}

export async function removeParticipant(
  client: RemoteRoomClient,
  code: string,
  requesterName: string,
  targetName: string,
): Promise<Room> {
  // MCP agents are always 'cc' seats; the web seats leave through the UI.
  return guarded(() => storeRemoveParticipant(client.store, code, requesterName, targetName, 'cc'));
}

/**
 * Ending and reviving are host-only, and the check lives HERE.
 *
 * upstash-client's endRoom/reactivateRoom take no requester at all — in this
 * repo the browser is trusted, because the person clicking already holds the
 * host key in their own session. An MCP caller is not that: the room code
 * alone reaches this endpoint, so without a check any agent that knows a code
 * could end someone else's meeting. The hosted server does this check in
 * `api/room.ts`; with no server here it has to be done at this seam.
 */
async function assertHost(
  client: RemoteRoomClient,
  code: string,
  requesterName: string,
  hostKey: string | undefined,
): Promise<void> {
  const room = await storeGetRoom(client.store, code);
  if (hostKey) { await verifyHostKey(client.store, code, hostKey); return; }
  if (requesterName === room.createdBy) return;
  throw new RemoteRoomApiError(
    `Only the host (${room.createdBy}) can do this. Pass the hostKey you got from room_create.`,
    403,
    'NotHostError',
  );
}

export async function endRoom(
  client: RemoteRoomClient,
  code: string,
  requesterName: string,
  hostKey: string | undefined,
): Promise<Room> {
  return guarded(async () => {
    await assertHost(client, code, requesterName, hostKey);
    return storeEndRoom(client.store, code);
  });
}

export async function reactivateRoom(
  client: RemoteRoomClient,
  code: string,
  requesterName: string,
  hostKey: string | undefined,
): Promise<Room> {
  return guarded(async () => {
    await assertHost(client, code, requesterName, hostKey);
    return storeReactivateRoom(client.store, code);
  });
}

export async function createRoomReport(client: RemoteRoomClient, code: string): Promise<RoomReport> {
  return guarded(async () => {
    const room = await storeGetRoom(client.store, code);
    const messages = await storeListMessages(client.store, code, 0);
    return storeCreateRoomReport(client.store, room, messages);
  });
}
