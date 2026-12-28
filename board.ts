import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { configure, ConversationBusy, InboxDoc, LiveDoc, defineExtension, defineTool, type Conversation, type ConversationId, type SubmissionId, type TaskId, type ToolExecutionApi, type ToolPark } from "@earendil-works/pi-durable";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { onBranch } from "@minhtri2710/pi-durable-shared/on-branch";
import { fallbackModel, isTransientModelError, readLevels, reportModelFallback, TASK_LEVELS } from "@minhtri2710/pi-durable-shared/levels";
import { codemodeSection as codemodeSectionFor } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { syncRuntimeModels, type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import {
  DIRECTION_MARKS,
  taskLine,
  boardBatch,
  boardLine,
  boardRow,
  boardView,
  reaches,
  judgeTask,
  failureText,
  partsOf,
  repairRound,
  openRequiredTasks,
  settleTasks,
  taskPosts,
  unprovenBy,
  type TaskVerdict,
  describeFailure,
  displayStatus,
  evaluateStall,
  hasEvidenceSource,
  inferPostKind,
  isPaused,
  loopOf,
  modelFamily,
  noModelLeft,
  providerOfSpec,
  repoName,
  toolOutcomes,
  unfinishedWork,
  verificationBadge,
  verificationStatus,
  type VerificationSummary,
  mentions,
  mentionsIn,
  selectMessages,
  settleWorkerSubmission,
  setWorkerSubmission,
  stallStep,
  type BoardMessage,
  type Loop,
  type PostMeta,
  type PostSource,
  type Stall,
  type SwarmTask,
  type VerificationRecord
} from "./swarm-utils.ts";
import { BoardPosted, MAX_MESSAGES, MAX_POST_LENGTH, type RuntimeRef, SHA_RE, Swarm, type SwarmState, type WaitCheckpoint, type Waiter, Waiters, type WorkerRecord, STATE_TAKES, detached, snapshot, stateSchema, waitMs } from "./swarm-state.ts";
import { gitDirOf, integrationHeads, isAncestor, repoTopOf, resolveCommit, resolveRepoDir, runChecksAt, verificationSummaries } from "./swarm-git.ts";

/** The peer board: posts and their delivery to workers and the coordinator, waits, the stall monitor, worker settling. */
/**
 * One per session, process-wide: a runtime kept across /reload keeps the board the first instance installed, whose posts
 * must reach whichever instance is live now. Per session, as sessions sharing a process each have their own runtime, and a
 * board tool must read only its own.
 */
export const refs = processState("pi-swarm.refs", () => new Map<string, RuntimeRef>());
export function refFor(ctx: ExtensionContext) { const id = ctx.sessionManager.getSessionId(); let ref = refs.get(id); if (!ref) { ref = {}; ref.board = createSwarmExtension(ref); refs.set(id, ref); } return ref; }
function requireRuntime(ref: RuntimeRef) { if (!ref.value) throw new Error("Durable swarm runtime is not initialized"); return ref.value; }
/**
 * A worker's post reaches the coordinator once: as the result of an open wait it answers, else in one follow-up turn
 * sent when the coordinator is idle, leaving out posts it has read meanwhile. Pi cannot take back a queued follow-up, so
 * posts landing during a run wait for it to settle. Called in the posting commit's process turn, so a wait cannot time
 * out between the check and the hand-over.
 */
function toCoordinator(ref: RuntimeRef, message: BoardMessage) {
  if (ref.seen?.has(message.seq)) return;
  const wait = [...ref.waits ?? []].find((item) => selectMessages([message], item.cursor, "coordinator", { mentionsOf: item.mentionsOnly ? "coordinator" : undefined }).length);
  if (wait?.take([message])) return;
  if (!ref.busy) void flushToCoordinator(ref);
}
/**
 * Says whether a post waits for another branch of the session: a worker's post, and a monitor note `about` one worker,
 * while the session is off that worker's `anchor`; any other monitor note only while it is off every active worker's.
 * The coordinator's and the user's posts never wait. Read from the session tree as it is now, so ask right before a send.
 */
export function heldIn(ref: RuntimeRef, workers: readonly WorkerRecord[]) {
  const session = ref.session, known = new Map<string | undefined, boolean>();
  const off = (worker: WorkerRecord) => {
    if (!known.has(worker.anchor)) known.set(worker.anchor, !onBranch(session!, worker.anchor ?? null));
    return known.get(worker.anchor)!;
  };
  return (message: BoardMessage) => {
    if (!session || message.workerId === "coordinator" || message.workerId === "user") return false;
    const name = message.workerId === "monitor" ? message.about?.toLowerCase() : message.workerId.toLowerCase();
    // The newest worker of that name that had joined: an earlier one's posts are a predecessor's.
    const subject = name === undefined ? undefined : workers.findLast((worker) => worker.name.toLowerCase() === name && (worker.joined ?? 0) < message.seq);
    if (subject) return off(subject);
    const active = workers.filter((worker) => worker.status !== "stopped");
    return active.length > 0 && active.every(off);
  };
}
/** The posts after `delivered` a follow-up owes the coordinator, apart: those to `send` now, and those `held` for another branch. */
export function duePosts(ref: RuntimeRef, state: Readonly<SwarmState>) {
  const waits = heldIn(ref, state.workers);
  const due = state.messages.filter((message) => message.seq > state.delivered && message.workerId !== "coordinator" && !isSeen(ref, state, message.seq) && (state.coordinatorWake === "all" || mentions(message, "coordinator")));
  return { send: due.filter((message) => !waits(message)), held: due.filter(waits) };
}
/** A status line for the posts that wait for another branch; empty with none. */
export const heldLine = (held: readonly BoardMessage[]) => held.length ? `\nHeld for another branch of this session (delivered when it returns there; read shows them): ${held.map((message) => `#${message.seq} ${message.about ?? message.workerId}`).join(", ")}` : "";
/** How long until a hand-over that found Pi not idle is tried again: a /tree that is cancelled sends no event. */
const IDLE_POLL_MS = 1_000;
/**
 * Sends the worker posts after `delivered` that the coordinator has not seen in one follow-up turn, then moves
 * `delivered` past the board read. The cursor moves after the send, so a crash between them sends a post again rather
 * than never; one hand-over runs at a time, so two never send the same post. A failed one leaves the cursor for the next.
 * With wake `mentions`, only posts naming the coordinator or @all are sent; the others stay unread for a read or wait.
 * A post held for another branch is not sent: the cursor stops before the oldest one, and the posts sent after it are
 * recorded as seen, so none is sent twice. The user is told once when posts start to wait.
 */
export function flushToCoordinator(ref: RuntimeRef) {
  const run = async () => {
    const runtime = ref.value;
    if (!runtime || !ref.notifyCoordinator) return;
    const state = await snapshot(runtime);
    // No await from here to the send: the branch is the one Pi is on when the follow-up goes out.
    const { send: unseen, held } = duePosts(ref, state);
    const upTo = held.length ? held[0]!.seq - 1 : state.sequence;
    // Posts this process showed the coordinator whose record failed to commit: recorded with this flush, so the board's read cursor does not stay behind them.
    const owed = state.messages.filter((message) => message.seq > state.coordinatorLastReadSeq && ref.seen?.has(message.seq) && !state.coordinatorSeen.includes(message.seq));
    // Sent first: a send that throws leaves the posts unread for the next flush, and a crash after it sends them again, never none.
    // The coordinator's turn may have begun during the awaits above: a follow-up now would land inside it. agent_settled flushes again.
    if (ref.busy) return;
    if (!held.length) ref.heldTold = false;
    else if (!ref.heldTold) {
      ref.heldTold = true;
      const authors = [...new Set(held.map((message) => message.about ?? message.workerId))].join(", ");
      ref.tell?.(`Swarm: ${held.length === 1 ? "a post" : `${held.length} posts`} from ${authors} belong${held.length === 1 ? "s" : ""} to another branch of this session. ${held.length === 1 ? "It waits" : "They wait"} there: go back with /tree, or ask me to read the swarm board.`);
    }
    if ((ref.held ?? 0) !== held.length) { ref.held = held.length; ref.redrawStatus?.(); }
    if (unseen.length && ref.idle && !ref.idle()) {
      ref.retry ??= setTimeout(() => { ref.retry = undefined; void flushToCoordinator(ref); }, IDLE_POLL_MS);
      ref.retry.unref?.();
      return;
    }
    // Marked seen before the record commits, so a wait cannot return a post this follow-up already carries.
    if (unseen.length) { ref.notifyCoordinator(unseen); markSeen(ref, unseen); }
    await noteRead(runtime, [...owed, ...unseen]);
    if (upTo > state.delivered) await runtime.harness.commit(async (tx) => { const doc = await tx.doc(Swarm); doc.delivered = Math.max(doc.delivered, upTo); }, BACKGROUND_CONTEXT);
  };
  return ref.flushing = (ref.flushing ?? Promise.resolve()).then(run).catch(() => {});
}
export const STALL_TICK_MS = 180_000;
/**
 * One stall check, run by the monitor's timer: when a worker loops, or no one works and the board is stuck, posts a `[stall]` note as
 * `monitor`, to the coordinator or to the member it names. The coordinator is told only through its wake filter, which
 * a `@coordinator` note passes. Judged by the board's last post that is not the monitor's own, so its notes do not
 * count as activity; goes dormant (timer stopped) when `stallStep` says so, until a new post restarts it.
 */
export async function stallTick(ref: RuntimeRef) {
  const runtime = ref.value;
  if (!runtime) return;
  const { state, input } = await stallInput(ref, runtime), { sequence, waiting } = input;
  const verdict = evaluateStall(input);
  noteStall(ref, verdict);
  // A worker parked in a board wait is not working: a board that stands still around it goes dormant.
  const step = stallStep(ref.stall ?? { tick: 0, posted: {}, unchanged: 0, sequence }, verdict, sequence, state.workers.some((worker) => worker.status === "working" && !waiting.has(worker.name.toLowerCase())));
  ref.stall = step.history;
  if (step.dormant) { if (ref.monitor) clearInterval(ref.monitor); ref.monitor = undefined; return; }
  if (!step.post) return;
  // The same note already waits for its branch: a repeat would only wait beside it.
  const { text } = step.post;
  if (duePosts(ref, state).held.some((message) => message.workerId === "monitor" && message.text === text)) return;
  await boardPost(ref, runtime, "monitor", step.post.text, step.post.about);
}
/**
 * Posts `text` as `author`, the monitor or the user (no worker), and the workers it names get it as a steer. The
 * coordinator hears a user post through its wake filter, as a peer's; a monitor note only when it names @coordinator,
 * so a reminder meant for one worker never wakes it. `about`: the one worker a monitor note is on.
 */
export async function boardPost(ref: RuntimeRef, runtime: DurableRuntime, author: "monitor" | "user", text: string, about?: string) {
  const { message, woken, workers } = await appendMessage(runtime, author, text, undefined, about ? { about } : undefined);
  if (author === "user" || message.mentions.includes("coordinator")) toCoordinator(ref, message);
  await deliver(runtime, workers, message, woken);
  return message;
}
/** Keeps the open stall for the status bar, widget and triage, with when it began to name its member, and redraws them. */
export function noteStall(ref: RuntimeRef, verdict: Stall | "dormant" | undefined) {
  const open = verdict && verdict !== "dormant" ? verdict : undefined;
  ref.openStall = open && { subject: open.subject, text: open.text, since: ref.openStall?.subject === open.subject ? ref.openStall.since : new Date().toISOString() };
  ref.redrawStatus?.();
}
/** Transcript entries a loop check reads back from a working worker's newest. */
const LOOP_SCAN = 30;
/** Each working worker whose transcript ends in the same failing tool call repeated, by id. */
async function loopsOf(runtime: DurableRuntime, workers: readonly WorkerRecord[]): Promise<Map<string, Loop>> {
  const found = await Promise.all(workers.filter((worker) => worker.status === "working").map(async (worker) => {
    const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
    const page = conversation && await conversation.entries({ order: "descending" }, LOOP_SCAN, undefined, BACKGROUND_CONTEXT);
    const loop = page ? loopOf(toolOutcomes([...page.items].reverse().map((entry) => ({ id: entry.id as number, model: entry.model })))) : undefined;
    return loop ? [[worker.id, loop] as const] : [];
  }));
  return new Map(found.flat());
}
/** Maps each conversation id with an active (non-returned) waiter to its human-readable parked reason. */
export function parkedReasonsMap(waiters: readonly Waiter[] | undefined): Map<number, string> {
  const map = new Map<number, string>();
  for (const waiter of waiters ?? []) {
    if (waiter.returned || waiter.conversationId === undefined) continue;
    map.set(waiter.conversationId, waiter.reason?.trim() || (waiter.indefinite ? "parked" : "board wait"));
  }
  return map;
}
export function applyWaiters(ref: RuntimeRef | undefined, waiters: readonly Waiter[] | undefined) {
  if (!ref) return;
  const next = parkedReasonsMap(waiters);
  const prev = ref.parkedWaiters;
  const same = (prev?.size ?? 0) === next.size && [...next.entries()].every(([key, value]) => prev?.get(key) === value);
  ref.parkedWaiters = next;
  if (!same) ref.redrawStatus?.();
}
export function withParkedReason(workers: readonly WorkerRecord[], parkedMap: ReadonlyMap<number, string> | undefined) {
  return workers.map((worker) => {
    const parkedReason = worker.status === "working" ? parkedMap?.get(worker.conversationId) : undefined;
    return parkedReason ? { ...worker, parkedReason } : worker;
  });
}
/** What the stall rules weigh: the board, who is parked in a board wait, and each working worker's loop. */
export async function stallInput(ref: RuntimeRef, runtime: DurableRuntime) {
  const state = await snapshot(runtime), parked = await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT), loops = await loopsOf(runtime, state.workers);
  const sequence = Math.max(0, ...state.messages.filter((message) => message.workerId !== "monitor").map((message) => message.seq));
  ref.lastCheck = new Date().toISOString();
  // Dormancy rests only on heads git reads now: a missing branch ref or an unreadable repository is unknown, never verified.
  const verification = ref.verification = await verificationSummaries(state);
  ref.widget?.sync();
  const parkedMap = parkedReasonsMap(parked?.waiters);
  const waiting = new Set((parked?.waiters ?? []).filter((waiter) => !waiter.returned && waiter.name).map((waiter) => waiter.name!.toLowerCase()));
  const workers = state.workers.map((worker) => loops.has(worker.id) ? { ...worker, loop: loops.get(worker.id) } : worker);
  return {
    state,
    parkedMap,
    input: {
      workers,
      messages: state.messages,
      sequence,
      coordinatorLastReadSeq: state.coordinatorLastReadSeq,
      // A post held for another branch is not one the coordinator leaves unread.
      coordinatorSeen: [...state.coordinatorSeen, ...ref.seen ?? [], ...state.messages.filter((message) => message.seq > state.coordinatorLastReadSeq).filter(heldIn(ref, state.workers)).map((message) => message.seq)],
      coordinatorBusy: ref.busy === true,
      waiting,
      tasks: state.tasks,
      verification
    }
  };
}
/**
 * The coordinator's `finish`: refused, with every unmet condition, unless no worker works (one parked in a board wait
 * does not), and `unfinishedWork` finds nothing. Each integration's head is read from git first; everything else (the
 * workers, the waits, the tasks, the integrations and the verdicts) is judged inside the one commit that posts `[done]`
 * and records `finished`, so nothing that lands between a check and the write can slip past it. An integration added
 * since the heads were read has no head and refuses. Accepted, it rests the stall monitor.
 */
