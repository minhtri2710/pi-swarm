import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, getTerminalColorMode, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { DIAGRAM_FALLBACK, drawGraph } from "./graph.ts";
import { renderHeaderBee, renderMemberBee, tintMember, type MemberBeeState } from "./sprites.ts";
import { formatElapsed } from "@minhtri2710/pi-durable-shared/status";
import { contextLevel, contextPercent, formatClock, formatCost, formatRelativeAge, formatTokens, reaches, sumUsage, usageText, type SwarmOverview, type WorkerUsage } from "./swarm-utils.ts";

type PaneCall = { taskId: number; command: string; reason: string };
/** `status` is what the worker is doing as the coordinator reads it ("working", "waiting", "paused", "failed", "stopped"); `active`: it can still be stopped; `lastReadSeq`: its board read cursor; `usage`: its spend and context. */
type PaneWorker = { id: string; name: string; status: string; active: boolean; model: string; branch?: string; lastError?: string; parked: readonly PaneCall[]; parkedReason?: string; joined?: number; lastPostSeq?: number; lastReadSeq?: number; usage?: WorkerUsage; blind?: boolean };
type PaneMessage = { seq: number; workerId: string; text: string; mentions: readonly string[]; timestamp?: string; kind?: string; ungrounded?: boolean; sha?: string; verdict?: "pass" | "fail" };
export type PaneVerification = { state: "verified" | "failed" | "stale" | "unverified"; headSha?: string; verifiedSha?: string; verifier?: string; verdict?: "pass" | "fail"; ungrounded?: boolean };
/** The stall monitor: when its rules last ran, and whether its timer sleeps until the next post. */
type PaneMonitor = { lastCheck?: string; asleep: boolean };
export type PaneView = { title?: string; overview?: SwarmOverview; coordinatorModel?: string; coordinatorStatus?: "working" | "waiting"; coordinatorLastReadSeq?: number; monitor?: PaneMonitor; verification?: PaneVerification; workers: PaneWorker[]; messages: PaneMessage[] };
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

const COORDINATOR = "coordinator";
const CARD_WIDTH = 24, CARD_GAP = 1, BAR_WIDTH = 10, REPLAY_STEP_MS = 500;
/** Lines the posts and the message need to be of any use; the overview and the roster give way before them. */
const FLEX_MIN = 8;
/** Stands for a divider rule in a list of body lines. */
const DIVIDER = "\u0000divider";
type Focus = "roster" | "posts" | "message";
type Member = { key: string; name: string; coordinator: boolean; state: MemberBeeState; model?: string; hue: number; worker?: PaneWorker };

/** Text from the board or a worker for one terminal line: control characters and runs of whitespace flattened. */
const flat = (text: string) => replaceControlCharacters(text).replace(/\s+/g, " ").trim();
/** Untrusted text as lines with no control character: newlines split first, since replacing them would join the lines. */
const linesOf = (text: string) => text.split("\n").map((line) => replaceControlCharacters(line));
const wrap = (text: string, width: number) => wrapTextWithAnsi(text, Math.max(1, width));
const clip = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "…", true);
const workerState = (worker: PaneWorker): MemberBeeState => {
  if (worker.parked.length) return "approval";
  if (worker.status === "working" && worker.parkedReason) return "waiting";
  return worker.status === "working" || worker.status === "paused" || worker.status === "failed" || worker.status === "stopped" ? worker.status : "waiting";
};
/** When a member last posted, as its card says. */
const postedNote = (post: PaneMessage | undefined) => {
  if (!post) return "no posts yet";
  return post.timestamp ? `posted ${formatRelativeAge(post.timestamp)}` : `posted #${post.seq}`;
};
const STATE_LABEL: Record<MemberBeeState, [string, string, string]> = {
  working: ["●", "working", "success"], waiting: ["○", "waiting", "muted"], approval: ["!", "approval", "warning"], paused: ["‖", "paused", "warning"], failed: ["✗", "failed", "error"], stopped: ["○", "stopped", "dim"],
};

/** The virtual coordinator first, then the workers. */
function membersOf(view: PaneView): Member[] {
  return [
    { key: COORDINATOR, name: COORDINATOR, coordinator: true, state: view.coordinatorStatus === "working" ? "working" : "waiting", model: view.coordinatorModel, hue: 0 },
    ...view.workers.map((worker, index): Member => ({ key: worker.id, name: worker.name, coordinator: false, state: workerState(worker), model: worker.model, hue: index, worker })),
  ];
}

/** The roster's groups in order; the coordinator leads Active whatever its state, and a failed worker stays there to be seen to. */
const ROSTER_GROUPS = [["active", "Active"], ["standing", "Standing by"], ["retired", "Retired"]] as const;
type RosterGroup = (typeof ROSTER_GROUPS)[number][0];
const rosterGroup = (member: Pick<Member, "coordinator" | "state">): RosterGroup => member.coordinator ? "active" : member.state === "stopped" ? "retired" : member.state === "waiting" ? "standing" : "active";
/** `members` by roster group, keeping their order within a group, that match `query` by name or model, ignoring case. */
export function rosterOrder<T extends Pick<Member, "coordinator" | "state" | "name" | "model">>(members: readonly T[], query = ""): { group: RosterGroup; label: string; members: T[] }[] {
  const needle = query.trim().toLowerCase();
  const found = members.filter((member) => !needle || member.name.toLowerCase().includes(needle) || !!member.model?.toLowerCase().includes(needle));
  return ROSTER_GROUPS.map(([group, label]) => ({ group, label, members: found.filter((member) => rosterGroup(member) === group) })).filter((entry) => entry.members.length);
}

