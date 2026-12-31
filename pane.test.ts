import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { CURSOR_MARKER, getCapabilities, getCellDimensions, setCapabilities, setCellDimensions, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { boardRows, briefLine, liveActivity, mentionGraph, openSwarmPane, progressBar, rosterOrder, searchPosts, unreadIndex, usageLine, verificationLine, type PaneView } from "./pane.ts";
import { openTriagePane, triageOrder, type TriageSource, type TriageView } from "./triage-pane.ts";
import { formatClock } from "./swarm-utils.ts";

const BACKSPACE = "\x7f", PAGE_DOWN = "\u001b[6~", PAGE_UP = "\u001b[5~", UP = "\u001b[A", DOWN = "\u001b[B", RIGHT = "\u001b[C", LEFT = "\u001b[D", ESC = "\u001b", TAB = "\t", ENTER = "\r";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const at = (minute: number, second = 0) => new Date(2026, 0, 10, 9, minute, second).toISOString();
const SGR = /\u001b\[[0-9;:]*m/g;
/** Application program commands: the fake and the hardware cursor an Input draws. */
const APC = /\u001b_[^\u0007]*\u0007/g;
const plain = (lines: string[]) => lines.join("\n").replace(SGR, "").replace(APC, "");
/** The footer hint, its wrapped rows joined back into one line: the board's last two rows, or the two above the triage frame's border. */
const hintOf = (lines: string[]) => plain(/╯\s*$/.test(plain(lines.slice(-1))) ? lines.slice(-3, -1) : lines.slice(-2)).split("\n").map((line) => line.replace(/│/g, "").trim()).join(" ");

test("boardRows keeps what a worker wrote or was named in, and every row without a worker", () => {
  const messages = [
    { seq: 1, workerId: "Scout", text: "found it", mentions: [] },
    { seq: 2, workerId: "coordinator", text: "@scout go", mentions: ["scout"] },
    { seq: 3, workerId: "other", text: "unrelated", mentions: [] },
  ];
  assert.deepEqual(boardRows(messages, { name: "Scout" }).map((row) => row.seq), [1, 2]);
  assert.equal(boardRows(messages).length, 3);
});

test("boardRows includes @group and @all for non-blind workers, respects reserved prefixes, and restricts blind workers to own and direct posts", () => {
  const messages = [
    { seq: 1, workerId: "api-1", text: "progress", mentions: [] },
    { seq: 2, workerId: "coordinator", text: "@api status?", mentions: ["api"] },
    { seq: 3, workerId: "coordinator", text: "@all sync", mentions: ["all"] },
    { seq: 4, workerId: "coordinator", text: "@api-1 only you", mentions: ["api-1"] },
    { seq: 5, workerId: "coordinator", text: "@api-2 other shard", mentions: ["api-2"] },
    { seq: 6, workerId: "coordinator", text: "@coordinator note", mentions: ["coordinator"] },
  ];
  assert.deepEqual(boardRows(messages, { name: "api-1" }).map((row) => row.seq), [1, 2, 3, 4]);
  assert.deepEqual(boardRows(messages, { name: "api-1", blind: true }).map((row) => row.seq), [1, 4]);
  assert.deepEqual(boardRows(messages, { name: "coordinator-1" }).map((row) => row.seq), [3]);
});

test("roster filter in the board uses @group/@all for normal workers and keeps blind workers isolated, preferring the active worker on reused names", async () => {
  const view: PaneView = {
    ...board(),
    workers: [
      worker("w0", "api-1", { status: "stopped", active: false, blind: false }),
      worker("w1", "api-1", { status: "working", active: true, blind: true }),
      worker("w2", "api-2", { status: "working", active: true }),
    ],
    messages: [
      { seq: 1, workerId: "coordinator", text: "@api group ping", mentions: ["api"], timestamp: at(1) },
      { seq: 2, workerId: "coordinator", text: "@all everyone", mentions: ["all"], timestamp: at(2) },
      { seq: 3, workerId: "coordinator", text: "@api-1 direct", mentions: ["api-1"], timestamp: at(3) },
      { seq: 4, workerId: "api-1", text: "verdict", mentions: [], timestamp: at(4) },
    ],
  };
  await harness(view).run(async (pane) => {
    pane.handleInput(TAB); pane.handleInput(TAB);
    pane.handleInput(RIGHT);
    pane.handleInput(ENTER);
    let screen = plain(pane.render(120));
    assert.match(screen, /Posts · 2 of 4 · by or for api-1/);
    assert.doesNotMatch(screen, /group ping|everyone/);
    pane.handleInput(ENTER);
    pane.handleInput(RIGHT);
    pane.handleInput(ENTER);
    screen = plain(pane.render(120));
    assert.match(screen, /Posts · 2 of 4 · by or for api-2/);
    assert.match(screen, /group ping/);
    assert.match(screen, /everyone/);
  });
});

test("unreadIndex finds the first post after the cursor that the reader did not write", () => {
  const list = [{ seq: 1, workerId: "lead" }, { seq: 2, workerId: "Scout" }, { seq: 3, workerId: "lead" }];
  assert.deepEqual([unreadIndex(list, 0, "scout"), unreadIndex(list, 1, "scout"), unreadIndex(list, 1, "lead"), unreadIndex(list, 3, "scout")], [0, 2, 1, -1]);
});

test("searchPosts matches text, author or a mention, ignoring case; an empty query keeps every post", () => {
  const messages = [
    { workerId: "Scout", text: "Parser done", mentions: [] },
    { workerId: "lead", text: "ship it", mentions: ["coder"] },
    { workerId: "coder", text: "tests pass", mentions: [] },
  ];
  assert.deepEqual(searchPosts(messages, "PARSER").map((message) => message.workerId), ["Scout"]);
  assert.deepEqual(searchPosts(messages, "Coder").map((message) => message.text), ["ship it", "tests pass"]);
  assert.deepEqual(searchPosts(messages, "scout").length, 1);
  assert.equal(searchPosts(messages, "  ").length, 3);
  assert.deepEqual(searchPosts(messages, "nothing"), []);
});

test("mentionGraph counts posts per author and recipient, @all as all, most first", () => {
  const edges = mentionGraph([
    { workerId: "Lead", mentions: ["scout", "coder"] },
    { workerId: "lead", mentions: ["scout", "scout"] },
    { workerId: "scout", mentions: ["all"] },
    { workerId: "coder", mentions: [] },
  ]);
  assert.deepEqual(edges, [{ from: "lead", to: "scout", count: 2 }, { from: "lead", to: "coder", count: 1 }, { from: "scout", to: "all", count: 1 }]);
  assert.deepEqual(mentionGraph([]), []);
});

test("briefLine shows the leading addressees and the first PROBLEM line, or the first line of the text without one", () => {
  assert.equal(briefLine("@swarm-ui @verifier\nPROBLEM: the board hides its overview\nmore\nOWNS: pane.ts"), "brief → @swarm-ui @verifier · the board hides its overview");
  assert.equal(briefLine("@scout\n\nlook at index.ts\nthen report"), "brief → @scout · look at index.ts");
  assert.equal(briefLine("no addressee\nsecond"), "brief → ? · no addressee");
  // The problem may start on a line of its own under the label, and never spills into the next section.
  assert.equal(briefLine("@audit\nPROBLEM:\n  Investigate stalls\nOWNS: tests"), "brief → @audit · Investigate stalls");
  assert.equal(briefLine("@audit\nPROBLEM:\n\nOWNS: tests\nDONE MEANS: green"), "brief → @audit");
  assert.equal(briefLine("@audit\nPROBLEM:\nMUST NOT TOUCH: board.ts"), "brief → @audit");
  assert.doesNotMatch(briefLine("@x\nPROBLEM:\n  a \u001b[31mred\u001b[0m b"), /\u001b/, "a problem under its label loses its control characters too");
  assert.doesNotMatch(briefLine("@x\nPROBLEM: a \u001b[31mred\u001b[0m b"), /\u001b/, "untrusted text loses its control characters");
});

test("liveActivity names the running tool and its nested call, else the model answering, else nothing", () => {
  assert.equal(liveActivity(undefined), undefined);
  assert.equal(liveActivity({ tools: [], nestedTools: [] }), undefined);
  assert.equal(liveActivity({ generation: {} }), "answering");
  assert.equal(liveActivity({ generation: { retry: { attempt: 1 } } }), "retrying the model");
  const tools = [{ callId: "a", name: "read", status: "done", taskId: "ta" }, { callId: "b", name: "codemode", status: "running", taskId: "tb" }];
  assert.equal(liveActivity({ generation: {}, tools }), "codemode");
  assert.equal(liveActivity({ tools, nestedTools: [{ callId: "b/n", name: "bash", status: "running", taskId: "tn", parentCallId: "b" }] }), "codemode › bash");
  // A sequential round queues its later calls as pending slots: the started one is current, a queued one never is.
  const round = [{ callId: "r", name: "read", status: "running", taskId: "t1" }, { callId: "e", name: "edit", status: "pending" }];
  assert.equal(liveActivity({ tools: round }), "read");
  assert.equal(liveActivity({ tools: [{ callId: "r", name: "read", status: "pending", taskId: "t1" }, { callId: "e", name: "edit", status: "pending" }] }), undefined, "nothing started yet shows nothing");
  assert.equal(liveActivity({ tools: round, nestedTools: [{ callId: "r/1", name: "grep", status: "pending", taskId: "t2", parentCallId: "r" }] }), "read", "a queued nested call is not current either");
  assert.equal(liveActivity({ tools: [{ callId: "e", name: "edit", status: "running" }] }), undefined, "a slot without its tool task has not started");
});

test("a progress bar at 0/N is an empty track, not a block, and a full one is all done colour", () => {
  const paint = (color: string, text: string) => text ? `<${color}>${text}</${color}>` : "";
  assert.equal(progressBar(0, 4, 10, "accent", paint), "<borderMuted>──────────</borderMuted>");
  assert.equal(progressBar(0, 0, 10, "accent", paint), "<borderMuted>──────────</borderMuted>");
  assert.equal(progressBar(1, 4, 8, "accent", paint), "<accent>━━</accent><borderMuted>──────</borderMuted>");
  assert.equal(progressBar(3, 3, 4, "success", paint), "<success>━━━━</success>");
});

test("rosterOrder: one list, the coordinator then busy, waiting and stopped members, each in order, narrowed by name or model", () => {
  const member = (name: string, state: string, model?: string, coordinator = false) => ({ name, state: state as never, model, coordinator });
  const all = [member("coordinator", "waiting", "a/opus", true), member("Idle", "waiting", "m/x"), member("Gone", "stopped", "m/x"), member("Busy", "working", "m/y"), member("Asks", "approval", "m/y"), member("Held", "paused", "m/y"), member("Broke", "failed", "m/y")];
  const names = (query?: string) => rosterOrder(all, query).map((item) => item.name).join(" ");
  assert.equal(names(), "coordinator Busy Asks Held Broke Idle Gone");
  assert.equal(names("M/X"), "Idle Gone");
  assert.equal(names("bus"), "Busy");
  assert.equal(names("nobody"), "");
});

function harness(initial: PaneView, extra: Record<string, unknown> = {}, theme: { fg: (color: string, text: string) => string } = { fg: (_color, text) => text }) {
  let view = initial;
  const calls = { decided: [] as unknown[], stopped: [] as string[], notices: [] as string[], transcripts: [] as string[], actions: [] as string[], closed: false };
  let changed: (() => void) | undefined, unsubscribed = false;
  // The open transcript watches, by worker: what each was last shown through, and a stop that takes it out.
  const watches = new Map<string, (update: { lines: string[] } | { error: unknown }) => void>();
  const source = {
    load: async () => view,
    subscribe: (listener: () => void) => { changed = listener; return () => { unsubscribed = true; }; },
    watchTranscript: (id: string, show: (update: { lines: string[] } | { error: unknown }) => void) => {
      calls.transcripts.push(id);
      watches.set(id, show);
      queueMicrotask(() => show({ lines: Array.from({ length: 60 }, (_, index) => `${id} entry ${index + 1}`) }));
      return () => { if (watches.get(id) === show) watches.delete(id); };
    },
    decide: async (taskId: number, allow: boolean) => { calls.decided.push([taskId, allow]); return "delivered"; },
    stop: async (id: string) => { calls.stopped.push(id); },
    post: async (text: string) => { calls.actions.push(`post:${text}`); return "#4"; },
    nudge: async (key: string) => { calls.actions.push(`nudge:${key}`); return "#4"; },
    compact: async (key: string) => { calls.actions.push(`compact:${key}`); return "started"; },
    ...extra,
  };
  const run = async (body: (pane: any, tui: { terminal: { rows: number } }) => Promise<void>, showImages = false) => {
    const ui = {
      notify: (message: string) => calls.notices.push(message),
      custom: async (factory: Function) => {
        const tui = { terminal: { rows: 40 }, requestRender: () => {} };
        const pane = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => { calls.closed = true; });
        await tick();
        try { await body(pane, tui); } finally { pane.dispose(); }
      },
    };
    await openSwarmPane({ mode: "tui", ui } as any, source, showImages);
  };
  return { run, calls, watches, set: (next: PaneView) => { view = next; changed?.(); }, unsubscribed: () => unsubscribed };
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

test("the board uses character bees unless both kitty and Pi's image display are enabled", async (t) => {
  const caps = getCapabilities();
  t.after(() => setCapabilities(caps));
  for (const images of [null, "iterm2", "kitty"] as const) {
    setCapabilities({ ...caps, images });
    await harness(board()).run(async (pane) => {
      const lines: string[] = pane.render(120);
      assert.doesNotMatch(lines.join(""), /\x1b_G|\x1b\]1337;/);
      assert.match(plain(lines), /[▀▄█].*Swarm board/);
      assert.match(plain(lines), /[▀▄█].*Scout/);
    }, images !== "kitty");
  }
});

/** Read a strip's Kitty controls and its non-transparent cells, including chunked PNGs. */
function strips(lines: string[]) {
  const { widthPx, heightPx } = getCellDimensions();
  return lines.flatMap((line, at) => {
    const chunks = [...line.matchAll(/\x1b_G([^;]+);([^\x1b]*)\x1b\\/g)];
    if (!chunks.length) return [];
    assert.equal(chunks[0]!.index, 0);
    assert.equal(chunks.filter(chunk => chunk[1]!.includes("a=")).length, 1);
    const { i, c, r, C } = Object.fromEntries(chunks[0]![1]!.split(",").map(pair => pair.split("=")));
    assert.equal(C, "1");
    assert.ok(Number(i) > 0);
    assert.equal(Number(c), visibleWidth(line));
    const png = Buffer.from(chunks.map(chunk => chunk[2]).join(""), "base64");
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    assert.deepEqual([width, height], [widthPx * Number(c), heightPx * Number(r)]);
    const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const columns = new Set<number>();
    for (let y = 0; y < height; y++) {
      const offset = y * (1 + 4 * width);
      for (let x = 0; x < width; x++) if (pixels[offset + 4 * x + 4]) columns.add(Math.floor(x / widthPx));
    }
    return [{ at, rows: Number(r), id: i, png, columns }];
  });
}

test("kitty places one strip per visible row and updates only the changed bees, not the text columns", async (t) => {
  const caps = getCapabilities(), cells = getCellDimensions();
  t.after(() => { setCapabilities(caps); setCellDimensions(cells); });
  setCapabilities({ ...caps, images: "kitty" });
  setCellDimensions({ widthPx: 16, heightPx: 34 });
  const view = board();
  view.workers.push(worker("w3", "Writer"), worker("w4", "Tester"));
  const h = harness(view);
  await h.run(async (pane, tui) => {
    tui.terminal.rows = 60;
    const lines: string[] = pane.render(101), images = strips(lines);
    assert.ok(lines.every(line => visibleWidth(line) === 101));
    assert.deepEqual(images.map(({ at, rows }) => [at, rows]), [[0, 5], [8, 3], [13, 3]]);
    assert.equal(new Set(images.map(image => image.id)).size, images.length);
    const occupied = (...starts: number[]) => new Set(starts.flatMap(x => [x, x + 1, x + 2, x + 3, x + 4]));
    assert.deepEqual(images.map(image => image.columns), [new Set([2, 3, 4, 5, 6, 7, 8, 9, 10]), occupied(1, 35, 69), occupied(1, 35)]);
    const text = plain(lines.map(line => line.replace(/\x1b_G[^\x1b]*\x1b\\/g, ""))).split("\n");
    assert.equal(text[0]!.indexOf("Swarm board"), 13);
    assert.deepEqual([text[8]!.indexOf("▸"), text[8]!.indexOf("Scout"), text[8]!.indexOf("Coder"), text[13]!.indexOf("Tester")], [7, 42, 76, 42]);
    assert.deepEqual([text[9]!.indexOf("✗"), text[10]!.lastIndexOf("off"), text[11]!.indexOf("quota")], [75, 75, 75]);
    pane.handleInput(TAB); pane.handleInput(TAB); pane.handleInput(RIGHT);
    assert.deepEqual(strips(pane.render(101)), images);
    h.set({ ...view, workers: view.workers.map(w => w.name === "Scout" ? { ...w, status: "paused" } : w) });
    await tick();
    const changed = strips(pane.render(101));
    assert.deepEqual(changed.map(image => image.id), images.map(image => image.id));
    assert.deepEqual(changed.map((image, i) => image.png.equals(images[i]!.png)), [true, false, true]);
    setCellDimensions({ widthPx: 9, heightPx: 18 });
    assert.notDeepEqual(strips(pane.render(101))[0]!.png, images[0]!.png);
    tui.terminal.rows = 20;
    assert.deepEqual(strips(pane.render(60)).map(image => image.rows), [3, 3]);
    for (let height = 1; height <= 16; height++) {
      tui.terminal.rows = height;
      const short: string[] = pane.render(60);
      const footer = short.findIndex(line => line.includes("Post 3/3"));
      for (const { at, rows } of strips(short)) assert.ok(at + rows <= footer, String(height));
    }
  }, true);
});

test("the board spans the width with rules and no side borders, shows the overview and each card's own model, and i shows the details", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    for (const width of [100, 60]) for (const line of pane.render(width)) assert.equal(visibleWidth(line), width, `${width}: ${line}`);
    const lines = plain(pane.render(120)).split("\n");
    assert.match(lines[0]!, /Swarm board/, "no row is spent on a rule at the screen's edge");
    assert.match(lines.at(-1)!, /escape\/ctrl\+c close\s*$/);
    assert.ok(lines.every((line) => !/^[│╭╰├]|[│╮╯┤]$/.test(line)), "no box border at either side");
    let screen = lines.join("\n");
    assert.match(screen, /Swarm board "Ship it" · 3 posts · follow: on/);
    // The overview shows by default; no usage, no list of models on the roster title, no "no posts yet".
    assert.doesNotMatch(screen, /no posts yet|\$\d/);
    assert.match(screen, /Overview · 4 of 8 tasks done/);
    assert.match(screen, /Ship the board/);
    assert.match(screen, /phase one/);
    assert.match(screen, /✓ Build\s+━{11} 3\/3\s+Scout working/);
    assert.match(screen, /○ Verify\s+━{2}─{9} 1\/5\s+Coder failed/);
    assert.match(screen, /Roster · 3 members\s*$/m);
    assert.match(screen, /♛ coordinator[^\n]*Scout[^\n]*Coder/);
    assert.match(screen.replace(/[▀▄█]/g, " "), /^\s+opus\s+off\s+off\s*$/m, "each card shows its member's model without the provider");
    assert.match(hintOf(pane.render(120)), /z zoom · i details/);
    pane.handleInput("i");
    pane.handleInput("i");
    screen = plain(pane.render(120));
    assert.match(screen, /Overview · 4 of 8 tasks done/, "i toggles only the details, never the overview");
    assert.match(screen, /✗ failed/);
    assert.match(screen, /quota or rate limit: 429/);
    assert.match(screen, /posted just now|posted \d+[mhd] ago/);
    assert.match(screen, /Posts · 3 total/);
    assert.ok(screen.includes(`#3 ${formatClock(at(3, 30))} Coder run`));
    assert.ok(screen.includes(`Message · #3 Coder · ${formatClock(at(3, 30), true)}`));
    assert.match(screen, /second line/);
    assert.ok(screen.includes(`Post 3/3 (seq #3 by Coder at ${formatClock(at(3, 30), true)}, `));
    assert.match(hintOf(pane.render(120)), /tab switch pane · enter hide message · space expand · p filter · \/ search · f follow · z zoom · i details · t transcript · g graph/);
  });
});

