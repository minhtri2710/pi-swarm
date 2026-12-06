import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type KeybindingsManager, matchesKey, replaceControlCharacters, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type PaneCall = { taskId: number; command: string; reason: string };
/** `status` is what the worker is doing as the coordinator reads it ("working", "waiting", "failed", "stopped"); `active`: it can still be stopped. */
export type PaneWorker = { id: string; name: string; status: string; active: boolean; model: string; branch?: string; lastError?: string; parked: readonly PaneCall[] };
export type PaneMessage = { seq: number; channel: string; workerId: string; text: string; mentions: readonly string[] };
export type PaneView = { title?: string; workers: PaneWorker[]; messages: PaneMessage[] };
export type PaneSource = {
  load(): Promise<PaneView>;
  /** Calls `listener` when workers, the board or their parked calls change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** The selected worker's recent transcript; it reads the worker's conversation, so the pane asks for one worker at a time. */
  transcript(workerId: string): Promise<string[]>;
  /** Absent without pi-guards: the pane then only shows parked calls. */
  decide?(taskId: number, allow: boolean): Promise<string>;
  stop(workerId: string): Promise<void>;
};
// A worker's transcript changes without a board commit, so it also refreshes on this timer.
const TRANSCRIPT_MS = 5_000;
const LIST_ROWS = 6;

/** The user's configured keys for `id`, as a hint, from the keybindings Pi injects into the pane. */
const keys = (keybindings: KeybindingsManager, id: Parameters<KeybindingsManager["getKeys"]>[0]) => keybindings.getKeys(id).join("/");

/** The board rows `worker` wrote or was named in; every row without one. */
export function boardRows(messages: readonly PaneMessage[], worker?: Pick<PaneWorker, "name">): PaneMessage[] {
  if (!worker) return [...messages];
  const name = worker.name.toLowerCase();
  return messages.filter((message) => message.workerId.toLowerCase() === name || message.mentions.includes(name));
}

/** One board row as lines of the pane's width, with every control character a space: workers write the board. */
const boardLines = (message: PaneMessage, width: number) => `#${message.seq} @${message.channel} ${message.workerId}: ${message.text}`.split("\n").flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), width));

/**
 * An overlay listing swarm workers beside the board. f shows the board of the selected worker (what it wrote and what
 * names it), m the whole board; t switches to the selected worker's transcript and back. d denies the worker's oldest
 * parked call; a shows its whole command and allows it on y, once the command's end has been on screen; x then y stops it.
 */
