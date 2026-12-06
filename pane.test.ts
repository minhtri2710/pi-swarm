import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { boardRows, openSwarmPane, type PaneView } from "./pane.ts";

const PAGE_DOWN = "\u001b[6~", DOWN = "\u001b[B", ESC = "\u001b";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("boardRows keeps what a worker wrote or was named in, and every row without a worker", () => {
  const messages = [
    { seq: 1, channel: "main", workerId: "Scout", text: "found it", mentions: [] },
    { seq: 2, channel: "main", workerId: "coordinator", text: "@scout go", mentions: ["scout"] },
    { seq: 3, channel: "main", workerId: "other", text: "unrelated", mentions: [] },
  ];
  assert.deepEqual(boardRows(messages, { name: "Scout" }).map((row) => row.seq), [1, 2]);
  assert.equal(boardRows(messages).length, 3);
});

function harness(initial: PaneView, extra: Record<string, unknown> = {}) {
  let view = initial;
  const calls = { decided: [] as unknown[], stopped: [] as string[], notices: [] as string[], transcripts: [] as string[] };
  let changed: (() => void) | undefined, unsubscribed = false;
  const source = {
    load: async () => view,
    subscribe: (listener: () => void) => { changed = listener; return () => { unsubscribed = true; }; },
    transcript: async (id: string) => { calls.transcripts.push(id); return Array.from({ length: 60 }, (_, index) => `${id} entry ${index + 1}`); },
    decide: async (taskId: number, allow: boolean) => { calls.decided.push([taskId, allow]); return "delivered"; },
    stop: async (id: string) => { calls.stopped.push(id); },
    ...extra,
  };
  const run = async (body: (pane: any) => Promise<void>) => {
    initTheme();
    let closed = false;
    const ui = {
      notify: (message: string) => calls.notices.push(message),
      custom: async (factory: Function) => {
        const tui = { terminal: { rows: 40 }, requestRender: () => {} };
        const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };
        const pane = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => { closed = true; });
        await tick();
        try { await body(pane); } finally { pane.dispose(); }
      },
    };
    await openSwarmPane({ mode: "tui", ui } as any, source);
    return { closed };
  };
  return { run, calls, set: (next: PaneView) => { view = next; changed?.(); }, unsubscribed: () => unsubscribed };
}

test("the pane lists workers, shows a failure reason, follows pushed changes, answers a parked call and stops on y", async () => {
  const h = harness({ title: "Goal", workers: [
    { id: "w1", name: "Scout", status: "working", active: true, model: "m/off", parked: [{ taskId: 7, command: "git push", reason: "pushes" }] },
    { id: "w2", name: "Coder", status: "failed", active: false, model: "m/off", lastError: "quota or rate limit: 429", parked: [] },
  ], messages: [{ seq: 1, channel: "main", workerId: "Scout", text: "hello board", mentions: [] }] });
  await h.run(async (pane) => {
    const screen = pane.render(100).join("\n");
    assert.match(screen, /1 active · 2 total · 1 awaiting approval/);
    assert.match(screen, /swarm:7 waits: git push/);
    assert.match(screen, /#1 @main Scout: hello board/);
    for (const line of pane.render(100)) assert.match(line, /^[╭│├╰].*[╮│┤╯]$/);
    pane.handleInput(DOWN);
    await tick();
    assert.match(pane.render(100).join("\n"), /last error: quota or rate limit: 429/);
    pane.handleInput("t");
    await tick();
    assert.match(pane.render(100).join("\n"), /w2 entry 60\b/);
    assert.deepEqual(h.calls.transcripts.at(-1), "w2");
    pane.handleInput("t");
    // Back on the first worker: a denies after the command was read, d denies at once.
    pane.handleInput("\u001b[A");
    await tick();
    pane.handleInput("d");
    await tick();
    assert.deepEqual(h.calls.decided, [[7, false]]);
    pane.handleInput("a");
    assert.match(pane.render(100).join("\n"), /Allow swarm:7\?/);
    pane.handleInput("n");
    assert.deepEqual(h.calls.decided, [[7, false]]);
    pane.handleInput("a");
    pane.render(100);
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.decided, [[7, false], [7, true]]);
    pane.handleInput("x");
    assert.match(pane.render(100).join("\n"), /Stop worker Scout\? y\/n/);
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.stopped, ["w1"]);
    h.set({ workers: [{ id: "w1", name: "Scout", status: "stopped", active: false, model: "m/off", parked: [] }], messages: [] });
    await tick();
    assert.doesNotMatch(pane.render(100).join("\n"), /waits:/);
    pane.handleInput(ESC);
  });
  assert.equal(h.unsubscribed(), true);
});

test("a worker's board text and failure never put control characters on the screen", async () => {
  const h = harness({ workers: [{ id: "w1", name: "Sc\u001b[31mout", status: "failed", active: false, model: "m", lastError: "bad\u001b[2Jkey", parked: [] }],
    messages: [{ seq: 1, channel: "main", workerId: "Scout", text: "line\u001b]0;x\u0007", mentions: [] }] });
  await h.run(async (pane) => { assert.doesNotMatch(pane.render(100).join("\n"), /\u001b|\u0007/); });
});

test("the pane tells a non-interactive session to use /swarm status and opens nothing", async () => {
  const notes: string[] = [];
  let opened = false;
  await openSwarmPane({ mode: "print", ui: { notify: (message: string) => notes.push(message), custom: async () => { opened = true; } } } as any, { load: async () => ({ workers: [], messages: [] }) } as any);
  assert.equal(opened, false);
  assert.match(notes[0]!, /\/swarm status/);
});

test("scrolling a long transcript moves by pages and follows the end again at the bottom", async () => {
  const h = harness({ workers: [{ id: "w1", name: "Scout", status: "working", active: true, model: "m", parked: [] }], messages: [] });
  await h.run(async (pane) => {
    pane.handleInput("t");
    await tick();
    assert.match(pane.render(100).join("\n"), /w1 entry 60\b/);
    pane.handleInput("\u001b[5~");
    assert.doesNotMatch(pane.render(100).join("\n"), /w1 entry 60\b/);
    pane.handleInput(PAGE_DOWN); pane.handleInput(PAGE_DOWN); pane.handleInput(PAGE_DOWN);
    assert.match(pane.render(100).join("\n"), /w1 entry 60\b/);
  });
});

test("a parked command longer than the pane is allowed only after its end has been on screen", async () => {
  const command = Array.from({ length: 80 }, (_, index) => `echo line-${index + 1}`).join("\n");
  const h = harness({ workers: [{ id: "w1", name: "Scout", status: "working", active: true, model: "m", parked: [{ taskId: 3, command, reason: "r" }] }], messages: [] });
  await h.run(async (pane) => {
    pane.handleInput("a");
    pane.render(100);
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.decided, []);
    assert.match(pane.render(100).join("\n"), /Allow swarm:3\?/);
    for (let page = 0; page < 20; page++) { pane.handleInput(PAGE_DOWN); pane.render(100); }
    assert.match(pane.render(100).join("\n"), /line-80\b/);
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.decided, [[3, true]]);
  });
});
