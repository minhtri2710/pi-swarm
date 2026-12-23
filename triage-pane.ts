import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { paneFrame } from "@minhtri2710/pi-durable-shared/pane-frame";
import { formatElapsed } from "@minhtri2710/pi-durable-shared/status";
import { contextPercent, formatRelativeAge, type WorkerUsage } from "./swarm-utils.ts";
import { COORDINATOR, type Fg, type PaneMessage, type PaneSource, contextBar, flat, highlight, keys, linesOf, wrap } from "./pane.ts";

/** One member in the triage: the stall rules that hold for it, every member that waits on it, and where it stands. */
export type TriageMember = {
  key: string;
  name: string;
  status: string;
  active: boolean;
  rules: readonly string[];
  waiters: readonly string[];
  usage?: WorkerUsage;
  contextPercent?: number;
  lastReadSeq: number;
  unread: number;
  lastPost?: Pick<PaneMessage, "seq" | "text" | "timestamp">;
  parkedReason?: string
};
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
      const head = `${chosen ? "▸" : " "} ${flat(member.name)} · ${status}${parked} · ctx ${contextBar(percent,
        fg)} · read #${member.lastReadSeq}${member.unread ? fg("warning", ` (${member.unread} unread)`) : ""} · ${fg("dim", post)}`;
      const why = member.rules.length ? fg("warning", member.rules.map(flat).join(" · ")) : fg("dim", "no rule fired");
      const waiters = member.waiters.length ? fg("accent", ` · ${member.waiters.length} waiting on it: ${member.waiters.map(flat).join(", ")}`) : "";
      return [chosen ? fg("accent", head) : head, `    ${why}${waiters}`];
    };
    return {
      render(width: number): string[] {
        const frame = paneFrame(width, theme), { inner } = frame, row = (text: string) => frame.row(text), rule = () => frame.rule();
        lastInner = inner;
        const height = Math.max(12, Math.floor(tui.terminal.rows * 0.9) - 2);
        const stall = view.stall, member = selected(), viewingTranscript = transcriptOn && !!member && member.key !== COORDINATOR;
        const heading = stall ? fg("warning", `⚠ stall @${flat(stall.subject)} for ${formatElapsed(Date.now() - Date.parse(stall.since))}: ${flat(stall.text)}`) : fg("success", "No open stall.");
        const keyHints = [
          "↑/↓ select",
          viewingTranscript ? `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll` : "",
          "u deliver unread",
          "n nudge",
          "c compact",
          member?.active ? "x stop" : "",
          member && member.key !== COORDINATOR ? (transcriptOn ? "t members" : "t transcript") : "",
          `${keys(keybindings, "tui.select.cancel")} close`
        ]
          .filter(Boolean)
          .join(" · ");
        const hint = confirming && confirming === member?.key ? fg("warning", `Stop worker ${flat(member.name)}? y/n`) : fg("dim", keyHints);
        const bottom = [rule(), ...(note ? [row(fg("dim", flat(note)))] : []), ...wrapTextWithAnsi(hint, inner).map(row), frame.bottom()];
        const room = Math.max(4, height - 3 - bottom.length);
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
        const top = [frame.top(title), row(heading), rule()];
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
  }, { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 60, maxHeight: "90%", margin: 1 }, blocked: { kind: "question", message: "Swarm stall triage" } });
}