test("the overview tells tasks in review from tasks not started, in the full and the small header", async () => {
  const view = board();
  view.overview!.groups[1]!.review = 3;
  await harness(view).run(async (pane, tui) => {
    const full = plain(pane.render(120));
    assert.match(full, /Overview · 4 of 8 tasks done, 3 in review/);
    assert.match(full, /✓ Build\s+━+ 3\/3\s+Scout/);
    assert.match(full, /○ Verify\s+━+─+ 1\/5 3 in review\s+Coder failed/);
    tui.terminal.rows = 20;
    assert.match(plain(pane.render(120)), /✓ Build 3\/3 · ○ Verify 1\/5 3 in review/);
  });
});

test("a card's usage line shows the context bar, the cost and the tokens, and drops the last columns on a narrow card", () => {
  const usage = { input: 12_000, output: 3_400, cost: 0.12, context: 140_000, contextWindow: 200_000 };
  assert.equal(usageLine(usage, 24), "██░70% $0.12 ↑12k↓3.4k");
  assert.equal(usageLine(usage, 16), "██░70% $0.12");
  assert.equal(usageLine(usage, 8), "██░70%");
  assert.equal(usageLine(usage, 3), "");
  assert.equal(usageLine({ input: 0, output: 0, cost: 0 }, 24), "░░░- $0.00 ↑0↓0", "an unknown context reads -");
  const colours: string[] = [];
  for (const context of [100_000, 150_000, 190_000]) usageLine({ ...usage, context }, 24, (color, text) => { if (text.includes("█")) colours.push(color); return text; });
  assert.deepEqual(colours, ["success", "warning", "error"]);
});

