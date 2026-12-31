import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { DIAGRAM_FALLBACK, drawGraph } from "./graph.ts";
import { formatElapsed } from "@minhtri2710/pi-durable-shared/status";
import { HEADER_BEE_HEIGHT, MEMBER_BEE_HEIGHT, type MemberBeeState } from "./sprites.ts";
import { beeRenderer, type BeeFrame, type BeeSlot } from "./bee-images.ts";
import { safeLine, contextLevel, contextPercent, formatClock, formatCost, formatRelativeAge, formatTokens, reaches, sumUsage, usageText, type SwarmOverview, type WorkerUsage } from "./swarm-utils.ts";


type PaneCall = { taskId: number; command: string; reason: string };
/** `status` is what the worker is doing as the coordinator reads it ("working", "waiting", "paused", "failed", "stopped"); `active`: it can still be stopped; `lastReadSeq`: its board read cursor; `usage`: its spend and context. */
type PaneWorker = {
  id: string;
  name: string;
  status: string;
  active: boolean;
  model: string;
  branch?: string;
  lastError?: string;
  parked: readonly PaneCall[];
  parkedReason?: string;
  joined?: number;
  lastPostSeq?: number;
  lastReadSeq?: number;
  usage?: WorkerUsage;
  blind?: boolean;
  startedAt?: string;
  activity?: string
};
export type PaneMessage = { seq: number; workerId: string; text: string; mentions: readonly string[]; timestamp?: string; kind?: string; ungrounded?: boolean; sha?: string; verdict?: "pass" | "fail" };
type PaneVerification = { repo?: string; branch?: string; state: "verified" | "failed" | "stale" | "unverified" | "unknown"; headSha?: string; verifiedSha?: string; verifier?: string; verdict?: "pass" | "fail" };
/** The stall monitor: when its rules last ran, and whether its timer sleeps until the next post. */
type PaneMonitor = { lastCheck?: string; asleep: boolean };
export type PaneView = {
  title?: string;
  overview?: SwarmOverview;
  coordinatorModel?: string;
  coordinatorStatus?: "working" | "waiting";
  coordinatorLastReadSeq?: number;
  monitor?: PaneMonitor;
  verification?: readonly PaneVerification[];
  workers: PaneWorker[];
  messages: PaneMessage[]
};
export type PaneSource = {
  load(): Promise<PaneView>;
  /** Calls `listener` when workers, the board, their parked calls or their usage change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /**
   * Shows the worker's recent transcript through `show` now and after each commit that changes it, or why it cannot;
   * returns the stop. It watches the worker's conversation, so the pane keeps one open, for the worker it shows.
   */
  watchTranscript(workerId: string, show: (update: { lines: string[] } | { error: unknown }) => void): () => void;
  /** Absent without pi-guards: the pane then only shows parked calls. */
  decide?(taskId: number, allow: boolean): Promise<string>;
  stop(workerId: string): Promise<void>;
  /** Posts `text` on the board as `user`; resolves to its number. */
  post(text: string): Promise<string>;
  /** Posts a reminder naming the member (a worker id, or `coordinator`) as `user`. */
  nudge(key: string): Promise<string>;
  /** Starts a compaction of the member's context. */
  compact(key: string): Promise<string>;
};
/** The board rows `worker` wrote or that reach it (its name, @group, or @all; only its own name when blind); every row without one. */
export function boardRows(messages: readonly PaneMessage[], worker?: Pick<PaneWorker, "name"> & { blind?: boolean }): PaneMessage[] {
  if (!worker) return [...messages];
  const name = worker.name.toLowerCase();
  return messages.filter((message) => message.workerId.toLowerCase() === name || reaches({ mentions: [...message.mentions] }, worker));
}
/** Where the "new" divider goes in `list`: the first post after `readSeq` that `reader` did not write; -1 when it read them all. */
export function unreadIndex(list: readonly Pick<PaneMessage, "seq" | "workerId">[], readSeq: number, reader: string): number {
  const name = reader.toLowerCase();
  return list.findIndex((message) => message.seq > readSeq && message.workerId.toLowerCase() !== name);
}
/** The posts whose text, author or a mention holds `query`, ignoring case; every post for an empty query. */
export function searchPosts<T extends Pick<PaneMessage, "workerId" | "text" | "mentions">>(messages: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...messages];
  return messages.filter((message) => message.text.toLowerCase().includes(needle) || message.workerId.toLowerCase().includes(needle) || message.mentions.some((name) => name.includes(needle)));
}
/** One edge of the mention graph: how many posts by `from` named `to` (`all` for @all). */
export type MentionEdge = { from: string; to: string; count: number };
/** Who mentions whom on the board, by lowercased name, most posts first, then by name. */
export function mentionGraph(messages: readonly Pick<PaneMessage, "workerId" | "mentions">[]): MentionEdge[] {
  const counts = new Map<string, MentionEdge>();
  for (const message of messages) for (const to of new Set(message.mentions)) {
    const from = message.workerId.toLowerCase(), key = `${from}\u0000${to}`;
    const edge = counts.get(key) ?? counts.set(key, { from, to, count: 0 }).get(key)!;
    edge.count += 1;
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}
export const COORDINATOR = "coordinator";
/** The least a card takes, its bee and a short model name; the cards of a row share the width left over. */
const CARD_MIN = 32, CARD_GAP = 1, BAR_WIDTH = 10, REPLAY_STEP_MS = 500;
/** Columns between the header's bee and its text, the least that text needs beside the queen, and a group column's gap and least width. */
const HEADER_GAP = 2, HEADER_TEXT_MIN = 60, GROUP_GAP = 3, GROUP_MIN = 56;
/** Lines the message needs past its text before the posts list takes the rest of the free height. */
const MESSAGE_SLACK = 2;
/** Lines the posts and the message need to be of any use; the full header and the roster give way before them. */
const FLEX_MIN = 8;
/** Lines the body keeps on a terminal too short for the header and the bottom rows. */
const ROOM_MIN = 4;
/** Stands for a divider rule in a list of body lines. */
const DIVIDER = "\u0000divider";
type RosterImage = { at: number; row: number; slots: BeeSlot[] };
type Focus = "roster" | "posts" | "message";
type Member = { key: string; name: string; coordinator: boolean; state: MemberBeeState; model?: string; worker?: PaneWorker };
/** Text from the board or a worker for one terminal line: control characters and runs of whitespace flattened. */
export const flat = (text: string) => safeLine(text).replace(/\s+/g, " ").trim();
/** Untrusted text as lines with no control character: newlines split first, since replacing them would join the lines. */
export const linesOf = (text: string) => text.split("\n").map(safeLine);
export const wrap = (text: string, width: number) => wrapTextWithAnsi(text, Math.max(1, width));
const clip = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "…", true);
const workerState = (worker: PaneWorker): MemberBeeState => {
  if (worker.parked.length) return "approval";
  if (worker.status === "working" && worker.parkedReason) return "waiting";
  return worker.status === "working" || worker.status === "paused" || worker.status === "failed" || worker.status === "stopped" ? worker.status : "waiting";
};
/** When a member last posted, as its card says; nothing before its first post. */
const postedNote = (post: PaneMessage | undefined) => !post ? "" : post.timestamp ? `posted ${formatRelativeAge(post.timestamp)}` : `posted #${post.seq}`;
/** A model spec without its provider, as a card shows it: `anthropic/claude-opus-5-5/high` reads `claude-opus-5-5/high`. */
const shortModel = (model: string) => model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
const STATE_LABEL: Record<MemberBeeState, [string, string, string]> = {
  working: ["●", "working", "success"], waiting: ["○", "waiting", "muted"], approval: ["!", "approval", "warning"], paused: ["‖", "paused", "warning"], failed: ["✗", "failed", "error"], stopped: ["○", "stopped", "dim"],
};
/** The virtual coordinator first, then the workers. */
function membersOf(view: PaneView): Member[] {
  return [
    { key: COORDINATOR, name: COORDINATOR, coordinator: true, state: view.coordinatorStatus === "working" ? "working" : "waiting", model: view.coordinatorModel },
    ...view.workers.map((worker): Member => ({ key: worker.id, name: worker.name, coordinator: false, state: workerState(worker), model: worker.model, worker })),
  ];
}
/** Where a member sits in the roster's one grid: the coordinator first, then busy members (a failed one stays to be seen to), waiting ones, stopped ones last. */
const rosterRank = (member: Pick<Member, "coordinator" | "state">) => member.coordinator ? 0 : member.state === "stopped" ? 3 : member.state === "waiting" ? 2 : 1;
/** `members` in roster order, keeping their order within a rank, that match `query` by name or model, ignoring case. */
export function rosterOrder<T extends Pick<Member, "coordinator" | "state" | "name" | "model">>(members: readonly T[], query = ""): T[] {
  const needle = query.trim().toLowerCase();
  const found = members.filter((member) => !needle || member.name.toLowerCase().includes(needle) || !!member.model?.toLowerCase().includes(needle));
  return found.map((member, index) => ({ member, index })).sort((a, b) => rosterRank(a.member) - rosterRank(b.member) || a.index - b.index).map(({ member }) => member);
}
/** The newest post of `member`: for a worker, since it joined, as an earlier post under its name is a predecessor's. */
const lastPostOf = (view: PaneView, member: Member) => view.messages.findLast((message) => message.seq > (member.worker?.joined ?? 0) && message.workerId.toLowerCase() === member.name.toLowerCase());
export type Fg = (color: string, text: string) => string;
type LiveSlot = { callId: string; name: string; status: string; taskId?: unknown; parentCallId?: string };
/**
 * A slot that has started and not ended: it has its tool task (a sequential round's later calls have none until
 * their turn) and is neither `pending` nor `done`.
 */