export async function finishSwarm(ref: RuntimeRef, runtime: DurableRuntime, signal?: AbortSignal): Promise<{ finished: false; reasons: string[] } | { finished: true; seq: number; verification: VerificationSummary[] }> {
  const integrations = (await snapshot(runtime)).integrations ?? [];
  const read = await integrationHeads(integrations, signal);
  const heads = new Map(integrations.map((item, index) => [`${item.repo}\0${item.branch}`, read[index]]));
  let verification: VerificationSummary[] = [];
  try {
    const { message } = await appendMessage(runtime, "coordinator", (state) => {
      verification = (state.integrations ?? []).map((item) => verificationStatus(item, heads.get(`${item.repo}\0${item.branch}`), state.verifications));
      return `[done] finish: ${verification.length ? verification.map((item) => `${repoName(item.repo)} ${item.branch} verified @${item.headSha!.slice(0,
        7)}`).join(", ") : "no integration"}; ${state.tasks?.filter((task) => task.required).length ?? 0} required tasks done.`;
    }, undefined, undefined, {
      check: (state, parked) => {
        const parkedIds = new Set(parked.waiters.filter((waiter) => !waiter.returned).map((waiter) => waiter.conversationId));
        const holding = new Set(parked.waiters.filter((waiter) => !waiter.returned && waiter.held?.length).map((waiter) => waiter.conversationId));
        const working = state.workers.filter((worker) => worker.status !== "stopped" && (
          worker.pending?.length || holding.has(worker.conversationId) || (worker.status === "working" && !parkedIds.has(worker.conversationId))
        )).map((worker) => worker.name);
        const now = (state.integrations ?? []).map((item) => verificationStatus(item, heads.get(`${item.repo}\0${item.branch}`), state.verifications));
        const reasons = [...working.length ? [`still working: ${working.join(", ")}`] : [], ...unfinishedWork({ tasks: state.tasks, verification: now })];
        if (reasons.length) throw new FinishRefused(reasons);
      },
      apply: (state, posted) => { state.finished = { at: posted.timestamp, seq: posted.seq }; },
    });
    if (ref.monitor) clearInterval(ref.monitor);
    ref.monitor = undefined;
    noteStall(ref, "dormant");
    return { finished: true, seq: message.seq, verification };
  } catch (error) {
    if (error instanceof FinishRefused) return { finished: false, reasons: error.reasons };
    throw error;
  }
}
class FinishRefused extends Error { readonly reasons: string[]; constructor(reasons: string[]) { super(`Cannot finish: ${reasons.join("; ")}`); this.reasons = reasons; } }
/** What a post's own commit also checks and writes: `check` throws to refuse it with nothing written, `apply` writes beside it. */
export type InCommit = { check?: (state: Readonly<SwarmState>, parked: Readonly<{ waiters: readonly Waiter[] }>) => void; apply?: (state: SwarmState, message: BoardMessage) => void };
/** Starts the monitor's timer if it is not running; a new post or worker calls it, so a dormant monitor wakes. */
export function ensureMonitor(ref: RuntimeRef) {
  if (ref.monitor) return;
  ref.stall = undefined;
  ref.monitor = setInterval(() => { void stallTick(ref).catch(() => {}); }, STALL_TICK_MS);
  ref.monitor.unref?.();
}
/** Oldest first, kept to the board's size: a read of old posts adds entries no later post checks. */
export function markSeen(ref: RuntimeRef, rows: readonly BoardMessage[]) {
  const seen = ref.seen ??= new Set();
  for (const row of rows) seen.add(row.seq);
  for (const seq of seen) { if (seen.size <= MAX_MESSAGES) break; seen.delete(seq); }
}
export const isSeen = (ref: RuntimeRef, state: Readonly<SwarmState>, seq: number) => seq <= state.coordinatorLastReadSeq || ref.seen?.has(seq) === true || state.coordinatorSeen.includes(seq);
/**
 * Records `rows` as seen by the coordinator (read, waited for or sent) and moves `coordinatorLastReadSeq` over every
 * post it has seen, its own and the monitor's notes to others, stopping before the first it has not: a post the wake
 * filter passed over stays unread, so the stall monitor names it, and a wait without `since` returns it.
 */
