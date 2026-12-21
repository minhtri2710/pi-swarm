import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { AssistantEntry, type ConversationId, type ConversationWatch, type EntryRecord, LiveDoc, UsageDoc } from "@earendil-works/pi-durable";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import { guards, type ParkedCall } from "@minhtri2710/pi-durable-shared/guards-host";
import { stopStatus } from "@minhtri2710/pi-durable-shared/status";
import { entryText } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { overviewOf, boardBatch, boardView, displayStatus, evaluateStall, stallRules, unreadByCoordinator, waitEdges, waitersOn, isStoppable, selectMessages, statusBar, widgetLines, sumUsage, usageText, type WidgetKind, type WorkerUsage } from "./swarm-utils.ts";
import { liveActivity, openSwarmPane, type PaneSource, type PaneView } from "./pane.ts";
import { openTriagePane, type TriageMember, type TriageSource, type TriageView } from "./triage-pane.ts";
import { type RuntimeRef, Swarm, type SwarmState, type Waiter, Waiters, type WorkerRecord, snapshot } from "./swarm-state.ts";
import { applyWaiters, boardPost, ensureMonitor, markSeen, noteRead, noteStall, parkedReasonsMap, refFor, settleWorker, stallInput, submitToWorker, withParkedReason } from "./board.ts";
import { verificationSummaries } from "./swarm-git.ts";
import { stopWorker } from "./workers.ts";

/** What the user sees of the swarm: worker usage, status bar and widget, the board pane and triage pane. */
/** Entries read back from a worker's newest for its last answer: past them its context shows as unknown until it answers again. */
const CONTEXT_SCAN = 50;
/**
 * A worker's spend from its conversation's usage ledger (models and tools; input counts cache reads and writes), and its
 * context: the tokens of its newest answer since its last compaction or reset, against its model's context window.
 */
async function workerUsage(runtime: DurableRuntime, registry: RuntimeRef["modelRegistry"], worker: Pick<WorkerRecord, "conversationId" | "model">): Promise<WorkerUsage> {
  const id = worker.conversationId as ConversationId;
  const [ledger, conversation] = await Promise.all([runtime.harness.snapshot(UsageDoc, id, BACKGROUND_CONTEXT), runtime.harness.conversation(id, BACKGROUND_CONTEXT)]);
  const sum = { input: 0, output: 0, cost: 0 };
  for (const usage of [...Object.values(ledger?.models ?? {}), ...Object.values(ledger?.tools ?? {})]) { sum.input += usage.input + usage.cacheRead + usage.cacheWrite; sum.output += usage.output; sum.cost += usage.cost.total; }
  let context: number | undefined;
  for (const entry of conversation ? (await conversation.entries({ order: "descending" }, CONTEXT_SCAN, undefined, BACKGROUND_CONTEXT)).items : []) {
    // A compaction or reset starts a new context, whose size the next answer tells.
    if (entry.head !== undefined) break;
    const answer = AssistantEntry.is(entry) ? entry.model?.[0] : undefined, tokens = answer?.role === "assistant" ? calculateContextTokens(answer.usage) : 0;
    if (tokens > 0) { context = tokens; break; }
  }
  const slash = worker.model.indexOf("/"), window = slash > 0 ? registry?.find(worker.model.slice(0, slash), worker.model.slice(slash + 1))?.contextWindow : undefined;
  return { ...sum, ...(context === undefined ? {} : { context }), ...(window ? { contextWindow: window } : {}) };
}
/** Every worker's usage, by id; caches stopped workers so polling timers never re-scan their transcripts. */
export async function usageOf(runtime: DurableRuntime, registry: RuntimeRef["modelRegistry"], workers: readonly WorkerRecord[], cache?: Map<string, WorkerUsage>) {
  return Object.fromEntries(await Promise.all(workers.map(async (worker) => {
    if (worker.status === "stopped" && cache?.has(worker.id)) return [worker.id, cache.get(worker.id)!] as const;
    const usage = await workerUsage(runtime, registry, worker);
    if (worker.status === "stopped" && cache) cache.set(worker.id, usage);
    return [worker.id, usage] as const;
  })));
}
/** Status lines: each worker by `line` with its usage, then the swarm's total. */
export const usageLines = (workers: readonly WorkerRecord[], usage: Readonly<Record<string, WorkerUsage>>, line: (worker: WorkerRecord) => string) =>
  [...workers.map((worker) => `${line(worker)} · ${usageText(usage[worker.id]!)}`), `Total · ${usageText(sumUsage(workers.map((worker) => usage[worker.id])))}`];