const started = (slot: LiveSlot) => slot.taskId !== undefined && slot.status !== "pending" && slot.status !== "done";
/**
 * What a working worker is doing, from its conversation's live state: the started tool (and the started nested call
 * inside it), or the model answering; calls still queued are not what it does now.
 */
export function liveActivity(live: { generation?: { retry?: unknown }; tools?: readonly LiveSlot[]; nestedTools?: readonly LiveSlot[] } | undefined): string | undefined {
  if (!live) return undefined;
  const tool = live.tools?.findLast(started);
  if (tool) {
    const nested = live.nestedTools?.findLast((slot) => started(slot) && slot.parentCallId === tool.callId);
    return nested ? `${tool.name} › ${nested.name}` : tool.name;
  }
  if (live.generation) return live.generation.retry ? "retrying the model" : "answering";
  return undefined;
}
/** A brief's section label line, as `OWNS:` or `DONE MEANS:`, which ends the section before it. */
const SECTION = /^\s*[A-Z][A-Z ]*:/;
/**
 * A brief as one list row: `brief → @a @b · <first line of its PROBLEM>`, that line on the label's own line or the
 * first nonempty one under it before the next section; without a PROBLEM, the first line of its text.
 */
export function briefLine(text: string): string {
  const lead = /^\s*((?:@[a-z0-9_-]+[\s,]*)+)/i.exec(text);
  const to = lead ? flat(lead[1]!.replace(/,/g, " ")) : "";
  const rest = text.slice(lead?.[0].length ?? 0);
  const problem = /PROBLEM:([^\n]*)((?:\n[^\n]*)*)/i.exec(rest);
  const below = problem?.[2]!.split("\n").slice(1) ?? [];
  const end = below.findIndex((line) => SECTION.test(line));
  const section = end < 0 ? below : below.slice(0, end);
  const summary = flat(problem ? [problem[1]!, ...section].find((line) => line.trim()) ?? "" : rest.split("\n").find((line) => line.trim()) ?? "");
  return [`brief → ${to || "?"}`, summary].filter(Boolean).join(" · ");
}
/** A thin progress track: done in `color`, the rest a muted line, so an untouched group reads as empty rather than as a grey block. */
export const progressBar = (done: number, total: number, width: number, color: string, fg: Fg) => {
  const filled = total > 0 ? Math.min(width, Math.round((done / total) * width)) : 0;
  return fg(color, "━".repeat(filled)) + fg("borderMuted", "─".repeat(width - filled));
};
/** Lightweight highlighting of an already sanitized line: `code` spans and @mentions. */
export const highlight = (line: string, fg: Fg) => line.replace(/(`[^`]+`)|(?<!\w)(@[a-z0-9_-]+)/gi, (match, code) => code ? fg("success", match) : fg("accent", match));
/** `[kind]` (skipping grounded `"brief"`) and warning-colored `[ungrounded]` tags for a board post, matching `boardRow`. */
const postTags = (message: Pick<PaneMessage, "kind" | "ungrounded">, fg: Fg): string => {
  const tags: string[] = [];
  const kind = message.kind ? flat(message.kind) : undefined;
  if (kind && (kind !== "brief" || message.ungrounded)) tags.push(fg("muted", `[${kind}]`));
  if (message.ungrounded) tags.push(fg("warning", "[ungrounded]"));
  return tags.join(" ");
};
/** One-line verification banner for the board header, color-coded by verification state. */
export function verificationLine(verification: PaneVerification, fg: Fg = (_color, text) => text): string {
  const color = verification.state === "verified" ? "success"
    : verification.state === "failed" ? "error"
      : verification.state === "stale" || verification.state === "unknown" ? "warning"
        : "dim";
  const who = verification.verifier ? flat(verification.verifier) : "verifier";
  const shaSource = verification.state === "stale" ? (verification.verifiedSha ?? verification.headSha) : (verification.headSha ?? verification.verifiedSha);
  const sha = shaSource ? `@${flat(shaSource).slice(0, 7)}` : undefined;
  const status = verification.state === "verified" ? "pass"
    : verification.state === "failed" ? "fail"
      : verification.state === "stale"
        ? (verification.headSha && verification.verifiedSha ? `stale → @${flat(verification.headSha).slice(0, 7)}` : "stale")
        : verification.state === "unknown" ? "unknown head" : "unverified";
  const where = verification.repo ? `${flat(verification.repo.split(/[\\/]/).filter(Boolean).at(-1) ?? verification.repo)}${verification.branch ? ` ${flat(verification.branch)}` : ""}` : undefined;
  return fg(color, [where, who, sha, status].filter(Boolean).join(" · "));
}
const CTX_BAR = 3;
const CTX_COLOR = { ok: "success", warn: "warning", full: "error" } as const;
/** The context bar and percent, green, yellow above 60%, red above 85%; `-` while the context is unknown. */
export function contextBar(percent: number | undefined, fg: Fg = (_color, text) => text): string {
  const filled = percent === undefined ? 0 : Math.min(CTX_BAR, Math.round((percent / 100) * CTX_BAR));
  const color = percent === undefined ? "dim" : CTX_COLOR[contextLevel(percent)];
  return fg(color, "█".repeat(filled)) + fg("dim", "░".repeat(CTX_BAR - filled)) + fg(color, percent === undefined ? "-" : `${percent}%`);
}
/**
 * A card's usage line within `width`: the context bar and percent (green, yellow above 60%, red above 85%), the cost,
 * then `↑in ↓out`; a column that does not fit drops out, with every one after it.
 */
export function usageLine(usage: WorkerUsage, width: number, fg: Fg = (_color, text) => text): string {
  const columns = [
    [contextBar(contextPercent(usage)), () => contextBar(contextPercent(usage), fg)],
    [formatCost(usage.cost), (text: string) => text],
    [`↑${formatTokens(usage.input)}↓${formatTokens(usage.output)}`, (text: string) => fg("dim", text)],
  ] as const;
  const shown: string[] = [];
  let used = 0;
  for (const [text, paint] of columns) {
    const next = used + (shown.length ? 1 : 0) + visibleWidth(text);
    if (next > width) break;
    shown.push(paint(text));
    used = next;
  }
  return shown.join(" ");
}
/** The user's configured keys for `id`, as a hint, from the keybindings Pi injects into the pane. */
export const keys = (keybindings: KeybindingsManager, id: Parameters<KeybindingsManager["getKeys"]>[0]) => keybindings.getKeys(id).join("/");
/**
 * The swarm board: an overlay over the whole terminal, with the header (the overview of task groups in it), the roster of
 * members, the posts and the selected post or transcript, and the approval and stop controls over the selected (or first parked) worker.
 * Tab moves between the roster, posts and message; a/d allow or deny a parked call (a shows the whole command and
 * allows it only once its end was on screen), x then y stops the worker. A "new" rule marks the first post the selected
 * member had not read when the pane opened; / searches the posts, g shows who mentions whom in place of the whole body.
 */
export async function openSwarmPane(ctx: ExtensionContext, source: PaneSource, showImages: boolean) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The swarm pane requires interactive mode; use /swarm status or /swarm board.", "error");
    return;
  }
  let view = await source.load();
  if (!view.workers.length && !view.messages.length && !view.overview) {
    ctx.ui.notify("No swarm workers.", "info");
    return;
  }
  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    const fg: Fg = (color, text) => theme.fg(color as never, text);
    const renderBees = beeRenderer(showImages);
    let focus: Focus = "posts", selectedKey = COORDINATOR, filter: string | undefined, follow = true, zoom = false, hidden = false, expanded = false, transcriptOn = false;
    let selectedSeq: number | undefined, postsScroll = 0, messageScroll = 0, messageTail = false, rosterScroll = 0, note = "", closed = false;
    let transcript: string[] | undefined, transcriptOf: string | undefined, confirming: string | undefined;
    // The parked call whose whole command is shown for a y/n, its worker, its own scroll, and whether its last line has been on screen.
    let approving: number | undefined, approvingKey: string | undefined, seenEnd = false, commandScroll = 0, commandWidth = 0;
    let postsRoom = 1, messageRoom = 1, commandRoom = 1, cardsPerRow = 1;
    // The post search, the roster's own search, whether the mention graph replaces the body below the header, and
    // whether the details (the monitor, usage and spend) show.
    let query = "", memberQuery = "", graphOn = false, showDetails = false;
    // The line keys go to while one is open: the post written after @ (posted as `user` on enter), or the post or
    // roster search, which filters on every change. Focus goes to it, so its Input marks the cursor for IME.
    let editing: { kind: "post" | "posts" | "members"; input: Input } | undefined, focused = false;
    const edit = (kind: "post" | "posts" | "members", prompt: string, value: string) => {
      const input = new Input({ prompt: fg("accent", prompt) });
      input.setValue(value);
      input.focused = focused;
      editing = { kind, input };
    };
    // Replay of the mention graph: how many of the first posts it is drawn from (undefined: live, every post), and the play timer.
    let replayAt: number | undefined, player: ReturnType<typeof setInterval> | undefined;
    const pause = () => { if (player) clearInterval(player); player = undefined; };
    const live = () => { pause(); replayAt = undefined; };
    /** Steps the replay by `delta` posts from where it is (live counts as after the last), within the first and the last post. */
    const step = (delta: number) => {
      const total = view.messages.length;
      if (!total) return false;
      const next = Math.max(1, Math.min(total, (replayAt ?? total) + delta));
      const moved = next !== replayAt;
      replayAt = next;
      return moved;
    };
    const play = () => {
      if (player) { pause(); return; }
      // An empty board has nothing to replay: the graph stays live.
      if (!view.messages.length) return;
      if (replayAt === undefined || replayAt >= view.messages.length) replayAt = 0;
      player = setInterval(() => {
        if (closed) return;
        if (!step(1) || replayAt === view.messages.length) pause();
        tui.requestRender();
      }, REPLAY_STEP_MS);
      player.unref?.();
    };
    // Each member's read cursor as the pane opened: the "new" rule stays where it was until the pane closes.
    const readAt = new Map<string, number>([
      ...(view.coordinatorLastReadSeq === undefined ? [] : [[COORDINATOR, view.coordinatorLastReadSeq] as const]),
      ...view.workers.flatMap((worker) => worker.lastReadSeq === undefined ? [] : [[worker.id, worker.lastReadSeq] as const])
    ]);

    const members = () => membersOf(view);
    /** The members the roster shows cards for, in its order: what the arrows move through. */
    const shownMembers = () => rosterOrder(members(), memberQuery);
    const keepSelectionShown = () => { const shown = shownMembers(); if (shown.length && !shown.some((member) => member.key === selectedKey)) selectedKey = shown[0]!.key; syncTranscript(); };
    const selected = () => members().find((member) => member.key === selectedKey) ?? members()[0]!;
    const workerNamed = (name: string) => {
      const lower = name.toLowerCase();
      return view.workers.find((item) => item.status !== "stopped" && item.name.toLowerCase() === lower) ?? view.workers.findLast((item) => item.name.toLowerCase() === lower);
    };
    const filterWorker = (name: string) => {
      const worker = workerNamed(name);
      return worker ? { name, blind: worker.blind } : { name };
    };
    const posts = () => searchPosts(filter ? boardRows(view.messages, filterWorker(filter)) : view.messages, query);
    /** The index in `list` the "new" rule goes above, for the selected member; -1 for none. */
    const unreadAt = (list: readonly PaneMessage[]) => {
      const member = selected(), seq = readAt.get(member.key);
      return seq === undefined ? -1 : unreadIndex(list, seq, member.name);
    };
    /** The index of the shown post: the newest while following, else the one chosen, or the newest if it left the list. */
    const postIndex = (list: readonly PaneMessage[]) => {
      if (!list.length) return -1;
      if (follow || selectedSeq === undefined) return list.length - 1;
      const found = list.findIndex((message) => message.seq === selectedSeq);
      return found >= 0 ? found : list.length - 1;
    };
    const selectPost = (index: number) => {
      const list = posts();
      if (!list.length) return;
      const next = Math.max(0, Math.min(list.length - 1, index));
      follow = next === list.length - 1 ? follow : false;
      selectedSeq = list[next]!.seq;
      messageScroll = 0;
    };
    /** The worker whose parked call a and d answer: the selected one if it has a call, else the first with one. */
    const approvalTarget = () => {
      const member = selected();
      return member.worker?.parked.length ? member.worker : view.workers.find((worker) => worker.parked.length);
    };
    const transcriptWanted = () => transcriptOn && !selected().coordinator;

    // One transcript watch, for the member shown while the transcript is: opened when it is wanted, stopped when it no longer is.
    let watchedKey: string | undefined, stopTranscript: (() => void) | undefined;
    const syncTranscript = () => {
      const want = !closed && transcriptWanted() ? selectedKey : undefined;
      if (want === watchedKey) return;
      stopTranscript?.();
      stopTranscript = undefined;
      watchedKey = want;
      transcript = undefined; transcriptOf = undefined;
      if (want === undefined) return;
      stopTranscript = source.watchTranscript(want, (update) => {
        if (watchedKey !== want) return;
        transcript = "lines" in update ? update.lines.flatMap((line) => line.split("\n")) : [`Could not load the transcript: ${update.error instanceof Error ? update.error.message : String(update.error)}`];
        transcriptOf = want;
        tui.requestRender();
      });
    };
    // One load at a time, like the transcript: a slow older load cannot land after a newer one.
    let reloading = false, reloadAgain = false;
    const reload = () => {
      if (reloading) { reloadAgain = true; return; }
      reloading = true;
      void source.load().then((next) => {
        if (closed) return;
        view = next;
        if (!members().some((member) => member.key === selectedKey)) selectedKey = COORDINATOR;
        keepSelectionShown();
        const target = view.workers.find((worker) => worker.id === approvingKey);
        if (approving !== undefined && target?.parked[0]?.taskId !== approving) { approving = undefined; approvingKey = undefined; commandScroll = 0; }
        if (confirming && !view.workers.find((worker) => worker.id === confirming)?.active) confirming = undefined;
        syncTranscript();
        tui.requestRender();
      }).catch((error) => {
        if (closed) return;
        note = `Reload failed: ${error instanceof Error ? error.message : String(error)}`;
        tui.requestRender();
      }).finally(() => {
        reloading = false;
        if (reloadAgain && !closed) { reloadAgain = false; reload(); }
      });
    };
    const unsubscribe = source.subscribe(reload);
    const act = (label: string, run: () => Promise<string | void>) => {
      note = `${label}...`;
      void run().then((result) => { note = result ? `${label}: ${result}` : label; }, (error) => { note = `${label} failed: ${error instanceof Error ? error.message : String(error)}`; }).finally(() => { reload(); tui.requestRender(); });
    };

    const section = (title: string, active: boolean) => fg(active ? "accent" : "muted", `${active ? "▸" : " "} ${title}`);

    /** The overview's count: `Overview · 4 of 8 tasks done, 2 in review`. */
    const overviewCount = (overview: SwarmOverview) => {
      const sum = (key: "done" | "total" | "review") => overview.groups.reduce((total, group) => total + (group[key] ?? 0), 0), review = sum("review");
      return `Overview · ${sum("done")} of ${sum("total")} tasks done${review ? `, ${review} in review` : ""}`;
    };
    /** A group's mark and `done/total`, green once it is complete, then the tasks that wait for the coordinator's review. */
    const groupMarks = (group: SwarmOverview["groups"][number]) => {
      const complete = group.total > 0 && group.done === group.total, color = complete ? "success" : "muted";
      return { complete, mark: fg(color, complete ? "✓" : "○"), count: fg(color, `${group.done}/${group.total}`) + (group.review ? fg("warning", ` ${group.review} in review`) : "") };
    };
    /** Each group with its progress track and its workers' states, in as many columns as keep `room` lines and stay readable. */
    const groupLines = (overview: SwarmOverview, width: number, room: number): string[] => {
      const { groups } = overview;
      const columns = Math.max(1, Math.min(Math.floor((width + GROUP_GAP) / (GROUP_MIN + GROUP_GAP)), Math.ceil(groups.length / Math.max(1, room))));
      const each = Math.floor((width + GROUP_GAP) / columns) - GROUP_GAP, rows = Math.ceil(groups.length / columns);
      const titleWidth = Math.min(Math.floor(each / 3), Math.max(0, ...groups.map((group) => visibleWidth(flat(group.title))))), bar = Math.max(BAR_WIDTH, Math.min(24, Math.floor(each / 9)));
      const cells = groups.map((group) => {
        const { complete, mark, count } = groupMarks(group);
        const who = (group.assignees ?? []).map((name) => {
          const worker = workerNamed(name);
          if (!worker) return fg("dim", flat(name));
          const state = workerState(worker), [, label, color] = STATE_LABEL[state];
          return `${fg("muted", flat(name))} ${fg(color, label)}`;
        }).join(fg("dim", ", "));
        return clip(`${mark} ${clip(flat(group.title), titleWidth)} ${progressBar(group.done, group.total, bar, complete ? "success" : "accent", fg)} ${count}${who ? `  ${who}` : ""}`, each);
      });
      // Down the columns, so the groups keep their order in each.
      return Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => cells[column * rows + row] ?? "").join(" ".repeat(GROUP_GAP)));
    };
    /** The full header, beside the queen: the title, the verification and approvals, then the whole overview. */
    const fullHeader = (overview: SwarmOverview, heading: string, status: string[], sleeping: boolean, inner: number, bees: BeeFrame): string[] => {
      const width = inner - bees.headerWidth - HEADER_GAP, lines = [heading, ...status], goal = wrap(flat(overview.goal), width);
      const about = [fg("muted", overviewCount(overview)), ...(goal.length > 2 ? [goal[0]!, truncateToWidth(`${goal[1]} ${goal[2]}`, width, "…")] : goal), ...(overview.subtitle ? [fg("dim", flat(overview.subtitle))] : [])];
      lines.push(...about, ...groupLines(overview, width, HEADER_BEE_HEIGHT - lines.length - about.length));
      return beside(bees.header(sleeping), bees.headerWidth, lines);
    };
    /** The header in four lines at most beside a small bee, for a narrow or short pane: the overview folds to its goal and its groups inline. */
    const smallHeader = (heading: string, status: string[], sleeping: boolean, withOverview: boolean, bees: BeeFrame): string[] => {
      const overview = withOverview ? view.overview : undefined;
      const lines = [heading, ...(status.length ? [status.join(fg("dim", "  │  "))] : []), ...(overview ? [
        `${fg("muted", `${overviewCount(overview)} ·`)} ${flat(overview.goal)}`,
        overview.groups.map((group) => { const { mark, count } = groupMarks(group); return `${mark} ${flat(group.title)} ${count}`; }).join(fg("dim", " · ")),
      ] : [])];
      return beside(bees.member({ state: sleeping ? "waiting" : "working", coordinator: true }), bees.memberWidth, lines);
    };
    /** `lines` to the right of a sprite `width` columns wide, the shorter of the two centred on the other. */
    const beside = (sprite: string[], width: number, lines: string[]) => {
      const height = Math.max(sprite.length, lines.length), over = Math.floor((height - sprite.length) / 2), above = Math.floor((height - lines.length) / 2);
      return Array.from({ length: height }, (_, index) => `${sprite[index - over] ?? " ".repeat(width)}${" ".repeat(HEADER_GAP)}${lines[index - above] ?? ""}`);
    };

    /** Lines a card takes: a fifth for the usage while the details show and a worker has one. */
    const cardLines = () => showDetails && view.workers.some((worker) => worker.usage) ? 5 : 4;
    /**
     * A card is the bee beside the name, the status, the member's own model and what it last did (its error,
     * why it is parked, or when it posted), then its usage while the details show.
     */
    const cardOf = (member: Member, active: boolean, width: number, bees: BeeFrame): string[] => {
      const sprite = bees.member(member);
      const [mark, label, color] = STATE_LABEL[member.state];
      const chosen = member.key === selectedKey;
      const textWidth = Math.max(0, width - bees.memberWidth - 1), indent = " ".repeat(bees.memberWidth);
      const name = clip(`${chosen ? "▸" : " "}${member.coordinator ? "♛ " : ""}${flat(member.name)}`, textWidth);
      const started = member.state === "working" && member.worker?.startedAt ? Date.parse(member.worker.startedAt) : NaN;
      const elapsed = Number.isNaN(started) ? "" : ` · ${formatElapsed(Date.now() - started)}`;
      const detail = member.worker?.lastError && (member.state === "failed" || member.state === "paused")
        ? fg(member.state === "failed" ? "error" : "warning", clip(flat(member.worker.lastError), textWidth))
        : member.worker?.parkedReason && member.state === "waiting"
          ? fg("dim", clip(`parked: ${flat(member.worker.parkedReason)}`, textWidth))
          : member.state === "working" && member.worker?.activity
            ? fg("text", clip(`↳ ${flat(member.worker.activity)}`, textWidth))
            : fg("dim", postedNote(lastPostOf(view, member)));
      return [
        `${sprite[0]} ${active && chosen ? fg("accent", name) : chosen ? fg("text", name) : fg("muted", name)}`,
        `${sprite[1]} ${fg(color, `${mark} ${label}`)}${elapsed ? fg("dim", elapsed) : ""}`,
        `${sprite[2]} ${fg("dim", clip(member.model ? flat(shortModel(member.model)) : "", textWidth))}`,
        `${indent} ${detail}`,
        ...(cardLines() === 5 ? [member.worker?.usage ? `${indent} ${usageLine(member.worker.usage, textWidth, fg)}` : ""] : []),
      ];
    };
    /** The roster as rows of cards in one grid: the fewest rows the width allows, the cards spread evenly over them. */
    const rosterRows = (inner: number) => {
      const shown = shownMembers(), most = Math.max(1, Math.floor((inner + CARD_GAP) / (CARD_MIN + CARD_GAP)));
      cardsPerRow = Math.max(1, Math.ceil(shown.length / Math.max(1, Math.ceil(shown.length / most))));
      return Array.from({ length: Math.ceil(shown.length / cardsPerRow) }, (_, row) => shown.slice(row * cardsPerRow, (row + 1) * cardsPerRow));
    };
    /** The stall monitor's line under the roster title, while the details show: when it last checked; it runs rules, never a model. */
    const monitorRow = () =>
      showDetails && view.monitor
        ? [
            fg(
              "dim",
              `  ◇ monitor · ${view.monitor.lastCheck ? `last check ${formatRelativeAge(view.monitor.lastCheck)}` : "no check yet"}${view.monitor.asleep ? " · asleep until a post" : ""} · rule-based · 0 model calls`
          )]
        : [];
    /** Lines `count` roster rows take, a blank one between them so no bee touches the next. */
    const rosterHeight = (count: number, inner: number) => { const rows = Math.min(count, rosterRows(inner).length); return Math.max(1, rows * (cardLines() + 1) - 1); };
    /** Lines the roster takes with `count` rows of cards: its title, the monitor row, the cards and the rule below. */
    const rosterSize = (count: number, inner: number) => 1 + monitorRow().length + rosterHeight(count, inner) + 1;
    const rosterBlock = (count: number, inner: number, bees: BeeFrame, placements: RosterImage[]): string[] => {
      const all = members(), rows = rosterRows(inner);
      const selectedRow = Math.max(0, rows.findIndex((row) => row.some((member) => member.key === selectedKey)));
      const visible = Math.max(1, Math.min(count, rows.length));
      rosterScroll = Math.max(0, Math.min(rosterScroll, rows.length - visible));
      if (selectedRow < rosterScroll) rosterScroll = selectedRow;
      if (selectedRow >= rosterScroll + visible) rosterScroll = selectedRow - visible + 1;
      const waiting = all.filter((member) => member.state === "waiting").length;
      const spent = showDetails && view.workers.some((worker) => worker.usage) ? ` · ${usageText(sumUsage(view.workers.map((worker) => worker.usage)))}` : "";
      const out = [section(`Roster · ${all.length} members${waiting ? `, ${waiting} waiting` : ""}${spent}${memberQuery ? ` · matching "${flat(memberQuery)}"` : ""}`, focus === "roster"), ...monitorRow()];
      if (!rows.length) out.push(fg("dim", "  No members match."));
      for (const [index, row] of rows.slice(rosterScroll, rosterScroll + visible).entries()) {
        if (index) out.push("");
        // The cards share the whole width; the columns that do not divide go to the first ones.
        const free = inner - (cardsPerRow - 1) * CARD_GAP, widths = row.map((_, column) => Math.floor(free / cardsPerRow) + (column < free % cardsPerRow ? 1 : 0));
        let x = 1;
        const slots: BeeSlot[] = [];
        const cards = row.map((member, column) => {
          slots.push({ state: member.state, coordinator: member.coordinator, x });
          x += widths[column]! + CARD_GAP;
          return cardOf(member, focus === "roster", widths[column]!, bees);
        });
        placements.push({ at: out.length, row: rosterScroll + index, slots });
        for (let line = 0; line < cardLines(); line++) out.push(cards.map((card, column) => clip(card[line]!, widths[column]!)).join(" ".repeat(CARD_GAP)));
      }
      return out;
    };

    const postsBlock = (height: number): string[] => {
      const list = posts(), at = postIndex(list), unread = unreadAt(list);
      // The rule takes a line of its own, kept free whenever there is one.
      postsRoom = Math.max(1, height - 1 - (unread >= 0 ? 1 : 0));
      if (at >= 0) {
        if (at < postsScroll) postsScroll = at;
        if (at >= postsScroll + postsRoom) postsScroll = at - postsRoom + 1;
      }
      postsScroll = Math.max(0, Math.min(postsScroll, Math.max(0, list.length - postsRoom)));
      const narrowed = [filter ? `by or for ${flat(filter)}` : "", query ? `matching "${flat(query)}"` : ""].filter(Boolean);
      const label = narrowed.length ? `Posts · ${list.length} of ${view.messages.length} · ${narrowed.join(" · ")}` : `Posts · ${list.length} total`;
      const out = [section(label, focus === "posts")];
      for (let index = postsScroll; index < Math.min(list.length, postsScroll + postsRoom); index++) {
        const message = list[index]!;
        if (index === unread) out.push(fg("dim", "  ── new ──"));
        const active = index === at && focus === "posts", shown = index === at;
        const stamp = `${shown ? ">" : " "} #${message.seq} ${message.timestamp ? formatClock(message.timestamp) : "--:--"}`;
        const author = flat(message.workerId);
        // A grounded brief reads as who it goes to and its problem, unless space expanded the posts.
        const brief = message.kind === "brief" && !message.ungrounded && !expanded;
        const tags = brief ? "" : postTags(message, fg);
        const body = brief ? briefLine(message.text) : flat(message.text);
        const paintBody = (text: string) => active ? fg("accent", text) : brief && !shown ? fg("muted", text) : text;
        const head = active ? fg("accent", `${stamp} ${author}`) : `${stamp} ${author}`;
        out.push(`${head}${tags ? ` ${tags}` : ""} ${paintBody(body)}`);
      }
      if (!list.length) out.push(fg("dim", query ? "  No posts match." : "  No posts."));
      return out;
    };

    /** The title and lines of the message area: the mention graph, the transcript, or the shown post. */
    const messageContent = (inner: number, room: number): { title: string; content: string[] } => {
      let title: string, content: string[];
      if (graphOn) {
        const shown = replayAt === undefined ? view.messages : view.messages.slice(0, replayAt), last = shown.at(-1);
        const edges = mentionGraph(shown), most = Math.max(1, ...edges.map((edge) => edge.count));
        const width = Math.min(16, Math.max(4, ...edges.flatMap((edge) => [visibleWidth(flat(edge.from)), visibleWidth(flat(edge.to))])));
        // A member's name in the text colour; @all and a name no member has stay dim.
        const cell = (name: string) => {
          const member = members().find((item) => item.name.toLowerCase() === name), shown = clip(flat(name), width);
          return (member ? fg("text", shown) : fg("dim", shown)) + " ".repeat(Math.max(0, width - visibleWidth(shown)));
        };
        title = `Mentions · ${edges.length} pairs · ${replayAt === undefined ? "Live" : `Replay ${replayAt}/${view.messages.length}${last ? ` · #${last.seq}` : ""}${player ? " · playing" : ""}`}`;
        const rows = edges.map((edge) => {
          const filled = Math.max(1, Math.round((edge.count / most) * BAR_WIDTH));
          return `${cell(edge.from)} → ${cell(edge.to)} ${fg("accent", "█".repeat(filled))}${fg("dim", "░".repeat(BAR_WIDTH - filled))} ${edge.count}`;
        });
        // The diagram sits above the rows in the room they leave; @all as the broadcast box.
        const painted = members().map((member) => ({ name: flat(member.name), paint: (text: string) => fg("text", text) }));
        const diagram = edges.length ? drawGraph(edges.map((edge) => ({ ...edge, from: flat(edge.from), to: flat(edge.to) })), painted, inner - 2, room - rows.length - 1) : [];
        content = edges.length ? [...(diagram[0] === DIAGRAM_FALLBACK ? [fg("dim", DIAGRAM_FALLBACK)] : diagram), "", ...rows] : [fg("dim", "No mentions yet.")];
      } else if (transcriptOn) {
        const member = selected();
        title = `Transcript · ${flat(member.name)}`;
        content = member.coordinator ? [fg("dim", "The coordinator is this session; its transcript is the conversation itself.")]
          : transcript && transcriptOf === member.key ? transcript.flatMap((line) => linesOf(line).flatMap((part) => wrap(highlight(part, fg), inner - 2))) : [fg("dim", "Loading...")];
      } else {
        const list = posts(), message = list[postIndex(list)];
        title = message ? `Message · #${message.seq} ${flat(message.workerId)} · ${message.timestamp ? formatClock(message.timestamp, true) : "--:--:--"}` : "Message";
        const meta = message ? [
          postTags(message, fg),
          message.sha ? fg("dim", `@${flat(message.sha).slice(0, 7)}`) : "",
          message.verdict ? fg(message.verdict === "pass" ? "success" : "error", message.verdict) : "",
          message.mentions.length ? fg("dim", `→ ${message.mentions.map((name) => `@${flat(name)}`).join(" ")}`) : "",
        ].filter(Boolean) : [];
        content = message ? [...(meta.length ? [meta.join(" · ")] : []), ...linesOf(message.text).flatMap((part) => wrap(highlight(part, fg), inner - 2))] : [fg("dim", "No post selected.")];
      }
      return { title, content };
    };
    const messageBlock = (height: number, inner: number): string[] => {
      messageRoom = Math.max(1, height - 1);
      const { title, content } = messageContent(inner, messageRoom);
      const last = Math.max(0, content.length - messageRoom);
      if (transcriptOn && messageTail) messageScroll = last;
      messageScroll = Math.max(0, Math.min(messageScroll, last));
      if (transcriptOn && messageScroll >= last) messageTail = true;
      return [section(title, focus === "message"), ...Array.from({ length: messageRoom }, (_, index) => content[messageScroll + index] === undefined ? "" : "  " + content[messageScroll + index])];
    };

    /** The whole command of a parked call, wrapped and never cut: what y allows is every line of it. */
    const commandBlock = (height: number, inner: number, worker: PaneWorker): string[] => {
      const call = worker.parked[0]!;
      if (inner < commandWidth) { seenEnd = false; commandScroll = 0; }
      commandWidth = inner;
      const shown = [`Reason: ${flat(call.reason)}`, ...linesOf(call.command)].flatMap((line) => wrap(line, inner - 2));
      commandRoom = Math.max(1, height - 1);
      commandScroll = Math.max(0, Math.min(commandScroll, shown.length - commandRoom));
      // A room of one line holds the title alone.
      seenEnd ||= height > 1 && commandScroll + commandRoom >= shown.length;
      return [
        fg(
          "warning",
          `▸ Command swarm:${call.taskId} · ${flat(worker.name)} · lines ${commandScroll + 1}-${Math.min(shown.length, commandScroll + commandRoom)} of ${shown.length}`
        ), ...Array.from({ length: commandRoom }, (_, index) =>
          shown[commandScroll + index] === undefined ? "" : "  " + shown[commandScroll + index]
      )];
    };

    const pad = (lines: string[], height: number) => [...lines.slice(0, height), ...Array.from({ length: Math.max(0, height - lines.length) }, () => "")];

    return {
      get focused() { return focused; },
      set focused(value: boolean) {
        focused = value;
        if (editing) editing.input.focused = value;
      },
      render(width: number): string[] {
        // The whole terminal, no outer borders: a row is the text after a one-column gutter, padded to the width so nothing behind shows; rules divide the sections.
        const inner = Math.max(1, width - 1), row = (text: string) => ` ${truncateToWidth(text, inner, "…", true)}`, rule = () => fg("borderMuted", "─".repeat(width));
        const height = tui.terminal.rows, bees = renderBees(width);
        const all = members(), current = selected(), target = approvalTarget(), next = target?.parked[0];
        const asking = next !== undefined && target !== undefined && approving === next.taskId && approvingKey === target.id;
        const waiting = view.workers.reduce((count, worker) => count + worker.parked.length, 0);

        const list = posts(), at = postIndex(list), post = list[at];
        const sleeping = all.every((member) => member.state === "waiting" || member.state === "stopped");
        const heading = fg("accent", `Swarm board${view.title ? ` "${flat(view.title)}"` : ""}`) + fg("dim", ` · ${view.messages.length} posts · follow: ${follow ? "on" : "off"}`);
        // Any approvals waiting, then one integration per repository, side by side on one line.
        const status = [waiting ? fg("warning", `${waiting} awaiting approval`) : "", (view.verification ?? []).map((item) => verificationLine(item, fg)).join(fg("dim", "  │  "))].filter(Boolean);

        const keyHints = [
          "tab switch pane",
          focus === "roster" ? "enter filter posts" : hidden ? "enter show message" : "enter hide message",
          "space expand",
          "p filter",
          "/ search",
          "f follow",
          "z zoom",
          "i details",
          transcriptOn ? "t message" : "t transcript",
          graphOn ? "←/→ replay · space play · l live · g board" : "g graph",
          next && source.decide ? "a/d allow/deny" : "",
          "@ post",
          current.worker?.active || current.coordinator ? "n nudge · c compact" : "",
          current.worker?.active ? "x stop" : "",
          `${keys(keybindings, "tui.select.cancel")} ${zoom ? "back" : "close"}`
        ]
          .filter(Boolean)
          .join(" · ");
        let hint = fg("dim", keyHints);
        if (asking) hint = fg("warning", `Allow swarm:${next.taskId}? ↑/↓ scroll · ${keys(keybindings, "tui.select.pageDown")} to the end, then y allows · any other key goes back`);
        else if (confirming && confirming === current.key) hint = fg("warning", `Stop worker ${flat(current.name)}? y/n`);
        else if (editing?.kind === "post") hint = fg("accent", `enter posts · ${keys(keybindings, "tui.select.cancel")} cancels`);
        else if (editing?.kind === "posts") hint = fg("accent", `enter keeps · ${keys(keybindings, "tui.select.cancel")} clears`);
        else if (editing?.kind === "members") hint = fg("accent", `by name or model · enter keeps · ${keys(keybindings, "tui.select.cancel")} clears`);
        const bottom: string[] = [];
        if (note) bottom.push(row(fg("dim", flat(note))));
        if (next && source.decide) bottom.push(row(fg("warning", `swarm:${next.taskId} waits: ${flat(next.command)}`)));
        bottom.push(row(fg("dim", post ? `Post ${at + 1}/${list.length} (seq #${post.seq} by ${flat(post.workerId)}${post.timestamp ? ` at ${formatClock(post.timestamp, true)}, ${formatRelativeAge(post.timestamp)}` : ""})` : "No posts")));
        if (editing) bottom.push(...editing.input.render(inner).map(row));
        bottom.push(...wrapTextWithAnsi(hint, inner).map(row));
        // The rule above the bottom rows is the first of them to go on a short terminal.
        if (height - bottom.length > ROOM_MIN) bottom.unshift(rule());

        // The full header shows an overview with the board's sections only, and gives way to the small one unless the posts and the message keep twice what they need beside every wanted card row.
        const sections = !asking && !graphOn && !zoom, wantedRows = Math.min(rosterRows(inner).length, 3);
        const full = sections && view.overview && inner >= bees.headerWidth + HEADER_GAP + HEADER_TEXT_MIN ? fullHeader(view.overview, heading, status, sleeping, inner, bees) : undefined;
        const header = full && height - full.length - 1 - bottom.length - rosterSize(wantedRows, inner) >= 2 * FLEX_MIN ? full : smallHeader(heading, status, sleeping, sections, bees);
        // On a short terminal the header is cut before the body, and the body before the bottom rows, which end with how to close.
        const space = Math.max(0, height - bottom.length), top = [...header.map(row), rule()].slice(0, Math.max(0, space - ROOM_MIN));
        const large = header === full;
        const anchor = Math.floor((header.length - (large ? HEADER_BEE_HEIGHT : MEMBER_BEE_HEIGHT)) / 2);
        bees.place(top, anchor, -1, [{ state: sleeping ? "waiting" : "working", coordinator: true, x: 1 }], large);
        const room = space - top.length;
        const placements: RosterImage[] = [];
        let middle: string[];
        if (asking) middle = commandBlock(room, inner, target);
        else if (graphOn) middle = messageBlock(room, inner);
        else if (zoom) {
          const fits = (count: number) => count <= rosterRows(inner).length && 1 + monitorRow().length + rosterHeight(count, inner) <= room;
          let count = 1;
          while (fits(count + 1)) count++;
          middle = focus === "roster" ? rosterBlock(count, inner, bees, placements)
            : focus === "posts" || hidden ? postsBlock(room) : messageBlock(room, inner);
        } else {
          // The roster takes what the posts and the message can spare.
          let cards = wantedRows;
          while (cards > 1 && rosterSize(cards, inner) > room - FLEX_MIN) cards--;
          const upper = [...rosterBlock(cards, inner, bees, placements), DIVIDER];
          const rest = Math.max(4, room - upper.length);
          // The message takes the lines its text needs (all of them once expanded), the posts the rest, so no half stays empty.
          const wanted = 1 + messageContent(inner, rest).content.length + MESSAGE_SLACK, postsWanted = 1 + posts().length + (unreadAt(posts()) >= 0 ? 1 : 0);
          const postsHeight = expanded ? 3 : Math.max(3, Math.min(rest - 4, postsWanted, Math.max(Math.floor(rest * 0.4), rest - 1 - wanted)));
          const lower = hidden ? postsBlock(rest) : [...postsBlock(postsHeight), DIVIDER, ...messageBlock(rest - postsHeight - 1, inner)];
          middle = [...upper, ...lower];
        }
        const body = pad(middle, room).map((line) => line === DIVIDER ? rule() : row(line));
        for (const { at, row, slots } of placements) bees.place(body, at, row, slots);
        return [...top, ...body, ...bottom].slice(-height);
      },
      handleInput(data: string): void {
        const current = selected(), target = approvalTarget();
        if (approving !== undefined) {
          const taskId = approving, live = target?.id === approvingKey && target?.parked[0]?.taskId === taskId && !!source.decide, yes = matchesKey(data, "y") && live;
          if (keybindings.matches(data, "tui.select.pageUp")) commandScroll = Math.max(0, commandScroll - commandRoom);
          else if (keybindings.matches(data, "tui.select.pageDown")) commandScroll += commandRoom;
          else if (keybindings.matches(data, "tui.select.up")) commandScroll = Math.max(0, commandScroll - 1);
          else if (keybindings.matches(data, "tui.select.down")) commandScroll++;
          else if (yes && !seenEnd) note = "Read the command to its end before allowing it.";
          else {
            approving = undefined; approvingKey = undefined; commandScroll = 0;
            if (yes) act(`Allowed swarm:${taskId}`, () => source.decide!(taskId, true));
          }
          tui.requestRender();
          return;
        }
        if (editing) {
          // The pane's own keys end the line; the Input edits it (cursor, words, paste) and rejects control characters.
          const { kind, input } = editing, cancel = keybindings.matches(data, "tui.select.cancel"), enter = keybindings.matches(data, "tui.input.submit");
          if (cancel || enter) editing = undefined;
          else input.handleInput(data);
          const value = cancel ? "" : input.getValue();
          if (kind === "post") {
            const text = value.trim();
            if (enter && text) act("Posted", () => source.post(text));
          } else if (kind === "posts") {
            // A key that only moves the cursor leaves the list where it is.
            if (value !== query) { query = value; follow = true; selectedSeq = undefined; postsScroll = 0; }
          } else if (value !== memberQuery) {
            memberQuery = value;
            rosterScroll = 0;
            keepSelectionShown();
          }
          tui.requestRender();
          return;
        }
        if (confirming) {
          const id = confirming;
          confirming = undefined;
          if (matchesKey(data, "y") && id === current.key && current.worker?.active) act(`Stopping ${flat(current.name)}`, () => source.stop(id));
          tui.requestRender();
          return;
        }
        const all = shownMembers(), at = all.findIndex((member) => member.key === selectedKey);
        const moveMember = (index: number) => {
          const member = all[Math.max(0, Math.min(all.length - 1, index))];
          if (!member || member.key === selectedKey) return;
          selectedKey = member.key;
          if (transcriptOn) { messageTail = true; messageScroll = 0; }
          syncTranscript();
        };
        const sideways = matchesKey(data, "left") || matchesKey(data, "right");
        const up = keybindings.matches(data, "tui.select.up"), down = keybindings.matches(data, "tui.select.down");
        const pageUp = keybindings.matches(data, "tui.select.pageUp"), pageDown = keybindings.matches(data, "tui.select.pageDown");
        if (keybindings.matches(data, "tui.select.cancel")) {
          if (zoom) zoom = false; else { done(); return; }
        } else if (graphOn && (matchesKey(data, "left") || matchesKey(data, "right"))) { pause(); step(matchesKey(data, "left") ? -1 : 1); }
        else if (graphOn && matchesKey(data, "space")) play();
        else if (graphOn && (matchesKey(data, "l") || matchesKey(data, "shift+l"))) live();
        else if (matchesKey(data, "tab")) {
          const order: Focus[] = hidden ? ["roster", "posts"] : ["roster", "posts", "message"];
          focus = order[(order.indexOf(focus) + 1) % order.length]!;
        } else if (up || down || pageUp || pageDown || sideways) {
          const sign = up || pageUp || matchesKey(data, "left") ? -1 : 1, paged = pageUp || pageDown;
          if (focus === "roster") moveMember(at + sign * (sideways ? 1 : paged ? cardsPerRow * 2 : cardsPerRow));
          else if (sideways) return;
          else if (focus === "posts") selectPost(postIndex(posts()) + sign * (paged ? Math.max(1, postsRoom - 1) : 1));
          else { messageTail = false; messageScroll = Math.max(0, messageScroll + sign * (paged ? Math.max(1, messageRoom - 1) : 1)); }
        } else if (keybindings.matches(data, "tui.select.confirm")) {
          if (focus === "roster") { const name = current.name.toLowerCase(); filter = filter === name ? undefined : name; follow = true; selectedSeq = undefined; messageScroll = 0; postsScroll = 0; }
          else { hidden = !hidden; if (hidden && focus === "message") focus = "posts"; }
        } else if (matchesKey(data, "space")) { hidden = false; expanded = !expanded; }
        else if (matchesKey(data, "p")) {
          const authors = [...new Set(view.messages.map((message) => message.workerId.toLowerCase()))];
          const index = filter === undefined ? -1 : authors.indexOf(filter);
          filter = index + 1 < authors.length ? authors[index + 1] : undefined;
          follow = true; selectedSeq = undefined; messageScroll = 0; postsScroll = 0;
        } else if (matchesKey(data, "f")) { follow = !follow; selectedSeq = follow ? undefined : posts()[postIndex(posts())]?.seq; }
        else if (matchesKey(data, "z")) zoom = !zoom;
        else if (matchesKey(data, "/")) { if (focus === "roster") edit("members", "members /", memberQuery); else edit("posts", "/", query); }
        else if (matchesKey(data, "i")) showDetails = !showDetails;
        else if (matchesKey(data, "g")) { graphOn = !graphOn; live(); if (graphOn) { hidden = false; transcriptOn = false; syncTranscript(); } messageScroll = 0; }
        else if (matchesKey(data, "t")) {
          graphOn = false; live();
          transcriptOn = !transcriptOn;
          if (transcriptOn) { hidden = false; focus = "message"; messageTail = true; } else { messageScroll = 0; messageTail = false; }
          syncTranscript();
        } else if ((matchesKey(data, "a") || matchesKey(data, "d")) && target?.parked.length && source.decide) {
          const taskId = target.parked[0]!.taskId;
          if (matchesKey(data, "a")) { approving = taskId; approvingKey = target.id; seenEnd = false; commandScroll = 0; }
          else act(`Denied swarm:${taskId}`, () => source.decide!(taskId, false));
        } else if (matchesKey(data, "x") && current.worker?.active) confirming = current.key;
        else if (matchesKey(data, "@") || data === "@") edit("post", "post as user: ", current.coordinator ? "@coordinator " : `@${current.name} `);
        else if (matchesKey(data, "n") && (current.worker?.active || current.coordinator)) act(`Nudged ${flat(current.name)}`, () => source.nudge(current.key));
        else if (matchesKey(data, "c") && (current.worker?.active || current.coordinator)) act(`Compacting ${flat(current.name)}`, () => source.compact(current.key));
        else return;
        tui.requestRender();
      },
      invalidate() {},
      dispose() { closed = true; syncTranscript(); pause(); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" }, blocked: { kind: "question", message: "Inspect swarm board" } });
}