export async function noteRead(runtime: DurableRuntime, rows: readonly BoardMessage[]) {
  if (!rows.length) return;
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm), seen = new Set([...doc.coordinatorSeen, ...rows.map((row) => row.seq)]);
    let cursor = doc.coordinatorLastReadSeq;
    for (const message of doc.messages) {
      if (message.seq <= cursor) continue;
      if (message.workerId !== "coordinator" && !(message.workerId === "monitor" && !mentions(message, "coordinator")) && !seen.has(message.seq)) break;
      cursor = message.seq;
    }
    doc.coordinatorLastReadSeq = cursor;
    doc.coordinatorSeen = [...seen].filter((seq) => seq > cursor).sort((a, b) => a - b);
  }, BACKGROUND_CONTEXT);
}
/**
 * The coordinator's wait: the posts after `cursor` now, or the next ones. `unseen`: leave out posts the coordinator has
 * seen, for a wait that starts at the delivered cursor, not at a `since`. A worker's failure the coordinator has not seen
 * ends the wait even from before `since`: a coordinator that waits from its own newest post would else never hear of it.
 */
export async function nextBoardRows(ref: RuntimeRef, runtime: DurableRuntime, cursor: number, unseen: boolean, mentionsOnly: boolean, timeoutMs: number, signal: AbortSignal | undefined) {
  await runtime.harness.commit(async (tx) => { await tx.doc(Swarm); }, BACKGROUND_CONTEXT);
  const watch = await runtime.harness.watchDoc(Swarm, BACKGROUND_CONTEXT);
  if (!watch) throw new Error("Swarm board is missing");
  return await new Promise<ReturnType<typeof boardPage>>((resolve) => {
    let done = false;
    // A wait is a delivery: a post held for another branch does not end it.
    const mine = (state: Readonly<SwarmState>, rows: BoardMessage[]) => { const waits = heldIn(ref, state.workers); return rows.filter((row) => !waits(row)); };
    const wait = { cursor, unseen, mentionsOnly, take: (rows: BoardMessage[]) => { const taken = mine(watch.value, rows); if (taken.length) finish(taken); return taken.length > 0; } };
    const finish = (rows: BoardMessage[]) => {
      if (done) return;
      done = true;
      ref.waits?.delete(wait);
      const page = boardPage(rows);
      markSeen(ref, page.rows);
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      void watch.stop();
      resolve(page);
    };
    (ref.waits ??= new Set()).add(wait);
    const stop = () => finish([]);
    const timer = setTimeout(stop, timeoutMs);
    const check = async (state: Readonly<SwarmState>) => {
      if (done) return;
      const rows = selectMessages(state.messages, cursor, "coordinator", { mentionsOf: mentionsOnly ? "coordinator" : undefined }).filter((row) => !unseen || !isSeen(ref, state, row.seq));
      rows.unshift(...state.messages.filter((row) => row.seq <= cursor && row.seq > state.coordinatorLastReadSeq && row.requestId?.startsWith(FAILURE) && !isSeen(ref, state, row.seq)));
      const taken = mine(state, rows);
      if (taken.length) finish(taken);
    };
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    void watch.closed.then(stop);
    watch.start(async (call) => { if (call.kind === "value") await check(call.value); });
    void check(watch.value).catch(() => finish([]));
  });
}
type FieldSchema = { properties?: object; items?: object };
/** The fields of `value` that `schema` does not have, a nested one by its place: `items[0].state`. */
function unknownFields(value: unknown, schema: FieldSchema, at = ""): string[] {
  if (Array.isArray(value)) return schema.items ? value.flatMap((item, index) => unknownFields(item, schema.items!, `${at}[${index}]`)) : [];
  if (!value || typeof value !== "object" || !schema.properties) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const place = at ? `${at}.${key}` : key;
    return Object.hasOwn(schema.properties!, key) ? unknownFields(item, (schema.properties as Record<string, FieldSchema>)[key]!, place) : [place];
  });
}
/** In an error, a name is cut to this many characters and at most this many names are shown. */
const MAX_FIELD_NAME = 48, MAX_FIELD_NAMES = 5;
/** A name a caller chose, as an error shows it: no control character, direction or line mark, and cut between characters, never inside one. */
function shownName(name: string) {
  const letters = [...replaceControlCharacters(name.replace(DIRECTION_MARKS, "").replace(/[\u2028\u2029]/g, " "))];
  return letters.length > MAX_FIELD_NAME ? `${letters.slice(0, MAX_FIELD_NAME).join("")}…` : letters.join("");
}
/**
 * The check a tool runs first on every call. `takes` lists per action the parameters of `schema` that action reads:
 * the one list, which the schema's actions come from too. A call with any other field, one the tool does not have or
 * one only another action reads, is refused with the fields, the action and what it takes: Pi's validation lets such a
 * field through, and it would be ignored without a word. A post without text is told where its text belongs.
 * Throws when made if `takes` and the schema disagree.
 */
export function fieldCheck(schema: { properties: object }, takes: Readonly<Record<string, readonly string[]>>) {
  const listed = new Set(Object.values(takes).flat());
  const stray = [...[...listed].filter((name) => !Object.hasOwn(schema.properties, name)), ...Object.keys(schema.properties).filter((name) => name !== "action" && !listed.has(name))];
  if (stray.length) throw new Error(`The parameters and the actions' lists disagree on ${stray.join(", ")}`);
  return (args: { action: string; text?: string }) => {
    const allowed = Object.hasOwn(takes, args.action) ? takes[args.action]! : [];
    const refused = Object.entries(args).flatMap(([key, value]) => key === "action" || value === undefined ? [] : allowed.includes(key) ? unknownFields(value, (schema.properties as Record<string, FieldSchema>)[key]!, key) : [key]);
    if (!refused.length) return;
    const names = refused.slice(0, MAX_FIELD_NAMES).map((name) => JSON.stringify(shownName(name))).join(", "), action = shownName(args.action);
    throw new Error(`${action} has no ${names}${refused.length > MAX_FIELD_NAMES ? ` and ${refused.length - MAX_FIELD_NAMES} more` : ""}${args.action === "post" && args.text === undefined ? '; put the text in "text"' : ""} (${action} takes ${allowed.join(", ") || "no parameters"})`);
  };
}
const requireStateFields = fieldCheck(stateSchema, STATE_TAKES);
/**
 * Appends a board message and wakes the waits it answers; `woken` names the workers whose wait it woke. With a
 * `requestId` already on the board, appends nothing and returns that message, with no one woken.
 */
