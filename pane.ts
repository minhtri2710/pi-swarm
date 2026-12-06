import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { openApprovalPane } from "@minhtri2710/pi-durable-shared/approval-pane";

type PaneCall = { taskId: number; command: string; reason: string };
/** `status` is what the worker is doing as the coordinator reads it ("working", "waiting", "failed", "stopped"); `active`: it can still be stopped. */
type PaneWorker = { id: string; name: string; status: string; active: boolean; model: string; branch?: string; lastError?: string; parked: readonly PaneCall[] };
type PaneMessage = { seq: number; channel: string; workerId: string; text: string; mentions: readonly string[] };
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

/** The board rows `worker` wrote or was named in; every row without one. */
export function boardRows(messages: readonly PaneMessage[], worker?: Pick<PaneWorker, "name">): PaneMessage[] {
  if (!worker) return [...messages];
  const name = worker.name.toLowerCase();
  return messages.filter((message) => message.workerId.toLowerCase() === name || message.mentions.includes(name));
}

/** One board row as lines of the pane's width, with every control character a space: workers write the board. */
const boardLines = (message: PaneMessage, width: number) => `#${message.seq} @${message.channel} ${message.workerId}: ${message.text}`.split("\n").flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), width));

/**
 * An overlay listing swarm workers beside the board, on the shared approval pane. f shows the board of the selected
 * worker (what it wrote and what names it), m the whole board; t switches to the selected worker's transcript and back.
 */
export async function openSwarmPane(ctx: ExtensionContext, source: PaneSource) {
  // What the body shows: the board (of one worker or all) or the selected worker's transcript.
  let showing: "board" | "transcript" = "board", onlySelected = false;
  const name = (worker?: { name: string }) => replaceControlCharacters(worker?.name ?? "");
  await openApprovalPane<PaneView, PaneWorker & { label: string }>(ctx, {
    host: "swarm",
    noun: "worker",
    listRows: 6,
    followTail: true,
    nonInteractive: "The swarm pane requires interactive mode; use /swarm status or /swarm board.",
    emptyNotice: "No swarm workers.",
    load: () => source.load(),
    rows: (view) => view.workers.map((worker) => ({ ...worker, label: `${worker.parked.length ? "!" : worker.active ? "●" : "○"} ${name(worker)} · ${worker.parked.length ? "awaiting approval" : replaceControlCharacters(worker.status)}` })),
    subscribe: source.subscribe,
    ...(source.decide ? { decide: source.decide } : {}),
    detail: { name: "transcript", intervalMs: 5_000, wanted: () => showing === "transcript", load: (id) => source.transcript(id) },
    stop: { label: "stop", confirm: (row) => `Stop worker ${name(row)}? y/n`, acting: (row) => `Stopping ${row.name}`, run: (id) => source.stop(id) },
    title: (view, rows, waiting) => `Swarm${view.title ? ` · ${replaceControlCharacters(view.title)}` : ""} · ${rows.filter((worker) => worker.active).length} active · ${rows.length} total${waiting ? ` · ${waiting} awaiting approval` : ""}`,
    rule: (current) => showing === "transcript" ? `transcript of ${name(current)}` : onlySelected ? `board of ${name(current)}` : "board",
    hints: () => ["f/m worker/all board", showing === "board" ? "t transcript" : "t board"],
    key: (data, _current, pane) => {
      if (matchesKey(data, "f")) { onlySelected = true; showing = "board"; pane.follow(); }
      else if (matchesKey(data, "m")) { onlySelected = false; showing = "board"; pane.follow(); }
      else if (matchesKey(data, "t")) { showing = showing === "board" ? "transcript" : "board"; pane.follow(); pane.top(); pane.reloadDetail(); }
      else return false;
      return true;
    },
    body: ({ view, current, detail, width, theme }) => {
      if (!current) return [theme.fg("dim", "No swarm workers.")];
      if (showing === "transcript") return detail ? detail.flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), width)) : [theme.fg("dim", "Loading...")];
      const rows = boardRows(view.messages, onlySelected ? current : undefined);
      return [
        `${name(current)} · ${replaceControlCharacters(current.status)} · ${replaceControlCharacters(current.model)}${current.branch ? ` · ${replaceControlCharacters(current.branch)}` : ""}`,
        ...(current.lastError ? [theme.fg("warning", `last error: ${replaceControlCharacters(current.lastError)}`)] : []),
        "",
        ...(rows.length ? rows.flatMap((message) => boardLines(message, width)) : [theme.fg("dim", onlySelected ? "No board posts by or for this worker." : "The board is empty.")]),
      ].flatMap((line) => wrapTextWithAnsi(line, width));
    },
  });
}