/**
 * Loads the widget's usage again, one load at a time, and redraws it. A worker's answers change its ledger, not the
 * board, so the widget's timer also calls it while a worker works.
 */
function refreshUsage(ref: RuntimeRef) {
  const runtime = ref.value, workers = ref.state?.workers;
  if (!runtime || !workers) return;
  // A change during a load loads again after it, so the widget never stays on an older load.
  if (ref.usageLoad) { ref.usageLoad = "again"; return; }
  ref.usageLoad = "loading";
  void usageOf(runtime, ref.modelRegistry, workers, ref.stoppedUsage ??= new Map()).then((usage) => { if (ref.value === runtime) { ref.usage = usage; ref.widget?.sync(); } }, () => {}).finally(() => {
    const again = ref.usageLoad === "again";
    ref.usageLoad = undefined;
    if (again) refreshUsage(ref);
  });
}
/**
 * Reads each integration's live head again, one read at a time, for the widget, which renders from `ref.verification`
 * and never runs git itself: called on each board commit and with the widget's usage tick, not per frame.
 */
function refreshVerification(ref: RuntimeRef) {
  const state = ref.state;
  if (!state || ref.verificationLoad) { if (ref.verificationLoad) ref.verificationLoad = "again"; return; }
  ref.verificationLoad = "loading";
  void verificationSummaries(state).then((summaries) => { ref.verification = summaries; ref.widget?.sync(); }, () => {}).finally(() => {
    const again = ref.verificationLoad === "again";
    ref.verificationLoad = undefined;
    if (again) refreshVerification(ref);
  });
}
/** A worker's parked calls, oldest first: a worker running parallel tool calls can park several at once. */
export const parkedOf = (worker: Pick<WorkerRecord, "conversationId" | "status">): ParkedCall[] => worker.status === "working" ? [...guards()?.pending("swarm") ?? []].filter((item) => item.conversationId === worker.conversationId).sort((a, b) => a.taskId - b.taskId) : [];
/** A worker's status, with the command it waits on when pi-guards parked one, parked wait reason when parked on the board, and why its last run failed; a quota failure reads as paused. */
export function workerStatus(worker: WorkerRecord, parkedReason?: string) {
  const calls = parkedOf(worker);
  const status = calls.length ? `awaiting approval: ${calls.map((call) => `swarm:${call.taskId} (${call.reason}): ${call.command.replace(/\s+/g, " ").slice(0, 100)}`).join("; ")}` : displayStatus(parkedReason ? { ...worker, parkedReason } : worker);
  const parkedNote = !calls.length && worker.status === "working" && parkedReason ? ` (parked: ${parkedReason})` : "";
  return `${status}${parkedNote}${worker.lastError ? ` (${worker.lastError})` : ""}`;
}
const STATUS = { status: "pi-swarm", widget: "pi-swarm-workers" };
type Ui = ExtensionContext["ui"];
// trackStatus clears `STATUS.widget` on every render that returns no lines, so the swarm's own widget has its own key.
const WIDGET_KEY = "pi-swarm-board";
const USAGE_REFRESH_SECONDS = 5;
/** Whether the widget shows: a live worker, and a post since the user dismissed it. */
const widgetVisible = (ref: RuntimeRef) => !!ref.state && ref.state.workers.some((worker) => worker.status !== "stopped") && ref.state.sequence > (ref.dismissedSeq ?? -1);
/** Installs, redraws or removes the swarm widget to match `ref.state` and `ref.dismissedSeq`. */
export function syncWidget(ref: RuntimeRef, ui: Ui) {
  if (!widgetVisible(ref)) { if (ref.widget) ui.setWidget(WIDGET_KEY, undefined); return; }
  if (ref.widget) { ref.widget.sync(); return; }
  ui.setWidget(WIDGET_KEY, (tui, theme) => {
    const paints: Record<WidgetKind, (text: string) => string> = {
      header: (text) => theme.bold(theme.fg("accent", text)), working: (text) => theme.fg("accent", text), approval: (text) => theme.fg("warning", text),
      waiting: (text) => theme.fg("muted", text), usage: (text) => theme.fg("dim", text), paused: (text) => theme.fg("warning", text), failed: (text) => theme.fg("error", text), detail: (text) => theme.fg("dim", text), more: (text) => theme.fg("dim", text),
    };
    let timer: ReturnType<typeof setInterval> | undefined, seconds = 0;
    // The turn time ticks only while a worker works, and its usage loads again every few seconds, as answers do not change the board.
    const tick = () => {
      const working = ref.state?.workers.some((worker) => worker.status === "working" && !ref.parkedWaiters?.has(worker.conversationId)) === true;
      if (working && !timer) { timer = setInterval(() => { if (++seconds % USAGE_REFRESH_SECONDS === 0) { refreshUsage(ref); refreshVerification(ref); } tui.requestRender(); }, 1000); timer.unref?.(); }
      else if (!working && timer) { clearInterval(timer); timer = undefined; }
    };
    const handle = { sync() { tick(); tui.requestRender(); } };
    ref.widget = handle;
    tick();
    return {
      render(width: number) {
        const state = ref.state;
        if (!state) return [];
        const parked = new Set(state.workers.filter((worker) => parkedOf(worker).length).map((worker) => worker.id));
        const workers = withParkedReason(state.workers, ref.parkedWaiters);
        return widgetLines({ ...state, workers, usage: ref.usage, stall: ref.openStall?.subject, verification: ref.verification ?? [] }, parked, Date.now(), (kind, text) => paints[kind](replaceControlCharacters(text))).map((line) => truncateToWidth(line, width, "…"));
      },
      invalidate() {},
      dispose() { if (timer) clearInterval(timer); timer = undefined; if (ref.widget === handle) ref.widget = undefined; },
    };
  }, { placement: "belowEditor" });
}
/** Stops the status watch and removes the status bar entry and the widget. */
export function stopSwarmStatus(ref: RuntimeRef, ui: Ui | undefined) {
  stopStatus(ref, STATUS, ui);
  ui?.setWidget(WIDGET_KEY, undefined);
  ref.state = undefined;
  ref.parkedWaiters = undefined;
  ref.usage = undefined;
  ref.stoppedUsage = undefined;
  ref.verification = undefined;
  ref.openStall = undefined;
}
/** The status bar text, redrawn on every swarm or parked-call change; the checklist below the editor is the swarm's own widget. */
export function statusView(ref: RuntimeRef, ui: Ui) {
  return {
  ...STATUS,
  doc: Swarm,
  // The open stall changes on the monitor's checks, not on a commit: they redraw through `ref.redrawStatus`.
  onChange: (redraw: () => void) => {
    ref.redrawStatus = redraw;
    const unsubscribe = guards()?.subscribe("swarm", redraw) ?? (() => {});
    const runtime = ref.value;
    let stopped = false, waitersWatch: { stop(): Promise<unknown> } | undefined;
    if (runtime) {
      void runtime.harness.watchDoc(Waiters, BACKGROUND_CONTEXT).then((opened) => {
        if (stopped) return void opened?.stop();
        waitersWatch = opened;
        if (opened) {
          ref.parkedWaiters = parkedReasonsMap(opened.value.waiters);
          redraw();
          opened.start(async (call) => { if (!stopped && call.kind === "value") applyWaiters(ref, call.value.waiters); });
        }
      }).catch(() => {});
    }
    return () => { stopped = true; void waitersWatch?.stop(); if (ref.redrawStatus === redraw) ref.redrawStatus = undefined; unsubscribe(); };
  },
  render(state: Readonly<SwarmState>) {
    ref.state = state;
    syncWidget(ref, ui);
    if (widgetVisible(ref)) { refreshUsage(ref); refreshVerification(ref); }
    const approvals = state.workers.reduce((count, worker) => count + parkedOf(worker).length, 0);
    return {
      status: statusBar(withParkedReason(state.workers, ref.parkedWaiters), approvals, ref.openStall?.subject),
      lines: [],
    };
  },
  };
}
/** The board pane, as `/swarm board` and alt+s open it. */
export const openBoardPane = (ctx: ExtensionContext, runtime: DurableRuntime) => openSwarmPane(ctx, paneSource(runtime, ctx));
/** A page of conversation entries, oldest first, without those that carry no text. */
export const transcriptEntries = (items: readonly EntryRecord[]) => [...items].reverse().map((entry) => ({ id: entry.id as number, kind: entry.kind, text: entryText(entry) })).filter((entry) => entry.text);
export const transcriptLine = (entry: { id: number; kind: string; text: string }) => `#${entry.id} [${entry.kind}] ${entry.text}`;
/** The newest entries the pane's transcript starts with. */
const TRANSCRIPT_ENTRIES = 40;
/** The worker of id `key` that has not been stopped; throws for any other. */
async function activeWorker(runtime: DurableRuntime, key: string) {
  const worker = (await snapshot(runtime)).workers.find((item) => item.id === key && item.status !== "stopped");
  if (!worker) throw new Error("The worker is no longer active");
  return worker;
}
export function paneSource(runtime: DurableRuntime, ctx: ExtensionContext): PaneSource {
  const host = guards(), ref = refFor(ctx);
  return {
    async load(): Promise<PaneView> {
      const state = await snapshot(runtime);
      // Read from git once per load: a load runs on each board commit and, while a worker works, every five seconds.
      const verification = await verificationSummaries(state);
      const parkedDoc = await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT);
      const parkedMap = parkedReasonsMap(parkedDoc?.waiters);
      const usage = await usageOf(runtime, ctx.modelRegistry, state.workers, ref.stoppedUsage ??= new Map());
      // What each working worker does now: its conversation's live tool round or generation, read only for those that work.
      const activity = new Map(await Promise.all(state.workers.filter((worker) => worker.status === "working" && !parkedMap.has(worker.conversationId)).map(async (worker) => [worker.id, liveActivity(await runtime.harness.snapshot(LiveDoc, worker.conversationId as ConversationId, BACKGROUND_CONTEXT).catch(() => undefined))] as const)));
      return {
        title: state.title,
        overview: overviewOf(state.overview, state.tasks),
        verification,
        coordinatorModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        coordinatorStatus: ref.busy ? "working" : "waiting",
        coordinatorLastReadSeq: state.coordinatorLastReadSeq,
        monitor: { ...(ref.lastCheck ? { lastCheck: ref.lastCheck } : {}), asleep: !ref.monitor },
        workers: state.workers.map((worker) => {
          const parkedReason = worker.status === "working" ? parkedMap.get(worker.conversationId) : undefined;
          return {
            id: worker.id,
            name: worker.name,
            status: displayStatus(parkedReason ? { ...worker, parkedReason } : worker),
            active: isStoppable(worker.status),
            model: `${worker.model}/${worker.thinking}`,
            branch: worker.branch,
            lastError: worker.lastError,
            ...(worker.startedAt ? { startedAt: worker.startedAt } : {}),
            ...(activity.get(worker.id) ? { activity: activity.get(worker.id) } : {}),
            joined: worker.joined,
            lastPostSeq: worker.lastPostSeq,
            lastReadSeq: worker.lastReadSeq ?? worker.joined ?? 0,
            parked: parkedOf(worker),
            usage: usage[worker.id],
            ...(worker.blind ? { blind: true } : {}),
            ...(parkedReason ? { parkedReason } : {}),
          };
        }),
        messages: state.messages.slice(-200).map((message) => ({
          seq: message.seq,
          workerId: message.workerId,
          text: message.text,
          mentions: message.mentions,
          timestamp: message.timestamp,
          ...(message.kind ? { kind: message.kind } : {}),
          ...(message.ungrounded ? { ungrounded: true } : {}),
          ...(message.sha ? { sha: message.sha } : {}),
          ...(message.verdict ? { verdict: message.verdict } : {}),
        })),
      };
    },
    subscribe: (listener: () => void) => {
      let stopped = false, watch: Awaited<ReturnType<typeof runtime.harness.watchDoc<SwarmState>>>, waitersWatch: Awaited<ReturnType<typeof runtime.harness.watchDoc<{ waiters: Waiter[] } & Record<string, JsonValue>>>>;
      void runtime.harness.watchDoc(Swarm, BACKGROUND_CONTEXT).then((opened) => {
        watch = opened;
        if (stopped) return void opened?.stop();
        opened?.start(async (call) => { if (call.kind === "value") listener(); });
      }).catch(() => {});
      void runtime.harness.watchDoc(Waiters, BACKGROUND_CONTEXT).then((opened) => {
        waitersWatch = opened;
        if (stopped) return void opened?.stop();
        opened?.start(async (call) => { if (call.kind === "value") listener(); });
      }).catch(() => {});
      const unsubscribe = host?.subscribe("swarm", listener) ?? (() => {});
      const release = host?.watch("swarm") ?? (() => {});
      // Answers change the workers' usage ledgers, not the board: their spend and context load again on a timer while someone works.
      const usageTimer = setInterval(() => { if (!ref.state || ref.state.workers.some((worker) => worker.status === "working")) listener(); }, USAGE_REFRESH_SECONDS * 1000);
      usageTimer.unref?.();
      return () => { stopped = true; clearInterval(usageTimer); unsubscribe(); release(); void watch?.stop(); void waitersWatch?.stop(); };
    },
    watchTranscript(workerId, show) {
      let stopped = false, watch: ConversationWatch | undefined;
      // The newest entries, then each commit's appends, the oldest dropped to keep as many.
      const render = (entries: readonly EntryRecord[]) => { const lines = transcriptEntries([...entries].reverse()).map(transcriptLine); show({ lines: lines.length ? lines : ["No transcript entries."] }); };
      void (async () => {
        const worker = (await snapshot(runtime)).workers.find((item) => item.id === workerId);
        if (!worker) return show({ lines: ["The worker is gone."] });
        const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
        if (!conversation) return show({ lines: ["The worker's conversation is missing."] });
        const opened = await conversation.watch(BACKGROUND_CONTEXT, { min: TRANSCRIPT_ENTRIES, max: TRANSCRIPT_ENTRIES });
        if (stopped) return void opened.stop();
        watch = opened;
        render(opened.value.entries);
        opened.start(async (call) => { if (stopped) return; if (call.kind === "value") render(call.value.entries); else show({ error: call.error }); });
      })().catch((error) => { if (!stopped) show({ error }); });
      return () => { stopped = true; void watch?.stop(); };
    },
    ...(host ? { decide: (taskId: number, allow: boolean) => host.decide("swarm", taskId, allow) } : {}),
    async stop(workerId: string) {
      const worker = (await snapshot(runtime)).workers.find((item) => item.id === workerId);
      if (worker && isStoppable(worker.status)) await stopWorker(runtime, worker);
    },
    async post(text: string) {
      ensureMonitor(ref);
      return `#${(await boardPost(ref, runtime, "user", text)).seq}`;
    },
    // A reminder from the user naming the member alone, so it reaches only that member.
    async nudge(key: string) {
      const name = key === "coordinator" ? "coordinator" : (await activeWorker(runtime, key)).name;
      ensureMonitor(ref);
      const message = await boardPost(ref, runtime, "user", name === "coordinator" ? "@coordinator [nudge] read the board and steer the stalled members." : `@${name} [nudge] post your status or blocker for the coordinator, then carry on.`);
      return `#${message.seq}`;
    },
    async compact(key: string) {
      if (key === "coordinator") {
        return await new Promise<string>((resolve, reject) => {
          ctx.compact({
            onComplete: () => resolve("done"),
            onError: (error) => reject(error),
          });
        });
      }
      const worker = await activeWorker(runtime, key), conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
      if (!conversation) throw new Error(`Worker ${worker.name} conversation is missing`);
      await conversation.compact(undefined, BACKGROUND_CONTEXT);
      return "started";
    },
  };
}
/** The stall triage, as `/swarm triage` and alt+t open it. */
export const openTriage = (ctx: ExtensionContext, runtime: DurableRuntime) => openTriagePane(ctx, triageSource(runtime, ctx));
/**
 * What the triage reads and does, over one runtime: each live member with the stall rules that hold for it, who waits on
 * it, its context, read cursor and last post; its actions reuse the board's own paths.
 */