test("the roster shows each worker's usage on its card and the swarm's total in its title, within the width", async () => {
  const view = board();
  view.workers[0]!.usage = { input: 12_000, output: 3_400, cost: 0.12, context: 140_000, contextWindow: 200_000 };
  view.workers[1]!.usage = { input: 8_000, output: 600, cost: 1.88 };
  await harness(view).run(async (pane) => {
    assert.doesNotMatch(plain(pane.render(120)), /\$0\.12|\$2\.00|↑20k/, "usage shows only with the details");
    pane.handleInput("i");
    for (const width of [120, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const screen = plain(pane.render(120));
    assert.match(screen, /Roster · 3 members · ↑20k ↓4k · \$2\.00\s*$/m);
    assert.match(screen, /██░70% \$0\.12 ↑12k↓3\.4k/);
    assert.match(screen, /░░░- \$1\.88 ↑8k↓600/);
  });
});

test("a brief is one compact row until space expands the posts, and a working card shows its activity and elapsed time", async () => {
  const view: PaneView = {
    ...board(),
    workers: [worker("w1", "Scout", { activity: "codemode › bash", startedAt: new Date(Date.now() - 125_000).toISOString() }), worker("w2", "Coder", { status: "waiting" })],
    messages: [
      { seq: 1, workerId: "coordinator", text: "@scout\nPROBLEM: the board hides its overview\nOWNS: pane.ts", mentions: ["scout"], timestamp: at(1), kind: "brief" },
      { seq: 2, workerId: "Scout", text: "on it", mentions: [], timestamp: at(2) },
    ],
  };
  await harness(view).run(async (pane) => {
    let screen = plain(pane.render(120));
    assert.ok(screen.includes(`#1 ${formatClock(at(1))} coordinator brief → @scout · the board hides its overview`));
    assert.doesNotMatch(screen.split("Message ·")[0]!, /OWNS/);
    assert.match(screen, /● working · 2m/);
    assert.match(screen, /↳ codemode › bash/);
    assert.match(screen, /z? waiting(?! ·)/);
    pane.handleInput(" ");
    screen = plain(pane.render(120));
    assert.ok(screen.includes(`#1 ${formatClock(at(1))} coordinator @scout PROBLEM: the board hides its overview OWNS: pane.ts`));
  });
});

test("the message fills the height the posts leave, so a long post shows more than 40% of the pane", async () => {
  const view: PaneView = { ...board(), messages: [{ seq: 1, workerId: "Scout", text: Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), mentions: [], timestamp: at(1) }] };
  await harness(view).run(async (pane) => {
    const lines = plain(pane.render(120)).split("\n");
    const posts = lines.findIndex((line) => line.includes("Posts ·")), message = lines.findIndex((line) => line.includes("Message ·"));
    assert.ok(message - posts <= 3, `one post takes its own line, not a fixed share: ${message - posts}`);
    assert.ok(lines.filter((line) => /^\s+line \d+\s*$/.test(line)).length >= 8, "the message takes the lines the posts leave");
  });
});

test("overview uses the current assignee when a stopped worker's name is reused", async () => {
  const view = board();
  const workers = [worker("old", "scout", { status: "stopped", active: false }), ...view.workers];
  await harness({ ...view, workers }).run(async (pane) => {
    assert.match(plain(pane.render(120)), /Build\s+━+ 3\/3\s+Scout working/);
  });
});

test("a quota-paused worker's card says paused with its reason", async () => {
  const paused = { ...board(), workers: [worker("w1", "Scout", { status: "paused", lastError: "quota or rate limit: 429" })] };
  await harness(paused).run(async (pane) => {
    const screen = plain(pane.render(120));
    assert.match(screen, /‖ paused/);
    assert.match(screen, /quota or rate limit: 429/);
    assert.match(plain(pane.render(120)), /Build\s+━{11} 3\/3\s+Scout paused/);
  });
});

test("a new rule marks the first post the selected member had not read when the pane opened, and stays", async () => {
  const h = harness({ ...board(), coordinatorLastReadSeq: 1, workers: [worker("w1", "Scout", { lastReadSeq: 3 }), worker("w2", "Coder", { lastReadSeq: 0 })] });
  await h.run(async (pane) => {
    const posts = () => plain(pane.render(120)).split("\n").filter((line) => /#\d \d\d:\d\d|── new ──/.test(line)).map((line) => line.replace(/│/g, "").trim());
    assert.deepEqual(posts().slice(0, 3).map((line) => line.startsWith("── new ──") ? "new" : line.split(" ")[0]), ["#1", "new", "#2"]);
    h.set({ ...board(), coordinatorLastReadSeq: 3, workers: [worker("w1", "Scout", { lastReadSeq: 3 }), worker("w2", "Coder", { lastReadSeq: 3 })] });
    await tick();
    assert.ok(posts().some((line) => line.startsWith("── new ──")), "a read since the pane opened leaves the rule");
    // Each member has its own rule: Scout had read every post, Coder none.
    pane.handleInput(TAB); pane.handleInput(TAB); pane.handleInput(RIGHT);
    assert.ok(!posts().some((line) => line.startsWith("── new ──")), "Scout read every post");
    pane.handleInput(RIGHT);
    assert.equal(posts().findIndex((line) => line.startsWith("── new ──")), 0);
  });
});

test("/ searches the posts with the author filter, enter keeps the query and escape clears it", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    pane.handleInput("/");
    for (const key of "BUILT") pane.handleInput(key);
    let screen = plain(pane.render(120));
    assert.match(screen, /^ \/BUILT\s*\n enter keeps · \S*escape\S* clears/m);
    assert.match(screen, /Posts · 1 of 3 · matching "BUILT"/);
    // Keys go to the query while typing: g and p are text, not commands.
    pane.handleInput("\x7f"); pane.handleInput("\x7f"); pane.handleInput("\x7f"); pane.handleInput("\x7f"); pane.handleInput("\x7f");
    for (const key of "scout") pane.handleInput(key);
    assert.match(plain(pane.render(120)), /Posts · 2 of 3 · matching "scout"/);
    pane.handleInput(ENTER);
    screen = plain(pane.render(120));
    assert.doesNotMatch(screen, /enter keeps/);
    assert.match(screen, /Posts · 2 of 3 · matching "scout"/);
    pane.handleInput("p");
    assert.match(plain(pane.render(120)), /Posts · 1 of 3 · by or for coordinator · matching "scout"/);
    pane.handleInput("p");
    pane.handleInput("/");
    for (const key of "zzz") pane.handleInput(key);
    assert.match(plain(pane.render(120)), /No posts match\./);
    pane.handleInput(ESC);
    screen = plain(pane.render(120));
    assert.match(screen, /Posts · 2 of 3 · by or for scout\s*$/m);
    assert.equal(h.calls.closed, false, "escape while typing clears the query, not the pane");
  });
});