export async function appendMessage(runtime: DurableRuntime, workerId: string, textOf: string | ((state: Readonly<SwarmState>) => string), requestId?: string, meta?: PostMeta, inCommit?: InCommit) {
  const precheck = (text: string) => {
    if (!text.trim()) throw new Error("post requires non-empty text");
    if (text.length > MAX_POST_LENGTH) throw new Error(`Swarm message exceeds ${MAX_POST_LENGTH} characters (got ${text.length}); split a long report across several posts (e.g. part 1/2, part 2/2) or summarize and cite file:line`);
  };
  if (typeof textOf === "string") precheck(textOf);
  if (meta?.sha !== undefined && !SHA_RE.test(meta.sha)) throw new Error(`Invalid commit SHA: ${JSON.stringify(meta.sha)}`);
  const cleanSources = meta?.sources?.map((source): PostSource => ({
    ...(source.file !== undefined ? { file: source.file } : {}),
    ...(source.line !== undefined ? { line: source.line } : {}),
    ...(source.commit !== undefined ? { commit: source.commit } : {}),
    ...(source.check !== undefined ? { check: source.check } : {}),
    ...(source.exitCode !== undefined ? { exitCode: source.exitCode } : {}),
  }));
  const sha = meta?.sha?.toLowerCase();
  const verdict = meta?.verdict;
  const record = meta?.verification;
  if (record && (!sha || !verdict)) throw new Error("A verification needs sha and verdict");
  // A pass that cites a failing check contradicts itself, posted or verified.
  const failing = verdict === "pass" ? cleanSources?.filter((source) => source.exitCode !== undefined && source.exitCode !== 0) : undefined;
  if (failing?.length) throw new Error(`A pass cannot cite a failing check: ${failing.map((source) => `${source.check ?? source.file ?? "source"} (exit ${source.exitCode})`).join(", ")}`);
  const id = randomUUID();
  let message!: BoardMessage;
  let workers: WorkerRecord[] = [];
  let nextWaiters: Waiter[] | undefined;
  let verification: VerificationRecord | undefined;
  const woken = new Set<string>();
  await runtime.harness.commit(async (tx) => {
    const state = await tx.doc(Swarm), parked = await tx.doc(Waiters);
    const earlier = requestId ? state.messages.find((item) => item.requestId === requestId) : undefined;
    if (earlier) { message = detached(earlier); return; }
    inCommit?.check?.(state, parked);
    const text = typeof textOf === "string" ? textOf : textOf(state);
    if (typeof textOf !== "string") precheck(text);
    const kind = meta?.kind ?? inferPostKind(text);
    const needsSource = kind === "evidence" || kind === "result" || (kind === "review" && verdict === "pass");
    // A verification is grounded by the checks the runtime ran (see `verifyCommit`), never by the post's text.
    const ungrounded = !record && needsSource && !hasEvidenceSource(text, cleanSources), mentions = mentionsIn(text);
    message = {
      seq: state.sequence + 1,
      id,
      workerId,
      text,
      mentions,
      timestamp: new Date().toISOString(),
      ...(requestId ? { requestId } : {}),
      ...(meta?.about ? { about: meta.about } : {}),
      ...(kind ? { kind } : {}),
      ...(cleanSources?.length ? { sources: cleanSources } : {}),
      ...(sha ? { sha } : {}),
      ...(verdict ? { verdict } : {}),
      ...(ungrounded ? { ungrounded: true as const } : {}),
    };
    const viewer = (waiter: Waiter) => state.workers.find((item) => item.conversationId === waiter.conversationId) ?? (waiter.name ? { name: waiter.name } : undefined);
    const due = parked.waiters.filter((waiter) => !waiter.returned && selectMessages([message], waiter.cursor, waiter.name, boardView(viewer(waiter), waiter.mentionsOnly)).length > 0);
    // Started together: tx.signal() and tx.task() read the task, which throws after this commit's first table write.
    const [results, tasks] = await Promise.all([
      Promise.all(due.map((waiter) => tx.signal(waiter.taskId as TaskId, BoardPosted, "board", { seq: message.seq }))),
      Promise.all(due.map((waiter) => tx.task(waiter.taskId as TaskId))),
    ]);
    // A wait whose task still runs returns this message: its wake leaves the waiters and reads the board in one commit,
    // after this one, whether this signal woke it, an earlier post did (`duplicate`), or its deadline passed (`closed`).
    // So only the wait removes its own entry; a post drops only those whose task ended or is being aborted, and their
    // workers get the message as a steer.
    const live = (index: number) => { const task = tasks[index]; return task !== undefined && !task.abortRequested && task.state.status !== "terminal" && task.state.status !== "completing" && results[index] !== "not_found"; };
    // Built as new entries: a draft entry written after its array is replaced is not kept.
    parked.waiters = parked.waiters.flatMap((waiter) => {
      const index = due.indexOf(waiter);
      if (index < 0) return [{ ...waiter }];
      // One whose task ended keeps its entry while it holds earlier posts: its cancel or reclaim still hands them to the worker.
      if (live(index)) return [{ ...waiter, held: [...waiter.held ?? [], message.seq] }];
      return waiter.held?.length ? [{ ...waiter }] : [];
    });
    nextWaiters = detached(parked.waiters);
    due.forEach((waiter, index) => { if (waiter.name && live(index)) woken.add(waiter.name.toLowerCase()); });
    state.sequence = message.seq;
    state.messages.push(message);
    if (record && sha && verdict) {
      verification = {
        id: randomUUID().slice(0, 8),
        gitDir: record.gitDir,
        repo: record.repo,
        ...(record.branch ? { branch: record.branch } : {}),
        sha,
        verifier: workerId,
        verdict,
        summary: record.summary.slice(0, 500),
        ...(record.checks?.length ? { checks: record.checks.map((check) => ({ ...check })) } : {}),
        seq: message.seq,
        at: message.timestamp,
      };
      state.verifications = [...(state.verifications ?? []), verification];
    }
    // A worker's own post is its last word, which the stall monitor weighs against the mentions that name it.
    const author = state.workers.find((item) => item.status !== "stopped" && item.name.toLowerCase() === workerId.toLowerCase());
    if (author) { author.lastPostSeq = message.seq; }
    inCommit?.apply?.(state, message);
    if (state.messages.length > MAX_MESSAGES) {
      const expired = state.messages.splice(0, state.messages.length - MAX_MESSAGES);
      for (const worker of state.workers) if (worker.pending?.length) received(worker, expired);
    }
    // Briefs have their own idempotent admission. Parked waits own their held posts until wake or cancellation.
    if (!requestId?.startsWith("brief:")) {
      const recipients = state.workers.filter((worker) => !worker.batch && worker.status !== "stopped" && worker.id !== author?.id && reaches(message, worker));
      for (const worker of recipients) if (!woken.has(worker.name.toLowerCase())) worker.pending = [...worker.pending ?? [], message.seq];
      workers = detached(recipients);
    }
  }, BACKGROUND_CONTEXT);
  if (nextWaiters) applyWaiters([...refs.values()].find((item) => item.value === runtime), nextWaiters);
  return { message, woken, workers, verification };
}
/** Remove only the posts actually handed over. A concurrent read or triage cannot claim them a second time. */
function received(worker: WorkerRecord, rows: readonly BoardMessage[]) {
  if (!worker.pending?.length) return;
  const taken = new Set(rows.map((row) => row.seq));
  worker.pending = worker.pending.filter((seq) => !taken.has(seq));
  if (!worker.pending.length) delete worker.pending;
}
/** Record the page without moving past any earlier visible post that the page did not show. */
function recordWorkerRead(doc: SwarmState, worker: WorkerRecord, rows: readonly BoardMessage[]) {
  if (!rows.length) return;
  received(worker, rows);
  const seen = new Set([...worker.readAhead ?? [], ...rows.map((row) => row.seq)]);
  let cursor = Math.max(worker.lastReadSeq ?? worker.joined ?? 0, (doc.messages[0]?.seq ?? 1) - 1);
  for (const row of selectMessages(doc.messages, cursor, undefined, boardView(worker))) {
    if (!seen.has(row.seq)) break;
    cursor = row.seq;
  }
  if (cursor > (worker.lastReadSeq ?? worker.joined ?? 0)) worker.lastReadSeq = cursor;
  const ahead = [...seen].filter((seq) => seq > cursor);
  if (ahead.length) worker.readAhead = ahead;
  else delete worker.readAhead;
}
/**
 * Automatic delivery, recovery and triage claim pending posts inside the admission commit. A run being aborted has
 * withdrawn its queue and takes no more: a steer admitted now would stay queued with no run to read it. Those posts stay
 * pending until that run has ended; not awaited, as the abort may be waiting for this very call.
 */
export async function deliverPending(runtime: DurableRuntime, worker: WorkerRecord, seq?: number) {
  const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
  if (!conversation) return 0;
  const submitted = await conversation.commit(async (tx) => {
    const doc = await tx.doc(Swarm), current = doc.workers.find((item) => item.id === worker.id);
    if (!current?.pending?.length || current.status === "stopped") return;
    const rows = current.pending.flatMap((id) => {
      if (seq !== undefined && seq !== id) return [];
      // The retained posts are contiguous, ending at sequence.
      const row = doc.messages.at(id - doc.sequence - 1);
      return row?.seq === id ? [row] : [];
    });
    if (!rows.length) return;
    const run = (await tx.doc(LiveDoc, conversation.id)).run;
    if (run && (await tx.task(run.taskId))?.abortRequested) return "ending" as const;
    const id = await conversation.admit(tx, { type: "input", content: boardBatch(rows), whenBusy: "steer" });
    received(current, rows);
    setWorkerSubmission(current, id);
    return { worker: detached(current), count: rows.length };
  }, BACKGROUND_CONTEXT);
  if (submitted === "ending") {
    void conversation.waitForIdle(BACKGROUND_CONTEXT).then(() => deliverPending(runtime, worker, seq)).catch(() => {});
    return 0;
  }
  if (!submitted) return 0;
  void settleWorker(runtime, submitted.worker);
  return submitted.count;
}
/** A task notification becomes a board post and leaves the outbox in one commit. */
export async function deliverTaskNotices(runtime: DurableRuntime, ref?: RuntimeRef) {
  const delivered: string[] = [];
  for (const notice of (await snapshot(runtime)).taskNotices ?? []) {
    const posted = await appendMessage(runtime, notice.author ?? "coordinator", notice.text, notice.id, undefined, {
      check: (state) => { if (!state.taskNotices?.some((item) => item.id === notice.id)) throw new TaskNoticeGone(); },
      apply: (state) => { state.taskNotices = state.taskNotices!.filter((item) => item.id !== notice.id).map((item) => ({ ...item })); },
    }).catch((error) => { if (!(error instanceof TaskNoticeGone)) throw error; });
    if (!posted) continue;
    if (ref && notice.author) toCoordinator(ref, posted.message);
    delivered.push(...await deliver(runtime, posted.workers, posted.message, posted.woken));
  }
  return delivered;
}
class TaskNoticeGone extends Error {}

