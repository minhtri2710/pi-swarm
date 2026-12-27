/**
 * Plan approval: the screen a person reads before any worker of a plan starts. In the interactive screen it is one pane, the
 * workers on the left and the selected one with its whole brief on the right; other UIs get the same choices as dialogs.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { paneFrame } from "@minhtri2710/pi-durable-shared/pane-frame";
import { keys } from "./pane.ts";
import { MAX_BRIEF } from "./swarm-state.ts";
import { DIRECTION_MARKS, formatCost, planCard, planSummary, type PlanMember } from "./swarm-utils.ts";

export type Plan = { goal: string; coordinator?: string; members: PlanMember[]; existingBuilders: readonly string[] };
type Choice = { type: "start" | "cancel" | "edit"; index: number };

/** The inner width from which the workers and the selected one stand side by side. */
const TWO_COLUMNS = 72;
/** Untrusted text for the terminal: line breaks kept, control characters and bidirectional overrides removed. */
const clean = (text: string) => text.split(/\r?\n/).map((line) => replaceControlCharacters(line.replace(DIRECTION_MARKS, "")));
const flat = (text: string) => clean(text).join(" ");
const wrap = (text: string, width: number) => clean(text).flatMap((line) => line ? wrapTextWithAnsi(line, Math.max(1, width)) : [""]);

/** Asks the user to start the plan, editing briefs in place in `plan.members`. Only an explicit Start answers true. */
export async function approvePlan(ctx: ExtensionContext, plan: Plan, signal?: AbortSignal): Promise<boolean> {
  return ctx.mode === "tui" ? approveInPane(ctx, plan, signal) : approveInDialogs(ctx, plan, signal);
}

/** Opens one worker's brief in the editor and keeps the result; answers why when an edit is not kept. */
async function editBrief(ctx: ExtensionContext, member: PlanMember): Promise<string | undefined> {
  const edited = (await ctx.ui.editor(`Brief for ${flat(member.name)}`, member.brief))?.trim();
  if (edited === undefined) return undefined;
  if (!edited) return "A brief cannot be empty; the edit was not kept.";
  if (edited.length > MAX_BRIEF) return `A brief holds at most ${MAX_BRIEF} characters; the edit was not kept.`;
  member.brief = edited;
  return undefined;
}

async function approveInPane(ctx: ExtensionContext, plan: Plan, signal?: AbortSignal): Promise<boolean> {
  let selected = 0, note: string | undefined;
  for (;;) {
    const choice = await showPlanPane(ctx, plan, selected, note, signal);
    if (signal?.aborted || !choice || choice.type === "cancel") return false;
    if (choice.type === "start") return true;
    selected = choice.index;
    note = await editBrief(ctx, plan.members[selected]!);
  }
}

