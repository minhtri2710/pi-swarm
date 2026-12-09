import assert from "node:assert/strict";
import test from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { boardRows, openSwarmPane, type PaneView } from "./pane.ts";
import { formatClock } from "./swarm-utils.ts";

const PAGE_DOWN = "\u001b[6~", PAGE_UP = "\u001b[5~", UP = "\u001b[A", DOWN = "\u001b[B", RIGHT = "\u001b[C", ESC = "\u001b", TAB = "\t", ENTER = "\r";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const at = (minute: number, second = 0) => new Date(2026, 0, 10, 9, minute, second).toISOString();
const SGR = /\u001b\[[0-9;:]*m/g;
const plain = (lines: string[]) => lines.join("\n").replace(SGR, "");

test("boardRows keeps what a worker wrote or was named in, and every row without a worker", () => {
  const messages = [
    { seq: 1, workerId: "Scout", text: "found it", mentions: [] },
    { seq: 2, workerId: "coordinator", text: "@scout go", mentions: ["scout"] },
    { seq: 3, workerId: "other", text: "unrelated", mentions: [] },
  ];
  assert.deepEqual(boardRows(messages, { name: "Scout" }).map((row) => row.seq), [1, 2]);
  assert.equal(boardRows(messages).length, 3);
});

function harness(initial: PaneView, extra: Record<string, unknown> = {}, theme: { fg: (color: string, text: string) => string } = { fg: (_color, text) => text }) {
  let view = initial;
  const calls = { decided: [] as unknown[], stopped: [] as string[], notices: [] as string[], transcripts: [] as string[], closed: false };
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
    const ui = {
      notify: (message: string) => calls.notices.push(message),
      custom: async (factory: Function) => {
        const tui = { terminal: { rows: 40 }, requestRender: () => {} };
        const pane = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => { calls.closed = true; });
        await tick();
        try { await body(pane); } finally { pane.dispose(); }
      },
    };
    await openSwarmPane({ mode: "tui", ui } as any, source);
  };
  return { run, calls, set: (next: PaneView) => { view = next; changed?.(); }, unsubscribed: () => unsubscribed };
}

const worker = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, status: "working", active: true, model: "m/off", parked: [], joined: 0, ...extra });
const board = (): PaneView => ({
  title: "Ship it", coordinatorModel: "anthropic/opus", coordinatorStatus: "working",
  overview: { goal: "Ship the board", subtitle: "phase one", groups: [{ id: "a", title: "Build", done: 3, total: 3, assignees: ["Scout"] }, { id: "b", title: "Verify", done: 1, total: 5, assignees: ["Coder"] }] },
  workers: [worker("w1", "Scout"), worker("w2", "Coder", { status: "failed", active: false, lastError: "quota or rate limit: 429" })],
  messages: [
    { seq: 1, workerId: "coordinator", text: "@scout start", mentions: ["scout"], timestamp: at(1) },
    { seq: 2, workerId: "Scout", text: "built it", mentions: [], timestamp: at(2, 3) },
    { seq: 3, workerId: "Coder", text: "run `npm test` please\nsecond line", mentions: [], timestamp: at(3, 30) },
  ],
});

test("the board shows the header, overview, roster, posts, message and footer, every line within the width", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    for (const width of [100, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const screen = plain(pane.render(120));
    assert.match(screen, /Swarm board "Ship it" · 3 posts · follow: on/);
    assert.match(screen, /Overview · 4 of 8 tasks done/);
    assert.match(screen, /Ship the board/);
    assert.match(screen, /phase one/);
    assert.match(screen, /✓ Build\s+██████████ 3\/3 Scout working/);
    assert.match(screen, /● Verify\s+██░░░░░░░░ 1\/5 Coder failed/);
    assert.match(screen, /Roster · 3 members, 0 waiting · anthropic\/opus, m\/off/);
    assert.match(screen, /♛ coordinator/);
    assert.match(screen, /✗ failed/);
    assert.match(screen, /quota or rate limit: 429/);
    assert.match(screen, /posted just now|posted \d+[mhd] ago/);
    assert.match(screen, /Posts · 3 total/);
    assert.ok(screen.includes(`#3 ${formatClock(at(3, 30))} Coder run`));
    assert.ok(screen.includes(`Message · #3 Coder · ${formatClock(at(3, 30), true)}`));
    assert.match(screen, /second line/);
    assert.ok(screen.includes(`Post 3/3 (seq #3 by Coder at ${formatClock(at(3, 30), true)}, `));
    assert.match(screen, /tab switch pane · enter hide message · space expand · p filter · f follow · z zoom · t transcript/);
  });
});