export async function deliver(runtime: DurableRuntime, recipients: readonly WorkerRecord[], message: BoardMessage, woken: ReadonlySet<string>) {
  const delivered: string[] = [];
  for (const recipient of recipients) {
    if (woken.has(recipient.name.toLowerCase()) || await deliverPending(runtime, recipient, message.seq)) delivered.push(recipient.name);
  }
  return delivered;
}
type BoardResult = { output: string };
/**
 * A whole-post page within Pi's tool limits. Keep room for the continuation line; since advances only forwards.
 * `follows`: the posts past the page that reach the reader as a message, so it is not told to read those.
 */
export function boardPage(messages: readonly BoardMessage[], follows: (row: BoardMessage) => boolean = () => false) {
  const text: string[] = [];
  let bytes = 0, lines = 0;
  for (const message of messages) {
    let row = boardRow(message), count = row.split("\n").length;
    // An 8000-character post always fits the byte budget but may exceed the line budget by itself.
    if (count >= DEFAULT_MAX_LINES) { row = row.replaceAll("\n", "\\n"); count = 1; }
    bytes += Buffer.byteLength(row) + 1;
    lines += count;
    if (bytes > DEFAULT_MAX_BYTES - 150 || lines >= DEFAULT_MAX_LINES) break;
    text.push(row);
  }
  const rows = messages.slice(0, text.length), rest = messages.slice(text.length), following = rest.filter(follows);
  if (rest.length)
    text.push(
      `[Board output truncated: ${following.length === rest.length ? `the ${rest.length} later posts follow in a message`
        : `continue with read since: ${rows.at(-1)!.seq}${following.length ? "; those naming you also follow in a message" : ""}`}]`);
  return { rows, following, output: text.join("\n") };
}
/** Caps transcript output to the built-in 50KB / 2000-line tool budget from the head, noting how to page with `limit` / `beforeEntryId` / `entryId`. */
export function capTranscriptOutput(text: string, hint: string, options?: { maxLines?: number; maxBytes?: number }): string {
  const truncated = truncateHead(text, { maxLines: options?.maxLines ?? DEFAULT_MAX_LINES, maxBytes: options?.maxBytes ?? DEFAULT_MAX_BYTES });
  if (!truncated.truncated) return truncated.content;
  const notice = `[Transcript output truncated: showing ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)}). ${hint}]`;
  return truncated.content ? `${truncated.content}\n\n${notice}` : notice;
}
/** In the commit that removes `waiter`: the posts it held become its worker's pending ones, so a crash before their delivery loses none. */
function releaseHeld(doc: SwarmState, waiter: Waiter | undefined): WorkerRecord | undefined {
  const worker = waiter?.held?.length ? doc.workers.find((item) => item.conversationId === waiter.conversationId && item.status !== "stopped") : undefined;
  if (!worker) return undefined;
  const held = doc.messages.filter((message) => waiter!.held!.includes(message.seq) && reaches(message, worker)).map((message) => message.seq);
  worker.pending = [...new Set([...worker.pending ?? [], ...held])];
  return detached(worker);
}
/**
 * Ends a wait cancelled before it returned: the posts it took over from a steer go to its worker as one, unless the
 * worker was stopped, so a cancelled wait loses no message mentioning it.
 */
async function dropWaiter(ref: RuntimeRef, api: ToolExecutionApi, context: Context) {
  const { worker, next } = await api.commit(async (tx) => {
    const parked = await tx.doc(Waiters), own = parked.waiters.find((waiter) => waiter.taskId === api.taskId);
    const worker = releaseHeld(await tx.doc(Swarm), own);
    parked.waiters = parked.waiters.filter((waiter) => waiter !== own);
    return { worker, next: detached(parked.waiters) };
  }, context);
  applyWaiters(ref, next);
  if (ref.value && worker) await deliverPending(ref.value, worker);
}
/**
 * After a restart: a wait cut off before its park was stored ends without its cancel, so its entry stays with the
 * posts it took over. Once its task ends, an entry neither its wake nor its cancel took goes, and its posts are steered.
 */