async function showPlanPane(ctx: ExtensionContext, plan: Plan, initial: number, note: string | undefined, signal?: AbortSignal): Promise<Choice | undefined> {
  if (signal?.aborted) return undefined;
  let abort: (() => void) | undefined;
  return ctx.ui.custom<Choice>((tui, theme, keybindings, done) => {
    let selected = initial, scroll = 0, room = 1, last = 0, first = 0;
    abort = () => done({ type: "cancel", index: selected });
    signal?.addEventListener("abort", abort, { once: true });
    const details = (member: PlanMember, width: number) => [
      ...wrap(member.name, width).map((line) => theme.fg("accent", line)),
      ...wrap(`Model: ${member.model}`, width),
      ...wrap(`Thinking: ${member.thinking}`, width),
      ...wrap(`Tools: ${member.tools ? member.tools.join(", ") || "none" : "default"}`, width),
      ...wrap(`Workspace: ${member.worktree ? "worktree" : "repository"}${member.blind ? " · blind" : ""}`, width),
      ...(member.cost === undefined ? [] : wrap(`Estimated cost: ~${formatCost(member.cost)}`, width)),
      "",
      ...wrap(member.brief, width),
    ];
    return {
      render(width: number): string[] {
        const frame = paneFrame(width, theme), { inner } = frame;
        const height = Math.max(10, Math.floor(tui.terminal.rows * 0.9) - 2);
        const hint = [
          "↑/↓ select",
          `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll`,
          "e edit brief",
          `${keys(keybindings, "tui.select.confirm")} start`,
          `${keys(keybindings, "tui.select.cancel")} cancel`,
        ].reduce<string[]>((lines, part) => {
          const joined = `${lines.at(-1)} · ${part}`;
          if (lines.length && visibleWidth(joined) <= inner) lines[lines.length - 1] = joined;
          else lines.push(part);
          return lines;
        }, []);
        const foot = [
          ...(note ? wrap(note, inner).map((line) => frame.row(theme.fg("warning", line))) : []),
          ...hint.map((line) => frame.row(theme.fg("dim", line))),
          frame.bottom(),
        ];
        const summary = planSummary({ ...plan, goalMax: Infinity }).flatMap((line) => wrap(line, inner))
          .map((line) => line.startsWith("⚠") ? theme.fg("warning", line) : line);
        // A summary too tall for the screen is cut here and repeated whole under the brief, so every line stays reachable.
        const headRoom = Math.max(2, height - foot.length - 8), cut = summary.length > headRoom;
        const head = cut ? [...summary.slice(0, headRoom - 1), theme.fg("dim", "… more below the brief")] : summary;
        const body = Math.max(3, height - head.length - foot.length - 3);
        const columns = inner >= TWO_COLUMNS;
        const names = plan.members.map((member) => flat(member.name));
        const left = columns ? Math.min(Math.max(14, ...names.map((name) => visibleWidth(name) + 2)), Math.floor(inner / 3)) : inner;
        const listRoom = Math.min(names.length, columns ? body : Math.max(1, Math.min(6, Math.floor(body / 3))));
        first = Math.max(0, Math.min(first, selected, names.length - listRoom), selected - listRoom + 1);
        const list = names.slice(first, first + listRoom).map((name, offset) => {
          const on = first + offset === selected;
          const cell = truncateToWidth(`${on ? "▸" : " "} ${name}`, left, "…", true);
          return on ? theme.bg("selectedBg", theme.fg("accent", cell)) : cell;
        });
        const right = columns ? inner - left - 3 : inner;
        const text = [...details(plan.members[selected]!, right), ...(cut ? ["", ...summary] : [])];
        room = columns ? body : Math.max(1, body - listRoom - 1);
        last = Math.max(0, text.length - room);
        scroll = Math.max(0, Math.min(scroll, last));
        const shown = Array.from({ length: room }, (_, index) => text[scroll + index] ?? "");
        const content = columns
          ? shown.map((line, index) => frame.row(`${list[index] ?? " ".repeat(left)} ${frame.border("│")} ${line}`))
          : [...list.map((line) => frame.row(line)), frame.rule(), ...shown.map((line) => frame.row(line))];
        const range = text.length > room ? `${scroll + 1}-${scroll + room}/${text.length}` : "";
        return [frame.top("Swarm plan"), ...head.map((line) => frame.row(line)), frame.rule(), ...content, frame.rule(range), ...foot];
      },
      handleInput(data: string): void {
        const up = keybindings.matches(data, "tui.select.up"), down = keybindings.matches(data, "tui.select.down");
        if (keybindings.matches(data, "tui.select.cancel")) return done({ type: "cancel", index: selected });
        if (keybindings.matches(data, "tui.select.confirm")) return done({ type: "start", index: selected });
        if (matchesKey(data, "e")) return done({ type: "edit", index: selected });
        if (up || down) {
          const next = Math.max(0, Math.min(plan.members.length - 1, selected + (up ? -1 : 1)));
          if (next !== selected) { selected = next; scroll = 0; }
        } else if (keybindings.matches(data, "tui.select.pageUp")) scroll = Math.max(0, scroll - Math.max(1, room - 1));
        else if (keybindings.matches(data, "tui.select.pageDown")) scroll = Math.min(last, scroll + Math.max(1, room - 1));
        else return;
        tui.requestRender();
      },
      invalidate() {},
      dispose() { if (abort) signal?.removeEventListener("abort", abort); },
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 60, maxHeight: "90%", margin: 1 }, blocked: { kind: "permission", message: "Swarm plan approval" } });
}

/** The same approval where no pane can be drawn (RPC): the plan card with Start, View a brief, Edit a brief and Cancel. */
async function approveInDialogs(ctx: ExtensionContext, plan: Plan, signal?: AbortSignal): Promise<boolean> {
  const { members } = plan;
  const pick = async (title: string) => {
    const names = members.map((member) => flat(member.name));
    const which = await ctx.ui.select(title, names, { signal });
    return members[names.indexOf(which!)];
  };
  for (;;) {
    const card = planCard(plan).map(flat).join("\n");
    const choice = await ctx.ui.select(`Swarm plan\n\n${card}`, ["Start", "View a brief", "Edit a brief", "Cancel"], { signal, blockedKind: "permission" });
    if (choice === "Start") return true;
    if (choice === "View a brief") {
      const member = await pick("View the brief of");
      if (member) ctx.ui.notify(`Brief for ${flat(member.name)}\n\n${clean(member.brief).join("\n")}`, "info");
    } else if (choice === "Edit a brief") {
      const member = await pick("Edit the brief of");
      const rejected = member && await editBrief(ctx, member);
      if (rejected) ctx.ui.notify(rejected, "warning");
    } else return false;
  }
}