test("a quota-paused worker's card says paused with its reason", async () => {
  const paused = { ...board(), workers: [worker("w1", "Scout", { status: "paused", lastError: "quota or rate limit: 429" })] };
  await harness(paused).run(async (pane) => {
    const screen = plain(pane.render(120));
    assert.match(screen, /‖ paused/);
    assert.match(screen, /quota or rate limit: 429/);
    assert.match(screen, /Build\s+██████████ 3\/3 Scout paused/);
  });
});

test("the overview is left out without one, and a roster of many members wraps into rows on a narrow board", async () => {
  const many = { ...board(), overview: undefined, workers: Array.from({ length: 6 }, (_, index) => worker(`w${index}`, `Bee${index}`, { status: "waiting" })) };
  const h = harness(many);
  await h.run(async (pane) => {
    assert.doesNotMatch(plain(pane.render(100)), /Overview/);
    assert.match(plain(pane.render(100)), /Roster · 7 members, 6 waiting/);
    for (const line of pane.render(60)) assert.ok(visibleWidth(line) <= 60);
    pane.handleInput(TAB); pane.handleInput(TAB);
    for (let step = 0; step < 6; step++) pane.handleInput(DOWN);
    assert.match(plain(pane.render(60)), /▸Bee5/);
  });
});

test("posts: arrows pick a post and show it as the message, f turns follow back on, p cycles authors, enter on the roster filters", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    pane.handleInput(UP);
    let screen = plain(pane.render(120));
    assert.match(screen, /follow: off/);
    assert.match(screen, /Message · #2 Scout/);
    assert.match(screen, /Post 2\/3/);
    pane.handleInput(UP); pane.handleInput(UP);
    assert.match(plain(pane.render(120)), /Post 1\/3/);
    pane.handleInput("f");
    screen = plain(pane.render(120));
    assert.match(screen, /follow: on/);
    assert.match(screen, /Post 3\/3/);
    pane.handleInput("p");
    screen = plain(pane.render(120));
    assert.match(screen, /Posts · 1 of 3 · by or for coordinator/);
    pane.handleInput("p"); pane.handleInput("p"); pane.handleInput("p");
    assert.match(plain(pane.render(120)), /Posts · 3 total/);
    // enter on the roster filters the posts to the selected member and again clears the filter.
    pane.handleInput(TAB); pane.handleInput(TAB);
    pane.handleInput(RIGHT);
    pane.handleInput(ENTER);
    assert.match(plain(pane.render(120)), /Posts · 2 of 3 · by or for scout/);
    pane.handleInput(ENTER);
    assert.match(plain(pane.render(120)), /Posts · 3 total/);
  });
});

test("a new post is followed while follow is on, and left alone once the user picked an older one", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    const more = (seq: number) => ({ seq, workerId: "Scout", text: `post ${seq}`, mentions: [], timestamp: at(4) });
    h.set({ ...board(), messages: [...board().messages, more(4)] });
    await tick();
    assert.match(plain(pane.render(120)), /Message · #4 Scout/);
    pane.handleInput(UP);
    h.set({ ...board(), messages: [...board().messages, more(4), more(5)] });
    await tick();
    assert.match(plain(pane.render(120)), /Message · #3 Coder/);
  });
});