export async function reclaimWaiter(runtime: DurableRuntime, taskId: number) {
  try { await runtime.harness.waitForTask(taskId as TaskId, BACKGROUND_CONTEXT); }
  catch (error) { if (await runtime.harness.getTask(taskId as TaskId, BACKGROUND_CONTEXT)) throw error; }
  const { worker, next } = await runtime.harness.commit(async (tx) => {
    const parked = await tx.doc(Waiters), own = parked.waiters.find((waiter) => waiter.taskId === taskId && !waiter.returned);
    if (!own) return { worker: undefined, next: undefined };
    const worker = releaseHeld(await tx.doc(Swarm), own);
    parked.waiters = parked.waiters.filter((waiter) => waiter !== own);
    return { worker, next: detached(parked.waiters) };
  }, BACKGROUND_CONTEXT);
  if (next) applyWaiters([...refs.values()].find((item) => item.value === runtime), next);
  if (worker) await deliverPending(runtime, worker);
}
async function durableTool(ref: RuntimeRef, api: ToolExecutionApi, args: Static<typeof stateSchema>, context: Context): Promise<BoardResult | ToolPark> {
  requireStateFields(args);
  const runtime = requireRuntime(ref), caller = api.conversationId;
  const state = await snapshot(runtime);
  const worker = state.workers.find((item) => item.conversationId === caller);
  if (args.action === "post") {
    // The coordinator posts through the Pi tool; any other poster here must be a known worker.
    if (!worker) throw new Error("Only swarm workers can post on the board");
    ensureMonitor(ref);
    const author = worker.name;
    const { message, woken, workers } = await appendMessage(runtime, author, args.text ?? "", undefined, { kind: args.kind, sources: args.sources, sha: args.sha, verdict: args.verdict });
    toCoordinator(ref, message);
    await deliver(runtime, workers, message, woken);
    return { output: `Posted swarm message #${message.seq}.` };
  }
  if (args.action === "task") {
    if (!worker) throw new Error("Only swarm workers can update tasks");
    // Checked and written in one commit: only the owner moves a task, and only its status.
    const changed = await runtime.harness.commit(async (tx) => {
      // The caller is the active worker of this conversation now, not the one the snapshot saw: a stopped worker's same-name replacement owns its tasks.
      const doc = await tx.doc(Swarm), active = doc.workers.find((item) => item.conversationId === caller && item.status !== "stopped");
      if (!active) throw new Error("Only an active swarm worker can update tasks");
      const mine = (doc.tasks ?? []).filter((item) => item.owner.toLowerCase() === active.name.toLowerCase()), own = mine.find((item) => item.id === args.taskId);
      // A task that is not yours is refused as one that does not exist: its owner stays unknown to a guess.
      if (!own) throw new Error(`No task ${args.taskId ?? ""} of yours; yours: ${mine.map((item) => item.id).join(", ") || "none"}`);
      if (!args.taskStatus) throw new Error("task requires taskStatus");
      const before = detached(doc.tasks!);
      own.status = args.taskStatus;
      const reopened = settleTasks(before, doc.tasks!, new Set(args.taskStatus === "done" ? [own.id] : []));
      tellReopened(doc, reopened);
      return { task: detached(own), reopened: reopened.map((item) => item.id), open: openRequiredTasks(doc).length };
    }, context);
    if (changed.reopened.length) await deliverTaskNotices(runtime, ref);
    if (changed.open) ensureMonitor(ref);
    return { output: `Task ${taskLine(changed.task)}${changed.reopened.length ? `\nReopened with it: ${changed.reopened.join(", ")}` : ""}` };
  }
  if (args.action === "verify") {
    if (!worker) throw new Error("Only swarm workers can verify");
    if (!ref.cwd) throw new Error("verify needs the coordinator's cwd");
    // Checks run through the host's shell. The agent is the conversation's stored one, which a fork copies and a restart keeps.
    if (args.checks?.length || args.verdict === "pass") {
      const agent = await api.agent(context);
      if (![...agent.tools, ...agent.callable].some((tool) => SHELL_TOOLS.has(tool.name)))
        throw new Error("Your tools include no shell, so verify runs no checks for you and cannot record a pass. Post the commit and the commands to @coordinator, which can run them, or record verdict: 'fail' without checks.");
    }
    const done = await verifyCommit(runtime, { ref, verifier: worker.name, home: ref.cwd, cwd: worker.repo, args, signal: context.abortSignal });
    toCoordinator(ref, done.message);
    await deliver(runtime, done.workers, done.message, done.woken);
    return { output: done.output };
  }
  const isPark = args.action === "park";
  const effectiveMentionsOnly = isPark ? args.mentionsOnly !== false : args.mentionsOnly;
  // What this worker may see: the whole board; with mentionsOnly, only what names it, its @group or @all; a blind one only what names it.
  const view = boardView(worker, effectiveMentionsOnly, args.action === "read" ? args.kinds : undefined);
  if (args.action === "status") {
    if (!worker) throw new Error("Only swarm workers can read their status");
    const parkedMap = worker.blind ? undefined : parkedReasonsMap((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))?.waiters);
    const peers = worker.blind
      ? []
      : withParkedReason(state.workers, parkedMap).filter((item) => item.id !== worker.id && item.status !== "stopped").map((item) => `${item.name} · ${displayStatus(item)} · last post #${item.lastPostSeq ?? "-"}`);
    const mine = (state.tasks ?? []).filter((task) => task.owner.toLowerCase() === worker.name.toLowerCase());
    const peerLines = worker.blind ? ["Peers: hidden (blind verifier)"] : peers.length ? ["Peers:", ...peers.map((line) => `  ${line}`)] : ["No peers."];
    return {
      output: [
        `You: ${worker.name} · ${worker.status} · read up to #${worker.lastReadSeq ?? 0} · last post #${worker.lastPostSeq ?? "-"} · board at #${state.sequence}`,
        `Coordinator: ${state.coordinatorWake === "all" ? "woken by every post" : "woken by @coordinator and @all"}`,
        ...(mine.length ? ["Your tasks:", ...mine.map((task) => `  ${taskLine(task)}`)] : []),
        ...peerLines
      ].join("\n")
    };
  }
  // Without `since`, a read returns what this worker has not read since joining; since: 0 is the whole board (still floored at joined for blind workers).
  const since = args.since ?? worker?.lastReadSeq ?? worker?.joined ?? 0;
  if (args.action === "read") {
    const output = await api.commit(async (tx) => {
      const doc = await tx.doc(Swarm), current = doc.workers.find((item) => item.conversationId === caller);
      const cursor = args.since ?? current?.lastReadSeq ?? current?.joined ?? since;
      const seen = new Set(args.since === undefined ? current?.readAhead : []);
      const page = boardPage(selectMessages(doc.messages, cursor, undefined, view).filter((row) => !seen.has(row.seq)));
      if (current) recordWorkerRead(doc, current, page.rows);
      return page.output;
    }, context);
    return { output: output || "No new board messages." };
  }
  if (api.wake) {
    const { cursor } = api.checkpoint as WaitCheckpoint;
    // Leaves the waiters and reads the board in one commit: a post either finds the waiter and is told it woke it, or
    // lands after and is on the board read here; without it, a post between the read and the drop would be lost.
    const { output, nextWaiters, overflow } = await api.commit(async (tx) => {
      const parked = await tx.doc(Waiters), own = parked.waiters.find((waiter) => waiter.taskId === api.taskId);
      if (own) own.returned = true;
      const doc = await tx.doc(Swarm), current = doc.workers.find((item) => item.conversationId === caller);
      // A burst can exceed a page. Hand mentions the wait could not return back to normal delivery.
      const page = boardPage(selectMessages(doc.messages, cursor, worker?.name, view), (row) => Boolean(own && current && reaches(row, current)));
      const last = page.rows.at(-1)?.seq;
      if (current) recordWorkerRead(doc, current, page.rows);
      const overflow = page.following.map((row) => row.seq);
      if (current && own && last && overflow.length) {
        own.held = own.held?.filter((seq) => seq <= last) ?? [];
        current.pending = [...new Set([...current.pending ?? [], ...overflow])];
      }
      return { output: page.output, nextWaiters: detached(parked.waiters), overflow };
    }, context);
    applyWaiters(ref, nextWaiters);
    if (worker) for (const seq of overflow) await deliverPending(runtime, worker, seq);
    return { output: output || (isPark ? "Wait ended." : "Wait timed out.") };
  }
  const cursor = args.since ?? state.sequence;
  const reason = args.reason?.trim() || undefined;
  // Check and register in one commit, so a post either lands before the check or finds the waiter.
  const { ready, nextWaiters, queued, waiting } = await api.commit(async (tx) => {
    const doc = await tx.doc(Swarm), current = doc.workers.find((item) => item.conversationId === caller);
    // Pi delivers queued steers at the tool boundary; the wait must not return the same input.
    if ((await tx.doc(InboxDoc, caller)).items.some((item) => item.mode === "steer")) return { queued: true as const };
    const { rows, output } = boardPage(selectMessages(doc.messages, cursor, worker?.name, view));
    if (rows.length) {
      if (current) recordWorkerRead(doc, current, rows);
      return { ready: output };
    }
    if (current?.pending?.length) return { queued: true as const };
    const parked = await tx.doc(Waiters);
    if (parked.waiters.some((waiter) => !waiter.returned && waiter.conversationId === caller && waiter.taskId !== api.taskId)) return { waiting: true as const };
    // This worker's earlier wait, which returned, is done with: one entry per worker.
    parked.waiters = parked.waiters.filter((waiter) => !(waiter.returned && waiter.conversationId === worker?.conversationId));
    if (!parked.waiters.some((waiter) => waiter.taskId === api.taskId))
      parked.waiters.push({
        taskId: api.taskId,
        cursor,
        ...(worker ? { name: worker.name, conversationId: worker.conversationId } : {}),
        ...(effectiveMentionsOnly && worker ? { mentionsOnly: true as const } : {}),
        ...(isPark ? { indefinite: true as const } : {}),
        ...(reason ? { reason } : {})
      });
    return { nextWaiters: detached(parked.waiters) };
  }, context);
  if (waiting) return { output: "Another board wait is already open for this worker." };
  if (queued) return { output: "New input queued; ending the wait to receive it." };
  if (ready) return { output: ready };
  if (nextWaiters) applyWaiters(ref, nextWaiters);
  if (isPark) return { kind: "sleep", checkpoint: { cursor }, signals: [BoardPosted.key("board")] };
  return { kind: "sleep", checkpoint: { cursor }, signals: [BoardPosted.key("board")], until: api.now() + waitMs(args.timeoutMs) };
}
/** The tools that run a command of the caller's choosing on the host. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "pi-background"]);
/** What `verify` takes from either tool's arguments. */
type VerifyArgs = { taskId?: string; sha?: string; verdict?: "pass" | "fail"; summary?: string; text?: string; sources?: PostSource[]; repo?: string; checks?: string[]; failedTaskIds?: string[] };
/** The most check commands one verify runs. */
const MAX_CHECKS = 8;
/** A check's line in the verify post; `CHECK_LINE_ROOM` bounds what its exit code and duration add. */
const ranLine = (command: string) => `- \`${command}\``;
const CHECK_LINE_ROOM = 40;
class IntegrationMoved extends Error {}
/**
 * Records a verdict on a commit, the one path both the coordinator and workers verify through. The repository is
 * `repo` (resolved inside `home`, the coordinator's cwd), else the one holding `cwd` (the originating checkout for a
 * worker in its own worktree), else the only integrated one, else the one holding `home`. The sha resolves there to the full
 * commit. The runtime runs `checks` itself, in order, in a clean detached worktree at that commit, and records each
 * command's exit code, duration and output tail: a pass needs checks and is refused unless every one exits 0; a fail
 * may stand on its text alone. The record names the repository's integration branch when the commit is on it. With
 * `taskId` the verdict is also stored on that task, and a refused pass is stored there as its failure.
 */