test("g shows who mentions whom in place of the board, and an empty board says so", async () => {
  const h = harness({ ...board(), messages: [...board().messages, { seq: 4, workerId: "coordinator", text: "@scout @all again", mentions: ["scout", "all"], timestamp: at(4) }] });
  await h.run(async (pane) => {
    pane.handleInput("g");
    const screen = plain(pane.render(120));
    assert.match(screen, /Mentions · 2 pairs/);
    assert.match(screen, /coordinator → scout\s+██████████ 2/);
    assert.match(screen, /coordinator → all\s+█████░░░░░ 1/);
    // The diagram above the rows: boxed members, @all as the broadcast box, the heavier lane for two posts.
    assert.match(screen, /╭─+╮\s+╭─+╮\s+╔═+╗/);
    assert.match(screen, /│ coordinator │\s+│ scout │\s+║ @all ║/);
    assert.match(screen, /┝━+2▶┙/);
    assert.match(hintOf(pane.render(120)), /g board/);
    for (const line of pane.render(60)) assert.ok(visibleWidth(line) <= 60);
    pane.handleInput("g");
    assert.match(plain(pane.render(120)), /Message · #4 coordinator/);
  });
  const empty = harness({ ...board(), messages: [{ seq: 1, workerId: "Scout", text: "hi", mentions: [], timestamp: at(1) }] });
  await empty.run(async (pane) => {
    pane.handleInput("g");
    assert.match(plain(pane.render(120)), /No mentions yet\./);
  });
});

test("the mention graph takes the whole body, so every edge shows at the default terminal heights", async () => {
  const h = harness({ ...board(), messages: [...board().messages, { seq: 4, workerId: "Scout", text: "@coder @coordinator done", mentions: ["coder", "coordinator"], timestamp: at(4) }, { seq: 5, workerId: "Coder", text: "@scout ok", mentions: ["scout"], timestamp: at(5) }] });
  await h.run(async (pane, tui) => {
    pane.handleInput("g");
    for (const rows of [24, 30]) {
      tui.terminal.rows = rows;
      const screen = plain(pane.render(100));
      assert.match(screen, /Mentions · 4 pairs/, `${rows} rows`);
      for (const edge of [/coordinator → scout/, /scout\s+→ coder/, /scout\s+→ coordinator/, /coder\s+→ scout/]) assert.match(screen, edge, `${rows} rows`);
      assert.doesNotMatch(screen, /Overview|Roster ·|Posts ·/);
    }
    tui.terminal.rows = 40;
    assert.match(plain(pane.render(100)), /│ coordinator │/, "the diagram shows once there is room for it");
    pane.handleInput("g");
    assert.match(plain(pane.render(100)), /Posts · 5 total/);
  });
});

test("in the graph ←/→ replay it one post at a time, space plays a post every 500 ms, l goes back to live", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const h = harness({ ...board(), messages: [...board().messages, { seq: 4, workerId: "Scout", text: "@coder go", mentions: ["coder"], timestamp: at(4) }] });
  await h.run(async (pane) => {
    const title = () => plain(pane.render(120)).match(/Mentions · .*?(?=\s*$)/m)?.[0];
    pane.handleInput("g");
    assert.equal(title(), "Mentions · 2 pairs · Live");
    assert.match(hintOf(pane.render(120)), /←\/→ replay · space play · l live · g board/);
    pane.handleInput(LEFT);
    assert.equal(title(), "Mentions · 1 pairs · Replay 3/4 · #3");
    assert.doesNotMatch(plain(pane.render(120)), /scout\s+→ coder/);
    pane.handleInput(LEFT); pane.handleInput(LEFT); pane.handleInput(LEFT);
    assert.equal(title(), "Mentions · 1 pairs · Replay 1/4 · #1", "the first post is as far back as it goes");
    pane.handleInput(RIGHT);
    assert.equal(title(), "Mentions · 1 pairs · Replay 2/4 · #2");
    pane.handleInput(" ");
    assert.equal(title(), "Mentions · 1 pairs · Replay 2/4 · #2 · playing");
    t.mock.timers.tick(500);
    assert.equal(title(), "Mentions · 1 pairs · Replay 3/4 · #3 · playing");
    t.mock.timers.tick(500);
    assert.equal(title(), "Mentions · 2 pairs · Replay 4/4 · #4", "play stops at the last post");
    assert.match(plain(pane.render(120)), /scout\s+→ coder/);
    pane.handleInput(" ");
    assert.equal(title(), "Mentions · 0 pairs · Replay 0/4 · playing", "play from the end starts again before the first post");
    pane.handleInput("l");
    assert.equal(title(), "Mentions · 2 pairs · Live");
    t.mock.timers.tick(2000);
    assert.equal(title(), "Mentions · 2 pairs · Live", "live stops the player");
    pane.handleInput(LEFT);
    pane.handleInput("g"); pane.handleInput("g");
    assert.equal(title(), "Mentions · 2 pairs · Live", "leaving the graph leaves the replay");
  });
});

test("the search line edits at the cursor, deletes words and takes focus from the pane", async () => {
  const CTRL_W = "\x17", HOME = "\x01";
  await harness(board()).run(async (pane) => {
    pane.focused = true;
    pane.handleInput("/");
    assert.ok(pane.render(120).join("\n").includes(CURSOR_MARKER), "the open line has the hardware cursor");
    for (const key of "BUIT") pane.handleInput(key);
    pane.handleInput(LEFT); pane.handleInput("L");
    assert.match(plain(pane.render(120)), /Posts · 1 of 3 · matching "BUILT"/, "typed at the cursor, mid-line");
    pane.handleInput(RIGHT);
    for (const key of " zzz") pane.handleInput(key);
    assert.match(plain(pane.render(120)), /No posts match./);
    pane.handleInput(CTRL_W);
    assert.match(plain(pane.render(120)), /Posts · 1 of 3 · matching "BUILT"/, "ctrl+w deleted the last word");
    pane.handleInput(HOME); pane.handleInput("x");
    assert.match(plain(pane.render(120)), /matching "xBUILT"/);
    pane.focused = false;
    assert.ok(!pane.render(120).join("\n").includes(CURSOR_MARKER));
    pane.handleInput(ENTER);
    pane.focused = true;
    assert.ok(!pane.render(120).join("\n").includes(CURSOR_MARKER), "no cursor once the line is closed");
  });
});