/** The newest post of `member`: for a worker, since it joined, as an earlier post under its name is a predecessor's. */
const lastPostOf = (view: PaneView, member: Member) => view.messages.findLast((message) => message.seq > (member.worker?.joined ?? 0) && message.workerId.toLowerCase() === member.name.toLowerCase());

type Fg = (color: string, text: string) => string;
/** Lightweight highlighting of an already sanitized line: `code` spans and @mentions. */
const highlight = (line: string, fg: Fg) => line.replace(/(`[^`]+`)|(?<!\w)(@[a-z0-9_-]+)/gi, (match, code) => code ? fg("success", match) : fg("accent", match));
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
      : verification.state === "stale" ? "warning"
        : "dim";
  const who = verification.verifier ? flat(verification.verifier) : "verifier";
  const shaSource = verification.state === "stale" ? (verification.verifiedSha ?? verification.headSha) : (verification.headSha ?? verification.verifiedSha);
  const sha = shaSource ? `@${flat(shaSource).slice(0, 7)}` : undefined;
  const status = verification.state === "verified" ? "pass"
    : verification.state === "failed" ? "fail"
      : verification.state === "stale"
        ? (verification.headSha && verification.verifiedSha ? `stale → @${flat(verification.headSha).slice(0, 7)}` : "stale")
        : "unverified";
  const main = fg(color, [who, sha, status].filter(Boolean).join(" · "));
  return verification.ungrounded ? `${main} ${fg("warning", "[ungrounded]")}` : main;
}

const CTX_BAR = 3;
const CTX_COLOR = { ok: "success", warn: "warning", full: "error" } as const;
/** The context bar and percent, green, yellow above 60%, red above 85%; `-` while the context is unknown. */
function contextBar(percent: number | undefined, fg: Fg = (_color, text) => text): string {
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
const keys = (keybindings: KeybindingsManager, id: Parameters<KeybindingsManager["getKeys"]>[0]) => keybindings.getKeys(id).join("/");

/**
 * The swarm board: an overlay with the header, the overview of task groups, the roster of members, the posts and the
 * selected post or transcript, and the approval and stop controls over the selected (or first parked) worker.
 * Tab moves between the roster, posts and message; a/d allow or deny a parked call (a shows the whole command and
 * allows it only once its end was on screen), x then y stops the worker. A "new" rule marks the first post the selected
 * member had not read when the pane opened; / searches the posts, g shows who mentions whom in place of the whole body.
 */
export async function openSwarmPane(ctx: ExtensionContext, source: PaneSource) {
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
    const mode = getTerminalColorMode();
    let focus: Focus = "posts", selectedKey = COORDINATOR, filter: string | undefined, follow = true, zoom = false, hidden = false, expanded = false, transcriptOn = false;
    let selectedSeq: number | undefined, postsScroll = 0, messageScroll = 0, messageTail = false, rosterScroll = 0, note = "", closed = false;
    let transcript: string[] | undefined, transcriptOf: string | undefined, confirming: string | undefined;
    // The parked call whose whole command is shown for a y/n, its worker, its own scroll, and whether its last line has been on screen.
    let approving: number | undefined, approvingKey: string | undefined, seenEnd = false, commandScroll = 0;
    let postsRoom = 1, messageRoom = 1, commandRoom = 1, cardsPerRow = 1;
    // The search query, whether keys go to it, and whether the mention graph replaces the body below the header.
    let query = "", typing = false, graphOn = false;
    // The post being written after @, posted as `user` on enter; undefined while none is.
    let draft: string | undefined;
    // The roster's own search, whether keys go to it, and whether the Retired group shows its cards.
    let memberQuery = "", memberTyping = false, showRetired = false;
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
    const readAt = new Map<string, number>([...(view.coordinatorLastReadSeq === undefined ? [] : [[COORDINATOR, view.coordinatorLastReadSeq] as const]), ...view.workers.flatMap((worker) => worker.lastReadSeq === undefined ? [] : [[worker.id, worker.lastReadSeq] as const])]);

    const members = () => membersOf(view);
    const groups = () => rosterOrder(members(), memberQuery);
    /** The members the roster shows cards for, in its order: what the arrows move through. */
    const shownMembers = () => groups().flatMap((entry) => entry.group === "retired" && !showRetired ? [] : entry.members);
    const keepSelectionShown = () => { const shown = shownMembers(); if (shown.length && !shown.some((member) => member.key === selectedKey)) selectedKey = shown[0]!.key; syncTranscript(); };
    const selected = () => members().find((member) => member.key === selectedKey) ?? members()[0]!;
    const filterWorker = (name: string) => {
      const lower = name.toLowerCase();
      const worker = view.workers.find((item) => item.status !== "stopped" && item.name.toLowerCase() === lower) ?? view.workers.findLast((item) => item.name.toLowerCase() === lower);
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

    const overviewBlock = (groupCap: number, inner: number): string[] => {
      const overview = view.overview;
      if (!overview) return [];
      const done = overview.groups.reduce((sum, group) => sum + group.done, 0), total = overview.groups.reduce((sum, group) => sum + group.total, 0);
      const out = [fg("accent", `  Overview · ${done} of ${total} tasks done`), "  " + flat(overview.goal)];
      if (overview.subtitle) out.push("  " + fg("dim", flat(overview.subtitle)));
      const titleWidth = Math.max(8, Math.min(28, Math.floor(inner / 3)));
      for (const group of overview.groups.slice(0, groupCap)) {
        const complete = group.total > 0 && group.done === group.total;
        const filled = group.total ? Math.round((group.done / group.total) * BAR_WIDTH) : 0;
        const bar = fg(complete ? "success" : "accent", "█".repeat(filled)) + fg("dim", "░".repeat(BAR_WIDTH - filled));
        const who = (group.assignees ?? []).map((name) => {
          const worker = view.workers.find((item) => item.name.toLowerCase() === name.toLowerCase());
          return worker ? `${flat(name)} ${workerState(worker) === "approval" ? "awaiting approval" : workerState(worker)}` : flat(name);
        }).join(", ");
        out.push(`  ${fg(complete ? "success" : "warning", complete ? "✓" : "●")} ${clip(flat(group.title), titleWidth)} ${bar} ${group.done}/${group.total}${who ? ` ${fg("dim", who)}` : ""}`);
      }
      if (overview.groups.length > groupCap) out.push(fg("dim", `    +${overview.groups.length - groupCap} more groups`));
      return out;
    };
    /** Lines `overviewBlock` gives for `groupCap` groups. */
    const overviewSize = (groupCap: number) => view.overview ? 2 + (view.overview.subtitle ? 1 : 0) + Math.min(groupCap, view.overview.groups.length) + (view.overview.groups.length > groupCap ? 1 : 0) : 0;

    /** Lines a card takes: a fourth for the usage once a worker has one. */
    const cardLines = () => view.workers.some((worker) => worker.usage) ? 4 : 3;
    /** A card is the bee's two rows beside the name and status, what the member last did, then its usage, if any worker has one. */
    const cardOf = (member: Member, active: boolean): string[] => {
      const sprite = renderMemberBee({ hueIndex: member.hue, state: member.state, isCoordinator: member.coordinator }, mode);
      const [mark, label, color] = STATE_LABEL[member.state];
      const chosen = member.key === selectedKey;
      const name = `${chosen ? "▸" : " "}${member.coordinator ? "♛ " : ""}${flat(member.name)}`;
      const post = lastPostOf(view, member);
      const detail = member.worker?.lastError && (member.state === "failed" || member.state === "paused")
        ? fg(member.state === "failed" ? "error" : "warning", flat(member.worker.lastError))
        : member.worker?.parkedReason && member.state === "waiting"
          ? fg("dim", `parked: ${flat(member.worker.parkedReason)}`)
          : fg("dim", postedNote(post));
      const textWidth = CARD_WIDTH - 7;
      return [
        `${sprite[0]} ${active && chosen ? fg("accent", clip(name, textWidth)) : clip(name, textWidth)}`,
        `${sprite[1]} ${fg(color, clip(`${mark} ${label}`, textWidth))}`,
        detail,
        ...(cardLines() === 4 ? [member.worker?.usage ? usageLine(member.worker.usage, CARD_WIDTH, fg) : ""] : []),
      ];
    };
    /** The roster as rows: a group's first row carries its heading, a collapsed Retired is its heading alone. */
    const rosterRows = (inner: number) => {
      cardsPerRow = Math.max(1, Math.floor((inner + CARD_GAP) / (CARD_WIDTH + CARD_GAP)));
      return groups().flatMap(({ group, label, members: inGroup }) => {
        const collapsed = group === "retired" && !showRetired;
        const heading = `${label} · ${inGroup.length}${group === "retired" ? ` · r ${collapsed ? "shows" : "hides"}` : ""}`;
        if (collapsed) return [{ heading, cards: [] as Member[] }];
        return Array.from({ length: Math.ceil(inGroup.length / cardsPerRow) }, (_, row) => ({ heading: row ? undefined : heading, cards: inGroup.slice(row * cardsPerRow, (row + 1) * cardsPerRow) }));
      });
    };
    /** The stall monitor's line under the roster title: when it last checked; it runs rules, never a model. */
    const monitorRow = () => view.monitor ? [fg("dim", `  ◇ monitor · ${view.monitor.lastCheck ? `last check ${formatRelativeAge(view.monitor.lastCheck)}` : "no check yet"}${view.monitor.asleep ? " · asleep until a post" : ""} · rule-based · 0 model calls`)] : [];
    const rowHeight = (row: { heading?: string; cards: readonly Member[] }) => (row.heading ? 1 : 0) + (row.cards.length ? cardLines() : 0);
    /** Lines the tallest run of `count` roster rows takes. */
    const rosterHeight = (count: number, inner: number) => {
      const rows = rosterRows(inner).map(rowHeight);
      return Math.max(1, ...rows.map((_, start) => rows.slice(start, start + count).reduce((sum, height) => sum + height, 0)));
    };
    const rosterBlock = (count: number, inner: number): string[] => {
      const all = members(), rows = rosterRows(inner);
      const selectedRow = Math.max(0, rows.findIndex((row) => row.cards.some((member) => member.key === selectedKey)));
      const visible = Math.max(1, Math.min(count, rows.length));
      rosterScroll = Math.max(0, Math.min(rosterScroll, rows.length - visible));
      if (selectedRow < rosterScroll) rosterScroll = selectedRow;
      if (selectedRow >= rosterScroll + visible) rosterScroll = selectedRow - visible + 1;
      const waiting = all.filter((member) => member.state === "waiting").length;
      const models = [...new Set(all.flatMap((member) => member.model ? [flat(member.model)] : []))];
      const spent = view.workers.some((worker) => worker.usage) ? ` · ${usageText(sumUsage(view.workers.map((worker) => worker.usage)))}` : "";
      const out = [section(`Roster · ${all.length} members, ${waiting} waiting${spent}${models.length ? ` · ${models.join(", ")}` : ""}${memberQuery ? ` · matching "${flat(memberQuery)}"` : ""}`, focus === "roster"), ...monitorRow()];
      if (!rows.length) out.push(fg("dim", "  No members match."));
      for (const row of rows.slice(rosterScroll, rosterScroll + visible)) {
        if (row.heading) out.push(fg("muted", `  ${row.heading}`));
        const cards = row.cards.map((member) => cardOf(member, focus === "roster"));
        if (cards.length) for (let line = 0; line < cardLines(); line++) out.push(cards.map((card) => clip(card[line]!, CARD_WIDTH)).join(" ".repeat(CARD_GAP)));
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
        const active = index === at && focus === "posts";
        const prefix = `${index === at ? ">" : " "} #${message.seq} ${message.timestamp ? formatClock(message.timestamp) : "--:--"} ${flat(message.workerId)}`;
        const tags = postTags(message, fg);
        const body = flat(message.text);
        const line = tags
          ? `${active ? fg("accent", prefix) : prefix} ${tags} ${active ? fg("accent", body) : body}`
          : active ? fg("accent", `${prefix} ${body}`) : `${prefix} ${body}`;
        out.push(line);
      }
      if (!list.length) out.push(fg("dim", query ? "  No posts match." : "  No posts."));
      return out;
    };

    const messageBlock = (height: number, inner: number): string[] => {
      messageRoom = Math.max(1, height - 1);
      let title: string, content: string[];
      if (graphOn) {
        const shown = replayAt === undefined ? view.messages : view.messages.slice(0, replayAt), last = shown.at(-1);
        const edges = mentionGraph(shown), most = Math.max(1, ...edges.map((edge) => edge.count));
        const width = Math.min(16, Math.max(4, ...edges.flatMap((edge) => [visibleWidth(flat(edge.from)), visibleWidth(flat(edge.to))])));
        // A name in its member's hue; @all and a name no member has stay dim.
        const cell = (name: string) => {
          const member = members().find((item) => item.name.toLowerCase() === name), shown = clip(flat(name), width);
          return (member ? tintMember(shown, { hueIndex: member.hue, isCoordinator: member.coordinator }, mode) : fg("dim", shown)) + " ".repeat(Math.max(0, width - visibleWidth(shown)));
        };
        title = `Mentions · ${edges.length} pairs · ${replayAt === undefined ? "Live" : `Replay ${replayAt}/${view.messages.length}${last ? ` · #${last.seq}` : ""}${player ? " · playing" : ""}`}`;
        const rows = edges.map((edge) => {
          const filled = Math.max(1, Math.round((edge.count / most) * BAR_WIDTH));
          return `${cell(edge.from)} → ${cell(edge.to)} ${fg("accent", "█".repeat(filled))}${fg("dim", "░".repeat(BAR_WIDTH - filled))} ${edge.count}`;
        });
        // The diagram sits above the rows in the room they leave; names in each member's hue, @all as the broadcast box.
        const painted = members().map((member) => ({ name: flat(member.name), paint: (text: string) => tintMember(text, { hueIndex: member.hue, isCoordinator: member.coordinator }, mode) }));
        const diagram = edges.length ? drawGraph(edges.map((edge) => ({ ...edge, from: flat(edge.from), to: flat(edge.to) })), painted, inner - 2, messageRoom - rows.length - 1) : [];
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
      const last = Math.max(0, content.length - messageRoom);
      if (transcriptOn && messageTail) messageScroll = last;
      messageScroll = Math.max(0, Math.min(messageScroll, last));
      if (transcriptOn && messageScroll >= last) messageTail = true;
      return [section(title, focus === "message"), ...Array.from({ length: messageRoom }, (_, index) => content[messageScroll + index] === undefined ? "" : "  " + content[messageScroll + index])];
    };

    /** The whole command of a parked call, wrapped and never cut: what y allows is every line of it. */
    const commandBlock = (height: number, inner: number, worker: PaneWorker): string[] => {
      const call = worker.parked[0]!;
      const shown = linesOf(call.command).flatMap((line) => wrap(line, inner - 2));
      commandRoom = Math.max(1, height - 1);
      commandScroll = Math.max(0, Math.min(commandScroll, shown.length - commandRoom));
      seenEnd ||= commandScroll + commandRoom >= shown.length;
      return [fg("warning", `▸ Command swarm:${call.taskId} · ${flat(worker.name)} · lines ${commandScroll + 1}-${Math.min(shown.length, commandScroll + commandRoom)} of ${shown.length}`), ...Array.from({ length: commandRoom }, (_, index) => shown[commandScroll + index] === undefined ? "" : "  " + shown[commandScroll + index])];
    };

    const pad = (lines: string[], height: number) => [...lines.slice(0, height), ...Array.from({ length: Math.max(0, height - lines.length) }, () => "")];

    return {
      render(width: number): string[] {
        const inner = Math.max(1, width - 4);
        const border = (text: string) => fg("borderAccent", text);
        const row = (text: string) => `${border("│")} ${clip(text, inner)} ${border("│")}`;
        const rule = () => border(`├${"─".repeat(inner + 2)}┤`);
        const height = Math.max(16, Math.floor(tui.terminal.rows * 0.96) - 2);
        const all = members(), current = selected(), target = approvalTarget(), next = target?.parked[0];
        const asking = next !== undefined && target !== undefined && approving === next.taskId && approvingKey === target.id;
        const waiting = view.workers.reduce((count, worker) => count + worker.parked.length, 0);

        const list = posts(), at = postIndex(list), post = list[at];
        const bee = renderHeaderBee(mode, all.every((member) => member.state === "waiting" || member.state === "stopped"));
        const heading = `Swarm board${view.title ? ` "${flat(view.title)}"` : ""} · ${view.messages.length} posts · follow: ${follow ? "on" : "off"}`;
        const text = [fg("accent", heading), waiting ? fg("warning", `${waiting} awaiting approval`) : fg("dim", `coordinator ${all[0]!.state}${view.coordinatorModel ? ` · ${flat(view.coordinatorModel)}` : ""}`), view.verification ? verificationLine(view.verification, fg) : "", ""];
        const top = [border(`╭${"─".repeat(inner + 2)}╮`), ...bee.map((line, index) => row(`${line}  ${text[index] ?? ""}`)), rule()];

        const keyHints = ["tab switch pane", focus === "roster" ? "enter filter posts" : hidden ? "enter show message" : "enter hide message", "space expand", "p filter", "/ search", "f follow", "z zoom", groups().some((entry) => entry.group === "retired") ? `r ${showRetired ? "hide" : "show"} retired` : "", transcriptOn ? "t message" : "t transcript", graphOn ? "←/→ replay · space play · l live · g board" : "g graph", next && source.decide ? "a/d allow/deny" : "", "@ post", current.worker?.active || current.coordinator ? "n nudge · c compact" : "", current.worker?.active ? "x stop" : "", `${keys(keybindings, "tui.select.cancel")} ${zoom ? "back" : "close"}`].filter(Boolean).join(" · ");
        let hint = fg("dim", keyHints);
        if (asking) hint = fg("warning", `Allow swarm:${next.taskId}? The whole command is above: ${keys(keybindings, "tui.select.pageDown")} to its end, then y allows · any other key goes back`);
        else if (confirming && confirming === current.key) hint = fg("warning", `Stop worker ${flat(current.name)}? y/n`);
        else if (draft !== undefined) hint = fg("accent", `post as user: ${flat(draft)}▏ · enter posts · ${keys(keybindings, "tui.select.cancel")} cancels`);
        else if (typing) hint = fg("accent", `/${flat(query)}▏ · enter keeps · ${keys(keybindings, "tui.select.cancel")} clears`);
        else if (memberTyping) hint = fg("accent", `members /${flat(memberQuery)}▏ by name or model · enter keeps · ${keys(keybindings, "tui.select.cancel")} clears`);
        const bottom = [rule()];
        if (note) bottom.push(row(fg("dim", flat(note))));
        if (next && source.decide) bottom.push(row(fg("warning", `swarm:${next.taskId} waits: ${flat(next.command)}`)));
        bottom.push(row(fg("dim", post ? `Post ${at + 1}/${list.length} (seq #${post.seq} by ${flat(post.workerId)}${post.timestamp ? ` at ${formatClock(post.timestamp, true)}, ${formatRelativeAge(post.timestamp)}` : ""})` : "No posts")));
        bottom.push(...wrapTextWithAnsi(hint, inner).map(row), border(`╰${"─".repeat(inner + 2)}╯`));

        const room = Math.max(4, height - top.length - bottom.length);
        let middle: string[];
        if (asking) middle = commandBlock(room, inner, target);
        else if (graphOn) middle = messageBlock(room, inner);
        else if (zoom) {
          const fits = (count: number) => count <= rosterRows(inner).length && 1 + monitorRow().length + rosterHeight(count, inner) <= room;
          let count = 1;
          while (fits(count + 1)) count++;
          middle = focus === "roster" ? pad(rosterBlock(count, inner), room)
            : focus === "posts" || hidden ? postsBlock(room) : messageBlock(room, inner);
        } else {
          // The overview and the roster take what the posts and the message can spare; the overview goes whole before the last card row.
          const budget = room - FLEX_MIN;
          let groups = view.overview?.groups.length ?? 0, cards = Math.min(rosterRows(inner).length, 3), overviewOn = !!view.overview;
          const used = () => (overviewOn ? overviewSize(groups) + 1 : 0) + 1 + monitorRow().length + rosterHeight(cards, inner) + 1;
          while (used() > budget) { if (groups > 2) groups--; else if (cards > 1) cards--; else if (groups > 0) groups--; else if (overviewOn) overviewOn = false; else break; }
          const upper = [...(overviewOn ? [...overviewBlock(groups, inner), DIVIDER] : []), ...rosterBlock(cards, inner), DIVIDER];
          const rest = Math.max(4, room - upper.length);
          const postsHeight = expanded ? 3 : Math.max(3, Math.min(rest - 4, Math.floor(rest * 0.4)));
          const lower = hidden ? postsBlock(rest) : [...postsBlock(postsHeight), DIVIDER, ...messageBlock(rest - postsHeight - 1, inner)];
          middle = pad([...upper, ...lower], room);
        }
        return [...top, ...middle.map((line) => line === DIVIDER ? rule() : row(line)), ...bottom];
      },
      handleInput(data: string): void {
        const current = selected(), target = approvalTarget();
        if (approving !== undefined) {
          const taskId = approving, live = target?.id === approvingKey && target?.parked[0]?.taskId === taskId && !!source.decide, yes = matchesKey(data, "y") && live;
          if (keybindings.matches(data, "tui.select.pageUp")) commandScroll = Math.max(0, commandScroll - commandRoom);
          else if (keybindings.matches(data, "tui.select.pageDown")) commandScroll += commandRoom;
          else if (yes && !seenEnd) note = "Read the command to its end before allowing it.";
          else {
            approving = undefined; approvingKey = undefined; commandScroll = 0;
            if (yes) act(`Allowed swarm:${taskId}`, () => source.decide!(taskId, true));
          }
          tui.requestRender();
          return;
        }
        if (draft !== undefined) {
          if (keybindings.matches(data, "tui.select.cancel")) draft = undefined;
          else if (matchesKey(data, "enter")) {
            const text = draft.trim();
            draft = undefined;
            if (text) act("Posted", () => source.post(text));
          } else if (matchesKey(data, "backspace")) draft = draft.slice(0, -1);
          else {
            const text = decodePrintableKey(data) ?? data;
            if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return;
            draft += text;
          }
          tui.requestRender();
          return;
        }
        if (typing) {
          if (keybindings.matches(data, "tui.select.cancel")) { query = ""; typing = false; }
          else if (matchesKey(data, "enter")) typing = false;
          else if (matchesKey(data, "backspace")) query = query.slice(0, -1);
          else {
            const text = decodePrintableKey(data) ?? data;
            if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return;
            query += text;
          }
          follow = true; selectedSeq = undefined; postsScroll = 0;
          tui.requestRender();
          return;
        }
        if (memberTyping) {
          if (keybindings.matches(data, "tui.select.cancel")) { memberQuery = ""; memberTyping = false; }
          else if (matchesKey(data, "enter")) memberTyping = false;
          else if (matchesKey(data, "backspace")) memberQuery = memberQuery.slice(0, -1);
          else {
            const text = decodePrintableKey(data) ?? data;
            if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return;
            memberQuery += text;
          }
          rosterScroll = 0;
          keepSelectionShown();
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
        } else if (matchesKey(data, "enter")) {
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
        else if (matchesKey(data, "/")) { if (focus === "roster") memberTyping = true; else typing = true; }
        else if (matchesKey(data, "r") && groups().some((entry) => entry.group === "retired")) { showRetired = !showRetired; keepSelectionShown(); }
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
        else if (matchesKey(data, "@") || data === "@") draft = current.coordinator ? "@coordinator " : `@${current.name} `;
        else if (matchesKey(data, "n") && (current.worker?.active || current.coordinator)) act(`Nudged ${flat(current.name)}`, () => source.nudge(current.key));
        else if (matchesKey(data, "c") && (current.worker?.active || current.coordinator)) act(`Compacting ${flat(current.name)}`, () => source.compact(current.key));
        else return;
        tui.requestRender();
      },
      invalidate() {},
      dispose() { closed = true; syncTranscript(); pause(); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: "96%", minWidth: 60, maxHeight: "96%", margin: 1 } });
}