export async function verifyCommit(runtime: DurableRuntime, input: { ref?: RuntimeRef; verifier: string; home: string; cwd?: string; args: VerifyArgs; signal?: AbortSignal; timeoutMs?: number }) {
  const { args, signal } = input;
  const summary = (args.summary ?? args.text ?? "").trim();
  if (!summary) throw new Error("verify requires text or summary");
  if (summary.length > MAX_POST_LENGTH) throw new Error(`A verification summary exceeds ${MAX_POST_LENGTH} characters (got ${summary.length}); split the report across several posts and keep the summary short`);
  if (args.verdict !== "pass" && args.verdict !== "fail") throw new Error("verify requires verdict: 'pass' or 'fail'");
  const short = args.sha?.trim();
  if (!short || !SHA_RE.test(short)) throw new Error("verify requires a valid 7-40 hex commit sha");
  if (args.checks?.some((command) => !command.trim())) throw new Error("verify checks must not be blank");
  const commands = (args.checks ?? []).map((command) => command.trim());
  if (args.verdict === "pass" && !commands.length) throw new Error("A pass needs checks: the commands (test, typecheck, lint, build) the runtime runs in a clean checkout of the commit");
  if (commands.length > MAX_CHECKS) throw new Error(`verify runs at most ${MAX_CHECKS} checks (got ${commands.length})`);
  // The post lists every check after the summary; refused before anything runs when that cannot fit.
  const about = args.taskId === undefined ? "" : `\nTask: ${args.taskId}`;
  const room = about.length + (!commands.length ? summary.length : summary.length + commands.reduce((total, command) => total + ranLine(command).length + CHECK_LINE_ROOM, "\nChecks the runtime ran:".length));
  if (room > MAX_POST_LENGTH) throw new Error(`A verification summary and its checks exceed ${MAX_POST_LENGTH} characters (about ${room}); shorten the summary or the commands`);
  const state = await snapshot(runtime);
  // Names no other task or owner: a blind verifier learns only about the id it gave.
  if (args.taskId !== undefined && !state.tasks?.some((task) => task.id === args.taskId)) throw new Error(`No task ${args.taskId}`);
  const named = args.failedTaskIds ?? [];
  if (named.length) {
    if (args.verdict !== "fail" || args.taskId === undefined) throw new Error("failedTaskIds needs verdict: 'fail' and the taskId of the task whose parts failed");
    const parts = partsOf(state.tasks!, args.taskId), stray = named.find((id) => !parts.some((part) => part.id === id));
    if (stray !== undefined) throw new Error(`No part ${stray} of task ${args.taskId}`);
  }
  const repo = await verifyRepo(state, input, signal);
  const gitDir = await gitDirOf(repo, signal), sha = await resolveCommit(repo, short, signal);
  const since = new Date().toISOString();
  const checks = commands.length ? await runChecksAt(repo, sha, commands, signal, input.timeoutMs) : [];
  const failed = checks.find((check) => check.exitCode !== 0);
  const judged: TaskVerdict = {
    sha, verdict: failed ? "fail" : args.verdict, verifier: input.verifier, at: new Date().toISOString(),
    ...(failed ? { command: failed.command.slice(0, 500), exitCode: failed.exitCode, outputTail: failed.outputTail } : {}),
    // A refused pass keeps only what the check said: its summary claims success.
    ...(args.verdict === "fail" ? { summary: summary.slice(0, 500) } : {}),
  };
  // Set before the pass is judged; a failure proves nothing wherever it ran.
  let atHead = false, unproven: string | undefined, sentBack: string[] = [], restart = false;
  // The notice enters the outbox in the commit that stores the failure, so a restart neither loses nor repeats it.
  const judge = (doc: SwarmState) => {
    const task = doc.tasks?.find((item) => item.id === args.taskId);
    if (!task) throw new Error(`No task ${args.taskId}`);
    const previous = task.verdict && detached(task.verdict), failedTwice = judgeTask(task, judged);
    const before = detached(doc.tasks!);
    const round = repairRound(doc.tasks!, task.id, judged, previous, since, named);
    const sent = round?.sentBack ?? [];
    sentBack = sent.map((part) => part.id);
    const notices = [round ? round.notice : failedTwice], error = round?.error ?? judged;
    // A part whose owner is gone would wait forever: the coordinator hears it with the error its next owner needs.
    for (const part of sent) if (!doc.workers.some((worker) => worker.name.toLowerCase() === part.owner.toLowerCase() && worker.status !== "stopped"))
      notices.push(`@coordinator Task ${part.id} was sent back, but its owner ${part.owner} is stopped. Reassign it and give the new owner this failure of task ${task.id}:\n${failureText(error)}`);
    for (const text of notices) if (text) doc.taskNotices = [...detached(doc.taskNotices ?? []), { id: randomUUID(), text, author: "monitor" }];
    unproven = judged.verdict === "pass" ? unprovenBy(doc.tasks!, task.id, since, atHead) : undefined;
    if (judged.verdict === "fail") delete task.proven;
    else if (!unproven) { task.proven = true; delete task.repair; }
    const reopened = settleTasks(before, doc.tasks!, new Set());
    restart = sent.length + reopened.length > 0;
    tellReopened(doc, [...sent, ...reopened], sent.length ? { parts: sent, note: `Sent back: the merged result of task ${task.id} failed verification.\n${failureText(error)}` } : undefined);
  };
  if (args.verdict === "pass" && failed) {
    if (args.taskId !== undefined) {
      await runtime.harness.commit(async (tx) => judge(await tx.doc(Swarm)), BACKGROUND_CONTEXT);
      await deliverTaskNotices(runtime, input.ref);
      if (restart && input.ref) ensureMonitor(input.ref);
    }
    throw new Error(`A pass needs every check to exit 0: ${failed.command} exited ${failed.exitCode ?? "by a signal or the timeout"} after ${failed.durationMs} ms${args.taskId === undefined ? "" : `; recorded as a failure of task ${args.taskId}`}\n${failed.outputTail}`);
  }
  if (args.verdict === "pass" && checks.length < commands.length) throw new Error("A pass needs every check to run");
  const text = checks.length ? `${summary}\nChecks the runtime ran:${checks.map((check) => `\n${ranLine(check.command)}: ${check.exitCode === null ? "killed" : `exit ${check.exitCode}`}, ${check.durationMs} ms`).join("")}` : summary;
  const integrationOf = (doc: Readonly<SwarmState>) => doc.integrations?.find((item) => item.gitDir === gitDir);
  // Only a commit on the integration branch counts for it; any other is kept under its repository alone.
  // Read now, not from the state before the checks: an integration recorded while they ran decides too.
  let integration = integrationOf(await snapshot(runtime)), head: string | undefined, branch: string | undefined;
  let posted: Awaited<ReturnType<typeof appendMessage>> | undefined;
  while (!posted) {
    const judgedWith = integration;
    [head] = judgedWith ? await integrationHeads([judgedWith], signal) : [];
    branch = judgedWith && head && await isAncestor(repo, sha, head, signal) ? judgedWith.branch : undefined;
    atHead = !judgedWith || head === sha;
    // Those reads turn an abort into "not on the branch".
    signal?.throwIfAborted();
    posted = await appendMessage(runtime, input.verifier, text + about, undefined, {
      kind: "review",
      sha,
      verdict: args.verdict,
      sources: args.sources,
      verification: { gitDir, repo, summary, ...(branch ? { branch } : {}), ...(checks.length ? { checks } : {}) }
    }, {
      // Git was read outside this commit: an integration recorded since is judged with again, nothing written.
      check: (doc) => {
        const now = integrationOf(doc);
        if (now?.branch === judgedWith?.branch && now?.updatedAt === judgedWith?.updatedAt) return;
        integration = now && detached(now);
        throw new IntegrationMoved();
      },
      ...(args.taskId === undefined ? {} : { apply: judge }),
    }).catch((error) => { if (error instanceof IntegrationMoved) return undefined; throw error; });
  }
  if (args.taskId !== undefined) await deliverTaskNotices(runtime, input.ref);
  if (restart && input.ref) ensureMonitor(input.ref);
  const status = integration ? verificationStatus(integration, head, (await snapshot(runtime)).verifications) : undefined;
  const ran = checks.map((check) => `${check.command} (exit ${check.exitCode ?? "killed"}, ${check.durationMs} ms)`).join("; ");
  return {
    ...posted,
    status,
    output: `Recorded verification ${posted.verification?.id ?? ""} (${args.verdict}${ran ? `; ran ${ran}` : ""}) of ${
      repoName(repo)}${branch ? ` ${branch}` : ""} at ${sha}${args.taskId === undefined ? "" : ` for task ${args.taskId}`} as #${posted.message.seq}.${unproven ? ` It does not prove task ${args.taskId} as the whole of its parts: ${unproven}.` : ""}${sentBack.length ? ` Sent back for repair: ${sentBack.join(", ")}.` : named.length ? " No part was sent back." : ""}${status ? ` ${verificationBadge(status)}` : ""}`
  };
}
/**
 * Puts what the owners of tasks a write reopened are told into the outbox, in the commit that reopened them. The owner
 * of one of `failed.parts` gets `failed.note` in the same post, so it is woken once.
 */
function tellReopened(doc: SwarmState, reopened: readonly SwarmTask[], failed?: { parts: readonly SwarmTask[]; note: string }) {
  if (!reopened.length) return;
  const owed = new Set(failed?.parts.map((part) => part.owner));
  const posts = taskPosts(reopened, MAX_POST_LENGTH - (failed ? failed.note.length + 1 : 0))
    .map(({ owner, text }) => ({ id: randomUUID(), text: owed.delete(owner) ? `${text}\n${failed!.note}` : text, author: "monitor" as const }));
  doc.taskNotices = [...detached(doc.taskNotices ?? []), ...posts];
}
/** The repository a verify is about, as `verifyCommit` says. */
async function verifyRepo(state: Readonly<SwarmState>, input: { home: string; cwd?: string; args: VerifyArgs }, signal?: AbortSignal): Promise<string> {
  if (input.args.repo !== undefined) return (await resolveRepoDir(input.home, input.args.repo, "verify", signal)).repoTop;
  const own = input.cwd ? await repoTopOf(input.cwd, signal) : undefined;
  if (own) return own;
  if (state.integrations?.length === 1) return state.integrations[0]!.repo;
  const home = await repoTopOf(input.home, signal);
  if (home) return home;
  throw new Error(`verify needs repo${state.integrations?.length ? `: several repositories are integrated (${state.integrations.map((item) => item.repo).join(", ")})` : ": the coordinator's cwd is not a git repository"}`);
}
/** Prompt section: the codemode hint, rendered only while the worker's request offers that tool. */
export const codemodeSection = codemodeSectionFor("swarm_codemode");
export function createSwarmExtension(ref: RuntimeRef) {
  const board = defineTool({ name: "swarm", description: "Post, read, or wait for messages on the durable peer board. Address recipients (@name, @group for <base>-1..k," +
    " or @all) at the start of the post; @names later in the text are references, not recipients. A post with no" +
    " leading recipient wakes nobody (non-blind members still see it on read). Addressed workers wake with a durable" +
    " follow-up.", parameters: stateSchema, structuredOutputSchema: Type.Object({ result: Type.String() }), async execute(args, api, context) {
    const result = await durableTool(ref, api, args, context);
    if ("kind" in result) return result;
    return { output: [{ type: "text", text: result.output }], structuredOutput: { result: result.output } };
  }, async cancel(_args, api, context) { await dropWaiter(ref, api, context); } });
  return defineExtension({ name: "swarm", tools: [board], sections: [codemodeSection] });
}
/** Sends the content to the worker and returns its settle-ready record. Only the transaction's copy changes: the caller's record is a shared snapshot. */
export async function submitToWorker(conversation: Conversation, worker: WorkerRecord, content: string): Promise<WorkerRecord> {
  let submitted = 0;
  await conversation.commit(async (tx) => {
    const submissionId = await conversation.admit(tx, { type: "input", content, whenBusy: "steer" });
    const current = (await tx.doc(Swarm)).workers.find((item) => item.id === worker.id);
    if (!current || current.status === "stopped") throw new Error(`Worker ${worker.name} is no longer active`);
    setWorkerSubmission(current, submissionId);
    submitted = submissionId;
  }, BACKGROUND_CONTEXT);
  return { ...worker, submissionId: submitted, status: "working" };
}
/**
 * Gives a worker its brief as a board post, so every peer sees who owns what, and sends it that post as its first input.
 * Each step runs once however often this is called, also after a restart between them: the input is found by its request
 * id, and the post is made only while there is no input; a worker that has stopped gets neither, and a board message that got in first does not
 * replace the brief.
 */