test("tab cycles the focus, enter hides and shows the message, space expands, z zooms and esc leaves the zoom before closing", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    const marker = (screen: string) => screen.match(/▸ (Roster|Posts|Message)/)?.[1];
    assert.equal(marker(plain(pane.render(120))), "Posts");
    pane.handleInput(TAB);
    assert.equal(marker(plain(pane.render(120))), "Message");
    pane.handleInput(TAB);
    assert.equal(marker(plain(pane.render(120))), "Roster");
    pane.handleInput(TAB);
    assert.equal(marker(plain(pane.render(120))), "Posts");
    pane.handleInput(ENTER);
    assert.doesNotMatch(plain(pane.render(120)), /Message ·/);
    assert.match(plain(pane.render(120)), /enter show message/);
    pane.handleInput(ENTER);
    assert.match(plain(pane.render(120)), /Message · #3/);
    const before = plain(pane.render(120)).split("\n").findIndex((line) => /Message · #3/.test(line));
    pane.handleInput(" ");
    const after = plain(pane.render(120)).split("\n").findIndex((line) => /Message · #3/.test(line));
    assert.ok(after < before, "expanding gives the message more room");
    pane.handleInput("z");
    const zoomed = plain(pane.render(120));
    assert.doesNotMatch(zoomed, /Overview|Roster ·/);
    assert.match(zoomed, /\bback\b/);
    assert.doesNotMatch(zoomed, /\bclose\b/);
    pane.handleInput(ESC);
    assert.equal(h.calls.closed, false);
    assert.match(plain(pane.render(120)), /Overview/);
    pane.handleInput(ESC);
    assert.equal(h.calls.closed, true);
  });
  assert.equal(h.unsubscribed(), true);
});

test("t shows the selected worker's transcript from its end, scrolls by pages, and back to the post", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    pane.handleInput(TAB); pane.handleInput(TAB);
    pane.handleInput(RIGHT);
    pane.handleInput("t");
    await tick();
    assert.deepEqual(h.calls.transcripts, ["w1"]);
    let screen = plain(pane.render(120));
    assert.match(screen, /Transcript · Scout/);
    assert.match(screen, /w1 entry 60\b/);
    pane.handleInput(PAGE_UP);
    assert.doesNotMatch(plain(pane.render(120)), /w1 entry 60\b/);
    pane.handleInput(PAGE_DOWN); pane.handleInput(PAGE_DOWN); pane.handleInput(PAGE_DOWN);
    assert.match(plain(pane.render(120)), /w1 entry 60\b/);
    pane.handleInput("t");
    screen = plain(pane.render(120));
    assert.doesNotMatch(screen, /Transcript/);
    assert.match(screen, /Message · #3/);
  });
});

test("an @mention and a code span are highlighted in the message, and nothing else is", async () => {
  const h = harness({ ...board(), messages: [{ seq: 1, workerId: "coordinator", text: "@scout run `npm test` now, mail a@b.c", mentions: [], timestamp: at(1) }] }, {}, { fg: (color, text) => `<${color}>${text}</${color}>` });
  await h.run(async (pane) => {
    const screen = pane.render(140).join("\n");
    assert.match(screen, /<accent>@scout<\/accent> run <success>`npm test`<\/success> now, mail a@b\.c/);
  });
});