/** One member in the triage: the stall rules that hold for it, every member that waits on it, and where it stands. */
export type TriageMember = { key: string; name: string; status: string; active: boolean; rules: readonly string[]; waiters: readonly string[]; usage?: WorkerUsage; contextPercent?: number; lastReadSeq: number; unread: number; lastPost?: Pick<PaneMessage, "seq" | "text" | "timestamp">; parkedReason?: string };
/** `stall`: the open stall, the member it is about and since when; `members`: the coordinator, then each live worker. */
export type TriageView = { stall?: { subject: string; text: string; since: string }; members: TriageMember[] };
/** What the triage reads and does; each action resolves to a short result for its note. */
export type TriageSource = Pick<PaneSource, "subscribe" | "watchTranscript" | "stop" | "nudge" | "compact"> & {
  load(): Promise<TriageView>;
  /** Hands the member its unread posts that name it, as one input. */
  deliver(key: string): Promise<string>;
};
/** The members in triage order: the stall's subject, then those with a rule that holds, then the rest, each in view order. */
export function triageOrder<T extends Pick<TriageMember, "name" | "rules">>(members: readonly T[], subject?: string): T[] {
  const rank = (member: T) => member.name.toLowerCase() === subject?.toLowerCase() ? 0 : member.rules.length ? 1 : 2;
  return [...members].sort((a, b) => rank(a) - rank(b));
}