export async function openSwarmPane(ctx: ExtensionContext, source: PaneSource) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The swarm pane requires interactive mode; use /swarm status or /swarm board.", "error");
    return;
  }
  let view = await source.load();
  if (!view.workers.length) {
    ctx.ui.notify("No swarm workers.", "info");
    return;
  }
  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    let selectedId = view.workers[0]!.id, scroll = 0, tail = true, note = "", closed = false;
    let showing: "board" | "transcript" = "board", onlySelected = false;
    let body: string[] = [], bodyOf: string | undefined, loading = false, again = false, confirming: string | undefined;
    // The parked call whose whole command is shown for a y/n, its own scroll, and whether its last line has been on screen.
    let approving: number | undefined, seenEnd = false, commandScroll = 0;
    const selected = () => view.workers.find((worker) => worker.id === selectedId);
    const listTheme = {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("dim", text),
    };
    let list = new SelectList([], LIST_ROWS, listTheme);
    // SelectList takes its items once, so it is rebuilt when workers change. A selection that left the list moves to the first worker.
    const rebuild = () => {
      if (!selected()) { selectedId = view.workers[0]?.id ?? ""; scroll = 0; tail = true; }
      list = new SelectList(view.workers.map((worker) => ({ value: worker.id, label: `${worker.parked.length ? "!" : worker.active ? "●" : "○"} ${replaceControlCharacters(worker.name)} · ${worker.parked.length ? "awaiting approval" : replaceControlCharacters(worker.status)}` })), LIST_ROWS, listTheme);
      list.setSelectedIndex(view.workers.findIndex((worker) => worker.id === selectedId));
      list.onSelectionChange = (item) => { selectedId = item.value; scroll = 0; tail = true; loadTranscript(); };
    };
    // One load at a time; one asked for meanwhile runs after it. A result is kept only for the worker still selected.
    const loadTranscript = () => {
      if (showing !== "transcript" || !selected()) return;
      if (loading) { again = true; return; }
      const id = selectedId;
      loading = true;
      void source.transcript(id).then((lines) => {
        if (closed || id !== selectedId) return;
        body = lines.flatMap((line) => line.split("\n"));
        bodyOf = id;
        tui.requestRender();
      }).catch((error) => {
        if (closed || id !== selectedId) return;
        body = [`Could not load the transcript: ${error instanceof Error ? error.message : String(error)}`];
        bodyOf = id;
        tui.requestRender();
      }).finally(() => {
        loading = false;
        const rerun = again || id !== selectedId;
        again = false;
        if (!closed && rerun) loadTranscript();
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
        rebuild();
        if (confirming && !selected()?.active) confirming = undefined;
        if (approving !== undefined && selected()?.parked[0]?.taskId !== approving) { approving = undefined; commandScroll = 0; }
        loadTranscript();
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
    const timer = setInterval(() => { if (!closed && showing === "transcript" && selected()?.active && approving === undefined) loadTranscript(); }, TRANSCRIPT_MS);
    rebuild();
    // The rows the body is shown in, as the last render had them: a page is that many rows, no more.
    let viewport = 1;
    const act = (label: string, run: () => Promise<string | void>) => {
      note = `${label}...`;
      void run().then((result) => { note = result ? `${label}: ${result}` : label; }, (error) => { note = `${label} failed: ${error instanceof Error ? error.message : String(error)}`; }).finally(() => { reload(); tui.requestRender(); });
    };
    return {
      render(width: number): string[] {
        const current = selected();
        const waiting = view.workers.reduce((count, worker) => count + worker.parked.length, 0);
        // A closed frame, so the transcript behind the overlay never shows at its sides.
        const inner = Math.max(1, width - 4);
        const border = (text: string) => theme.fg("borderAccent", text);
        const row = (text: string) => `${border("│")} ${truncateToWidth(text, inner, "…", true)} ${border("│")}`;
        const rule = (label = "") => border(`├${label ? `─ ${label} ` : ""}${"─".repeat(Math.max(0, inner + 2 - (label ? visibleWidth(label) + 3 : 0)))}┤`);
        const title = truncateToWidth(`Swarm${view.title ? ` · ${replaceControlCharacters(view.title)}` : ""} · ${view.workers.filter((worker) => worker.active).length} active · ${view.workers.length} total${waiting ? ` · ${waiting} awaiting approval` : ""}`, Math.max(1, inner - 1), "…");
        const top = [`${border("╭─ ")}${theme.fg("accent", title)}${border(` ${"─".repeat(Math.max(0, inner - visibleWidth(title) - 1))}╮`)}`];
        if (view.workers.length) top.push(...list.render(inner).map(row));
        top.push(rule(showing === "transcript" ? `transcript of ${replaceControlCharacters(current?.name ?? "")}` : onlySelected ? `board of ${replaceControlCharacters(current?.name ?? "")}` : "board"));
        // The command a and d answer is always on screen, on one line, so a long command cannot push the keys off the pane.
        const next = current?.parked[0];
        const asking = next !== undefined && next.taskId === approving;
        const bottom = [rule()];
        if (note) bottom.push(row(theme.fg("dim", replaceControlCharacters(note))));
        if (next && source.decide) bottom.push(row(theme.fg("warning", `swarm:${next.taskId} waits: ${replaceControlCharacters(next.command.replace(/\s+/g, " "))}`)));
        // Wrapped, not cut: a narrow pane must still show every key it accepts.
        const hint = asking ? theme.fg("warning", `Allow swarm:${next.taskId}? The whole command is above: ${keys(keybindings, "tui.select.pageDown")} to its end, then y allows · any other key goes back`) : confirming && confirming === current?.id
          ? theme.fg("warning", `Stop worker ${replaceControlCharacters(current.name)}? y/n`)
          : theme.fg("dim", [`${keys(keybindings, "tui.select.up")}/${keys(keybindings, "tui.select.down")} worker`, `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll`, "f/m worker/all board", showing === "board" ? "t transcript" : "t board", next && source.decide ? "a/d allow/deny" : "", current?.active ? "x stop" : "", `${keys(keybindings, "tui.select.cancel")} close`].filter(Boolean).join(" · "));
        bottom.push(...wrapTextWithAnsi(hint, inner).map(row));
        bottom.push(border(`╰${"─".repeat(inner + 2)}╯`));
        // Overlays render their component directly, outside the layout pass that clips a ScrollView, so the body is
        // windowed here, in the rows the pane's maxHeight leaves after the list and the keys.
        const height = Math.max(12, Math.floor(tui.terminal.rows * 0.9));
        let shown: string[];
        if (asking) shown = next.command.split("\n").flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), inner));
        else if (!current) shown = [theme.fg("dim", "No swarm workers.")];
        else if (showing === "transcript") shown = current.id === bodyOf ? body.flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), inner)) : [theme.fg("dim", "Loading...")];
        else {
          const rows = boardRows(view.messages, onlySelected ? current : undefined);
          shown = [
            `${replaceControlCharacters(current.name)} · ${replaceControlCharacters(current.status)} · ${replaceControlCharacters(current.model)}${current.branch ? ` · ${replaceControlCharacters(current.branch)}` : ""}`,
            ...(current.lastError ? [theme.fg("warning", `last error: ${replaceControlCharacters(current.lastError)}`)] : []),
            "",
            ...(rows.length ? rows.flatMap((message) => boardLines(message, inner)) : [theme.fg("dim", onlySelected ? "No board posts by or for this worker." : "The board is empty.")]),
          ].flatMap((line) => wrapTextWithAnsi(line, inner));
        }
        const room = Math.max(1, Math.min(shown.length, height - top.length - bottom.length));
        viewport = room;
        if (asking) {
          commandScroll = Math.max(0, Math.min(commandScroll, shown.length - room));
          seenEnd ||= commandScroll + room >= shown.length;
        } else {
          // The newest rows stay in view until the user scrolls up, and again once they scroll back to the end.
          scroll = tail ? Math.max(0, shown.length - room) : Math.max(0, Math.min(scroll, shown.length - room));
          if (scroll >= shown.length - room) tail = true;
        }
        const from = asking ? commandScroll : scroll;
        const middle = Array.from({ length: room }, (_, index) => row(shown[from + index] ?? ""));
        return [...top, ...middle, ...bottom];
      },
      handleInput(data: string): void {
        const current = selected();
        const page = Math.max(1, approving !== undefined ? viewport : Math.floor(tui.terminal.rows / 2));
        if (approving !== undefined) {
          const taskId = approving, live = current?.parked[0]?.taskId === taskId && !!source.decide, yes = matchesKey(data, "y") && live;
          if (keybindings.matches(data, "tui.select.pageUp")) commandScroll = Math.max(0, commandScroll - page);
          else if (keybindings.matches(data, "tui.select.pageDown")) commandScroll += page;
          else if (yes && !seenEnd) note = "Read the command to its end before allowing it.";
          else {
            approving = undefined; commandScroll = 0;
            if (yes) act(`Allowed swarm:${taskId}`, () => source.decide!(taskId, true));
          }
          tui.requestRender();
          return;
        }
        if (confirming) {
          const id = confirming;
          confirming = undefined;
          if (matchesKey(data, "y") && id === current?.id && current.active) act(`Stopping ${current.name}`, () => source.stop(id));
          tui.requestRender();
          return;
        }
        if (keybindings.matches(data, "tui.select.cancel")) { done(); return; }
        if (keybindings.matches(data, "tui.select.up") || keybindings.matches(data, "tui.select.down")) list.handleInput(data);
        else if (keybindings.matches(data, "tui.select.pageUp")) { tail = false; scroll = Math.max(0, scroll - page); }
        else if (keybindings.matches(data, "tui.select.pageDown")) scroll += page;
        else if (matchesKey(data, "f")) { onlySelected = true; showing = "board"; tail = true; }
        else if (matchesKey(data, "m")) { onlySelected = false; showing = "board"; tail = true; }
        else if (matchesKey(data, "t")) { showing = showing === "board" ? "transcript" : "board"; tail = true; scroll = 0; loadTranscript(); }
        else if ((matchesKey(data, "a") || matchesKey(data, "d")) && current?.parked.length && source.decide) {
          const taskId = current.parked[0]!.taskId;
          if (matchesKey(data, "a")) { approving = taskId; seenEnd = false; commandScroll = 0; }
          else act(`Denied swarm:${taskId}`, () => source.decide!(taskId, false));
        } else if (matchesKey(data, "x") && current?.active) confirming = current.id;
        else return;
        tui.requestRender();
      },
      invalidate() { list.invalidate(); },
      dispose() { closed = true; clearInterval(timer); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "top-right", width: "60%", minWidth: 60, maxHeight: "90%", margin: 1 } });
}
