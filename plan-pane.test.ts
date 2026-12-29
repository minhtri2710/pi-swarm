import assert from "node:assert/strict";
import test from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { approvePlan, type Plan } from "./plan-pane.ts";
import { MAX_BRIEF } from "./swarm-state.ts";

const ENTER = "\r", ESC = "\x1b", UP = "\x1b[A", DOWN = "\x1b[B", PAGE_UP = "\x1b[5~", PAGE_DOWN = "\x1b[6~";
const longBrief = [...Array.from({ length: 60 }, (_, index) => `step${index} 漢字テスト ${"検証".repeat(30)}`), "DONE MEANS: final-marker"].join("\n");
const plan = (): Plan => ({
  goal: `Ship \x1b]0;owned\x07it \u202eevil ${"g".repeat(250)} goal-end`,
  coordinator: "alpha/a-1",
  existingBuilders: [],
  members: [
    { name: "api\x1b[31m", brief: longBrief, model: "alpha/a-1", thinking: "high", worktree: true, cost: 1.5 },
    { name: "verifier", brief: "check\tthe\x9b work\nsecond-line", model: "alpha/a-2", thinking: "off", worktree: false, blind: true, tools: ["read", "bash"] },
  ],
});
/** The pane as pi drives it: one component per `custom` call, closed by `done`. */
function harness(rows = 30) {
  const panes: { render(width: number): string[]; handleInput(data: string): void }[] = [];
  const state = { options: undefined as any, edits: [] as (string | undefined)[] };
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
  const ui = {
    custom: (factory: any, options: any) => new Promise((resolve) => {
      state.options = options;
      const pane = factory({ terminal: { rows }, requestRender: () => {} }, { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t }, keybindings, (value: unknown) => { pane.dispose?.(); resolve(value); });
      panes.push(pane);
    }),
    editor: async () => state.edits.shift(),
  };
  const next = async (count: number) => {
    for (const end = Date.now() + 30_000; panes.length < count; await new Promise((resolve) => setImmediate(resolve))) if (Date.now() > end) throw new Error(`pane ${count} never opened`);
    return panes[count - 1]!;
  };
  return { ctx: { mode: "tui", ui } as any, state, panes, next };
}
const text = (lines: string[]) => lines.join("\n");
/** Every frame seen while paging from the top of the brief to its end; each line must fit the width. */
const pages = (pane: { render(width: number): string[]; handleInput(data: string): void }, width: number) => {
  const seen: string[] = [];
  for (let page = 0; page < 500; page++) {
    const lines = pane.render(width);
    for (const line of lines) {
      assert.equal(visibleWidth(line), width, JSON.stringify(line));
      // truncateToWidth wraps its ellipsis in its own reset; nothing else may reach the terminal.
      assert.doesNotMatch(line.replaceAll("\x1b[0m", ""), /[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
    }
    seen.push(text(lines));
    pane.handleInput(PAGE_DOWN);
    if (text(pane.render(width)) === seen.at(-1)) return text(seen);
  }
  throw new Error("the brief never ends");
};

test("the plan pane shows the whole plan and brief within the width, wide and narrow", async () => {
  for (const [width, rows] of [[100, 30], [44, 30], [44, 16]] as const) {
    const h = harness(rows);
    const approved = approvePlan(h.ctx, plan());
    const pane = await h.next(1);
    const first = pane.render(width);
    assert.ok(first.length <= rows * 0.9, `${first.length} lines in ${rows} rows`);
    assert.match(text(first), /Swarm plan/);
    assert.match(text(first), /1-\d+\/\d+/);
    assert.match(text(first), /e edit brief/);
    assert.match(text(first), /enter start/);
    const all = pages(pane, width);
    for (let index = 0; index < 60; index++) assert.match(all, new RegExp(`step${index} `));
    for (const part of [/final-marker/, /goal-end/, /alpha\/a-1/, /high/, /worktree/, /~\$1\.50/, /\$1\.50 for/, /⚠ blind verifier/, /Coordinator:/]) assert.match(all, part);
    pane.handleInput(DOWN);
    const second = pages(pane, width);
    for (const part of [/alpha\/a-2/, /read, bash/, /blind/, /second-line/]) assert.match(second, part);
    pane.handleInput(ESC);
    assert.equal(await approved, false);
  }
});

test("the plan pane selects, scrolls, edits in place and starts only on Enter", async () => {
  const h = harness();
  const input = plan();
  const approved = approvePlan(h.ctx, input);
  let pane = await h.next(1);
  assert.deepEqual(h.state.options.blocked, { kind: "permission", message: "Swarm plan approval" });
  const top = text(pane.render(100));
  pane.handleInput(PAGE_DOWN);
  assert.notEqual(text(pane.render(100)), top);
  pane.handleInput(PAGE_UP);
  assert.equal(text(pane.render(100)), top);
  pane.handleInput(PAGE_DOWN);
  pane.handleInput(DOWN);
  assert.match(text(pane.render(100)), /▸ verifier/);
  pane.handleInput(UP);
  assert.equal(text(pane.render(100)), top, "choosing another worker resets the scroll");
  pane.handleInput(DOWN);
  h.state.edits.push("  rewritten brief  ");
  pane.handleInput("e");
  pane = await h.next(2);
  assert.match(text(pane.render(100)), /▸ verifier[\s\S]*rewritten brief/);
  h.state.edits.push("x".repeat(MAX_BRIEF + 1));
  pane.handleInput("e");
  pane = await h.next(3);
  assert.match(text(pane.render(100)), new RegExp(`at most ${MAX_BRIEF} characters[\\s\\S]*`));
  assert.match(text(pane.render(100)), /rewritten brief/);
  h.state.edits.push("   ");
  pane.handleInput("e");
  pane = await h.next(4);
  assert.match(text(pane.render(100)), /cannot be empty/);
  h.state.edits.push(undefined);
  pane.handleInput("e");
  pane = await h.next(5);
  assert.doesNotMatch(text(pane.render(100)), /not kept/);
  pane.handleInput(ENTER);
  assert.equal(await approved, true);
  assert.equal(input.members[1]!.brief, "rewritten brief");
  assert.equal(h.panes.length, 5);
});

test("an aborted or closed plan pane never approves", async () => {
  const h = harness();
  const controller = new AbortController();
  const approved = approvePlan(h.ctx, plan(), controller.signal);
  await h.next(1);
  controller.abort();
  assert.equal(await approved, false);
  assert.equal(await approvePlan(h.ctx, plan(), controller.signal), false);
  assert.equal(h.panes.length, 1, "an aborted signal opens no pane");
  assert.equal(await approvePlan({ mode: "tui", ui: { custom: async () => undefined } } as any, plan()), false);
});