/**
 * The stall triage: the open stall and how long it has held, then each member with the rules that fired for it, how
 * many wait on it, its context, read cursor and last post. On the selected member u delivers its unread posts, n nudges
 * it, c compacts its context, x then y stops a worker, t shows a worker's transcript.
 */
export async function openTriagePane(ctx: ExtensionContext, source: TriageSource) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The stall triage requires interactive mode; use /swarm status.", "error");
    return;
  }
  let view = await source.load();
  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    const fg: Fg = (color, text) => theme.fg(color as never, text);
    let selectedKey = triageOrder(view.members, view.stall?.subject)[0]?.key, note = "", closed = false, confirming: string | undefined;
    let memberScroll = 0, memberRoom = 1;
    let transcriptOn = false, transcript: string[] | undefined, transcriptScroll = 0, transcriptTail = true, transcriptRoom = 1, lastInner = 56;
    let stopTranscript: (() => void) | undefined, watchedKey: string | undefined;
    const ordered = () => triageOrder(view.members, view.stall?.subject);
    const selected = () => view.members.find((member) => member.key === selectedKey) ?? ordered()[0];
    const wrapTranscript = (inner: number) => transcript ? transcript.flatMap((line) => linesOf(line).flatMap((part) => wrap(highlight(part, fg), inner - 2))) : [fg("dim", "Loading...")];
    const syncTranscript = () => {
      const member = selected(), want = !closed && transcriptOn && member && member.key !== COORDINATOR ? member.key : undefined;
      if (want === watchedKey) return;
      stopTranscript?.(); stopTranscript = undefined; transcript = undefined; transcriptScroll = 0; transcriptTail = true; watchedKey = want;
      if (want === undefined) return;
      stopTranscript = source.watchTranscript(want, (update) => {
        if (watchedKey !== want) return;
        transcript = "lines" in update ? update.lines.flatMap((line) => line.split("\n")) : [`Could not load the transcript: ${update.error instanceof Error ? update.error.message : String(update.error)}`];
        tui.requestRender();
      });
    };
    let reloading = false, reloadAgain = false;
    const reload = () => {
      if (reloading) { reloadAgain = true; return; }
      reloading = true;
      void source.load().then((next) => {
        if (closed) return;
        view = next;
        const list = ordered();
        if (!view.members.some((member) => member.key === selectedKey)) { selectedKey = list[0]?.key; memberScroll = 0; transcriptScroll = 0; transcriptTail = true; }
        memberScroll = Math.max(0, Math.min(memberScroll, Math.max(0, list.length - memberRoom)));
        if (confirming && !view.members.find((member) => member.key === confirming)?.active) confirming = undefined;
        syncTranscript();
        tui.requestRender();
      }).catch((error) => { if (!closed) { note = `Reload failed: ${error instanceof Error ? error.message : String(error)}`; tui.requestRender(); } })
        .finally(() => { reloading = false; if (reloadAgain && !closed) { reloadAgain = false; reload(); } });
    };
    const unsubscribe = source.subscribe(reload);
    const act = (label: string, run: () => Promise<string | void>) => {
      note = `${label}...`;
      void run().then((result) => { note = result ? `${label}: ${result}` : label; }, (error) => { note = `${label} failed: ${error instanceof Error ? error.message : String(error)}`; }).finally(() => { reload(); tui.requestRender(); });
    };
    const memberLines = (member: TriageMember, chosen: boolean): string[] => {
      const percent = member.usage ? contextPercent(member.usage) : member.contextPercent;
      const status = member.parkedReason && member.status === "working" ? "waiting" : member.status;
      const parked = member.parkedReason ? fg("dim", ` · parked: ${flat(member.parkedReason)}`) : "";
      const post = member.lastPost ? `last #${member.lastPost.seq}${member.lastPost.timestamp ? ` ${formatRelativeAge(member.lastPost.timestamp)}` : ""}: ${flat(member.lastPost.text)}` : "no posts yet";
      const head = `${chosen ? "▸" : " "} ${flat(member.name)} · ${status}${parked} · ctx ${contextBar(percent, fg)} · read #${member.lastReadSeq}${member.unread ? fg("warning", ` (${member.unread} unread)`) : ""} · ${fg("dim", post)}`;
      const why = member.rules.length ? fg("warning", member.rules.map(flat).join(" · ")) : fg("dim", "no rule fired");
      const waiters = member.waiters.length ? fg("accent", ` · ${member.waiters.length} waiting on it: ${member.waiters.map(flat).join(", ")}`) : "";
      return [chosen ? fg("accent", head) : head, `    ${why}${waiters}`];
    };
    return {
      render(width: number): string[] {
        const inner = Math.max(1, width - 4);
        lastInner = inner;
        const border = (text: string) => fg("borderAccent", text);
        const row = (text: string) => `${border("│")} ${clip(text, inner)} ${border("│")}`;
        const rule = () => border(`├${"─".repeat(inner + 2)}┤`);
        const height = Math.max(12, Math.floor(tui.terminal.rows * 0.9) - 2);
        const stall = view.stall, member = selected(), viewingTranscript = transcriptOn && !!member && member.key !== COORDINATOR;
        const heading = stall ? fg("warning", `⚠ stall @${flat(stall.subject)} for ${formatElapsed(Date.now() - Date.parse(stall.since))}: ${flat(stall.text)}`) : fg("success", "No open stall.");
        const keyHints = ["↑/↓ select", viewingTranscript ? `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll` : "", "u deliver unread", "n nudge", "c compact", member?.active ? "x stop" : "", member && member.key !== COORDINATOR ? (transcriptOn ? "t members" : "t transcript") : "", `${keys(keybindings, "tui.select.cancel")} close`].filter(Boolean).join(" · ");
        const hint = confirming && confirming === member?.key ? fg("warning", `Stop worker ${flat(member.name)}? y/n`) : fg("dim", keyHints);
        const bottom = [rule(), ...(note ? [row(fg("dim", flat(note)))] : []), ...wrapTextWithAnsi(hint, inner).map(row), border(`╰${"─".repeat(inner + 2)}╯`)];
        const room = Math.max(4, height - 4 - bottom.length);
        let body: string[], title = "Stall triage";
        if (viewingTranscript) {
          const lines = wrapTranscript(inner);
          transcriptRoom = Math.max(1, room - 1);
          const last = Math.max(0, lines.length - transcriptRoom);
          if (transcriptTail) transcriptScroll = last;
          transcriptScroll = Math.max(0, Math.min(transcriptScroll, last));
          if (transcriptScroll >= last) transcriptTail = true;
          const range = lines.length > transcriptRoom ? ` · lines ${transcriptScroll + 1}-${Math.min(lines.length, transcriptScroll + transcriptRoom)}/${lines.length}` : "";
          body = [fg("accent", `Transcript · ${flat(member.name)}${range}`), ...Array.from({ length: transcriptRoom }, (_, index) => lines[transcriptScroll + index] === undefined ? "" : "  " + lines[transcriptScroll + index])];
        } else {
          const list = ordered();
          memberRoom = Math.max(1, Math.floor(room / 2));
          const selectedIndex = Math.max(0, list.findIndex((item) => item.key === member?.key));
          const maxMemberScroll = Math.max(0, list.length - memberRoom);
          memberScroll = Math.max(0, Math.min(memberScroll, maxMemberScroll));
          if (selectedIndex < memberScroll) memberScroll = selectedIndex;
          if (selectedIndex >= memberScroll + memberRoom) memberScroll = selectedIndex - memberRoom + 1;
          memberScroll = Math.max(0, Math.min(memberScroll, maxMemberScroll));
          if (list.length > memberRoom) title = `Stall triage · ${memberScroll + 1}-${Math.min(list.length, memberScroll + memberRoom)}/${list.length}`;
          body = list.slice(memberScroll, memberScroll + memberRoom).flatMap((item) => memberLines(item, item.key === member?.key));
        }
        const top = [border(`╭${"─".repeat(inner + 2)}╮`), row(fg("accent", title)), row(heading), rule()];
        return [...top, ...[...body.slice(0, room), ...Array.from({ length: Math.max(0, room - body.length) }, () => "")].map(row), ...bottom];
      },
      handleInput(data: string): void {
        const member = selected();
        if (confirming) {
          const key = confirming;
          confirming = undefined;
          if (matchesKey(data, "y") && member?.key === key && member.active) act(`Stopping ${flat(member.name)}`, () => source.stop(key));
          tui.requestRender();
          return;
        }
        const list = ordered(), at = list.findIndex((item) => item.key === member?.key);
        const up = keybindings.matches(data, "tui.select.up"), down = keybindings.matches(data, "tui.select.down");
        const pageUp = keybindings.matches(data, "tui.select.pageUp"), pageDown = keybindings.matches(data, "tui.select.pageDown");
        const viewingTranscript = transcriptOn && !!member && member.key !== COORDINATOR;
        if (keybindings.matches(data, "tui.select.cancel")) { done(); return; }
        else if (viewingTranscript && (pageUp || pageDown)) {
          const lines = wrapTranscript(lastInner);
          const last = Math.max(0, lines.length - transcriptRoom);
          if (transcriptTail) transcriptScroll = last;
          transcriptTail = false;
          transcriptScroll = Math.max(0, Math.min(last, transcriptScroll + (pageUp ? -1 : 1) * Math.max(1, transcriptRoom - 1)));
          if (transcriptScroll >= last) transcriptTail = true;
        } else if (up || down || pageUp || pageDown) {
          const sign = up || pageUp ? -1 : 1, step = pageUp || pageDown ? Math.max(1, memberRoom - 1) : 1;
          const next = list[Math.max(0, Math.min(list.length - 1, at + sign * step))];
          if (next && next.key !== selectedKey) {
            selectedKey = next.key;
            if (transcriptOn) { transcriptTail = true; transcriptScroll = 0; }
          }
          syncTranscript();
        } else if (!member) return;
        else if (matchesKey(data, "u")) act(`Delivered to ${flat(member.name)}`, () => source.deliver(member.key));
        else if (matchesKey(data, "n")) act(`Nudged ${flat(member.name)}`, () => source.nudge(member.key));
        else if (matchesKey(data, "c")) act(`Compacting ${flat(member.name)}`, () => source.compact(member.key));
        else if (matchesKey(data, "x") && member.active) confirming = member.key;
        else if (matchesKey(data, "t") && member.key !== COORDINATOR) { transcriptOn = !transcriptOn; transcriptTail = true; transcriptScroll = 0; syncTranscript(); }
        else return;
        tui.requestRender();
      },
      invalidate() {},
      dispose() { closed = true; transcriptOn = false; syncTranscript(); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 60, maxHeight: "90%", margin: 1 } });
}