export function triageSource(runtime: DurableRuntime, ctx: ExtensionContext): TriageSource {
  const ref = refFor(ctx), board = paneSource(runtime, ctx);
  return {
    subscribe: board.subscribe,
    watchTranscript: board.watchTranscript,
    stop: board.stop,
    nudge: board.nudge,
    compact: board.compact,
    async load(): Promise<TriageView> {
      const { state, parkedMap, input } = await stallInput(ref, runtime);
      // A look refreshes the open stall but is no monitor check: posting, repeats and escalation stay the monitor's.
      noteStall(ref, evaluateStall(input));
      const live = input.workers.filter((worker) => worker.status !== "stopped"), usage = await usageOf(runtime, ctx.modelRegistry, live, ref.stoppedUsage ??= new Map());
      const rules = stallRules(input), edges = waitEdges([{ name: "coordinator" }, ...live], state.messages);
      const lastPost = (name: string, joined = 0) => state.messages.findLast((message) => message.seq > joined && message.workerId.toLowerCase() === name.toLowerCase());
      const window = ctx.getContextUsage?.();
      const coordinator: TriageMember = { key: "coordinator", name: "coordinator", status: ref.busy ? "working" : "waiting", active: false, rules: rules.get("coordinator") ?? [], waiters: waitersOn("coordinator", edges), contextPercent: window?.percent ?? undefined, lastReadSeq: state.coordinatorLastReadSeq, unread: unreadByCoordinator(input).length, lastPost: lastPost("coordinator") };
      return {
        stall: ref.openStall,
        members: [coordinator, ...live.map((worker): TriageMember => {
          const parkedReason = worker.status === "working" ? parkedMap.get(worker.conversationId) : undefined;
          return { key: worker.id, name: worker.name, status: displayStatus(parkedReason ? { ...worker, parkedReason } : worker), active: true, rules: rules.get(worker.name.toLowerCase()) ?? [], waiters: waitersOn(worker.name, edges), usage: usage[worker.id], lastReadSeq: worker.lastReadSeq ?? worker.joined ?? 0, unread: selectMessages(state.messages, worker.lastReadSeq ?? worker.joined ?? 0, worker.name, boardView(worker, true)).length, lastPost: lastPost(worker.name, worker.joined), ...(parkedReason ? { parkedReason } : {}) };
        })],
      };
    },
    // Unread posts go as one input: to the coordinator as a follow-up, to a worker as a steer, moving its read cursor past them.
    async deliver(key) {
      if (key === "coordinator") {
        let result = "nothing unread", failure: unknown;
        const run = async () => {
          try {
            const current = await snapshot(runtime);
            const rows = unreadByCoordinator({ ...current, coordinatorSeen: [...current.coordinatorSeen, ...ref.seen ?? []] });
            if (!rows.length) { result = "nothing unread"; return; }
            // A follow-up queued during a run cannot be taken back; the run's end hands the posts over itself.
            if (ref.busy) throw new Error("the coordinator is working; its posts reach it when it settles");
            if (!ref.notifyCoordinator) throw new Error("The coordinator cannot be reached");
            ref.notifyCoordinator(rows); markSeen(ref, rows);
            await noteRead(runtime, rows);
            result = `${rows.length} posts`;
          } catch (error) { failure = error; }
        };
        const chained = (ref.flushing ?? Promise.resolve()).then(run);
        ref.flushing = chained.catch(() => {});
        await chained;
        if (failure !== undefined) throw failure;
        return result;
      }
      const state = await snapshot(runtime);
      const worker = await activeWorker(runtime, key), rows = selectMessages(state.messages, worker.lastReadSeq ?? worker.joined ?? 0, worker.name, boardView(worker, true));
      if (!rows.length) return "nothing unread";
      const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
      if (!conversation) throw new Error(`Worker ${worker.name} conversation is missing`);
      void settleWorker(runtime, await submitToWorker(conversation, worker, boardBatch(rows)));
      const newest = rows.at(-1)!.seq;
      await runtime.harness.commit(async (tx) => { const current = (await tx.doc(Swarm)).workers.find((item) => item.id === worker.id); if (current) current.lastReadSeq = Math.max(current.lastReadSeq ?? 0, newest); }, BACKGROUND_CONTEXT);
      return `${rows.length} posts`;
    },
  };
}