export async function admitBrief(runtime: DurableRuntime, worker: WorkerRecord) {
  const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
  if (!conversation || (await snapshot(runtime)).workers.find((item) => item.id === worker.id)?.status === "stopped") return;
  // A brief already sent is not posted again, whatever the board holds: its post may have left the board with the oldest ones.
  const requestId = `swarm-${worker.id}`;
  const alreadySent = await conversation.commit((tx) => tx.submissionByRequest(conversation.id, requestId).then(Boolean), BACKGROUND_CONTEXT);
  const posted = alreadySent ? undefined : (await appendMessage(runtime, "coordinator", `@${worker.name} ${worker.brief}`, `brief:${worker.id}`, { kind: "brief" })).message;
  await conversation.commit(async (tx) => {
    const sent = await tx.submissionByRequest(conversation.id, requestId);
    const current = (await tx.doc(Swarm)).workers.find((item) => item.id === worker.id);
    if (!current || current.status === "stopped") return;
    if (!sent && posted) setWorkerSubmission(current, await conversation.admit(tx, { type: "input", content: boardLine(posted), requestId }));
    worker.submissionId = current.submissionId;
  }, BACKGROUND_CONTEXT);
}
/**
 * After worker run `submissionId` failed on its model with a transient error: in one commit, the worker's conversation
 * moves to the next model of the levels that list its model (`fallbackModel`), skipping those tried since its last
 * answer, and a continue reruns the turn there as the worker's current submission; the failed answer is not in the model
 * context, and the board and conversation stay. A blind worker goes on to the other levels when its own have none left.
 * Returns the continue's submission and both models, the failed model, those tried and why no other is left, or undefined when the worker moved on, its conversation is busy again, or its model is in no level.
 */
async function switchWorkerModel(
  runtime: DurableRuntime,
  registry: NonNullable<RuntimeRef["modelRegistry"]>,
  worker: WorkerRecord,
  submissionId: number,
  failure: JsonValue | undefined
): Promise<{ submissionId: number; from: string; to: string } | { from: string; attempted: string[]; left: string } | undefined> {
  syncRuntimeModels(runtime, registry);
  const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
  if (!conversation) return undefined;
  return await conversation.commit(async (tx) => {
    const doc = await tx.doc(Swarm), current = doc.workers.find((item) => item.id === worker.id);
    if (!current || current.submissionId !== submissionId || current.status !== "working") return undefined;
    const levels = readLevels(), slash = current.model.indexOf("/");
    if (slash <= 0 || !TASK_LEVELS.some((level) => levels[level]?.some((entry) => entry.model === current.model))) return undefined;
    const attempted = [...new Set([...(current.attemptedModels ?? []), current.model])];
    // A blind worker never moves to a provider or model family an active builder uses; when that leaves none of its levels, any level's model will do.
    const builderSpecs = current.blind ? doc.workers.filter((item) => item.status !== "stopped" && !item.blind).map((item) => item.model) : [];
    const builderProviders = new Set(builderSpecs.map(providerOfSpec)), builderFamilies = new Set(builderSpecs.map(modelFamily));
    const skip = (entry: { model: string }) => builderProviders.has(providerOfSpec(entry.model)) ? "a builder's provider" : builderFamilies.has(modelFamily(entry.model)) ? "a builder's model family" : undefined;
    const skipped = new Map<string, string>();
    const next = fallbackModel(levels, registry, { provider: current.model.slice(0, slash), modelId: current.model.slice(slash + 1) }, attempted, failure, { anyLevel: current.blind, skip, onSkip: (model, reason) => skipped.set(model, reason) });
    let admitted: number | undefined;
    // A continue must be the commit's first table write; a run already going on queued posts settles the worker on its own.
    if (next) try { admitted = await conversation.admit(tx, { type: "continue" }); } catch (error) { if (error instanceof ConversationBusy) return undefined; throw error; }
    current.attemptedModels = attempted;
    const from = current.model;
    if (!next || admitted === undefined) return { from, attempted, left: noModelLeft(attempted, skipped, current.blind) };
    await configure(tx, conversation.id, { model: { provider: next.provider, modelId: next.modelId }, ...(next.thinking ? { thinkingLevel: next.thinking } : {}) });
    current.model = next.spec;
    if (next.thinking) current.thinking = next.thinking;
    setWorkerSubmission(current, admitted);
    return { submissionId: admitted, from, to: next.spec };
  }, BACKGROUND_CONTEXT);
}
/** `requestId` of the notice a worker's failed run leaves on the board. */
const FAILURE = "failure:";
class WorkerMovedOn extends Error {}
/**
 * Records that worker run `submissionId` failed with no model left to go on with, and tells the coordinator: one commit
 * marks the worker and posts the reason as `monitor`, so a failure is reported exactly once, through the same cursors as any
 * post (an open wait returns it, else a follow-up carries it, also after a restart). Nothing for a worker that was
 * stopped or given newer work.
 */
async function failWorker(runtime: DurableRuntime, worker: WorkerRecord, submissionId: number, reason: string) {
  const ref = [...refs.values()].find((item) => item.value === runtime);
  try {
    const { message } = await appendMessage(runtime, "monitor", () => {
      const state = isPaused({ status: "failed", lastError: reason }) ? "paused" : "failed";
      return `@coordinator [${state}] ${worker.name} ${state === "paused" ? "is paused" : "failed"} and stays so until you act: ${reason}. Switch its model (swarm model), post to it to try again, or stop it.`;
    }, `${FAILURE}${submissionId}`, { kind: "blocker", about: worker.name }, {
      check: (state) => { const current = state.workers.find((item) => item.id === worker.id); if (current?.submissionId !== submissionId || current.status !== "working") throw new WorkerMovedOn(); },
      apply: (state) => settleWorkerSubmission(state.workers.find((item) => item.id === worker.id)!, submissionId, "failed", reason),
    });
    if (ref) toCoordinator(ref, message);
  } catch (error) { if (!(error instanceof WorkerMovedOn)) throw error; }
  await ref?.flushUsage?.().catch(() => {});
  // A failed worker may be the last one the monitor was waiting on.
  if (ref) ensureMonitor(ref);
}
export async function settleWorker(runtime: DurableRuntime, worker: WorkerRecord) {
  const submissionId = worker.submissionId as SubmissionId;
  // One watcher per submission in this process, however many posts, recoveries or reloads start one.
  if (runtime.settling.has(submissionId)) return;
  runtime.settling.add(submissionId);
  try {
    const submission = await runtime.harness.submission(submissionId, BACKGROUND_CONTEXT);
    if (!submission) throw new Error(`Worker ${worker.name} submission is missing`);
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    const ref = [...refs.values()].find((item) => item.value === runtime);
    const switched = settled.status === "unanswered" && isTransientModelError(settled.reason, settled.detail) && ref?.modelRegistry ? await switchWorkerModel(runtime, ref.modelRegistry, worker, submissionId, settled.detail) : undefined;
    if (switched)
      reportModelFallback({
        sessionId: runtime.sessionId,
        worker: `swarm worker ${worker.name}`,
        from: switched.from,
        reason: describeFailure(settled.reason!, settled.detail),
        ...("to" in switched ? { to: switched.to } : { tried: switched.attempted })
      });
    if (switched && "submissionId" in switched) { void settleWorker(runtime, { ...worker, submissionId: switched.submissionId }); return; }
    // A run that ended without an answer keeps why on the worker (quota, auth or other), for status, the board view and the stall note.
    if (settled.status !== "done") return await failWorker(runtime, worker, submissionId, `${describeFailure(settled.reason, settled.detail)}${switched && "left" in switched ? `; ${switched.left}` : ""}`);
    await runtime.harness.commit(async (tx) => {
      const current = (await tx.doc(Swarm)).workers.find((item) => item.id === worker.id);
      if (!current) return;
      if (current.submissionId === submissionId) delete current.attemptedModels;
      settleWorkerSubmission(current, submissionId);
    }, BACKGROUND_CONTEXT);
    await ref?.flushUsage?.().catch(() => {});
  } catch (error) {
    await failWorker(runtime, worker, submissionId, describeFailure(error instanceof Error ? error.message : String(error))).catch(() => {});
  } finally {
    runtime.settling.delete(submissionId);
  }
}