test("the roster is one grid of every member, stopped ones last, and / in the roster searches members, not posts", async () => {
  const view = { ...board(), workers: [worker("w1", "Scout", { status: "waiting" }), worker("w2", "Coder"), worker("w3", "Old", { status: "stopped", active: false, model: "z/zed" })] };
  const h = harness(view);
  await h.run(async (pane) => {
    // The names on the card rows, left to right, top to bottom.
    const names = () => plain(pane.render(120)).split("\n").slice(plain(pane.render(120)).split("\n").findIndex((line) => line.includes("Roster ·"))).flatMap((line) => [...line.matchAll(/(?:▸| )(?:♛ )?(coordinator|Scout|Coder|Old)\b/g)].map((match) => match[1]));
    assert.deepEqual(names().slice(0, 4), ["coordinator", "Coder", "Scout", "Old"]);
    assert.match(plain(pane.render(120)), /Roster · 4 members, 1 waiting\s*$/m);
    assert.doesNotMatch(plain(pane.render(120)), /Active ·|Standing by ·|Retired ·/);
    pane.handleInput(TAB); pane.handleInput(TAB);
    for (let index = 0; index < 3; index++) pane.handleInput(RIGHT);
    assert.match(plain(pane.render(120)), /▸Old/, "the arrows reach a stopped member, after the busy and waiting ones");
    pane.handleInput("/");
    for (const key of "ZED") pane.handleInput(key);
    let screen = plain(pane.render(120));
    assert.match(screen, /^ members \/ZED\s*\n by name or model · enter keeps/m);
    assert.match(screen, /Roster · 4 members, 1 waiting · matching "ZED"/);
    assert.deepEqual(names().slice(0, 1), ["Old"]);
    assert.doesNotMatch(screen, /▸?♛ coordinator/);
    assert.match(screen, /Posts · 3 total/, "the post search is untouched");
    pane.handleInput(ENTER);
    pane.handleInput("/"); pane.handleInput(ESC);
    assert.deepEqual(names().slice(0, 4), ["coordinator", "Coder", "Scout", "Old"]);
    assert.equal(h.calls.closed, false);
  });
});