test("a worker's board text, names, failure and transcript never put control characters on the screen", async () => {
  const hostile = { title: "t\u001b[2J", workers: [worker("w1", "Sc\u001b[31mout", { status: "failed", active: false, lastError: "bad\u001b[2Jkey" })], coordinatorModel: "m\u0007",
    overview: { goal: "g\u001b[1m", subtitle: "s\u0007", groups: [{ id: "a", title: "T\u001b]0;x\u0007", done: 0, total: 1, assignees: ["Sc\u001b[31mout"] }] },
    messages: [{ seq: 1, workerId: "Scout", text: "line\u001b]0;x\u0007\nnext\u009b31m", mentions: [], timestamp: at(1) }] } as PaneView;
  const h = harness(hostile, { transcript: async () => ["entry\u001b[2J\u0007", "two\nthree\u001b[31m"] });
  await h.run(async (pane) => {
    const check = () => { for (const line of pane.render(100)) assert.doesNotMatch(line.replace(SGR, ""), /[\u0000-\u001f\u007f-\u009f]/); };
    check();
    pane.handleInput(TAB); pane.handleInput(TAB); pane.handleInput(RIGHT); pane.handleInput("t");
    await tick();
    check();
    assert.match(plain(pane.render(100)), /three/);
  });
});

test("the board tells a non-interactive session to use /swarm status or /swarm board and opens nothing", async () => {
  const notes: string[] = [];
  let opened = false;
  await openSwarmPane({ mode: "print", ui: { notify: (message: string) => notes.push(message), custom: async () => { opened = true; } } } as any, { load: async () => { throw new Error("must not load"); } } as any);
  assert.equal(opened, false);
  assert.match(notes[0]!, /\/swarm status or \/swarm board/);
});

test("a parked call is shown, d denies it at once, and x then y stops the selected worker", async () => {
  const view = board();
  view.workers[0]!.parked = [{ taskId: 7, command: "git push", reason: "pushes" }];
  const h = harness(view);
  await h.run(async (pane) => {
    const screen = plain(pane.render(120));
    assert.match(screen, /swarm:7 waits: git push/);
    assert.match(screen, /1 awaiting approval/);
    assert.match(screen, /! approval/);
    pane.handleInput("d");
    await tick();
    assert.deepEqual(h.calls.decided, [[7, false]]);
    // The coordinator is selected: it cannot be stopped.
    pane.handleInput("x");
    assert.doesNotMatch(plain(pane.render(120)), /Stop worker/);
    pane.handleInput(TAB); pane.handleInput(TAB); pane.handleInput(RIGHT);
    pane.handleInput("x");
    assert.match(plain(pane.render(120)), /Stop worker Scout\? y\/n/);
    pane.handleInput("n");
    assert.deepEqual(h.calls.stopped, []);
    pane.handleInput("x");
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.stopped, ["w1"]);
    h.set({ ...view, workers: [worker("w1", "Scout", { status: "stopped", active: false }), view.workers[1]!] });
    await tick();
    assert.doesNotMatch(plain(pane.render(120)), /waits:/);
    pane.handleInput("x");
    assert.doesNotMatch(plain(pane.render(120)), /Stop worker/);
  });
});

test("a parked command longer than the pane is allowed only after its end has been on screen", async () => {
  const command = Array.from({ length: 80 }, (_, index) => `echo line-${index + 1}`).join("\n");
  const view = board();
  view.workers[0]!.parked = [{ taskId: 3, command, reason: "r" }];
  const h = harness(view);
  await h.run(async (pane) => {
    pane.handleInput("a");
    pane.render(100);
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.decided, []);
    assert.match(plain(pane.render(100)), /Allow swarm:3\?/);
    assert.match(plain(pane.render(100)), /echo line-1\b/);
    for (const line of pane.render(100)) assert.ok(visibleWidth(line) <= 100);
    for (let page = 0; page < 20; page++) { pane.handleInput(PAGE_DOWN); pane.render(100); }
    assert.match(plain(pane.render(100)), /line-80\b/);
    pane.handleInput("n");
    assert.deepEqual(h.calls.decided, []);
    pane.handleInput("a");
    pane.render(100);
    pane.handleInput("y");
    assert.deepEqual(h.calls.decided, []);
    for (let page = 0; page < 20; page++) { pane.handleInput(PAGE_DOWN); pane.render(100); }
    pane.handleInput("y");
    await tick();
    assert.deepEqual(h.calls.decided, [[3, true]]);
  });
});