test("a short pane folds the overview to two lines of the small header, and keeps one roster row and the posts", async () => {
  await harness(board()).run(async (pane, tui) => {
    pane.handleInput("i");
    for (const rows of [24, 30]) {
      tui.terminal.rows = rows;
      const screen = plain(pane.render(100)), lines = screen.split("\n");
      assert.match(lines[1]!, /Overview · 4 of 8 tasks done · Ship the board/, `${rows} rows`);
      assert.match(lines[2]!, /✓ Build 3\/3 · ○ Verify 1\/5/);
      assert.equal(lines[3], "─".repeat(100), "the small header is as short as its three lines");
      assert.doesNotMatch(screen, /phase one|━/);
      assert.match(screen, /Roster · 3 members/);
      assert.match(screen, /Posts · 3 total/);
      assert.match(screen, /> #3 \d\d:\d\d Coder run/);
      if (rows === 30) assert.match(screen, /Message · #3 Coder/);
    }
  });
});

test("the board is exactly the terminal's rows and columns, and the overview shows once in the header at every size", async () => {
  const states = ["working", "waiting", "paused", "failed", "stopped"];
  const crowd: PaneView = { ...board(), verification: [{ repo: "/w/api", branch: "swarm/integration", state: "verified", headSha: "9d41e07abcdef" }],
    overview: { goal: "Ship the board to every terminal ".repeat(12), subtitle: "phase one", groups: Array.from({ length: 7 }, (_, index) => ({ id: `g${index}`, title: `Group ${index} 日本`, done: index, total: 7, assignees: ["Bee0", "Bee3"] })) },
    workers: Array.from({ length: 9 }, (_, index) => worker(`w${index}`, `Bee${index}`, { status: states[index % 5], active: index % 5 !== 4, lastError: "quota or rate limit: 429", ...(index === 0 ? { parked: [{ taskId: 7, command: "git push", reason: "pushes" }] } : {}) })) };
  for (const view of [board(), crowd]) await harness(view).run(async (pane, tui) => {
    for (const width of [60, 100, 180, 240]) for (const rows of [16, 24, 30, 40, 60]) for (const key of ["", "i", "i"]) {
      if (key) pane.handleInput(key);
      tui.terminal.rows = rows;
      const at = `${width}x${rows}`, lines = pane.render(width) as string[], text = plain(lines).split("\n");
      for (const line of lines) assert.equal(visibleWidth(line), width, `${at}: ${line}`);
      assert.equal(lines.length, rows, at);
      const found = text.flatMap((line, index) => /Overview · \d+ of \d+ tasks done/.test(line) ? [index] : []);
      assert.equal(found.length, 1, at);
      // Rows of cards never touch: a blank line stands between the last line of one and the names of the next.
      const names = text.flatMap((line, index) => /(?:coordinator|Bee\d|Scout|Coder)/.test(line) && /[▀▄█]/.test(line) && index > text.findIndex((row) => row.includes("Roster ·")) ? [index] : []);
      for (const index of names.slice(1)) assert.equal(text[index - 1]!.trim(), "", at);
      assert.ok(found[0]! < text.findIndex((line) => line.includes("Roster ·")), at);
    }
  });
});

test("a wide and tall pane fills the header beside the queen with the whole overview, and the cards share the width", async () => {
  await harness({ ...board(), verification: [{ state: "verified", headSha: "9d41e07abcdef" }] }).run(async (pane, tui) => {
    tui.terminal.rows = 60;
    for (const width of [180, 240]) {
      const text = plain(pane.render(width)).split("\n"), roster = text.findIndex((line) => line.includes("Roster ·"));
      const header = text.slice(0, roster - 1);
      const said = header.map((line) => line.replace(/[▀▄█]/g, " ").trim()).filter(Boolean);
      assert.deepEqual([header.length, said.length], [6, 6], "the header is as tall as its text, with no gap");
      for (const part of [/Swarm board "Ship it"/, /9d41e07 · pass/, /4 of 8 tasks done/, /Ship the board/, /phase one/, /✓ Build\s+━+ 3\/3\s+Scout working/, /○ Verify\s+━+─+ 1\/5\s+Coder failed/]) assert.equal(said.filter((line) => part.test(line)).length, 1, String(part));
      const cards = text[roster + 1]!;
      assert.ok(cards.indexOf("Coder") > width * 2 / 3 && cards.indexOf("Scout") > width / 3 && cards.indexOf("Scout") < width / 2, cards);
    }
  });
  // Text shorter than the queen is centred on her: as many blank lines above it as below, give or take one.
  await harness({ ...board(), overview: { goal: "Ship the board", groups: board().overview!.groups } }).run(async (pane, tui) => {
    tui.terminal.rows = 60;
    const said = plain(pane.render(180)).split("\n").slice(0, 5).map((line) => line.replace(/[▀▄█]/g, " ").trim());
    const first = said.findIndex(Boolean), after = said.length - 1 - said.findLastIndex(Boolean);
    assert.match(said[first]!, /Swarm board/);
    assert.ok(Math.abs(first - after) <= 1, `${first} above, ${after} below`);
  });
  // Without an overview there is nothing to put beside the queen: the small header stays.
  await harness({ ...board(), overview: undefined }).run(async (pane, tui) => {
    tui.terminal.rows = 60;
    assert.equal(plain(pane.render(180)).split("\n")[3], "─".repeat(180));
  });
});

test("on a terminal too short for the board, the last row still says how to close it, and a command cannot be allowed unseen", async () => {
  const view = { ...board(), workers: [worker("w1", "Scout", { parked: [{ taskId: 7, command: "git push", reason: "pushes" }] })] };
  const h = harness(view);
  await h.run(async (pane, tui) => {
    for (const width of [60, 100]) for (let rows = 1; rows <= 16; rows++) {
      tui.terminal.rows = rows;
      const lines = pane.render(width) as string[];
      assert.equal(lines.length, rows);
      for (const line of lines) assert.equal(visibleWidth(line), width);
      assert.match(plain(lines).split("\n").at(-1)!, /close\s*$/, String(rows));
    }
    // y allows only what a render showed: at a height with no room for the command, nothing is decided.
    for (let rows = 1; rows <= 16; rows++) {
      tui.terminal.rows = rows;
      pane.handleInput("a");
      const seen = /^ {3}git push/m.test(plain(pane.render(100))), before = h.calls.decided.length;
      pane.handleInput("y");
      assert.equal(h.calls.decided.length - before, seen ? 1 : 0, String(rows));
      if (!seen) pane.handleInput("q");
      if (rows >= 8) assert.ok(seen, String(rows));
    }
  });
});

test("the overview is left out without one, and a roster of many members wraps into rows on a narrow board", async () => {
  const many = { ...board(), overview: undefined, workers: Array.from({ length: 6 }, (_, index) => worker(`w${index}`, `Bee${index}`, { status: "waiting" })) };
  const h = harness(many);
  await h.run(async (pane) => {
    pane.handleInput("i");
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
    pane.handleInput("i");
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

test("the transcript watches only the worker it shows: it follows each update, shows a failure, and stops when the worker, the view or the pane changes", async () => {
  const h = harness(board());
  await h.run(async (pane) => {
    pane.handleInput(TAB); pane.handleInput(TAB);
    pane.handleInput("t");
    assert.deepEqual([...h.watches.keys()], [], "the coordinator's transcript is the session: nothing to watch");
    pane.handleInput(TAB); pane.handleInput(RIGHT);
    await tick();
    assert.deepEqual([...h.watches.keys()], ["w1"]);
    h.watches.get("w1")!({ lines: ["#7 [assistant] fresh line"] });
    assert.match(plain(pane.render(120)), /fresh line/);
    h.watches.get("w1")!({ error: new Error("storage gone") });
    assert.match(plain(pane.render(120)), /Could not load the transcript: storage gone/);
    pane.handleInput(RIGHT);
    await tick();
    assert.deepEqual([...h.watches.keys()], ["w2"], "moving to another worker stops the first watch");
    assert.match(plain(pane.render(120)), /w2 entry 60\b/);
    pane.handleInput("t");
    assert.deepEqual([...h.watches.keys()], [], "leaving the transcript stops its watch");
    pane.handleInput("t");
    assert.deepEqual([...h.watches.keys()], ["w2"]);
    pane.handleInput("g");
    assert.deepEqual([...h.watches.keys()], [], "the graph replaces the transcript and stops its watch");
    pane.handleInput("t");
    assert.deepEqual([...h.watches.keys()], ["w2"]);
  });
  assert.deepEqual([...h.watches.keys()], [], "closing the pane stops the watch");
  assert.deepEqual(h.calls.transcripts, ["w1", "w2", "w2", "w2"]);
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
  const h = harness(hostile, { watchTranscript: (_id: string, show: (update: { lines: string[] }) => void) => { queueMicrotask(() => show({ lines: ["entry\u001b[2J\u0007", "two\nthree\u001b[31m"] })); return () => {}; } });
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
  await openSwarmPane({ mode: "print", ui: { notify: (message: string) => notes.push(message), custom: async () => { opened = true; } } } as any, { load: async () => { throw new Error("must not load"); } } as any, false);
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

test("board, approval and triage render without bidi controls", async () => {
  const text = "a\u202eb\u202c\u2066c\u2069\u202ad\u200f", view = board();
  view.messages.at(-1)!.text = text;
  view.workers[0]!.parked = [{ taskId: 7, command: "echo " + text, reason: "review " + text }];
  await harness(view).run(async (pane) => {
    assert.doesNotMatch(plain(pane.render(120)), /\p{Bidi_Control}/u);
    pane.handleInput("a");
    const gate = plain(pane.render(120));
    assert.doesNotMatch(gate, /\p{Bidi_Control}/u);
    assert.match(gate, /review abcd/);
    assert.match(gate, /echo abcd/);
  });
  const triage = triageView();
  triage.members[1]!.lastPost!.text = text;
  await triageHarness(triage).run(async (pane) => {
    const screen = plain(pane.render(160));
    assert.match(screen, /abcd/);
    assert.doesNotMatch(screen, /\p{Bidi_Control}/u);
  });
});

test("narrowing reopens the command at the start; arrows scroll within approval", async () => {
  const view = board(), command = Array.from({ length: 60 }, (_, i) => "line-" + i + " " + "x".repeat(90)).join("\n");
  view.workers[0]!.parked = [{ taskId: 7, command, reason: "review changes" }];
  const h = harness(view);
  await h.run(async (pane) => {
    pane.handleInput("a");
    pane.render(200);
    for (let i = 0; i < 4; i++) { pane.handleInput(PAGE_DOWN); pane.render(200); }
    assert.match(plain(pane.render(200)), /line-59/);
    const narrow = plain(pane.render(60));
    pane.handleInput("y");
    assert.deepEqual(h.calls.decided, []);
    assert.match(narrow, /review changes/);
    pane.handleInput(DOWN);
    assert.match(plain(pane.render(60)), /lines 2-/);
    pane.handleInput(UP);
    assert.match(plain(pane.render(60)), /lines 1-/);
    for (let i = 0; i < 10; i++) { pane.handleInput(PAGE_DOWN); pane.render(60); }
    pane.handleInput("y");
    assert.deepEqual(h.calls.decided, [[7, true]]);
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

test("space in the graph of an empty board starts no replay: the graph stays live", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await harness({ ...board(), messages: [] }).run(async (pane) => {
    const title = () => plain(pane.render(120)).match(/Mentions · .*?(?=\s*$)/m)?.[0];
    pane.handleInput("g");
    pane.handleInput(" ");
    assert.equal(title(), "Mentions · 0 pairs · Live");
    t.mock.timers.tick(500);
    assert.equal(title(), "Mentions · 0 pairs · Live");
  });
});


function triageHarness(initial: TriageView, watchTranscript?: TriageSource["watchTranscript"]) {
  let view = initial;
  const calls: string[] = [];
  let changed: (() => void) | undefined;
  const source: TriageSource = {
    load: async () => view,
    subscribe: (listener) => { changed = listener; return () => {}; },
    watchTranscript: watchTranscript ?? ((id, show) => { calls.push(`watch:${id}`); queueMicrotask(() => show({ lines: [`${id} ran npm test`] })); return () => calls.push(`unwatch:${id}`); }),
    stop: async (id) => { calls.push(`stop:${id}`); },
    deliver: async (key) => { calls.push(`deliver:${key}`); return "2 posts"; },
    nudge: async (key) => { calls.push(`nudge:${key}`); return "#9"; },
    compact: async (key) => { calls.push(`compact:${key}`); return "started"; },
  };
  const run = async (body: (pane: any, tui: { terminal: { rows: number } }) => Promise<void>) => {
    const ui = { notify: (message: string) => calls.push(`notify:${message}`), custom: async (factory: Function) => {
      const tui = { terminal: { rows: 40 }, requestRender: () => {} };
      const pane = factory(tui, { fg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => calls.push("closed"));
      await tick();
      try { await body(pane, tui); } finally { pane.dispose(); }
    } };
    await openTriagePane({ mode: "tui", ui } as any, source);
  };
  return { run, calls, set: (next: TriageView) => { view = next; changed?.(); } };
}
const triageView = (): TriageView => ({
  stall: { subject: "api", text: "@coordinator [stall] api is looping: bash failed 3 times in a row with the same arguments; steer it (swarm post) or stop it.", since: new Date(Date.now() - 125_000).toISOString() },
  members: [
    { key: "coordinator", name: "coordinator", status: "waiting", active: false, rules: [], waiters: [], contextPercent: 40, lastReadSeq: 4, unread: 0 },
    { key: "w2", name: "ui", status: "waiting", active: true, rules: ["unanswered: #3"], waiters: [], usage: { input: 1, output: 1, cost: 0, context: 10, contextWindow: 100 }, lastReadSeq: 2, unread: 1, lastPost: { seq: 4, text: "@api blocked on schema", timestamp: at(4) } },
    { key: "w1", name: "api", status: "working", active: true, rules: ["looping: bash failed 3× in a row"], waiters: ["docs", "ui"], usage: { input: 1, output: 1, cost: 0, context: 90, contextWindow: 100 }, lastReadSeq: 3, unread: 0 },
  ],
});

test("triage puts the stall's subject first with its rules, waiters, context, cursor and last post, and the stall's age", async () => {
  assert.deepEqual(triageOrder(triageView().members, "api").map((member) => member.name), ["api", "ui", "coordinator"]);
  const h = triageHarness(triageView());
  await h.run(async (pane) => {
    for (const width of [100, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const screen = plain(pane.render(160));
    assert.match(screen, /⚠ stall @api for 2m0[5-9]s: @coordinator \[stall\] api is looping/);
    assert.match(screen, /▸ api · working · ctx ███90% · read #3 · no posts yet/);
    assert.match(screen, /looping: bash failed 3× in a row · 2 waiting on it: docs, ui/);
    assert.match(screen, /  ui · waiting · ctx ░░░10% · read #2 \(1 unread\) · last #4 .*: @api blocked on schema/);
    assert.match(screen, /unanswered: #3/);
    assert.match(screen, /coordinator · waiting · ctx █░░40% · read #4 · no posts yet/);
    assert.match(screen, /no rule fired/);
    assert.ok(screen.indexOf("▸ api") < screen.indexOf("  ui ·") && screen.indexOf("  ui ·") < screen.indexOf("  coordinator ·"));
  });
});

test("triage keys act on the selected member: u delivers, n nudges, c compacts, x then y stops, t shows the transcript, esc closes", async () => {
  const h = triageHarness(triageView());
  await h.run(async (pane) => {
    for (const key of ["u", "n", "c"]) pane.handleInput(key);
    await tick();
    assert.deepEqual(h.calls, ["deliver:w1", "nudge:w1", "compact:w1"]);
    assert.match(plain(pane.render(120)), /Compacting api: started/);
    pane.handleInput("x");
    assert.match(plain(pane.render(120)), /Stop worker api\? y\/n/);
    pane.handleInput("n");
    pane.handleInput("x"); pane.handleInput("y");
    await tick();
    assert.ok(h.calls.includes("stop:w1"));
    pane.handleInput("t");
    await tick();
    assert.match(plain(pane.render(120)), /Transcript · api[\s\S]*w1 ran npm test/);
    pane.handleInput(DOWN);
    await tick();
    assert.ok(h.calls.includes("unwatch:w1") && h.calls.includes("watch:w2"), "the transcript follows the selection");
    pane.handleInput("t");
    pane.handleInput(DOWN);
    // The coordinator has no transcript and cannot be stopped; u, n and c still reach it.
    pane.handleInput("t"); pane.handleInput("x");
    const screen = plain(pane.render(120));
    assert.doesNotMatch(screen, /Transcript|Stop worker/);
    assert.doesNotMatch(screen, /x stop|t transcript/);
    pane.handleInput("u");
    await tick();
    assert.equal(h.calls.at(-1), "deliver:coordinator");
    pane.handleInput(ESC);
    assert.equal(h.calls.at(-1), "closed");
  });
});

test("triage with no open stall says so, and a non-interactive session is told to use /swarm status", async () => {
  const h = triageHarness({ members: triageView().members.map((member) => ({ ...member, rules: [] })) });
  await h.run(async (pane) => { assert.match(plain(pane.render(120)), /No open stall\./); });
  const notes: string[] = [];
  await openTriagePane({ mode: "print", ui: { notify: (text: string) => notes.push(text) } } as any, {} as TriageSource);
  assert.deepEqual(notes, ["The stall triage requires interactive mode; use /swarm status."]);
});

test("triage scrolls a 16-member list on a 24-row terminal keeping both lines of the selection visible and clamping on resize/reload", async () => {
  const makeMembers = (count: number) => Array.from({ length: count }, (_, index) => ({
    key: `w${index}`,
    name: `worker-${String(index + 1).padStart(2, "0")}`,
    status: "waiting",
    active: true,
    rules: [`rule-${index + 1}`],
    waiters: [],
    contextPercent: 20,
    lastReadSeq: index,
    unread: 0,
  }));
  const h = triageHarness({ members: makeMembers(16) });
  await h.run(async (pane, tui) => {
    tui.terminal.rows = 24;
    for (const width of [100, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    let screen = plain(pane.render(100));
    assert.match(screen, /Stall triage · 1-\d+\/16/);
    assert.match(screen, /▸ worker-01 ·/);
    assert.match(screen, /    rule-1\b/);
    assert.doesNotMatch(screen, /worker-16 ·/);
    for (let step = 0; step < 15; step++) pane.handleInput(DOWN);
    for (const width of [100, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    screen = plain(pane.render(100));
    assert.match(screen, /Stall triage · \d+-16\/16/);
    assert.match(screen, /▸ worker-16 ·/);
    assert.match(screen, /    rule-16\b/);
    assert.doesNotMatch(screen, /worker-01 ·/);
    // pageUp moves back cleanly and keeps both lines of the selected member visible.
    pane.handleInput(PAGE_UP);
    screen = plain(pane.render(100));
    const selectedMatch = screen.match(/▸ worker-(\d+) ·/);
    assert.ok(selectedMatch);
    const chosen = selectedMatch[1]!;
    assert.ok(Number(chosen) < 16 && Number(chosen) >= 1);
    assert.match(screen, new RegExp(`    rule-${Number(chosen)}\\b`));
    // pageDown returns to the bottom.
    pane.handleInput(PAGE_DOWN); pane.handleInput(PAGE_DOWN);
    assert.match(plain(pane.render(100)), /▸ worker-16 ·[\s\S]*    rule-16\b/);
    // Up scrolls smoothly toward the top.
    for (let step = 0; step < 15; step++) pane.handleInput(UP);
    assert.match(plain(pane.render(100)), /▸ worker-01 ·[\s\S]*    rule-1\b/);
    // Resize taller and shrink the list via reload: scroll clamps without empty gap or crash.
    for (let step = 0; step < 15; step++) pane.handleInput(DOWN);
    pane.render(100);
    tui.terminal.rows = 40;
    assert.match(plain(pane.render(100)), /▸ worker-16 ·[\s\S]*    rule-16\b/);
    h.set({ members: makeMembers(3) });
    await tick();
    screen = plain(pane.render(100));
    assert.match(screen, /╭─ Stall triage ─+╮/);
    assert.match(screen, /▸ worker-01 ·[\s\S]*    rule-1\b/);
    assert.match(screen, /worker-03 ·[\s\S]*    rule-3\b/);
  });
});

test("triage transcript scrolls with pageUp/pageDown, pauses tail while scrolled up, resets tail on worker switch or toggle, and keeps DOWN switching workers", async () => {
  const watches = new Map<string, (update: { lines: string[] } | { error: unknown }) => void>();
  const h = triageHarness(triageView(), (id, show) => {
    h.calls.push(`watch:${id}`);
    watches.set(id, show);
    queueMicrotask(() => show({ lines: Array.from({ length: 60 }, (_, index) => `${id} line ${index + 1}`) }));
    return () => { h.calls.push(`unwatch:${id}`); if (watches.get(id) === show) watches.delete(id); };
  });
  await h.run(async (pane, tui) => {
    tui.terminal.rows = 24;
    pane.handleInput("t");
    await tick();
    let screen = plain(pane.render(120));
    assert.match(screen, /Transcript · api · lines \d+-60\/60/);
    assert.match(screen, /w1 line 60\b/);
    assert.doesNotMatch(screen, /w1 line 1\b/);
    assert.match(hintOf(pane.render(120)), /pageUp\/pageDown scroll/);
    pane.handleInput(PAGE_UP);
    screen = plain(pane.render(120));
    assert.doesNotMatch(screen, /w1 line 60\b/);
    const scrolledRange = screen.match(/lines (\d+)-(\d+)\/60/);
    assert.ok(scrolledRange);
    // New lines while scrolled up do not yank back to the tail.
    watches.get("w1")!({ lines: Array.from({ length: 65 }, (_, index) => `w1 line ${index + 1}`) });
    screen = plain(pane.render(120));
    assert.doesNotMatch(screen, /w1 line 65\b/);
    assert.match(screen, new RegExp(`lines ${scrolledRange[1]}-${scrolledRange[2]}/65`));
    // pageDown back to the end resumes following the tail.
    pane.handleInput(PAGE_DOWN); pane.handleInput(PAGE_DOWN);
    screen = plain(pane.render(120));
    assert.match(screen, /w1 line 65\b/);
    assert.match(screen, /lines \d+-65\/65/);
    // Scrolling up then pressing DOWN switches to the next worker and opens at its tail.
    pane.handleInput(PAGE_UP);
    assert.doesNotMatch(plain(pane.render(120)), /w1 line 65\b/);
    pane.handleInput(DOWN);
    await tick();
    assert.ok(h.calls.includes("unwatch:w1") && h.calls.includes("watch:w2"));
    screen = plain(pane.render(120));
    assert.match(screen, /Transcript · ui · lines \d+-60\/60/);
    assert.match(screen, /w2 line 60\b/);
    // Scrolling up then toggling transcript off and on resets to the tail.
    pane.handleInput(PAGE_UP);
    assert.doesNotMatch(plain(pane.render(120)), /w2 line 60\b/);
    pane.handleInput("t");
    pane.handleInput("t");
    await tick();
    assert.match(plain(pane.render(120)), /w2 line 60\b/);
  });
});

test("n nudges and c compacts the selected member, @ posts as user with the member prefilled, and the footer hints them", async () => {
  const view = { ...board(), monitor: { lastCheck: new Date().toISOString(), asleep: false } };
  const h = harness(view);
  await h.run(async (pane) => {
    assert.doesNotMatch(plain(pane.render(120)), /◇ monitor/, "the monitor shows only with the details");
    pane.handleInput("i");
    let screen = plain(pane.render(120));
    assert.match(screen, /◇ monitor · last check just now · rule-based · 0 model calls/);
    assert.match(hintOf(pane.render(120)), /@ post · n nudge · c compact · escape\/ctrl\+c close/);
    assert.match(screen, /Post 3\/3/);
    // The coordinator is selected first.
    pane.handleInput("n"); pane.handleInput("c");
    pane.handleInput(TAB); pane.handleInput(TAB); pane.handleInput(RIGHT);
    pane.handleInput("n"); pane.handleInput("c");
    await tick();
    assert.deepEqual(h.calls.actions, ["nudge:coordinator", "compact:coordinator", "nudge:w1", "compact:w1"]);
    assert.match(hintOf(pane.render(120)), /n nudge · c compact · x stop/);
    pane.handleInput("@");
    assert.match(hintOf(pane.render(120)), /post as user: @Scout\s+enter posts · escape\/ctrl\+c cancels/);
    for (const key of [..."rebase on main", "\u0007"]) pane.handleInput(key);
    // While writing, keys are text: x, n and c do nothing else.
    pane.handleInput("x"); pane.handleInput(BACKSPACE);
    pane.handleInput(ENTER);
    await tick();
    assert.equal(h.calls.actions.at(-1), "post:@Scout rebase on main");
    assert.doesNotMatch(plain(pane.render(120)), /Stop worker/);
    pane.handleInput("@"); pane.handleInput("q"); pane.handleInput(ESC);
    assert.equal(h.calls.closed, false, "escape cancels the post, not the pane");
    assert.equal(h.calls.actions.length, 5);
    // A stopped worker takes no nudge or compaction.
    h.set({ ...view, workers: [worker("w1", "Scout", { status: "stopped", active: false }), view.workers[1]!] });
    await tick();
    pane.handleInput("r"); pane.handleInput(RIGHT); pane.handleInput(RIGHT);
    assert.match(plain(pane.render(120)), /▸Scout/);
    pane.handleInput("n"); pane.handleInput("c");
    await tick();
    assert.equal(h.calls.actions.length, 5);
    assert.doesNotMatch(hintOf(pane.render(120)), /n nudge/);
  });
});

test("post list and message view render [kind] (skipping brief), warning-colored [ungrounded], sha and verdict", async () => {
  const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
  const view: PaneView = {
    ...board(),
    messages: [
      { seq: 1, workerId: "coordinator", text: "@scout brief text", mentions: ["scout"], timestamp: at(1), kind: "brief" },
      { seq: 2, workerId: "Scout", text: "checked index.ts:12", mentions: [], timestamp: at(2), kind: "evidence" },
      { seq: 3, workerId: "Verifier", text: "looks good", mentions: ["coordinator"], timestamp: at(3), kind: "review", ungrounded: true, sha: "9d41e07abcdef1234", verdict: "pass" },
    ],
  };
  await harness(view, {}, theme).run(async (pane) => {
    const rendered = pane.render(200).join("\n");
    assert.doesNotMatch(rendered, /\[brief\]/);
    assert.match(rendered, /#2 \d\d:\d\d Scout <muted>\[evidence\]<\/muted> checked index\.ts:12/);
    // Selected post still keeps [ungrounded] warning-colored.
    assert.match(rendered, /#3 \d\d:\d\d Verifier<\/accent> <muted>\[review\]<\/muted> <warning>\[ungrounded\]<\/warning> <accent>looks good<\/accent>/);
    assert.match(rendered, /<muted>\[review\]<\/muted> <warning>\[ungrounded\]<\/warning> · <dim>@9d41e07<\/dim> · <success>pass<\/success> · <dim>→ @coordinator<\/dim>/);
  });
  await harness(view).run(async (pane) => {
    for (const width of [120, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
  });
  // An ungrounded brief still renders `[brief] [ungrounded]`, matching `boardRow`.
  await harness({ ...board(), messages: [{ seq: 1, workerId: "coordinator", text: "@scout check", mentions: ["scout"], timestamp: at(1), kind: "brief", ungrounded: true }] }, {}, theme).run(async (pane) => {
    assert.match(pane.render(200).join("\n"), /<muted>\[brief\]<\/muted> <warning>\[ungrounded\]<\/warning>/);
  });
});

test("verification banner renders color-coded verified, stale, failed and unverified states in the board header", async () => {
  const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
  const paint = (color: string, text: string) => `<${color}>${text}</${color}>`;
  assert.equal(verificationLine({ state: "verified", headSha: "9d41e07abcdef", verifier: "verifier", verdict: "pass" }, paint), "<success>verifier · @9d41e07 · pass</success>");
  assert.equal(verificationLine({ state: "failed", headSha: "3f2c1ab999999", verifier: "auditor", verdict: "fail" }, paint), "<error>auditor · @3f2c1ab · fail</error>");
  assert.equal(verificationLine({ state: "stale", headSha: "deadbeef12345", verifiedSha: "9d41e07abcdef", verifier: "verifier", verdict: "pass" }, paint), "<warning>verifier · @9d41e07 · stale → @deadbee</warning>");
  assert.equal(verificationLine({ state: "unverified", headSha: "abc1234567890" }, paint), "<dim>verifier · @abc1234 · unverified</dim>");
  // Per repository: its name and branch lead the line, and a head git cannot read is unknown, in warning color.
  assert.equal(verificationLine({ repo: "/w/app", branch: "swarm/integration", state: "unknown", verifiedSha: "9d41e07abcdef", verifier: "judge" }, paint), "<warning>app swarm/integration · judge · @9d41e07 · unknown head</warning>");
  await harness({ ...board(), verification: [{ repo: "/w/api", branch: "swarm/integration", state: "verified", headSha: "9d41e07abcdef", verifier: "judge" }, { repo: "/w/web", branch: "swarm/integration", state: "stale", headSha: "deadbeef12345", verifiedSha: "9d41e07abcdef", verifier: "judge" }] }, {}, theme).run(async (pane) => {
    const header = pane.render(200).slice(0, 6).join("\n");
    assert.match(header, /<success>api swarm\/integration · judge · @9d41e07 · pass<\/success>.*<warning>web swarm\/integration · judge · @9d41e07 · stale → @deadbee<\/warning>/);
  });

  for (const [verification, expected] of [
    [{ state: "verified" as const, headSha: "9d41e07abcdef", verifier: "verifier", verdict: "pass" as const }, /<success>verifier · @9d41e07 · pass<\/success>/],
    [{ state: "stale" as const, headSha: "deadbeef12345", verifiedSha: "9d41e07abcdef", verifier: "verifier", verdict: "pass" as const }, /<warning>verifier · @9d41e07 · stale → @deadbee<\/warning>/],
    [{ state: "failed" as const, headSha: "3f2c1ab999999", verifier: "verifier", verdict: "fail" as const }, /<error>verifier · @3f2c1ab · fail<\/error>/],
  ] as const) {
    const view: PaneView = { ...board(), verification: [verification] };
    await harness(view, {}, theme).run(async (pane) => {
      const header = pane.render(120).slice(0, 6).join("\n");
      assert.match(header, expected);
    });
    await harness(view).run(async (pane) => {
      for (const width of [120, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    });
  }
});

test("parkedReason shows a parked worker as waiting with parked: <reason> on board cards and triage rows", async () => {
  const view: PaneView = {
    ...board(),
    workers: [
      worker("w1", "Scout", { status: "working", parkedReason: "awaiting @api schema" }),
      worker("w2", "Coder", { status: "working" }),
    ],
  };
  await harness(view).run(async (pane, tui) => {
    tui.terminal.rows = 50;
    for (const width of [120, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const screen = plain(pane.render(120));
    assert.match(screen, /○ waiting/);
    assert.match(screen, /parked: awaiting @api schema(?!…)/);
    assert.match(screen, /Roster · 3 members, 1 waiting/);
  });

  const triage: TriageView = {
    members: [
      { key: "w1", name: "Scout", status: "working", active: true, parkedReason: "waiting on @api\u0007", rules: [], waiters: [], lastReadSeq: 2, unread: 0 },
    ],
  };
  await triageHarness(triage).run(async (pane) => {
    for (const width of [120, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const screen = plain(pane.render(120));
    assert.match(screen, /▸ Scout · waiting · parked: waiting on @api · ctx /);
    assert.doesNotMatch(screen, /\u0007/);
  });
});

test("board and triage panes use custom keybindings for submit/confirm and declare blocked status", async () => {
  const customOptions: unknown[] = [];
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.input.submit": "ctrl+y",
    "tui.select.confirm": "ctrl+o",
  });
  const posted: string[] = [];
  const paneUi = {
    notify: () => {},
    custom: async (factory: Function, options: unknown) => {
      customOptions.push(options);
      const tui = { terminal: { rows: 40 }, requestRender: () => {} };
      const pane = await factory(tui, { fg: (_c: string, t: string) => t }, keybindings, () => {});
      pane.handleInput("@");
      for (const ch of "hi") pane.handleInput(ch);
      pane.handleInput("\x19"); // ctrl+y submits post
      pane.handleInput("\x0f"); // ctrl+o toggles message pane visibility
      pane.dispose();
    },
  };
  await openSwarmPane({ mode: "tui", ui: paneUi } as never, {
    load: async () => board(),
    subscribe: () => () => {},
    watchTranscript: () => () => {},
    stop: async () => {},
    post: async (text: string) => { posted.push(text); return "#4"; },
    nudge: async () => "#4",
    compact: async () => "started",
  }, false);
  assert.deepEqual(posted, ["@coordinator hi"]);
  assert.deepEqual((customOptions[0] as { blocked?: unknown })?.blocked, { kind: "question", message: "Inspect swarm board" });
  assert.deepEqual((customOptions[0] as { overlayOptions?: unknown })?.overlayOptions, { anchor: "top-left", width: "100%", maxHeight: "100%" });

  const triageUi = {
    notify: () => {},
    custom: async (factory: Function, options: unknown) => {
      customOptions.push(options);
      const pane = await factory({ terminal: { rows: 24 }, requestRender: () => {} }, { fg: (_c: string, t: string) => t }, keybindings, () => {});
      pane.dispose();
    },
  };
  await openTriagePane({ mode: "tui", ui: triageUi } as never, {
    load: async () => ({ members: [] }),
    subscribe: () => () => {},
    watchTranscript: () => () => {},
    stop: async () => {},
    nudge: async () => "#1",
    compact: async () => "started",
    deliver: async () => "nothing unread",
  });
  assert.deepEqual((customOptions[1] as { blocked?: unknown })?.blocked, { kind: "question", message: "Swarm stall triage" });
});
