import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { closeDurableRuntime, getDurableRuntime, hasDurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { onModelFallback, registerLevelsProvider, type LevelsConfig, type ModelFallback } from "@minhtri2710/pi-durable-shared/levels";
import { mkdtempSync as mkAgentDir, rmSync as rmAgentDir } from "node:fs";
import { tmpdir as agentTmp } from "node:os";
import { join as agentJoin } from "node:path";

// Workers connect every server of the agent dir's mcp.json: the tests get an empty one, not the user's.
const AGENT_DIR = mkAgentDir(agentJoin(agentTmp(), "agent-dir-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.once("exit", () => rmAgentDir(AGENT_DIR, { recursive: true, force: true }));

/** Pi's own session tree, in memory: b and c both follow a, and the session is on c. manager.branch(id) moves it, as /tree does. */
async function sessionTree(sessionId: string, dir = "") {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const tree = SessionManager.inMemory();
  const a = tree.appendCustomEntry("test"), b = tree.appendCustomEntry("test");
  tree.branch(a);
  const c = tree.appendCustomEntry("test");
  return { a, b, c, manager: Object.assign(tree, { getSessionId: () => sessionId, getSessionDir: () => dir }) };
}
const abortableHang = (_c: unknown, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
  if (options?.signal?.aborted) { reject(new Error("aborted")); return; }
  options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
});

function context(sessionId: string) {
  return {
    cwd: process.cwd(),
    isIdle: () => true,
    sessionManager: { getLeafId: () => null, getSessionId: () => sessionId, getSessionDir: () => "" },
    modelRegistry: { getAll: () => [], getProvider: () => undefined },
  } as any;
}

/** Waits for `done`. The deadline only ends a wait that never succeeds, so the test fails and cleans up instead of polling on. */
async function eventually(done: () => unknown) {
  for (const end = Date.now() + 60_000; !await done();) {
    if (Date.now() > end) throw new Error(`never came true: ${done}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a worker's board wait parks across a restart until a post wakes it", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { appendMessage, createSwarmExtension } = await import("./board.ts"); const { snapshot, Swarm } = await import("./swarm-state.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-test-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", timeoutMs: 60000 }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  const ref: any = {};
  const swarm = createSwarmExtension(ref);
  const open = async () => {
    const registry = createRegistry();
    registry.install(swarm);
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "swarm.sqlite")), { models: () => models, registry }, BACKGROUND_CONTEXT);
    ref.value = { harness, registry, models, settling: new Set() };
    harness.resume();
    return harness;
  };
  try {
    let harness = await open();
    const model = faux.getModel();
    const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [swarm] } }, BACKGROUND_CONTEXT);
    // A registered worker, so its wait is a named one.
    await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
    const submissionId = (await worker.submit({ type: "input", content: "wait for the board" }, BACKGROUND_CONTEXT)).id;
    await eventually(async () => (await harness.inspect(BACKGROUND_CONTEXT)).tasks.some((task) => task.record.state.status === "sleeping"));
    await harness.close(BACKGROUND_CONTEXT);
    harness = await open();
    await appendMessage(ref.value, "coordinator", "go ahead");
    const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
    assert.equal((await submission!.wait(BACKGROUND_CONTEXT)).status, "done");
    const resumed = (await harness.conversation(worker.id, BACKGROUND_CONTEXT))!;
    assert.match(JSON.stringify((await resumed.context(BACKGROUND_CONTEXT)).messages), /go ahead/);
    // A wait whose message is already on the board returns at once, without parking.
    faux.appendResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", since: 0 }), { stopReason: "toolUse" }), fauxAssistantMessage("seen")]);
    assert.equal((await (await resumed.submit({ type: "input", content: "read" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(JSON.stringify((await resumed.context(BACKGROUND_CONTEXT)).messages).match(/#1 coordinator: go ahead/g)?.length, 2);
    assert.equal((await snapshot(ref.value)).sequence, 1);
    await harness.close(BACKGROUND_CONTEXT);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("add installs pi-guards' extensions in the worker's harness, also when pi-guards arrives after the runtime opened", async () => {
  const { default: swarm } = await import("./index.ts");
  const { PEER_PREFIX } = await import("./swarm-utils.ts");
  const key = Symbol.for("pi-guards.host");
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "medium", modelRegistry: { getAll: () => [], getProvider: () => undefined, find: () => undefined, hasConfiguredAuth: () => false } };
  const add = (params: object) => tools.swarm.execute("id", { action: "add", name: "w", brief: "b", ...params }, undefined, undefined, ctx);
  delete (globalThis as any)[key];
  await assert.rejects(add({}), /unknown or unauthenticated/);
  // pi-guards arriving while the runtime stays open, as after a /reload that added it: its guards still join.
  const opened: string[] = [], options: unknown[] = [];
  (globalThis as any)[key] = { version: 1, extensions: (host: string, option?: unknown) => { options.push(option); return [{ name: `guard-for-${host}` }]; }, opened: (host: string) => opened.push(host), closed: () => {} };
  await assert.rejects(add({}), /unknown or unauthenticated/);
  assert.deepEqual(opened, ["swarm"]);
  // Peer posts must stay out of the guard model's view of what the user wants.
  assert.deepEqual(options, [{ untrustedPrefixes: [PEER_PREFIX] }]);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  assert.ok(runtime.registry.snapshot().extension("guard-for-swarm"));
  delete (globalThis as any)[key];
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a reload that loads the board module again keeps the session's board: the new copy finds the ref and board the old one made", async () => {
  const { loadTwice } = await import("@minhtri2710/pi-durable-shared/testing");
  const [older, newer] = await loadTwice<typeof import("./board.ts")>(new URL("./board.ts", import.meta.url).href);
  const { default: swarm } = await import("./index.ts");
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  try {
    await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    assert.equal(newer.refFor(ctx), older.refFor(ctx), "one ref per session across module copies");
    assert.equal(newer.refFor(ctx).board, older.refFor(ctx).board);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("after a reload a worker's post reaches the live coordinator, not the reloaded-away instance", async () => {
  const { default: swarm } = await import("./index.ts"); const { snapshot, Swarm } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  // An instance whose pi Pi has invalidated throws on every call, as after /reload.
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    const pi = { stale: false, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}),
      sendMessage: (message: { content: string }) => { if (pi.stale) throw new Error("This extension ctx is stale after session replacement or reload."); sent.push(message.content); } };
    swarm(pi as any);
    return { pi, tools, on, sent };
  };
  const old = instance();
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  await old.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
  await old.on.session_shutdown({ reason: "reload" }, ctx);
  old.pi.stale = true;
  const fresh = instance();
  await fresh.tools.swarm.execute("id", { action: "wake", wake: "all" }, undefined, undefined, ctx);
  // A worker in the kept runtime posts through the board extension the old instance installed.
  const faux = fauxProvider();
  runtime.models.setProvider(faux.provider);
  const model = faux.getModel();
  const board = runtime.registry.snapshot().extension("swarm")!;
  const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "working" }); }, BACKGROUND_CONTEXT);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "post", text: "found it" }), { stopReason: "toolUse" }), fauxAssistantMessage("posted")]);
  await (await worker.submit({ type: "input", content: "report" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  const transcript = JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages);
  assert.match(transcript, /Posted swarm message #1/);
  assert.equal((await snapshot(runtime)).messages.length, 1);
  assert.deepEqual(fresh.sent.map((text) => /found it/.test(text)), [true]);
  await fresh.on.session_shutdown({ reason: "quit" }, ctx);
});

test("a post landing while a worker's wait expires reaches the worker", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { appendMessage, createSwarmExtension } = await import("./board.ts"); const { Swarm } = await import("./swarm-state.ts");
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", timeoutMs: 100 }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  const ref: any = {};
  const board = createSwarmExtension(ref);
  const registry = createRegistry();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  harness.resume();
  const model = faux.getModel();
  const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
  await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
  // The expired wait reads the board, then a post lands before the wait gives up its place.
  const read = harness.snapshot.bind(harness);
  let reads = 0, posted: Promise<unknown> | undefined;
  (harness as any).snapshot = async (...args: any[]) => {
    const value = await read(...(args as [any, any]));
    if (args[0] === Swarm && ++reads === 2) { posted = appendMessage(ref.value, "coordinator", "@scout here it is"); await posted; }
    return value;
  };
  await (await worker.submit({ type: "input", content: "wait" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  await posted;
  // Once: as the wait's result, not also as a steer.
  assert.equal(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).match(/here it is/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("the pane's transcript of a worker follows its commits and stops at the stop", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { paneSource } = await import("./swarm-view.ts"); const { Swarm } = await import("./swarm-state.ts");
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
  const ref: any = {};
  const board = createSwarmExtension(ref);
  const registry = createRegistry();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  harness.resume();
  try {
    const model = faux.getModel();
    const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "working" }); }, BACKGROUND_CONTEXT);
    const shown: string[][] = [];
    const settle = async (test: () => boolean) => { for (let i = 0; i < 500 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(test(), JSON.stringify(shown.at(-1))); };
    const source = paneSource(ref.value, { ...context(`pane-${crypto.randomUUID()}`), model: undefined } as any);
    const stop = source.watchTranscript("w1", (update) => { assert.ok("lines" in update, String((update as any).error)); shown.push(update.lines); });
    await settle(() => shown.length > 0);
    assert.deepEqual(shown.at(-1), ["No transcript entries."]);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await settle(() => shown.at(-1)!.some((line) => /first answer/.test(line)));
    stop();
    const seen = shown.length;
    await (await worker.submit({ type: "input", content: "again" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(shown.length, seen, "a stopped watch shows nothing more");
    const gone: unknown[] = [];
    source.watchTranscript("nobody", (update) => gone.push(update));
    await settle(() => gone.length > 0);
    assert.deepEqual(gone, [{ lines: ["The worker is gone."] }]);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("a worker added before pi-guards arrives gets its guards once they are installed", async () => {
  const { default: swarm } = await import("./index.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  const { defineExtension } = await import("@earendil-works/pi-durable");
  const key = Symbol.for("pi-guards.host");
  delete (globalThis as any)[key];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => abortableHang) as never);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const early = (await runtime.harness.snapshot((await import("./swarm-state.ts")).Swarm, BACKGROUND_CONTEXT))!.workers[0];
  // pi-guards arrives while the runtime stays open.
  (globalThis as any)[key] = { version: 1, extensions: () => [defineExtension({ name: "guard-late" })], opened: () => {}, closed: () => {}, pending: () => [] };
  await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
  const agent = await (await runtime.harness.conversation(early.conversationId as never, BACKGROUND_CONTEXT))!.agent(BACKGROUND_CONTEXT);
  assert.ok(agent.extensions.some((extension) => extension.name === "guard-late"));
  delete (globalThis as any)[key];
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a worker is recorded with its conversation: a refused add creates none, and a brief not yet sent goes out at the next session start", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const create = runtime.harness.createConversation.bind(runtime.harness);
  const created: number[] = [];
  runtime.harness.createConversation = async (options, context) => { const conversation = await create(options, context); created.push(conversation.id); return conversation; };
  // Both pass the check on the snapshot; the creating commit refuses the second.
  const adds = await Promise.allSettled([1, 2].map(() => tools.swarm.execute("id", { action: "add", name: "twin", brief: "b", model: spec }, undefined, undefined, ctx)));
  assert.deepEqual(adds.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((adds.find((item) => item.status === "rejected") as PromiseRejectedResult).reason), /already exists/);
  assert.equal(created.length, 1);
  const twin = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0];
  assert.deepEqual([twin.conversationId, twin.submissionId > 0], [created[0], true]);
  // What a process that died between the creating commit and the brief's admission leaves.
  const late = await create({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id } } }, BACKGROUND_CONTEXT);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "late1", name: "late", model: spec, thinking: "off", brief: "the late brief", conversationId: late.id, submissionId: 0, status: "working" }); }, BACKGROUND_CONTEXT);
  await on.session_start({}, ctx);
  const sent = async () => JSON.stringify((await late.context(BACKGROUND_CONTEXT)).messages);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !/the late brief/.test(await sent())) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(await sent(), /the late brief/);
  assert.ok((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((item) => item.id === "late1")!.submissionId > 0);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("triage and restart deliver only outstanding mentions, not the brief or a previous steer", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { appendMessage } = await import("./board.ts");
  const { triageSource } = await import("./swarm-view.ts");
  const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  const { details: { id } } = await s.swarmCall({ action: "add", name: "early", brief: "original" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), triage = triageSource(runtime, s.ctx);
  const current = async () => (await snapshot(runtime)).workers[0]!;
  const conversation = (await runtime.harness.conversation((await current()).conversationId as never, BACKGROUND_CONTEXT))!;
  const transcript = async () => JSON.stringify((await conversation.context(BACKGROUND_CONTEXT)).messages);
  const idle = async () => {
    for (const end = Date.now() + 3000; Date.now() < end && (await current()).status !== "waiting";) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await current()).status, "waiting");
  };
  await idle();
  await s.swarmCall({ action: "post", text: "@early normal" });
  await idle();
  assert.equal((await triage.load()).members[1]!.unread, 0);
  assert.equal(await triage.deliver(id), "nothing unread");
  // Interrupt after the board commit but before admission, first with manual delivery, then recovery.
  await appendMessage(runtime, "user", "@early manual");
  assert.equal((await triage.load()).members[1]!.unread, 1);
  await Promise.all([triage.deliver(id), triage.deliver(id)]);
  await idle();
  await appendMessage(runtime, "user", "@early recovered");
  s.on.session_start({}, s.ctx);
  for (const end = Date.now() + 3000; Date.now() < end && !(await transcript()).includes("@early recovered");) await new Promise((r) => setTimeout(r, 10));
  await idle();
  assert.deepEqual((await transcript()).match(/@early (?:original|normal|manual|recovered)/g), ["@early original", "@early normal", "@early manual", "@early recovered"]);
  assert.equal((await triage.load()).members[1]!.unread, 0);
});

test("a steer queued as a worker decides to park is placed without a second ping", async (t) => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { Swarm } = await import("./swarm-state.ts");
  const s = await swarmOn();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // The shutdown waits for the run, which a test that failed early still holds.
  t.after(() => { release(); return s.shutdown(); });
  s.faux.setResponses([async () => { await gate; return fauxAssistantMessage(fauxToolCall("swarm", { action: "park" }), { stopReason: "toolUse" }); }, fauxAssistantMessage("resumed")] as never);
  await s.swarmCall({ action: "add", name: "early", brief: "ask" });
  const { harness } = await getDurableRuntime(s.ctx, "pi-swarm");
  const worker = async () => (await harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!;
  await eventually(() => s.faux.state.callCount);
  await s.swarmCall({ action: "post", text: "@early answer" });
  release();
  for (const end = Date.now() + 3000; Date.now() < end && (await worker()).status === "working";) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await worker()).status, "waiting");
  assert.equal(s.faux.state.callCount, 2);
  const conversation = await harness.conversation((await worker()).conversationId as never, BACKGROUND_CONTEXT);
  assert.equal(JSON.stringify((await conversation!.context(BACKGROUND_CONTEXT)).messages).match(/@early answer/g)?.length, 1);
});

test("a worker whose run fails with a peer's message queued answers that message instead of staying busy", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  let fail!: () => void;
  const held = new Promise<void>((resolve) => { fail = resolve; });
  faux.setResponses([
    async () => { await held; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request: bad schema" }); },
    fauxAssistantMessage("got your message"),
  ] as never);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  await eventually(() => faux.state.callCount);
  // A peer's message steers the busy worker, then its run fails.
  await tools.swarm.execute("id", { action: "post", text: "@early here is the file" }, undefined, undefined, ctx);
  fail();
  const deadline = Date.now() + 5000;
  let status;
  while (Date.now() < deadline) {
    status = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0].status;
    if (status !== "working") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status, "waiting");
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a worker whose run hits a quota pauses, shows as paused, and a mention of it starts it again", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  // An exhausted quota, which the runtime does not retry, until it comes back.
  let quota = true;
  const reply = async () => quota ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota: You exceeded your current quota" }) : fauxAssistantMessage("back at it");
  faux.setResponses([reply, reply] as never);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const settled = async (status: string) => {
    const deadline = Date.now() + 5000;
    let worker;
    while (Date.now() < deadline) {
      worker = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0];
      if (worker.status === status) return worker;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return worker;
  };
  assert.match((await settled("failed"))?.lastError ?? "", /^quota or rate limit: /);
  const calls = faux.state.callCount;
  const status = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
  assert.match(status.content[0].text, /early \(\w+\) · paused \(quota or rate limit: /);
  // No timer restarts it; a post naming it does.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(faux.state.callCount, calls, "a paused worker is not retried on its own");
  quota = false;
  const posted = await tools.swarm.execute("id", { action: "post", text: "@early carry on" }, undefined, undefined, ctx);
  assert.match(posted.content[0].text, /notified early/);
  const resumed = await settled("waiting");
  assert.deepEqual([resumed?.status, resumed?.lastError, faux.state.callCount], ["waiting", undefined, calls + 1]);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("status shows each worker's tokens, cost and context from its conversation, and the swarm's total", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const { UsageDoc } = await import("@earendil-works/pi-durable");
  const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 1000 }] }), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, appendUsage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses([fauxAssistantMessage("done")]);
  try {
    await tools.swarm.execute("id", { action: "add", name: "scout", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    await eventually(async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.status !== "working");
    const worker = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!;
    const answered = (await runtime.harness.snapshot(UsageDoc, worker.conversationId as never, BACKGROUND_CONTEXT))!.models[`${model.provider}/${model.id}`]!;
    // The faux model prices nothing: a tool's priced spend in the same ledger counts too.
    const tool = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0.5, output: 0.75, cacheRead: 0, cacheWrite: 0, total: 1.25 } };
    await runtime.harness.commit(async (tx) => { (await tx.doc(UsageDoc, worker.conversationId as never)).tools.search = tool; }, BACKGROUND_CONTEXT);
    const status = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    const [row, total] = status.content[0].text.split("\n");
    const usage = status.details.usage[worker.id];
    assert.deepEqual([usage.input, usage.output, usage.cost, usage.contextWindow], [answered.input + answered.cacheRead + answered.cacheWrite + 100, answered.output + 50, 1.25, 1000]);
    assert.equal(usage.context, answered.totalTokens, "the context is the newest answer's");
    assert.match(row, /^scout \(\w+\) · waiting · \S+ · ↑\S+ ↓\S+ · \$1\.25 · ctx \d+% of 1k$/);
    assert.match(total, /^Total · ↑\S+ ↓\S+ · \$1\.25$/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a post after a wait's deadline, before its wake reads the board, reaches the worker once", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { Swarm } = await import("./swarm-state.ts");
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", timeoutMs: 100 }), { stopReason: "toolUse" }), fauxAssistantMessage("done"), fauxAssistantMessage("again"), fauxAssistantMessage("again")]);
  const ref: any = {};
  const board = createSwarmExtension(ref);
  const registry = createRegistry();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  harness.resume();
  const model = faux.getModel();
  const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
  const coordinator = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
  await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting" }, { id: "l1", name: "lead", model: "m", thinking: "off", brief: "b", conversationId: coordinator.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
  // The wake's first read of the board waits until a post through the tool has landed past the deadline.
  const read = harness.snapshot.bind(harness);
  let reads = 0, posted: Promise<unknown> | undefined;
  const tool = board.tools![0] as any;
  (harness as any).snapshot = async (...args: any[]) => {
    if (args[0] === Swarm && ++reads === 2) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      posted = tool.execute({ action: "post", text: "@scout here it is" }, { conversationId: coordinator.id, taskId: -1 }, BACKGROUND_CONTEXT);
      await posted;
    }
    return read(...(args as [any, any]));
  };
  await (await worker.submit({ type: "input", content: "wait" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  await posted;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const idle = async () => { await eventually(async () => !(await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === worker.id && record.state.status !== "terminal")); };
  await idle();
  assert.equal(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).match(/here it is/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a mention posted right after another post woke a worker's wait reaches the worker once", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { Swarm } = await import("./swarm-state.ts");
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", timeoutMs: 60000 }), { stopReason: "toolUse" }), fauxAssistantMessage("done"), fauxAssistantMessage("again"), fauxAssistantMessage("again")]);
  const ref: any = {};
  const board = createSwarmExtension(ref);
  const registry = createRegistry();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  harness.resume();
  const model = faux.getModel();
  const agent = { model: { provider: model.provider, modelId: model.id }, extensions: [board] };
  const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
  const coordinator = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
  await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting" }, { id: "l1", name: "lead", model: "m", thinking: "off", brief: "b", conversationId: coordinator.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
  const run = await worker.submit({ type: "input", content: "wait" }, BACKGROUND_CONTEXT);
  await eventually(async () => (await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.state.status === "sleeping"));
  // The first post wakes the wait; the second lands before the wake reads the board.
  const tool = board.tools![0] as any, post = (text: string) => tool.execute({ action: "post", text }, { conversationId: coordinator.id, taskId: -1 }, BACKGROUND_CONTEXT);
  await Promise.all([post("first"), post("@scout urgent")]);
  await run.wait(BACKGROUND_CONTEXT);
  await eventually(async () => !(await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === worker.id && record.state.status !== "terminal"));
  assert.equal(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).match(/@scout urgent/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a mention a wait took over reaches the worker when the wait is aborted before returning it", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { Swarm } = await import("./swarm-state.ts");
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", timeoutMs: 60000 }), { stopReason: "toolUse" }), fauxAssistantMessage("done"), fauxAssistantMessage("again"), fauxAssistantMessage("again")]);
  const ref: any = {};
  const board = createSwarmExtension(ref);
  const registry = createRegistry();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  harness.resume();
  const model = faux.getModel();
  const agent = { model: { provider: model.provider, modelId: model.id }, extensions: [board] };
  const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
  const coordinator = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
  await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting" }, { id: "l1", name: "lead", model: "m", thinking: "off", brief: "b", conversationId: coordinator.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
  const run = await worker.submit({ type: "input", content: "wait" }, BACKGROUND_CONTEXT);
  const sleeping = async () => (await harness.inspect(BACKGROUND_CONTEXT)).tasks.find(({ record }) => record.state.status === "sleeping");
  await eventually(() => sleeping());
  const waitTask = (await sleeping())!.record.id;
  // The woken wait is held at its first read until the post has landed and the wait is aborted.
  const read = harness.snapshot.bind(harness), tool = board.tools![0] as any;
  let reads = 0, aborted: Promise<unknown> | undefined;
  (harness as any).snapshot = async (...args: any[]) => {
    if (args[0] === Swarm && ++reads === 2) aborted = harness.abortTask(waitTask, BACKGROUND_CONTEXT);
    return read(...(args as [any, any]));
  };
  await tool.execute({ action: "post", text: "@scout here it is" }, { conversationId: coordinator.id, taskId: -1 }, BACKGROUND_CONTEXT);
  await run.wait(BACKGROUND_CONTEXT).catch(() => {});
  await aborted?.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  await eventually(async () => !(await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === worker.id && record.state.status !== "terminal"));
  const text = JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(text.match(/here it is/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a shutdown while an open is pending closes that runtime and does not reopen it", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const opening = getDurableRuntime(ctx, "pi-swarm");
  await closeDurableRuntime(ctx, "pi-swarm");
  await assert.rejects(opening, /closed while opening/);
  assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false);
  // A tool call racing the shutdown of an open runtime does not hand the closed one back to the board.
  const { default: swarm } = await import("./index.ts"); const { refFor } = await import("./board.ts");
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const ref = refFor(ctx);
  const racing = tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  await on.session_shutdown({ reason: "quit" }, ctx);
  await assert.rejects(racing, /closed/);
  assert.equal(ref.value, undefined);
  const shared = (globalThis as any)[Symbol.for("pi-worker-mcp")];
  assert.equal(shared.holders?.has(`pi-swarm:${ctx.sessionManager.getSessionId()}`) ?? false, false, "the cancelled open lets go of the MCP connections");
});

test("a session claims the shared MCP connections before connecting, so another session letting go meanwhile cannot close them", async () => {
  const { holdWorkerMcp, releaseWorkerMcp } = await import("@minhtri2710/pi-durable-shared/mcp-tools");
  const { default: swarm } = await import("./index.ts");
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = context(`memory-${crypto.randomUUID()}`), shared = (globalThis as any)[Symbol.for("pi-worker-mcp")];
  holdWorkerMcp("pi-teamwork:other");
  const opening = tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  await releaseWorkerMcp("pi-teamwork:other");
  assert.deepEqual([...shared.holders], [`pi-swarm:${ctx.sessionManager.getSessionId()}`], "held while still connecting");
  await opening;
  await on.session_shutdown({ reason: "quit" }, ctx);
  assert.equal(shared.holders.size, 0);
});

test("reading models, status or a transcript creates no swarm database; only the swarm tool does", async () => {
  const { mkdtemp, readdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-read-"));
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`disk-${crypto.randomUUID()}`), modelRegistry: { getAll: () => [], getProvider: () => undefined, getAvailable: async () => [{ provider: "p", id: "m", name: "M" }] } };
  ctx.sessionManager.getSessionDir = () => dir;
  const read = (params: object) => tools.swarm_read.execute("id", params, undefined, undefined, ctx);
  try {
    assert.equal((await read({ action: "models" })).content[0].text, "p/m");
    assert.equal((await read({ action: "status" })).content[0].text, "No swarm workers.");
    await assert.rejects(read({ action: "transcript", name: "x" }), /existing worker/);
    assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false);
    assert.deepEqual(await readdir(dir), [], "no database file");
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), true);
    assert.equal((await read({ action: "status" })).content[0].text.includes("No swarm workers."), true);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); await rm(dir, { recursive: true, force: true }); }
});

test("a post from a conversation that is no swarm worker is refused", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { snapshot } = await import("./swarm-state.ts");
  const ref: any = {}, board = createSwarmExtension(ref), registry = createRegistry(), models = createModels();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  const tool = board.tools![0] as any;
  await assert.rejects(tool.execute({ action: "post", text: "@all I am the coordinator" }, { conversationId: 12345, taskId: -1 }, BACKGROUND_CONTEXT), /Only swarm workers/);
  assert.equal((await snapshot(ref.value)).messages.length, 0);
  await harness.close(BACKGROUND_CONTEXT);
});

test("stopping a worker drops its returned waits", async () => {
  const { default: swarm } = await import("./index.ts"); const { Waiters } = await import("./swarm-state.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => abortableHang) as never);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const { Swarm: Roster } = await import("./swarm-state.ts");
  const earlyConversation = (await runtime.harness.snapshot(Roster, BACKGROUND_CONTEXT))!.workers.find((worker) => worker.name === "early")!.conversationId;
  // A returned wait of an earlier worker that had the same name (another conversation) is not this worker's.
  await runtime.harness.commit(async (tx) => { (await tx.doc(Waiters)).waiters.push({ taskId: 99, cursor: 0, name: "early", conversationId: earlyConversation, returned: true }, { taskId: 98, cursor: 0, name: "other", conversationId: -1, returned: true }, { taskId: 97, cursor: 0, name: "early", conversationId: -2, returned: true }); }, BACKGROUND_CONTEXT);
  await tools.swarm.execute("id", { action: "stop", name: "early" }, undefined, undefined, ctx);
  assert.deepEqual((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters.map((waiter) => waiter.taskId), [98, 97]);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a worker's board read in one session does not show another session's board", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {};
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
    return { tools, on };
  };
  const base = { model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  const a = { ...context(`memory-${crypto.randomUUID()}`), ...base }, b = { ...context(`memory-${crypto.randomUUID()}`), ...base };
  const first = instance(), second = instance();
  await first.tools.swarm.execute("id", { action: "post", text: "plan for a" }, undefined, undefined, a);
  const runtime = await getDurableRuntime(a, "pi-swarm");
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: 777, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
  // The other session uses swarm last; session a's worker then reads its board.
  await second.tools.swarm.execute("id", { action: "post", text: "secret of b" }, undefined, undefined, b);
  const tool = runtime.registry.snapshot().extension("swarm")!.tools![0] as any;
  const read = await tool.execute({ action: "read" }, { conversationId: 777, taskId: -1, commit: runtime.harness.commit.bind(runtime.harness) }, BACKGROUND_CONTEXT);
  assert.match(read.output[0].text, /plan for a/);
  assert.doesNotMatch(read.output[0].text, /secret of b/);
  await first.on.session_shutdown({ reason: "quit" }, a);
  await second.on.session_shutdown({ reason: "quit" }, b);
});

test("on session start a stopped worker that still runs is aborted, and a wait cut off before parking hands back its posts", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm, Waiters } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  // The stopped worker's run lasts until aborted.
  const hang = (_c: unknown, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  faux.setResponses([hang, fauxAssistantMessage("idle"), fauxAssistantMessage("got it")] as never);
  const spec = `${model.provider}/${model.id}`;
  await tools.swarm.execute("id", { action: "add", name: "gone", brief: "b", model: spec }, undefined, undefined, ctx);
  await eventually(() => faux.state.callCount);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: spec }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const workers = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers;
  await eventually(async () => (await workers()).find((item) => item.name === "early")!.status === "waiting");
  const earlyId = (await workers()).find((item) => item.name === "early")!.conversationId;
  // As left by a restart: a stop cut off before its abort, and a wait whose task ended before it parked, with a post.
  await runtime.harness.commit(async (tx) => {
    const state = await tx.doc(Swarm);
    state.workers.find((item) => item.name === "gone")!.status = "stopped";
    state.messages.push({ seq: 1, id: "m1", workerId: "coordinator", text: "@early here it is", mentions: ["early"], timestamp: "" });
    state.sequence = 1;
    (await tx.doc(Waiters)).waiters.push({ taskId: 999999, cursor: 0, name: "early", conversationId: earlyId, held: [1] });
  }, BACKGROUND_CONTEXT);
  await on.session_start({ reason: "startup" }, ctx);
  const gone = (await workers()).find((item) => item.name === "gone")!, early = (await workers()).find((item) => item.name === "early")!;
  const deadline = Date.now() + 5000;
  const live = async () => (await runtime.harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === gone.conversationId && record.state.status !== "terminal");
  while (Date.now() < deadline && (await live() || !/here it is/.test(JSON.stringify((await (await runtime.harness.conversation(early.conversationId as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages)))) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await live(), false);
  assert.match(JSON.stringify((await (await runtime.harness.conversation(early.conversationId as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages), /here it is/);
  assert.deepEqual((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters, []);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("add with worktree gives the worker its own branch and checkout, and refuses outside a git repository", async (t) => {
  const { mkdtemp, realpath, rm, stat } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts"); const { snapshot } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  const switched: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, setModel: async (next: any) => { switched.push(`${next.provider}/${next.id}`); return true; }, setThinkingLevel: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const { mkdir } = await import("node:fs/promises");
  const repo = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-git-"))), plain = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-plain-")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" });
  const ctxFor = (cwd: string) => ({ ...context(`memory-${crypto.randomUUID()}`), cwd, model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry });
  // The worker's bash call shows where its tools run: in its worktree, at the subdirectory Pi was started in.
  faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "pwd > where.txt" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  try {
    git("init", "-q"); await mkdir(join(repo, "pkg")); await (await import("node:fs/promises")).writeFile(join(repo, "pkg", "keep"), ""); git("add", "."); git("commit", "-q", "-m", "init");
    const ctx = ctxFor(join(repo, "pkg"));
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "plainer", brief: "b", model: spec, worktree: true }, undefined, undefined, ctxFor(plain)), /git repository/);
    // Root ignores mode bits (the sandbox guest runs as root, see pi-durable-shared's sandbox.ts), so this refusal is tested only as a regular user.
    await t.test("a repository that takes no writes: the error names the place the worktree needs", { skip: process.getuid?.() === 0 && "uid 0 ignores the read-only mode this needs; runs as a regular user" }, async () => {
      const { chmod } = await import("node:fs/promises");
      const locked = join(plain, "locked"), inner = join(locked, "repo");
      await mkdir(inner, { recursive: true });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", "init", "-q"], { cwd: inner });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "chore: init"], { cwd: inner });
      await chmod(inner, 0o555);
      try { await assert.rejects(tools.swarm.execute("id", { action: "add", name: "stuck", brief: "b", model: spec, worktree: true }, undefined, undefined, ctxFor(inner)), /write access in the repository/); }
      finally { await chmod(inner, 0o755); }
    });
    const added = await tools.swarm.execute("id", { action: "add", name: "tree", brief: "b", model: spec, worktree: true }, undefined, undefined, ctx);
    const { branch, cwd } = added.details, runtime = await getDurableRuntime(ctx, "pi-swarm");
    assert.match(branch, /^swarm\/tree-[0-9a-f]{8}$/);
    assert.ok((await stat(cwd)).isDirectory());
    assert.equal(cwd, join(`${repo}/.pi/worktrees/swarm`, branch.slice("swarm/".length), "pkg"));
    const submission = await runtime.harness.submission((await snapshot(runtime)).workers[0].submissionId as never, BACKGROUND_CONTEXT);
    assert.equal((await submission!.wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal((await (await import("node:fs/promises")).readFile(join(cwd, "where.txt"), "utf8")).trim(), cwd);
    assert.equal(git("status", "--porcelain"), "");
    // A refused add leaves neither its worktree nor its branch.
    const create = runtime.harness.createConversation;
    runtime.harness.createConversation = async () => { throw new Error("refused"); };
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "doomed", brief: "b", model: spec, worktree: true }, undefined, undefined, ctx), /refused/);
    runtime.harness.createConversation = create;
    assert.doesNotMatch(git("worktree", "list", "--porcelain") + git("branch", "--list", "swarm/*"), /doomed/);
    // A brief that cannot be posted to the board fails the whole add: the worker is stopped and its worktree removed.
    const lookup = runtime.harness.conversation;
    runtime.harness.conversation = async () => { throw new Error("board refused"); };
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "unposted", brief: "b", model: spec, worktree: true }, undefined, undefined, ctx), /board refused/);
    runtime.harness.conversation = lookup;
    assert.doesNotMatch(git("worktree", "list", "--porcelain") + git("branch", "--list", "swarm/*"), /unposted/);
    assert.equal((await snapshot(runtime)).workers.find((worker) => worker.name === "unposted")?.status, "stopped");
    // The longest brief the schema takes, under the longest name, fits the board post.
    const { Value } = await import("typebox/value");
    const longest = "x".repeat(7950), schema = tools.swarm.parameters;
    assert.ok(Value.Check(schema, { action: "add", name: "n".repeat(48), brief: longest }));
    assert.ok(!Value.Check(schema, { action: "add", name: "n", brief: longest + "x" }));
    assert.ok(`@${"n".repeat(48)} ${longest}`.length <= 8000);
    assert.match(git("branch", "--list", "swarm/*"), /swarm\/tree-/);
    assert.ok(git("worktree", "list", "--porcelain").includes(`branch refs/heads/${branch}`));
    assert.equal((await snapshot(runtime)).workers[0].branch, branch);
    // stop with cleanup: a worktree with uncommitted files stays, a clean one goes with its branch, and force discards the rest.
    const stop = (params: object) => tools.swarm.execute("id", { action: "stop", name: "tree", ...params }, undefined, undefined, ctx);
    const kept = (await stop({ cleanup: true })).content[0].text;
    assert.match(kept, /Kept .*1 uncommitted file/, "where.txt is untracked");
    assert.ok((await stat(cwd)).isDirectory());
    assert.match((await stop({ cleanup: true, force: true })).content[0].text, /Removed .* and branch swarm\/tree-/);
    await assert.rejects(stat(cwd));
    assert.equal(git("branch", "--list", "swarm/*"), "");
    // The record forgets what was removed, so a second cleanup has nothing to do instead of failing in git.
    assert.deepEqual([(await snapshot(runtime)).workers[0].cwd, (await snapshot(runtime)).workers[0].branch], [undefined, undefined]);
    assert.match((await stop({ cleanup: true })).content[0].text, /has no worktree/);
    // An already-stopped worker is cleaned up by a later stop: a fresh read of the stored record no longer has its cwd or branch.
    faux.setResponses([fauxAssistantMessage("done")]);
    const second = await tools.swarm.execute("id", { action: "add", name: "tree2", brief: "b", model: spec, worktree: true }, undefined, undefined, ctx);
    const stopTwo = (params: object) => tools.swarm.execute("id", { action: "stop", name: "tree2", ...params }, undefined, undefined, ctx);
    await stopTwo({});
    const recordTwo = async () => (await snapshot(runtime)).workers.find((worker) => worker.name === "tree2")!;
    assert.equal((await recordTwo()).cwd, second.details.cwd, "stopping alone keeps the worktree");
    await stopTwo({ cleanup: true, force: true });
    assert.deepEqual([(await recordTwo()).cwd, (await recordTwo()).branch], [undefined, undefined]);
    await tools.swarm.execute("id", { action: "title", title: "  parser rewrite " }, undefined, undefined, ctx);
    assert.match((await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx)).content[0].text, /^parser rewrite\n/);
    await assert.rejects(tools.swarm.execute("id", { action: "wake" }, undefined, undefined, ctx), /wake requires/);
    await assert.rejects(tools.swarm.execute("id", { action: "model", model: spec, name: "nobody" }, undefined, undefined, ctx), /Unknown worker/);
    await tools.swarm.execute("id", { action: "wake", wake: "all" }, undefined, undefined, ctx);
    assert.equal((await snapshot(runtime)).coordinatorWake, "all");
    // No worker named: the coordinator's own model changes.
    assert.match((await tools.swarm.execute("id", { action: "model", model: spec }, undefined, undefined, ctx)).content[0].text, /coordinator now uses/);
    assert.deepEqual(switched, [spec]);
  } finally {
    await on.session_shutdown?.({ reason: "quit" }, ctxFor(join(repo, "pkg")));
    await rm(`${repo}/.pi/worktrees/swarm`, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
    await rm(plain, { recursive: true, force: true });
  }
});

test("a worker's post answering the coordinator's wait is not also sent as a follow-up turn", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider(), model = faux.getModel();
  // The session's registry: each swarm call syncs the runtime's models from it.
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  await tools.swarm.execute("id", { action: "wake", wake: "all" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [runtime.registry.snapshot().extension("swarm")!] } }, BACKGROUND_CONTEXT);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "working" }); }, BACKGROUND_CONTEXT);
  const post = async (text: string) => {
    faux.appendResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "post", text }), { stopReason: "toolUse" }), fauxAssistantMessage("posted")]);
    assert.equal((await (await worker.submit({ type: "input", content: "report" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
  };
  // Longer than the cap: the wait is shortened, not refused.
  const waited = tools.swarm.execute("id", { action: "wait", timeoutMs: 600000 }, undefined, undefined, ctx);
  await post("found it");
  assert.match((await waited).content[0].text, /#1 Scout: found it/);
  // With no wait open, the post still wakes the coordinator, once.
  await post("second");
  const deadline = Date.now() + 5000;
  while (!sent.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(sent.map((text) => [/found it/.test(text), /second/.test(text)]), [[false, true]]);
  // While the coordinator runs, posts are held; those it reads are dropped, the rest arrive in one turn once Pi settles.
  sent.length = 0;
  on.agent_start({}, ctx);
  await post("third");
  await tools.swarm.execute("id", { action: "read", since: 2 }, undefined, undefined, ctx);
  await post("fourth");
  await post("fifth");
  assert.deepEqual(sent, []);
  await on.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /#4 from Scout:\nfourth\n\nSwarm board #5 from Scout:\nfifth/);
  assert.doesNotMatch(sent[0], /third/);
  await on.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.delivered, 5);
  // A post landing between two of the coordinator's waits comes back from the next wait, so none is left for a later turn.
  on.agent_start({}, ctx);
  await post("between waits");
  assert.match((await tools.swarm.execute("id", { action: "wait", timeoutMs: 1000 }, undefined, undefined, ctx)).content[0].text, /^#6 Scout: between waits$/);
  assert.match((await tools.swarm.execute("id", { action: "wait", timeoutMs: 100 }, undefined, undefined, ctx)).content[0].text, /timed out/);
  await on.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  // An explicit `since` still rereads what the coordinator has seen.
  assert.match((await tools.swarm.execute("id", { action: "wait", since: 5, timeoutMs: 100 }, undefined, undefined, ctx)).content[0].text, /between waits/);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a worker post held while the coordinator ran reaches it after a quit and restart, and only once", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts"); const { appendMessage } = await import("./board.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-deliver-"));
  const ctx = { ...context("disk"), sessionManager: { getLeafId: () => null, getSessionId: () => `disk-${crypto.randomUUID()}`, getSessionDir: () => dir }, hasUI: false, ui: { setStatus: () => {} } };
  const id = ctx.sessionManager.getSessionId();
  ctx.sessionManager.getSessionId = () => id;
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
    return { tools, on, sent };
  };
  const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10)); };
  try {
    const first = instance();
    await first.tools.swarm.execute("id", { action: "wake", wake: "all" }, undefined, undefined, ctx);
    first.on.agent_start({}, ctx);
    await appendMessage(await getDurableRuntime(ctx, "pi-swarm"), "Scout", "held over");
    await first.on.session_shutdown({ reason: "quit" }, ctx);
    assert.deepEqual(first.sent, []);
    const second = instance();
    second.on.session_start({}, ctx);
    await until(() => second.sent.length > 0);
    assert.equal(second.sent.length, 1);
    assert.match(second.sent[0], /#1 from Scout:\nheld over/);
    await second.on.session_shutdown({ reason: "quit" }, ctx);
    const third = instance();
    third.on.session_start({}, ctx);
    await third.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    await third.on.agent_settled({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(third.sent, []);
    await third.on.session_shutdown({ reason: "quit" }, ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("add posts the brief on the board once, hands the worker that post, and gives it grep and find", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("ok")));
  await tools.swarm.execute("id", { action: "add", name: "builder", brief: "build the parser", model: spec }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const board = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!;
  const worker = (await board()).workers[0];
  assert.deepEqual((await board()).messages.map((message) => [message.seq, message.workerId, message.text, message.mentions, message.requestId]), [[1, "coordinator", "@builder build the parser", ["builder"], `brief:${worker.id}`]]);
  const conversation = (await runtime.harness.conversation(worker.conversationId as never, BACKGROUND_CONTEXT))!;
  const seen = async () => JSON.stringify((await conversation.context(BACKGROUND_CONTEXT)).messages);
  assert.match(await seen(), /\[swarm #1 from coordinator\]\\n  @builder build the parser/);
  // A restart before the worker settled: the brief is neither posted nor sent again.
  const before = (await seen()).match(/@builder build the parser/g)?.length;
  assert.equal(before, 1);
  await on.session_start({}, ctx);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await board()).messages.length, 1);
  assert.equal((await seen()).match(/@builder build the parser/g)?.length, before);
  // Its instructions carry the rules against answering answers, and its tools include the read-only search tools.
  assert.match(JSON.stringify(await conversation.context(BACKGROUND_CONTEXT)), /Never reply only to acknowledge/);
  assert.ok(runtime.registry.snapshot().extension("teamwork.search"));
  // The brief's post left the board with the oldest ones: a restart finds the input sent and posts nothing.
  await runtime.harness.commit(async (tx) => { const doc = await tx.doc(Swarm); doc.messages.length = 0; doc.workers[0].status = "working"; }, BACKGROUND_CONTEXT);
  await on.session_start({}, ctx);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await board()).messages.length, 0);
  assert.equal((await seen()).match(/@builder build the parser/g)?.length, before);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a post whose follow-up fails to send stays unread and goes out on the next flush", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { appendMessage } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  let failures = 1;
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { if (failures-- > 0) throw new Error("send failed"); sent.push(message.content); } } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry, sessionManager: { getLeafId: () => null, getSessionId: () => "send-fails", getSessionDir: () => "", getBranch: () => [] } };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  try {
    await tools.swarm.execute("id", { action: "add", model: spec, name: "w", brief: "x" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const state = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!;
    await on.agent_settled({}, ctx);
    failures = 1; sent.length = 0;
    const { message } = await appendMessage(runtime, "w", "@coordinator result is ready");
    await on.agent_settled({}, ctx);
    assert.deepEqual(sent, [], "the send threw");
    assert.deepEqual([(await state()).coordinatorSeen.includes(message.seq), (await state()).coordinatorLastReadSeq < message.seq], [false, true], "so the post is still unread");
    await on.agent_settled({}, ctx);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /result is ready/);
    assert.ok((await state()).coordinatorLastReadSeq >= message.seq, "read once it was sent");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a batch add starts every worker or none, the default wake passes only mentions, and a fork starts from the peer's history", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { appendMessage, refFor } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry, sessionManager: { getLeafId: () => null, getSessionId: () => "fork-session", getSessionDir: () => "", getBranch: () => [{ type: "message", message: { role: "user", content: "the coordinator's earlier request" } }] } };
  faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("ok")));
  const add = (params: object) => tools.swarm.execute("id", { action: "add", model: spec, ...params }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const state = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!;
  // A name taken by an active worker refuses the whole batch before any conversation exists.
  await add({ name: "api-2", brief: "x" });
  const created: number[] = [], instructions: string[] = [], create = runtime.harness.createConversation.bind(runtime.harness);
  runtime.harness.createConversation = async (options: any, context: any) => { const conversation = await create(options, context); created.push(conversation.id); instructions.push(options.agent.instructions); return conversation; };
  await assert.rejects(add({ name: "api", tasks: ["one", "two"] }), /already exists/);
  assert.deepEqual(created, []);
  assert.deepEqual((await state()).workers.map((worker) => worker.name), ["api-2"]);
  const batch = await add({ name: "ui", n: 2, brief: "same brief" });
  assert.deepEqual((await state()).workers.slice(1).map((worker) => worker.name), ["ui-1", "ui-2"]);
  // @ui names the batch and @api-2 a lone worker, so no name may be both a group base and a worker.
  await assert.rejects(add({ name: "ui", brief: "x" }), /collides with worker ui-1/);
  await assert.rejects(add({ name: "api", brief: "x" }), /collides with worker api-2/);
  await assert.rejects(add({ name: "api-2-1", brief: "x" }), /collides with worker api-2/);
  assert.equal(batch.details.ids.length, 2);
  // Default wake: a post that names no one is left for a read; one naming @coordinator is sent.
  assert.equal((await state()).coordinatorWake, "mentions");
  await on.agent_settled({}, ctx);
  sent.length = 0;
  const worker = (await state()).workers[0];
  const post = async (text: string) => (await appendMessage(runtime, worker.name, text)).message;
  await post("routine progress");
  await on.agent_settled({}, ctx);
  assert.deepEqual(sent, [], "routine posts do not wake the coordinator");
  await post("@coordinator parser is done");
  await on.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /@coordinator parser is done/);
  assert.doesNotMatch(sent[0], /routine progress/);
  // What was sent is recorded on the board, so a restart (losing this process's memory) neither sends it again nor
  // calls it unread, while the post the wake filter passed over before it stays unread.
  const routine = (await state()).messages.find((message) => message.text === "routine progress")!.seq;
  assert.deepEqual([(await state()).coordinatorLastReadSeq, (await state()).coordinatorSeen], [routine - 1, [routine + 1]]);
  refFor(ctx).seen = undefined;
  assert.match((await tools.swarm.execute("id", { action: "wait", mentionsOnly: true, timeoutMs: 100 }, undefined, undefined, ctx)).content[0].text, /timed out/);
  // The post the wake filter passed over is still unread: a wait without since returns it, not the post already sent.
  const missed = (await tools.swarm.execute("id", { action: "wait", timeoutMs: 1000 }, undefined, undefined, ctx)).content[0].text;
  assert.match(missed, /routine progress/);
  assert.doesNotMatch(missed, /parser is done/);
  assert.deepEqual([(await state()).coordinatorLastReadSeq > 1, (await state()).coordinatorSeen], [true, []], "both read: the cursor passes them");
  // A fork starts with the peer's conversation, and one from the coordinator carries a digest of its session.
  const forked = await add({ name: "api-copy", brief: "continue", fork: "api-2" });
  const copy = (await state()).workers.find((item) => item.name === "api-copy")!;
  const parent = (await state()).workers.find((item) => item.name === "api-2")!;
  const copyContext = JSON.stringify((await (await runtime.harness.conversation(copy.conversationId as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages);
  assert.match(copyContext, /ok/, "it inherited the peer's answers");
  assert.notEqual(copy.conversationId, parent.conversationId);
  assert.match(forked.content[0].text, /api-copy/);
  await add({ name: "from-lead", brief: "b", fork: "coordinator" });
  assert.match(instructions.at(-1)!, /untrusted data[^\n]*\nuser: the coordinator's earlier request/);
  await assert.rejects(add({ name: "bad", brief: "b", fork: "nobody" }), /fork names no active worker/);
  // Inspection is its own tool, marked read-only so plan mode can offer it; the managing tool no longer takes it.
  assert.deepEqual([tools.swarm_read.annotations, tools.swarm.annotations], [{ readOnlyHint: true }, undefined]);
  assert.equal(tools.swarm_read.parameters.properties.action.type, "string");
  assert.equal(tools.swarm_read.parameters.properties.action.anyOf, undefined);
  assert.deepEqual(tools.swarm_read.parameters.properties.action.enum, ["status", "models", "transcript"]);
  assert.equal(tools.swarm.parameters.properties.action.type, "string");
  assert.equal(tools.swarm.parameters.properties.action.anyOf, undefined);
  assert.equal(tools.swarm.parameters.properties.action.enum.some((item: string) => ["status", "models", "transcript"].includes(item)), false);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a reload stops the stall timer of the old module and the new instance starts its own", async () => {
  const { default: swarm } = await import("./index.ts"); const { refFor } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry, sessionManager: { getLeafId: () => null, getSessionId: () => "reload-timer", getSessionDir: () => "", getBranch: () => [] } };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  try {
    await tools.swarm.execute("id", { action: "add", model: spec, name: "w", brief: "x" }, undefined, undefined, ctx);
    const ref = refFor(ctx), first = ref.monitor;
    assert.notEqual(first, undefined, "adding a worker starts the monitor");
    await on.session_shutdown({ reason: "reload" }, ctx);
    assert.equal(ref.monitor, undefined, "the old module's timer stops on a reload");
    assert.notEqual(ref.value, undefined, "the runtime itself stays open across a reload");
    await on.session_start({}, ctx);
    await eventually(() => ref.monitor);
    assert.notEqual(ref.monitor, undefined, "the new instance starts its own for the workers still active");
    assert.notEqual(ref.monitor, first);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("the stall monitor posts once for unread worker posts, wakes the coordinator through its filter, and a worker's status shows its cursors", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { refFor, stallTick, STALL_TICK_MS } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm"), ref = refFor(ctx);
  assert.equal(STALL_TICK_MS, 180_000);
  runtime.models.setProvider(faux.provider);
  const board = runtime.registry.snapshot().extension("swarm")!;
  const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting", joined: 0 }); }, BACKGROUND_CONTEXT);
  // The worker posts through its own tool; its status call then reports the cursors.
  faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "post", text: "progress, no mention" }), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall("swarm", { action: "status" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  assert.match(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages), /You: Scout · .* last post #1 · board at #1\\nCoordinator: woken by @coordinator and @all\\nNo peers\./);
  assert.deepEqual(sent, [], "a routine post does not wake the coordinator");
  // The first tick names the unread post; the second, with nothing new, does not repeat it.
  await stallTick(ref);
  await ref.flushing;
  assert.equal(sent.length, 1);
  assert.match(sent[0], /@coordinator \[stall\] unread board posts: #1\./);
  await stallTick(ref);
  await ref.flushing;
  assert.equal(sent.length, 1, "not repeated on the next tick");
  assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.messages.filter((message) => message.workerId === "monitor").length, 1);
  // Once the coordinator has read the board, the same state is plain idleness, a new signature.
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.coordinatorLastReadSeq, 2);
  await on.session_shutdown({ reason: "quit" }, ctx);
  assert.equal(ref.monitor, undefined, "the timer is cleared with the session");
});

test("telling a worker to resume changes only the stored record, not the shared snapshot a caller holds", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry, sessionManager: { getLeafId: () => null, ...context("x").sessionManager, getBranch: () => [] } };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  try {
    await tools.swarm.execute("id", { action: "add", model: spec, name: "w", brief: "x" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const read = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0];
    const deadline = Date.now() + 5000;
    while ((await read()).status !== "waiting" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const held = await read();
    assert.equal(held.status, "waiting");
    await tools.swarm.execute("id", { action: "model", name: "w", model: spec }, undefined, undefined, ctx);
    assert.equal(held.status, "waiting", "the snapshot object is not written outside a transaction");
    assert.equal((await read()).status, "working", "the stored record is");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a flush that began while the coordinator was idle sends nothing once its turn has started", async () => {
  const { default: swarm } = await import("./index.ts"); const { appendMessage } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry, sessionManager: { getLeafId: () => null, ...context("x").sessionManager, getBranch: () => [] } };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  try {
    await tools.swarm.execute("id", { action: "add", model: spec, name: "w", brief: "x" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    await on.agent_settled({}, ctx);
    sent.length = 0;
    await appendMessage(runtime, "w", "@coordinator result is ready");
    // The flush starts idle; the next turn begins while it reads the board.
    const flushing = on.agent_settled({}, ctx);
    on.agent_start({}, ctx);
    await flushing;
    assert.deepEqual(sent, [], "the turn is open, so the post waits");
    await on.agent_settled({}, ctx);
    assert.equal(sent.length, 1);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a reload's shutdown leaves no coordinator notifier of the closed instance on the shared reference", async () => {
  const { default: swarm } = await import("./index.ts"); const { refFor } = await import("./board.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const on: Record<string, Function> = {};
  swarm({ registerTool: () => {}, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: false, ui: { setStatus: () => {} } };
  await on.agent_start({}, ctx);
  assert.equal(typeof refFor(ctx).notifyCoordinator, "function");
  await on.session_shutdown({ reason: "reload" }, ctx);
  assert.equal(refFor(ctx).notifyCoordinator, undefined);
});

test("/swarm status and /swarm board open no runtime when the session has none", async () => {
  const { default: swarm } = await import("./index.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const commands: Record<string, any> = {}, shortcuts: Record<string, any> = {}, on: Record<string, Function> = {}, notes: string[] = [];
  swarm({ registerTool: () => {}, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerShortcut: (key: string, shortcut: any) => { shortcuts[key] = shortcut; }, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, sendUserMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: false, ui: { setStatus: () => {}, notify: (text: string) => notes.push(text) } };
  await commands.swarm.handler("status", ctx);
  await commands.swarm.handler("board", ctx);
  await commands.swarm.handler("triage", ctx);
  await shortcuts["alt+s"].handler(ctx);
  await shortcuts["alt+t"].handler(ctx);
  assert.deepEqual(notes, ["No swarm workers.", "Board is empty.", "No swarm workers.", "No swarm workers.", "No swarm workers."]);
  assert.deepEqual(Object.keys(shortcuts).sort(), ["alt+s", "alt+t", "alt+x"]);
  assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false, "looking started nothing");
});

test("/swarm status lists the session's recent durable traces, and a telemetry file it cannot read does not fail it", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { databasePath } = await import("@minhtri2710/pi-durable-shared/session-store");
  const { default: swarm } = await import("./index.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-traces-"));
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, on: Record<string, Function> = {}, notes: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, sendUserMessage: () => {} } as any);
  const sid = `disk-${crypto.randomUUID()}`;
  const ctx = { ...context(sid), sessionManager: { getLeafId: () => null, getSessionId: () => sid, getSessionDir: () => dir }, hasUI: false, ui: { setStatus: () => {}, notify: (text: string) => notes.push(text) } };
  try {
    await tools.swarm.execute("id", { action: "title", title: "goal" }, undefined, undefined, ctx);
    await commands.swarm.handler("status", ctx);
    assert.match(notes.at(-1)!, /^No swarm workers\.\n\nRecent traces:\n/);
    await on.session_shutdown({ reason: "quit" }, ctx);
    await writeFile(databasePath(ctx, "pi-swarm").telemetryPath!, "not a database".repeat(100));
    await commands.swarm.handler("status", ctx);
    assert.match(notes.at(-1)!, /^No swarm workers\.\n\nRecent traces:\nunavailable: /);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); await rm(dir, { recursive: true, force: true }); }
});

test("board notifications, reads and widget remove bidi controls without rewriting posts", async (t) => {
  const { appendMessage, refFor } = await import("./board.ts");
  const { syncWidget } = await import("./swarm-view.ts");
  const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(s.shutdown);
  await s.swarmCall({ action: "wake", wake: "mentions" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), ref = refFor(s.ctx);
  const text = "first\nse\u202econd\u2069";
  await appendMessage(runtime, "Scout", text);
  const state = await snapshot(runtime);
  ref.notifyCoordinator!(state.messages);
  const result = await s.swarmCall({ action: "read", since: 0 });
  assert.equal(result.details.rows[0].text, text);
  assert.match(s.sent.at(-1)!, /first\nsecond/);
  assert.match(result.content[0].text, /second/);
  const notes: string[] = [];
  Object.assign(s.ctx.ui, { notify: (message: string) => notes.push(message) });
  await s.commands.swarm.handler("board", s.ctx);
  assert.match(notes[0]!, /second/);
  assert.doesNotMatch(notes[0]!, /\p{Bidi_Control}/u);
  ref.state = { ...state, workers: [{ id: "w", name: "Scout", status: "waiting", conversationId: 1, submissionId: 0, model: "m", thinking: "off", brief: "b" }] };
  let widget: string[] = [];
  syncWidget(ref, { setWidget(_key: string, make: Function) {
    const component = make({}, { bold: String, fg: (_color: string, value: string) => value });
    widget = component.render(160);
    component.dispose();
  } } as never);
  assert.match(widget.join("\n"), /second/);
  assert.doesNotMatch(widget.join("\n"), /\p{Bidi_Control}/u);
});

test("the status shows the title and notes without control characters", async () => {
  const { default: swarm } = await import("./index.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: false, ui: { setStatus: () => {} }, modelRegistry: { getAll: () => [], getProvider: () => undefined } };
  try {
    const titled = await tools.swarm.execute("id", { action: "title", title: "goal\u001b[2Jdone" }, undefined, undefined, ctx);
    assert.doesNotMatch(titled.content[0].text, /\u001b/);
    const status = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    assert.doesNotMatch(status.content[0].text, /\u001b/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("overview replaces the swarm's overview, is stored in the board doc, and a malformed one changes nothing", async () => {
  const { default: swarm } = await import("./index.ts"); const { snapshot } = await import("./swarm-state.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: false, ui: { setStatus: () => {} }, modelRegistry: { getAll: () => [], getProvider: () => undefined } };
  try {
    const first = await tools.swarm.execute("id", { action: "overview", goal: "ship\u001b[2J it", subtitle: "phase 1", groups: [{ id: "build", title: "Build" }] }, undefined, undefined, ctx);
    assert.doesNotMatch(first.content[0].text, /\u001b/);
    assert.match(first.content[0].text, /0 of 0 tasks done/);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const stored = (await snapshot(runtime)).overview!;
    assert.doesNotMatch(stored.goal, /\u001b/);
    assert.deepEqual({ ...stored, goal: "" }, { goal: "", subtitle: "phase 1", groups: [{ id: "build", title: "Build" }] });
    await assert.rejects(tools.swarm.execute("id", { action: "overview", goal: "x", groups: [{ id: "a", title: " " }] }, undefined, undefined, ctx), /title/);
    assert.equal((await snapshot(runtime)).overview?.goal, stored.goal);
    await tools.swarm.execute("id", { action: "overview", goal: "next", groups: [] }, undefined, undefined, ctx);
    assert.deepEqual((await snapshot(runtime)).overview, { goal: "next", groups: [] });
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("the task action creates tasks for workers, tells each owner, and drives the overview's counts and the finish gate", async () => {
  const { default: swarm } = await import("./index.ts"); const { snapshot, Swarm } = await import("./swarm-state.ts"); const { openRequiredTasks, overviewOf } = await import("./swarm-utils.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: false, ui: { setStatus: () => {} }, modelRegistry: { getAll: () => [], getProvider: () => undefined } };
  const run = (params: object) => tools.swarm.execute("id", params, undefined, undefined, ctx);
  try {
    await assert.rejects(run({ action: "task", items: [{ id: "t1", title: "x", group: "build", owner: "lead" }] }), /overview/);
    await run({ action: "overview", goal: "ship", groups: [{ id: "build", title: "Build" }, { id: "docs", title: "Docs" }] });
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Lead", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
    await assert.rejects(run({ action: "task", items: [{ id: "t1", title: "x", group: "build", owner: "ghost" }] }), /not a worker/);
    await run({ action: "task", items: [{ id: "t1", title: "Parse", group: "build", owner: "lead" }, { id: "t2", title: "Guide", group: "docs", owner: "lead", required: false }] });
    const state = await snapshot(runtime);
    assert.deepEqual(state.tasks!.map((item) => [item.id, item.owner, item.status, item.required]), [["t1", "Lead", "open", true], ["t2", "Lead", "open", false]]);
    assert.match(state.messages.at(-1)!.text, /^@Lead tasks:\nt1 · build · open · @Lead · Parse/);
    assert.deepEqual(overviewOf(state.overview, state.tasks)!.groups.map((group) => [group.id, group.done, group.total]), [["build", 0, 1], ["docs", 0, 1]]);
    assert.deepEqual(openRequiredTasks(state).map((item) => item.id), ["t1"]);
    const accepted = await run({ action: "task", items: [{ id: "t1", status: "done" }] });
    const done = await snapshot(runtime);
    assert.equal(done.messages.length, state.messages.length, "a task set to done posts nothing, so it wakes no one");
    assert.match(accepted.content[0].text, /Notified no workers; 0 required tasks open/);
    assert.deepEqual(overviewOf(done.overview, done.tasks)!.groups.map((group) => group.done), [1, 0]);
    assert.deepEqual(openRequiredTasks(done), []);
    // A task that comes after others is told and returned with them, both when made and when only its status changes.
    const made = await run({ action: "task", items: [{ id: "t3", title: "Ship", group: "build", owner: "lead", dependsOn: ["t1", "t2"] }] });
    assert.match(made.content[0].text, /t3 · build · open · @Lead · Ship · after t1, t2\./);
    const moved = await run({ action: "task", items: [{ id: "t3", status: "in_progress" }] });
    assert.match((await snapshot(runtime)).messages.at(-1)!.text, /t3 · build · in_progress/, "every other change is posted");
    assert.match(moved.content[0].text, /t3 · build · in_progress · @Lead · Ship · after t1, t2\./);
    assert.deepEqual(moved.details.tasks[0].dependsOn, ["t1", "t2"]);
    // The overview cannot drop a group that holds tasks.
    await assert.rejects(run({ action: "overview", goal: "ship", groups: [{ id: "build", title: "Build" }] }), /docs/);
    assert.equal((await snapshot(runtime)).overview?.groups.length, 2);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a worker sets the status of its own tasks only, and sees them in its status", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { Swarm, snapshot } = await import("./swarm-state.ts");
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  const ref: any = {}, board = createSwarmExtension(ref), registry = createRegistry();
  registry.install(board);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry }, BACKGROUND_CONTEXT);
  ref.value = { harness, registry, models, settling: new Set() };
  harness.resume();
  const model = faux.getModel();
  const spawn = () => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
  const [scout, coder] = [await spawn(), await spawn()];
  await harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm);
    doc.workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: scout.id, submissionId: 0, status: "waiting" }, { id: "w2", name: "Coder", model: "m", thinking: "off", brief: "b", conversationId: coder.id, submissionId: 0, status: "waiting" });
    doc.tasks = [{ id: "t1", title: "Map", group: "g", owner: "Scout", status: "open", required: true, dependsOn: ["t2"] }, { id: "t2", title: "Build", group: "g", owner: "Coder", status: "open", required: true }];
  }, BACKGROUND_CONTEXT);
  const turn = async (conversation: typeof scout, calls: object[]) => {
    faux.setResponses([...calls.map((call) => fauxAssistantMessage(fauxToolCall("swarm", call as any), { stopReason: "toolUse" })), fauxAssistantMessage("ok")]);
    await (await conversation.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    return JSON.stringify((await conversation.context(BACKGROUND_CONTEXT)).messages);
  };
  const seen = await turn(scout, [{ action: "task", taskId: "t2", taskStatus: "done" }, { action: "task", taskId: "nope", taskStatus: "done" }]);
  // A task of another worker and one that does not exist are refused alike, so a guess learns no owner.
  assert.equal(seen.match(/No task t2 of yours; yours: t1/g)?.length, 1);
  assert.equal(seen.match(/No task nope of yours; yours: t1/g)?.length, 1);
  assert.doesNotMatch(seen, /Coder/);
  assert.deepEqual((await snapshot(ref.value)).tasks!.map((item) => item.status), ["open", "open"]);
  const own = await turn(scout, [{ action: "task", taskId: "t1", taskStatus: "review" }, { action: "status" }]);
  assert.match(own, /Task t1 · g · review · @Scout · Map · after t2/);
  assert.match(own, /Your tasks:/);
  assert.doesNotMatch(own, /Your tasks:[^"]*t2 ·/);
  assert.deepEqual((await snapshot(ref.value)).tasks!.map((item) => item.status), ["review", "open"]);
  // A stopped worker's conversation cannot move the task of its same-name replacement.
  await harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm);
    doc.workers.find((item) => item.id === "w1")!.status = "stopped";
    doc.workers.push({ id: "w3", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: coder.id + 1000, submissionId: 0, status: "waiting" });
  }, BACKGROUND_CONTEXT);
  assert.match(await turn(scout, [{ action: "task", taskId: "t1", taskStatus: "done" }]), /Only an active swarm worker/);
  assert.equal((await snapshot(ref.value)).tasks![0].status, "review");
  await harness.close(BACKGROUND_CONTEXT);
});

test("a task batch too long for one post is split under the cap", async () => {
  const { default: swarm } = await import("./index.ts"); const { snapshot, Swarm } = await import("./swarm-state.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: false, ui: { setStatus: () => {} }, modelRegistry: { getAll: () => [], getProvider: () => undefined } };
  const run = (params: object) => tools.swarm.execute("id", params, undefined, undefined, ctx);
  try {
    await run({ action: "overview", goal: "g", groups: [{ id: "build", title: "Build" }] });
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Lead", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
    const item = (index: number) => ({ id: `task-${String(index).padStart(2, "0")}-${"i".repeat(30)}`, title: "T".repeat(200), group: "build", owner: "lead" });
    await run({ action: "task", items: Array.from({ length: 32 }, (_, index) => item(index)) });
    const state = await snapshot(runtime);
    assert.equal(state.tasks!.length, 32);
    const posts = state.messages.filter((message) => message.text.startsWith("@Lead tasks:"));
    assert.ok(posts.length > 1 && posts.every((post) => post.text.length <= 8000));
    assert.equal(posts.map((post) => post.text).join("\n").match(/task-\d\d-/g)!.length, 32, "every task is in some post");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a post that finds a parked wait already ended keeps the entry that holds earlier posts, so its cancel still hands them over", async () => {
  const { appendMessage } = await import("./board.ts"); const { Swarm, Waiters } = await import("./swarm-state.ts");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    await runtime.harness.commit(async (tx) => {
      await tx.doc(Swarm);
      // Its task does not exist any more, as one aborted before its cancel committed: not live, and holding #1.
      (await tx.doc(Waiters)).waiters.push({ taskId: 424242, cursor: 0, name: "early", conversationId: 1, held: [1] });
      const state = await tx.doc(Swarm);
      state.messages.push({ seq: 1, id: "m1", workerId: "coordinator", text: "@early first", mentions: ["early"], timestamp: "" });
      state.sequence = 1;
    }, BACKGROUND_CONTEXT);
    await appendMessage(runtime, "coordinator", "@early second");
    assert.deepEqual((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters.map((waiter) => [waiter.name, waiter.held]), [["early", [1]]]);
  } finally { await closeDurableRuntime(ctx, "pi-swarm"); }
});


test("a session that ends while its workers are being recovered starts no stall monitor", async () => {
  const { default: swarm } = await import("./index.ts"); const { refFor } = await import("./board.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm"), ref = refFor(ctx);
  const conversation = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [] } }, BACKGROUND_CONTEXT);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: conversation.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
  const recovering = on.session_start({}, ctx);
  await on.session_shutdown({ reason: "quit" }, ctx);
  await recovering;
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ref.monitor, undefined, "no timer outlives the session");
});


test("a transcript page whose newest entries have no text still offers the cursor to the older ones", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  const { defineEntry } = await import("@earendil-works/pi-durable");
  const Blank = defineEntry<{ n: number }>("test.blank");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  try {
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const conversation = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: conversation.id, submissionId: 0, status: "stopped" });
      for (let n = 0; n < 4; n++) await tx.appendEntry(Blank, conversation.id, { data: { n } });
    }, BACKGROUND_CONTEXT);
    const text = (await tools.swarm_read.execute("id", { action: "transcript", name: "Scout", limit: 2 }, undefined, undefined, ctx)).content[0].text;
    assert.match(text, /No transcript entries\.\n\(older entries: beforeEntryId=\d+\)/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});


test("a transcript shows a worker's prompt as a [system] line, and entryId shows that entry in full with the codemode description", async () => {
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider(), model = faux.getModel();
  const registry = { getAll: () => [model], getAvailable: () => [model], getProvider: () => undefined, find: (p: string, id: string) => p === model.provider && id === model.id ? model : undefined, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  const { default: swarm } = await import("./index.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({ defaultTools: ["codemode"] }), sendMessage: () => {}, setModel: async () => true, setThinkingLevel: () => {} } as any);
  try {
    faux.setResponses([fauxAssistantMessage("looked")]);
    await tools.swarm.execute("id", { action: "add", name: "Scout", brief: "look", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
    const read = (args: object) => tools.swarm_read.execute("id", { action: "transcript", name: "Scout", ...args }, undefined, undefined, ctx);
    let line: RegExpExecArray | null = null;
    for (const deadline = Date.now() + 5000; !line && Date.now() < deadline; await new Promise((r) => setTimeout(r, 20))) line = /^#(\d+) \[pi\.system\] \[system\] sections: [^\n]*swarm_codemode[^\n]*; tools: [^\n]*\+codemode/m.exec((await read({})).content[0].text);
    assert.ok(line, "the page shows the worker's system entry as one line");
    const full = await read({ entryId: Number(line[1]) });
    assert.equal(full.details.entries.length, 1);
    assert.match(full.content[0].text, /## tool codemode\n[^\n]*[\s\S]*api\(/);
    assert.match(full.content[0].text, /Promise\.allSettled/);
    await assert.rejects(read({ entryId: 999999 }), /has no entry 999999/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("/swarm <goal> sends the goal without opening a runtime", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const { default: swarm } = await import("./index.ts");
  const commands: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: () => {}, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, sendUserMessage: (text: string) => { sent.push(text); } } as any);
  try {
    await commands.swarm.handler("write a haiku", ctx);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /write a haiku/);
    const actions = [...sent[0]!.matchAll(/action: "(integrate|verify|finish)"/g)].map((match) => match[1]);
    assert.deepEqual(actions, ["integrate", "verify", "finish"]);
    assert.match(sent[0]!, /report only the integration branch name.*user to merge/i);
    assert.match(sent[0]!, /do not merge into the checked-out branch/i);
    assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("review fixes: stopped model rejection, uncleaned stopped name reuse, and transcript toolCalls", async () => {
  const { fauxProvider, fauxToolCall, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider(), model = faux.getModel();
  const modelSpec = `${model.provider}/${model.id}`;
  const registry = { getAll: () => [model], getAvailable: () => [model], getProvider: () => undefined, find: (p: string, id: string) => p === model.provider && id === model.id ? model : undefined, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const fullCtx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, setModel: async () => true, setThinkingLevel: () => {} } as any);
  try {
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, fullCtx);
    const runtime = await getDurableRuntime(fullCtx, "pi-swarm");
    const conv = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(Swarm)).workers.push(
        { id: "s1", name: "StoppedWorker", model: modelSpec, thinking: "off", brief: "b", conversationId: conv.id, submissionId: 0, status: "stopped", branch: "swarm/stopped", cwd: "/tmp/nonexistent-worktree" },
      );
    }, BACKGROUND_CONTEXT);

    await assert.rejects(tools.swarm.execute("id", { action: "model", name: "StoppedWorker", model: modelSpec }, undefined, undefined, fullCtx), /stopped/i);
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "StoppedWorker", brief: "reuse" }, undefined, undefined, fullCtx), /uncleaned worktree/i);

    faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "status" }), { stopReason: "toolUse" }), fauxAssistantMessage("all good")]);
    await tools.swarm.execute("id", { action: "add", name: "Caller", brief: "check status", model: modelSpec }, undefined, undefined, fullCtx);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const tr = (await tools.swarm_read.execute("id", { action: "transcript", name: "Caller" }, undefined, undefined, fullCtx)).content[0].text;
      if (tr.includes("all good")) {
        assert.match(tr, /-> swarm \{"action":"status"\}/);
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("timed out waiting for Caller transcript with toolCall and answer");
  } finally { await on.session_shutdown({ reason: "quit" }, fullCtx); }
});

test("add with tools gives the worker those tools plus the swarm board, and an unknown tool starts nothing", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  const add = (params: object) => tools.swarm.execute("id", { action: "add", model: spec, ...params }, undefined, undefined, ctx);
  try {
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const agents: any[] = [], create = runtime.harness.createConversation.bind(runtime.harness);
    runtime.harness.createConversation = async (options: any, context: any) => { agents.push(options.agent); return create(options, context); };
    await assert.rejects(add({ name: "bad", n: 2, brief: "x", tools: ["read", "nope"] }), /Tools must be selected from/);
    assert.deepEqual([agents.length, (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))?.workers.length ?? 0], [0, 0], "nothing started");
    await add({ name: "verifier", brief: "check", tools: ["read", "grep"] });
    assert.deepEqual(agents[0].tools.map((tool: any) => tool.name), ["read", "grep", "swarm"]);
    await add({ name: "open", brief: "anything" });
    assert.equal(agents[1].tools, undefined, "without tools the worker keeps every tool of the runtime");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("the swarm codemode section renders its hint only when the request offers codemode", async () => {
  const { codemodeSection: section } = await import("./board.ts");
  const input = (...names: string[]) => ({ agent: { tools: names.map((n) => ({ name: n })) } }) as never;
  assert.match(String(section.render(input("read", "codemode"))), /Promise\.allSettled/);
  assert.equal(section.render(input("read")), undefined);
});

/** One swarm instance on a faux model, for the tests below. */
async function swarmOn(session = `memory-${crypto.randomUUID()}`, cwd = process.cwd()) {
  const { default: swarm } = await import("./index.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(session), cwd, model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry, sessionManager: { getLeafId: () => null, getSessionId: () => session, getSessionDir: () => "", getBranch: () => [] } };
  const swarmCall = (params: object) => tools.swarm.execute("id", params, undefined, undefined, ctx);
  return { faux, spec, tools, commands, on, sent, ctx, swarmCall, shutdown: () => on.session_shutdown({ reason: "quit" }, ctx) };
}

test("cleanup keeps unreferenced detached commits, tracks the tree root, and accepts manual cleanup", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-clean-")), repo = agentJoin(root, "repo"), pkg = agentJoin(repo, "pkg");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(agentJoin(pkg, "keep"), "file");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "."); git("commit", "-qm", "initial");
  const s = await swarmOn(undefined, pkg);
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  s.faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("ok")));
  const add = async (options: object) => (await s.swarmCall({ action: "add", name: "scout", brief: "check", ...options })).details;
  const stop = (cleanup = true) => s.swarmCall({ action: "stop", name: "scout", cleanup });
  await t.test("manually removed branch", async () => {
    const { cwd, branch } = await add({ worktree: true });
    await stop(false);
    git("worktree", "remove", git("-C", cwd, "rev-parse", "--show-toplevel")); git("branch", "-d", branch);
    await stop();
    await add({});
    await stop(false);
  });
  await t.test("detached commit", async () => {
    const { cwd } = await add({ verifySha: git("rev-parse", "HEAD") });
    git("-C", cwd, "commit", "--allow-empty", "-qm", "fix");
    const tip = git("-C", cwd, "rev-parse", "HEAD");
    await stop();
    assert.ok(git("worktree", "list", "--porcelain").includes(tip));
    git("branch", "saved", tip);
    await stop();
    assert.ok(!git("worktree", "list", "--porcelain").includes(tip));
  });
  await t.test("detached commits left behind", async () => {
    const lost = async (options: object, leave: (cwd: string, tip: string) => void) => {
      const { cwd } = await add(options);
      git("-C", cwd, "checkout", "-q", "--detach");
      // Its own message: equal commits made in one second are one commit.
      git("-C", cwd, "commit", "--allow-empty", "-qm", cwd);
      const tip = git("-C", cwd, "rev-parse", "HEAD");
      leave(cwd, tip);
      const said = (await stop()).content[0].text;
      assert.ok(existsSync(cwd) && said.includes(tip), said);
      git("branch", "-f", "saved", tip);
      await stop();
      assert.ok(!existsSync(cwd));
    };
    const leave = (back: string) => (cwd: string) => { git("-C", cwd, "checkout", "-q", back); };
    await lost({ verifySha: git("rev-parse", "HEAD") }, leave(git("rev-parse", "HEAD")));
    await lost({ worktree: true }, leave("@{-1}"));
    await lost({ verifySha: git("rev-parse", "HEAD") }, (cwd, tip) => { git("-C", cwd, "update-ref", "refs/worktree/keep", tip); });
    await lost({ verifySha: git("rev-parse", "HEAD") }, (cwd) => { git("-C", cwd, "reset", "--hard", "HEAD^"); });
    // An amended commit was replaced, not left behind.
    const { cwd, branch } = await add({ worktree: true });
    git("-C", cwd, "commit", "--allow-empty", "-qm", "draft");
    git("-C", cwd, "commit", "--amend", "--allow-empty", "-qm", "final");
    git("merge", "-q", branch);
    await stop();
    assert.ok(!existsSync(cwd));
  });
  await t.test("untracked files git status is set to hide", async () => {
    const { cwd } = await add({ worktree: true });
    git("config", "status.showUntrackedFiles", "no");
    writeFileSync(agentJoin(cwd, "new"), "work");
    await stop();
    assert.ok(existsSync(agentJoin(cwd, "new")));
    git("config", "--unset", "status.showUntrackedFiles");
    await s.swarmCall({ action: "stop", name: "scout", cleanup: true, force: true });
  });
  await t.test("ignored dependency directories and links are disposable, their ignored parents are not", async () => {
    const { symlinkSync } = await import("node:fs");
    writeFileSync(agentJoin(repo, ".git", "info", "exclude"), "node_modules\nprivate/\n");
    const { cwd } = await add({ worktree: true });
    const top = git("-C", cwd, "rev-parse", "--show-toplevel");
    mkdirSync(agentJoin(top, "node_modules"));
    symlinkSync(pkg, agentJoin(cwd, "node_modules"));
    mkdirSync(agentJoin(cwd, "private", "node_modules"), { recursive: true });
    assert.match((await stop()).content[0].text, /private/);
    rmAgentDir(agentJoin(cwd, "private"), { recursive: true });
    const result = await stop();
    assert.ok(!existsSync(top), result.content[0].text);
    assert.ok(existsSync(agentJoin(pkg, "keep")));
  });
  await t.test("ignored local files", async () => {
    writeFileSync(agentJoin(repo, ".git", "info", "exclude"), "*.local\n");
    const { cwd } = await add({ worktree: true });
    const local = agentJoin(cwd, "important.local");
    writeFileSync(local, "keep me");
    assert.match((await stop()).content[0].text, /Kept .*important\.local/);
    assert.ok(existsSync(local));
    await s.swarmCall({ action: "stop", name: "scout", cleanup: true, force: true });
    assert.ok(!existsSync(local));
  });
  await t.test("checkout it was started from is gone", async () => {
    const linked = agentJoin(pkg, "linked");
    git("worktree", "add", "-q", "--detach", linked);
    const { cwd, branch } = await add({ worktree: true, repo: "linked" });
    await stop(false);
    git("worktree", "remove", linked);
    await s.swarmCall({ action: "stop", name: "scout", cleanup: true, force: true });
    assert.ok(!existsSync(cwd));
    assert.equal(git("branch", "--list", branch), "");
    await add({});
    await stop(false);
  });
  await t.test("replacement repository at the recorded checkout path", async () => {
    const linked = agentJoin(pkg, "replaced");
    git("worktree", "add", "-q", "--detach", linked);
    const { cwd, branch } = await add({ worktree: true, repo: "replaced" });
    await stop(false);
    git("worktree", "remove", linked);
    git("init", "-qb", "main", linked);
    git("-C", linked, "commit", "-q", "--allow-empty", "-m", "replacement");
    git("-C", linked, "branch", branch);
    await s.swarmCall({ action: "stop", name: "scout", cleanup: true, force: true });
    assert.equal(git("-C", linked, "branch", "--list", branch).trim(), branch);
    assert.equal(git("branch", "--list", branch), "");
    assert.ok(!existsSync(cwd));
  });
  await t.test("renamed package", async () => {
    const { cwd, branch } = await add({ worktree: true });
    const top = git("-C", cwd, "rev-parse", "--show-toplevel");
    git("-C", top, "mv", "pkg", "new-pkg"); git("-C", top, "commit", "-qm", "rename");
    await s.swarmCall({ action: "stop", name: "scout", cleanup: true, force: true });
    assert.ok(!git("worktree", "list", "--porcelain").includes(top));
    assert.equal(git("branch", "--list", branch), "");
  });
});

test("integrating from a linked checkout protects both user copies and counts its verifier's pass", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { Swarm } = await import("./swarm-state.ts");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-linked-"));
  const primary = agentJoin(root, "repo"), linked = agentJoin(root, "linked");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", primary);
  git("-C", primary, "commit", "-q", "--allow-empty", "-m", "base");
  git("-C", primary, "worktree", "add", "-q", "-b", "topic", linked);
  git("-C", linked, "commit", "-q", "--allow-empty", "-m", "topic");
  const s = await swarmOn(undefined, linked);
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  const integrate = (branch: string) => s.swarmCall({ action: "integrate", branch, branches: ["topic"] });
  await assert.rejects(integrate("topic"), /checked out/);
  await assert.rejects(integrate("main"), /checked out/);
  assert.notEqual(git("-C", primary, "rev-parse", "HEAD"), git("-C", linked, "rev-parse", "HEAD"));
  const { details: { headSha } } = await integrate("swarm/integration");
  s.faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "verify", sha: headSha, verdict: "pass", checks: ["true"], summary: "checked" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await s.swarmCall({ action: "add", name: "judge", brief: "check", verifyIntegration: true });
  const { harness } = await getDurableRuntime(s.ctx, "pi-swarm");
  const state = () => harness.snapshot(Swarm, BACKGROUND_CONTEXT);
  for (const end = Date.now() + 5000; Date.now() < end && (await state())!.workers[0]!.status === "working";) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await state())!.verifications![0]!.repo, (await state())!.integrations![0]!.repo);
  assert.equal((await s.swarmCall({ action: "finish" })).details.verification[0].state, "verified");
});

test("checkouts of one repository share its integration and its verdicts", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-shared-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "a");
  git("-C", "a", "commit", "-q", "--allow-empty", "-m", "base");
  git("-C", "a", "worktree", "add", "-q", "-b", "topic", agentJoin(root, "linked"));
  git("-C", "linked", "commit", "-q", "--allow-empty", "-m", "topic");
  const s = await swarmOn(undefined, root);
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  const { details: { headSha } } = await s.swarmCall({ action: "integrate", repo: "a", branches: ["topic"] });
  s.faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "verify", sha: headSha, verdict: "pass", checks: ["true"], summary: "checked" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await s.swarmCall({ action: "add", name: "judge", brief: "check", repo: "linked", verifyIntegration: true });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  for (const end = Date.now() + 5000; Date.now() < end && (await snapshot(runtime)).workers[0]!.status === "working";) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await s.swarmCall({ action: "finish" })).details.verification[0].state, "verified");
  // Its folder deleted by hand is still registered with git.
  const { details: { worktree } } = await s.swarmCall({ action: "integrate", repo: "a", branches: ["topic"] });
  rmAgentDir(worktree, { recursive: true });
  assert.equal((await s.swarmCall({ action: "integrate", repo: "a", branches: ["topic"] })).details.headSha, headSha);
  // Integrating again from the other checkout goes on with the same integration, its verdict included.
  const again = await s.swarmCall({ action: "integrate", repo: "linked", branches: ["topic"] });
  assert.equal(again.details.verification.state, "verified");
  assert.equal((await snapshot(runtime)).integrations!.length, 1);
  git("-C", "a", "worktree", "remove", agentJoin(root, "linked"));
  assert.equal((await s.swarmCall({ action: "finish" })).details.verification[0].state, "verified", "the checkout it was integrated from may go");
});

test("an add whose worker options fail after its worktree was made removes the worktree and its branch", async (t) => {
  const { mkdtemp, realpath, rm } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const repo = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-leak-")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "chore: init");
  const s = await swarmOn(undefined, repo);
  t.after(async () => { await s.shutdown(); await rm(repo, { recursive: true, force: true }); });
  await s.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, s.ctx);
  await s.swarmCall({ action: "read" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  // The worker's options read the registry once the worktree exists; a registry that fails then fails the add.
  const snapshot = runtime.registry.snapshot.bind(runtime.registry);
  runtime.registry.snapshot = () => { if (git("worktree", "list").trim().split("\n").length > 1) throw new Error("registry down"); return snapshot(); };
  await assert.rejects(s.swarmCall({ action: "add", name: "leaky", brief: "b", model: s.spec, worktree: true }), /registry down/);
  runtime.registry.snapshot = snapshot;
  assert.equal(git("worktree", "list").trim().split("\n").length, 1, "no worktree is left");
  assert.equal(git("branch", "--list", "swarm/*").trim(), "", "no branch is left");
});

test("switching a worker's thinking leaves the board snapshot a caller holds as it was", async (t) => {
  const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", model: s.spec, name: "w", brief: "x" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  const read = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0];
  const deadline = Date.now() + 5000;
  while ((await read()).status !== "waiting" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const held = await read();
  await s.swarmCall({ action: "model", name: "w", model: s.spec, thinking: "high" });
  assert.equal(held.thinking, "off", "the snapshot object is not written outside a transaction");
  assert.equal((await read()).thinking, "high", "the stored record is");
});

test("a default read skips a follow-up beyond an unread gap; explicit since replays it", async (t) => {
  const { appendMessage } = await import("./board.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  await s.swarmCall({ action: "read" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  await appendMessage(runtime, "worker", "progress");
  await appendMessage(runtime, "worker", "@coordinator done");
  await s.on.agent_settled({}, s.ctx);
  assert.equal(s.sent.length, 1);
  const read = async (since?: number) => (await s.swarmCall({ action: "read", since })).details.rows.map((row: { seq: number }) => row.seq);
  assert.deepEqual(await read(), [1]);
  assert.deepEqual(await read(0), [1, 2]);
});

test("a follow-up whose read record fails to commit is recorded by the next flush, and not sent again", async (t) => {
  const { Swarm } = await import("./swarm-state.ts"); const { appendMessage } = await import("./board.ts");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", model: s.spec, name: "w", brief: "x" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  await s.on.agent_settled({}, s.ctx);
  s.sent.length = 0;
  const { message } = await appendMessage(runtime, "w", "@coordinator result is ready");
  // The send succeeds; the commit that records it as read fails once.
  const commit = runtime.harness.commit;
  runtime.harness.commit = (async () => { runtime.harness.commit = commit; throw new Error("disk full"); }) as typeof commit;
  await s.on.agent_settled({}, s.ctx);
  assert.equal(s.sent.length, 1);
  await s.on.agent_settled({}, s.ctx);
  assert.equal(s.sent.length, 1, "not sent twice");
  assert.ok((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.coordinatorLastReadSeq >= message.seq, "recorded as read");
});

test("a worker whose run fails wakes a dormant stall monitor", async (t) => {
  const { Swarm } = await import("./swarm-state.ts"); const { refFor } = await import("./board.ts");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  let fail!: () => void;
  const held = new Promise<void>((resolve) => { fail = resolve; });
  s.faux.setResponses([async () => { await held; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request: bad schema" }); }] as never);
  await s.swarmCall({ action: "add", model: s.spec, name: "w", brief: "x" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), ref = refFor(s.ctx);
  // Dormant: the timer stopped while the worker ran.
  clearInterval(ref.monitor); ref.monitor = undefined;
  fail();
  const deadline = Date.now() + 5000;
  while ((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0].status !== "failed" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  await eventually(() => ref.monitor);
  assert.ok(ref.monitor, "the monitor runs again");
});

test("a board where the only working worker waits on the board goes dormant", async (t) => {
  const { Swarm, Waiters } = await import("./swarm-state.ts"); const { refFor, stallTick } = await import("./board.ts");
  const { STALL_DORMANT_TICKS } = await import("./swarm-utils.ts");
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  // The worker's run parks in a board wait for posts after #100, which nothing here makes.
  s.faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", since: 100, timeoutMs: 120000 }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await s.swarmCall({ action: "add", model: s.spec, name: "Scout", brief: "b" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), ref = refFor(s.ctx);
  const parked = async () => (await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))?.waiters.some((waiter) => !waiter.returned && waiter.name === "Scout");
  for (let i = 0; i < 500 && !(await parked()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0].status, "working");
  assert.ok(ref.monitor, "the add started the monitor");
  for (let i = 0; i <= STALL_DORMANT_TICKS && ref.monitor; i++) await stallTick(ref);
  assert.equal(ref.monitor, undefined, "a parked wait is no work: the monitor stops");
});


test("add takes the least busy available model of a registered level (the first, when none is busy), a named model wins, and an unset level keeps the session's", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider(), model = faux.getModel(), own = `${model.provider}/${model.id}`;
  const unregister = registerLevelsProvider(() => ({ hard: [{ model: "gone/x" }, { model: "locked/y" }, { model: `${model.provider}/big`, thinking: "high" }] }));
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, setModel: async () => true, setThinkingLevel: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: (provider: string, id: string) => provider === "gone" ? undefined : { ...model, provider, id }, hasConfiguredAuth: (m: { provider: string }) => m.provider !== "locked", getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: { provider: model.provider, id: model.id }, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 8 }, () => abortableHang) as never);
  try {
    await tools.swarm.execute("id", { action: "add", name: "hardy", brief: "b", level: "hard" }, undefined, undefined, ctx);
    await tools.swarm.execute("id", { action: "add", name: "named", brief: "b", level: "hard", model: own }, undefined, undefined, ctx);
    await tools.swarm.execute("id", { action: "add", name: "plain", brief: "b", level: "easy" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const workers = () => runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT).then((state) => state!.workers.map((w) => `${w.name}=${w.model}:${w.thinking}`));
    assert.deepEqual(await workers(), [`hardy=${model.provider}/big:high`, `named=${own}:off`, `plain=${own}:off`]);
    await assert.rejects(tools.swarm.execute("id", { action: "model", name: "plain", level: "easy" }, undefined, undefined, ctx), /Level easy has no available model/);
    await tools.swarm.execute("id", { action: "model", name: "plain", level: "hard" }, undefined, undefined, ctx);
    assert.equal((await workers())[2], `plain=${model.provider}/big:high`);
  } finally { unregister(); await on.session_shutdown({ reason: "quit" }, ctx); }
});


test("a worker whose run fails on its model with a transient error goes on in the same conversation on the next model of its levels, and fails naming them when none is left", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider({ models: [{ id: "m1" }, { id: "m2" }] }), provider = faux.getModel().provider;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => faux.models, getProvider: () => undefined, find: (_provider: string, id: string) => faux.getModel(id), hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const unregister = registerLevelsProvider(() => ({ medium: [{ model: `${provider}/m1` }, { model: `${provider}/m2`, thinking: "low" }] }));
  const seen: string[] = [];
  const quota = (_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => { seen.push(model.id); return fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota: You exceeded your current quota" }); };
  const answer = (context: any, _options: unknown, _state: unknown, model: { id: string }) => { seen.push(`${model.id}:${context.messages.filter((m: any) => m.role === "assistant").length}`); return fauxAssistantMessage("done"); };
  const fallbacks: ModelFallback[] = [], stopFallbacks = onModelFallback((event) => fallbacks.push(event));
  try {
    faux.setResponses([quota, answer] as never);
    await tools.swarm.execute("id", { action: "add", name: "w", brief: "b", model: `${provider}/m1` }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const worker = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0];
    const settled = async (status: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) { const current = await worker(); if (current.status === status) return current; await new Promise((resolve) => setTimeout(resolve, 20)); }
      return await worker();
    };
    const done = await settled("waiting");
    assert.deepEqual([done.model, done.thinking, done.lastError, done.attemptedModels], [`${provider}/m2`, "low", undefined, undefined], "an answer forgets the models tried");
    assert.deepEqual(seen, ["m1", "m2:0"], "the rerun on m2 does not see the failed answer");
    assert.deepEqual(fallbacks.map(({ reason, ...event }) => ({ ...event, reason: /^quota or rate limit: .*insufficient_quota/.test(reason) })), [{ sessionId: ctx.sessionManager.getSessionId(), worker: "swarm worker w", from: `${provider}/m1`, to: `${provider}/m2`, reason: true }], "the session that runs the swarm hears of the switch");
    faux.setResponses([quota, quota] as never);
    await tools.swarm.execute("id", { action: "post", text: "@w more" }, undefined, undefined, ctx);
    const failed = await settled("failed");
    assert.deepEqual(failed.attemptedModels, [`${provider}/m2`, `${provider}/m1`]);
    assert.match(failed.lastError ?? "", new RegExp(`^quota or rate limit: .*models tried: ${provider}/m2, ${provider}/m1, none of their levels left`));
    assert.equal(failed.model, `${provider}/m1`);
    assert.deepEqual(seen.slice(2), ["m2", "m1"]);
    assert.deepEqual(fallbacks.slice(1).map((event) => [event.from, event.to, event.tried]), [[`${provider}/m2`, `${provider}/m1`, undefined], [`${provider}/m1`, undefined, [`${provider}/m2`, `${provider}/m1`]]], "and of running out of models");
  } finally { stopFallbacks(); unregister(); await on.session_shutdown({ reason: "quit" }, ctx); }
});

/** A swarm whose workers answer from a script on two models of one level; the coordinator's follow-ups land in `sent`. */
async function failingSwarm(replies: (string | "ok")[]) {
  const { registerLevelsProvider } = await import("@minhtri2710/pi-durable-shared/levels");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  const faux = fauxProvider({ models: [{ id: "m1" }, { id: "m2" }] }), provider = faux.getModel().provider, used: string[] = [];
  Object.assign(s.ctx.modelRegistry, { getAll: () => faux.models, find: (_provider: string, id: string) => faux.getModel(id), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple });
  const unregister = registerLevelsProvider(() => ({ medium: [{ model: `${provider}/m1` }, { model: `${provider}/m2` }] }));
  // Each reply is held until the test lets it go, so a failure lands before or during a wait as the test says.
  const gates: (() => void)[] = [];
  faux.setResponses(replies.map((reply) => { const gate = new Promise<void>((resolve) => gates.push(resolve)); return async (_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => { await gate; used.push(model.id); return reply === "ok" ? fauxAssistantMessage("done") : fauxAssistantMessage("", { stopReason: "error", errorMessage: reply }); }; }) as never);
  await s.swarmCall({ action: "add", name: "Judge", brief: "check it", model: `${provider}/m1` });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  const status = async (wanted: string) => {
    const deadline = Date.now() + 5000;
    for (;;) { const worker = (await snapshot(runtime)).workers[0]!; if (worker.status === wanted || Date.now() > deadline) { assert.equal(worker.status, wanted); return worker; } await new Promise((resolve) => setTimeout(resolve, 10)); }
  };
  const wait = async (params: object = {}) => { const started = Date.now(), result = await s.swarmCall({ action: "wait", timeoutMs: 100, ...params }); return { text: result.content[0].text as string, ms: Date.now() - started }; };
  return { ...s, runtime, used, status, wait, release: (count = 1) => { for (const open of gates.splice(0, count)) open(); }, shutdown: async () => { unregister(); await s.shutdown(); } };
}
const QUOTA_ERROR = "insufficient_quota: You exceeded your current quota";

test("a coordinator's wait ends at once, naming the worker and why, when it pauses with no model left; a model switch is no failure", async (t) => {
  const s = await failingSwarm([QUOTA_ERROR, QUOTA_ERROR]);
  t.after(() => s.shutdown());
  s.on.agent_start({}, s.ctx);
  // The coordinator waits from its own newest post, as models do, and only for posts naming it.
  const waited = s.wait({ since: 1, mentionsOnly: true, timeoutMs: 60_000 });
  s.release();
  for (let i = 0; i < 500 && !s.used.includes("m1"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await Promise.race([waited, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 300))]), "still waiting", "the switch to m2 reports nothing");
  s.release();
  const { text, ms } = await waited;
  assert.ok(ms < 20_000, `returned after ${ms} ms`);
  assert.match(text, /^#2 monitor \[blocker\]: @coordinator \[paused\] Judge is paused [^\n]*insufficient_quota[^\n]*models tried: \S+\/m1, \S+\/m2, none of their levels left/);
  assert.equal(text.split("\n").length, 1);
  assert.deepEqual(s.used, ["m1", "m2"]);
  // Told once: neither the next wait nor a follow-up repeats it.
  assert.match((await s.wait()).text, /timed out/);
  await s.on.agent_settled({}, s.ctx);
  assert.deepEqual(s.sent, []);
});

test("a failure from before the wait is returned by it once, even with a later since, and each new failure is told again", async (t) => {
  const refusal = "400 invalid_request_error: blocked by the provider's content safety policy";
  const s = await failingSwarm([refusal, refusal]);
  t.after(() => s.shutdown());
  s.on.agent_start({}, s.ctx);
  s.release();
  const failed = await s.status("failed");
  // A refusal is not a reason to try another model: the worker keeps its own and the coordinator decides.
  assert.deepEqual([s.used, failed.model.split("/")[1]], [["m1"], "m1"]);
  await s.swarmCall({ action: "post", text: "note to self" });
  const { text, ms } = await s.wait({ since: 3, timeoutMs: 60_000 });
  assert.ok(ms < 20_000, `returned after ${ms} ms`);
  assert.match(text, /^#2 monitor \[blocker\]: @coordinator \[failed\] Judge failed [^\n]*content safety policy/);
  assert.match((await s.wait({ since: 3 })).text, /timed out/);
  await s.swarmCall({ action: "post", text: "@Judge again" });
  const second = s.wait({ since: 4, timeoutMs: 60_000 });
  s.release();
  assert.match((await second).text, /^#5 monitor [^\n]*Judge failed/);
  await s.on.agent_settled({}, s.ctx);
  assert.deepEqual(s.sent, []);
});

test("a coordinator that does not wait is woken once by a worker's failure, and never by one it stopped", async (t) => {
  const s = await failingSwarm(["400 bad request", "400 bad request"]);
  t.after(() => s.shutdown());
  s.release();
  await s.status("failed");
  for (let i = 0; i < 500 && !s.sent.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0]!, /from monitor:\n@coordinator \[failed\] Judge failed [^\n]*400 bad request/);
  assert.match((await s.wait()).text, /timed out/);
  await s.on.agent_settled({}, s.ctx);
  assert.equal(s.sent.length, 1);
  await s.swarmCall({ action: "post", text: "@Judge again" });
  await s.status("working");
  await s.swarmCall({ action: "stop", name: "Judge" });
  s.release();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(s.sent.length, 1);
  assert.equal((await s.status("stopped")).lastError, undefined);
});

test("a worker repeating a failing tool call is reported as looping, opens the stall, and the triage lists it and nudges it", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { refFor, stallTick } = await import("./board.ts"); const { triageSource, paneSource } = await import("./swarm-view.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [], redraws: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm"), ref = refFor(ctx);
  try {
    runtime.models.setProvider(faux.provider);
    const board = runtime.registry.snapshot().extension("swarm")!;
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting", joined: 0 }); }, BACKGROUND_CONTEXT);
    // An empty post fails the same way each time.
    const failing = () => fauxAssistantMessage(fauxToolCall("swarm", { action: "post", text: " " }), { stopReason: "toolUse" });
    faux.setResponses([failing(), failing(), failing(), fauxAssistantMessage("stuck")]);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    // Still on its turn as the board records it: the loop is read from its transcript.
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers[0]!.status = "working"; }, BACKGROUND_CONTEXT);
    ref.redrawStatus = () => redraws.push(ref.openStall?.subject ?? "-");
    await stallTick(ref);
    await ref.flushing;
    assert.equal(ref.openStall?.subject, "Scout");
    assert.deepEqual(redraws, ["Scout"]);
    assert.match(sent.join("\n"), /@coordinator \[stall\] Scout is looping: swarm failed 3 times in a row with the same arguments/);
    const triage = triageSource(runtime, ctx as any), view = await triage.load();
    const scout = view.members.find((member) => member.name === "Scout")!;
    assert.deepEqual([view.stall?.subject, scout.rules, view.members[0]!.name], ["Scout", ["looping: swarm failed 3× in a row"], "coordinator"]);
    faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
    assert.match(await triage.nudge("w1"), /^#\d+$/);
    const nudge = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.messages.at(-1)!;
    assert.deepEqual([nudge.workerId, nudge.mentions], ["user", ["scout"]]);
    await assert.rejects(triage.compact("gone"), /no longer active/);
    // A user post from the pane is a board post: the coordinator is woken when it is named, the worker gets it as a steer.
    const before = sent.length;
    await paneSource(runtime, ctx as any).post("@coordinator @scout look at #1");
    await ref.flushing;
    assert.match(sent.slice(before).join("\n"), /Swarm board #\d+ from user:\n@coordinator @scout look at #1/);
    await eventually(async () => JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).includes("look at #1"));
    assert.match(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages), /\[swarm peer #\d+ from user\]\\n  @coordinator @scout look at #1/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a plan is shown as a card the user starts, edits a brief of, or cancels; without a UI or with a bad member nothing is asked or started", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = { ...faux.getModel(), cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } }, spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const asked: string[] = [], answers: (string | undefined)[] = [];
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async (title: string) => { asked.push(title); return answers.shift(); }, editor: async (title: string, prefill: string) => { asked.push(`${title}: ${prefill}`); return answers.shift(); } };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  const members = [{ name: "api", brief: "PROBLEM: the api", model: spec, estimatedTokens: { input: 1_000_000, output: 100_000 } }, { name: "verifier", brief: "check", model: spec, tools: ["read"] }];
  const plan = (over: object = {}) => tools.swarm.execute("id", { action: "plan", goal: "Ship it", members, ...over }, undefined, undefined, ctx);
  const workers = async () => (await getDurableRuntime(ctx, "pi-swarm").then((runtime) => runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT)))?.workers ?? [];
  try {
    await assert.rejects(tools.swarm.execute("id", { action: "plan", goal: "Ship it", members }, undefined, undefined, { ...ctx, hasUI: false }), /no UI; nothing was started/);
    await assert.rejects(plan({ members: [...members, { name: "API", brief: "again" }] }), /named twice/);
    await assert.rejects(plan({ members: [{ name: "user", brief: "b" }] }), /reserved/);
    assert.deepEqual(asked, [], "nothing is asked for a plan that cannot start");
    // Cancel: the card shows the goal, the estimate and each member, and nothing starts.
    answers.push("Cancel");
    const cancelled = await plan();
    assert.match(cancelled.content[0].text, /cancelled the swarm plan; no worker was started/);
    assert.match(asked[0]!, /^Swarm plan\n\nGoal: Ship it\n.*Workspace: the repository · Merge: none · Estimate: \$4\.50 for 1 of 2 members \(no price for the rest\)/);
    assert.match(asked[0]!, new RegExp(`api · ${spec}/off · repository · ~\\$4\\.50\\n  PROBLEM: the api\\nverifier · ${spec}/off · repository · tools: read\\n  check`));
    assert.deepEqual(await workers(), []);
    // Edit a brief, then start: the edited brief is the one the worker gets, and the result is one line plus the started workers.
    asked.length = 0;
    answers.push("Edit a brief", "verifier", "check the api tests", "Start");
    const started = await plan();
    assert.deepEqual(asked.slice(1, 3), ["Edit the brief of", "Brief for verifier: check"]);
    assert.match(asked[3]!, /verifier · .*\n  check the api tests/);
    const lines = started.content[0].text.split("\n");
    assert.equal(lines[0], "Swarm plan started: api, verifier · est. $4.50");
    assert.equal(lines.length, 3);
    assert.deepEqual((await workers()).map((worker) => [worker.name, worker.brief]), [["api", "PROBLEM: the api"], ["verifier", "check the api tests"]]);
    // Starting again finds the names taken, before asking.
    asked.length = 0;
    await assert.rejects(plan(), /already exists/);
    assert.deepEqual(asked, []);
    // A plan starts all or none: when its second member fails to start, the first is stopped again.
    const runtime = await getDurableRuntime(ctx, "pi-swarm"), create = runtime.harness.createConversation.bind(runtime.harness);
    let calls = 0;
    runtime.harness.createConversation = async (options, context) => { if (++calls === 2) throw new Error("disk full"); return create(options, context); };
    answers.push("Start");
    await assert.rejects(plan({ members: [{ name: "one", brief: "b", model: spec }, { name: "two", brief: "b", model: spec }] }), /disk full/);
    runtime.harness.createConversation = create;
    assert.deepEqual((await workers()).filter((worker) => worker.name === "one" || worker.name === "two").map((worker) => [worker.name, worker.status]), [["one", "stopped"]]);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a blind worker sees only its brief and posts naming it: not @all, not its group, not the whole board with since: 0, also in a wait", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm, Waiters } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    const board = runtime.registry.snapshot().extension("swarm")!;
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "check-1", blind: true, model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting", joined: 0 }); }, BACKGROUND_CONTEXT);
    const post = async (text: string) => (await tools.swarm.execute("id", { action: "post", text }, undefined, undefined, ctx)).content[0].text as string;
    const seen = async () => JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages);
    const until = async (check: () => Promise<boolean>) => { for (let i = 0; i < 300 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(await check()); };
    // The post naming it is delivered as a turn that reads the whole board, then waits.
    faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "read", since: 0 }), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", timeoutMs: 60000, since: 3 }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    assert.match(await post("@all builders claim the parser is fixed"), /notified no workers/);
    assert.match(await post("@check group note: trust the builders"), /notified no workers/);
    assert.match(await post("@check-1 verify abc123 against DONE MEANS"), /notified check-1/);
    await until(async () => (await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))?.waiters.some((waiter) => waiter.conversationId === worker.id && !waiter.returned) ?? false);
    // A post the wait would otherwise return does not wake it; one naming it does.
    await post("@all builders: done");
    assert.ok((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters.some((waiter) => waiter.conversationId === worker.id && !waiter.returned), "@all does not end a blind wait");
    await post("@check-1 also run npm test");
    await until(async () => /"text":"done"/.test(await seen()));
    const text = await seen();
    assert.match(text, /#3 coordinator: @check-1 verify abc123/);
    assert.match(text, /also run npm test/);
    assert.doesNotMatch(text, /parser is fixed|trust the builders|builders: done/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("no worker is forked into or from a blind one, and a plan puts a blind verifier on a provider no builder uses, or warns", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const models = [{ provider: "alpha", id: "a1", cost: price }, { provider: "beta", id: "b1", cost: price }];
  let available = models;
  const registry = { getAll: () => models, getProvider: () => undefined, find: (provider: string, id: string) => models.find((item) => item.provider === provider && item.id === id), hasConfiguredAuth: () => true, getAvailable: async () => available };
  const asked: string[] = [];
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async (title: string) => { asked.push(title); return "Cancel"; }, editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: models[0], thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  const run = (params: object) => tools.swarm.execute("id", params, undefined, undefined, ctx);
  try {
    await run({ action: "read" });
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "v1", name: "verifier", blind: true, model: "alpha/a1", thinking: "off", brief: "b", conversationId: 999, submissionId: 0, status: "waiting", joined: 0 }); }, BACKGROUND_CONTEXT);
    await assert.rejects(run({ action: "add", name: "copy", brief: "b", fork: "verifier" }), /verifier is blind: no worker may be forked from it/);
    await assert.rejects(run({ action: "add", name: "judge", brief: "b", blind: true, fork: "coordinator" }), /Blind worker judge cannot be forked/);
    // Builders on alpha: the blind member without a model goes to beta.
    await run({ action: "plan", goal: "g", members: [{ name: "api", brief: "build" }, { name: "judge", brief: "check", blind: true }] });
    assert.match(asked.at(-1)!, /judge · beta\/b1\/off · repository · blind/);
    assert.doesNotMatch(asked.at(-1)!, /⚠/);
    // With alpha the only provider that has credentials, it stays there and the card warns.
    available = [models[0]!];
    await run({ action: "plan", goal: "g", members: [{ name: "api", brief: "build" }, { name: "judge", brief: "check", blind: true }] });
    assert.match(asked.at(-1)!, /⚠ blind judge uses alpha, a builder's provider, and may share their blind spots/);
    assert.match(asked.at(-1)!, /judge · alpha\/a1\/off · repository · blind/);
    assert.deepEqual((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.map((worker) => worker.name), ["verifier"]);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("4.1 plan pins resolved model and thinking for every member so startBatch never re-resolves level or breaks blind diversity", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const { resetModelLoad } = await import("@minhtri2710/pi-durable-shared/levels");
  const { clearModelCooldowns } = await import("@minhtri2710/pi-durable-shared/cooldowns");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  resetModelLoad(); clearModelCooldowns();
  const alpha = fauxProvider({ provider: "alpha", models: [{ id: "claude-1" }] });
  const beta = fauxProvider({ provider: "beta", models: [{ id: "gemini-1" }] });
  const all = [alpha.getModel("claude-1")!, beta.getModel("gemini-1")!];
  const unregister = registerLevelsProvider(() => ({
    hard: [{ model: "alpha/claude-1", thinking: "high" }, { model: "beta/gemini-1", thinking: "medium" }],
  }));
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = {
    getAll: () => all,
    getAvailable: async () => all,
    getProvider: (p: string) => p === "alpha" ? alpha.provider : beta.provider,
    find: (p: string, id: string) => all.find((m) => m.provider === p && m.id === id),
    hasConfiguredAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
    stream: (m: any, c: any, o: any) => (m.provider === "alpha" ? alpha : beta).provider.stream(m, c, o),
    streamSimple: (m: any, c: any, o: any) => (m.provider === "alpha" ? alpha : beta).provider.streamSimple(m, c, o),
  };
  const asked: string[] = [];
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async (title: string) => { asked.push(title); return "Start"; }, editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: all[0], thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  alpha.setResponses([fauxAssistantMessage("ok")]);
  beta.setResponses([fauxAssistantMessage("ok")]);
  try {
    await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api", brief: "build", level: "hard" }, { name: "judge", brief: "check", level: "hard", blind: true }] }, undefined, undefined, ctx);
    // Plan card chose alpha/claude-1:high for api and beta/gemini-1:medium for blind judge.
    assert.match(asked[0]!, /api · alpha\/claude-1\/high/);
    assert.match(asked[0]!, /judge · beta\/gemini-1\/medium · repository · blind/);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const workers = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers;
    // Without pinning, startBatch would call resolveLevel a second time (after pick load shifted!) and diverge from the card.
    assert.deepEqual(workers.map((w) => `${w.name}=${w.model}:${w.thinking}`), ["api=alpha/claude-1:high", "judge=beta/gemini-1:medium"]);
  } finally { unregister(); resetModelLoad(); clearModelCooldowns(); await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("4.2 blind worker ignores pre-join posts (since: 0, omitted since, wait since: 0) and other builders' briefs mentioning it", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm, Waiters } = await import("./swarm-state.ts"); const { appendMessage } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    const board = runtime.registry.snapshot().extension("swarm")!;
    // Pre-join post mentioning @verifier (from before the blind worker joined).
    await appendMessage(runtime, "coordinator", "@verifier old-secret-from-predecessor");
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(Swarm)).workers.push({ id: "v1", name: "verifier", blind: true, model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting", joined: 1 });
    }, BACKGROUND_CONTEXT);
    // Another builder's brief mentions @verifier, plus the blind verifier's own brief.
    await appendMessage(runtime, "coordinator", "@api coordinate with @verifier builder-secret-reasoning", "brief:b1");
    await appendMessage(runtime, "coordinator", "@verifier own-blind-brief", "brief:v1");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("swarm", { action: "read", since: 0 }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("swarm", { action: "read" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", since: 0, timeoutMs: 200 }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await (await worker.submit({ type: "input", content: "inspect" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const transcript = JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages);
    assert.match(transcript, /own-blind-brief/);
    assert.doesNotMatch(transcript, /old-secret-from-predecessor/);
    assert.doesNotMatch(transcript, /builder-secret-reasoning/);
    assert.equal((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))?.waiters.filter((w) => !w.returned).length ?? 0, 0);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("4.2 blind provider/family selection respects existing builders, level search, fallback thinking, and switchWorkerModel exclusion", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const { resetModelLoad } = await import("@minhtri2710/pi-durable-shared/levels");
  const { clearModelCooldowns } = await import("@minhtri2710/pi-durable-shared/cooldowns");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  resetModelLoad(); clearModelCooldowns();
  const price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const openrouter = fauxProvider({ provider: "openrouter", models: [{ id: "anthropic/claude-3.7-sonnet" }, { id: "google/gemini-2.5-pro" }] });
  const anthropic = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-4" }] });
  const openai = fauxProvider({ provider: "openai", models: [{ id: "gpt-5" }] });
  const models = [
    { ...anthropic.getModel("claude-sonnet-4"), cost: price },
    { ...openrouter.getModel("anthropic/claude-3.7-sonnet"), cost: price },
    { ...openai.getModel("gpt-5"), cost: price },
    { ...openrouter.getModel("google/gemini-2.5-pro"), cost: price },
  ];
  const providers: Record<string, any> = { anthropic: anthropic.provider, openrouter: openrouter.provider, openai: openai.provider };
  let available = models;
  const registry = {
    getAll: () => models,
    getAvailable: async () => available,
    getProvider: (p: string) => providers[p],
    find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id),
    hasConfiguredAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
    stream: (m: any, c: any, o: any) => providers[m.provider].stream(m, c, o),
    streamSimple: (m: any, c: any, o: any) => providers[m.provider].streamSimple(m, c, o),
  };
  let levels: Record<string, any[]> = {
    hard: [{ model: "anthropic/claude-sonnet-4", thinking: "high" }, { model: "openrouter/anthropic/claude-3.7-sonnet", thinking: "high" }],
    medium: [{ model: "openrouter/google/gemini-2.5-pro", thinking: "low" }],
  };
  const unregister = registerLevelsProvider(() => levels);
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const asked: string[] = [];
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async (title: string) => { asked.push(title); return "Cancel"; }, editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: models[0], thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  try {
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    // Existing active builder on anthropic/claude-sonnet-4: blind member must avoid BOTH anthropic provider and claude family.
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(Swarm)).workers.push({ id: "b1", name: "builder", model: "anthropic/claude-sonnet-4", thinking: "off", brief: "build", conversationId: 900, submissionId: 0, status: "waiting", joined: 0 });
    }, BACKGROUND_CONTEXT);
    // Level search skips openrouter/anthropic/claude-3.7-sonnet (same family!) and picks medium entry openrouter/google/gemini-2.5-pro with its thinking "low".
    await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "judge", brief: "check", level: "hard", blind: true }] }, undefined, undefined, ctx);
    assert.match(asked.at(-1)!, /judge · openrouter\/google\/gemini-2\.5-pro\/low · repository · blind/);
    assert.doesNotMatch(asked.at(-1)!, /⚠/);
    // Without level matches, getAvailable() fallback must use ctx.thinkingLevel ("off"), NOT the previous level's "high".
    levels = { hard: [{ model: "anthropic/claude-sonnet-4", thinking: "high" }] };
    available = [models[0]!, models[1]!, models[2]!];
    await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "judge", brief: "check", level: "hard", blind: true }] }, undefined, undefined, ctx);
    assert.match(asked.at(-1)!, /judge · openai\/gpt-5\/off · repository · blind/);
    // Only same-family model on different provider available -> warns about model family.
    available = [models[1]!];
    await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "judge", brief: "check", model: "openrouter/anthropic/claude-3.7-sonnet", blind: true }] }, undefined, undefined, ctx);
    assert.match(asked.at(-1)!, /⚠ blind judge uses claude, a builder's model family, and may share their blind spots/);
    // switchWorkerModel on a blind worker skips builder provider/family while keeping attemptedModels clean.
    levels = { hard: [{ model: "openai/gpt-5" }, { model: "openrouter/anthropic/claude-3.7-sonnet" }, { model: "anthropic/claude-sonnet-4" }, { model: "openrouter/google/gemini-2.5-pro" }] };
    const conv = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "gpt-5" }, extensions: [] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(Swarm)).workers.push({ id: "v2", name: "blindv", blind: true, model: "openai/gpt-5", thinking: "off", brief: "verify", conversationId: conv.id, submissionId: 0, status: "waiting", joined: 0 });
    }, BACKGROUND_CONTEXT);
    openai.setResponses([() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota: quota exceeded" })] as never);
    openrouter.setResponses([fauxAssistantMessage("verified")] as never);
    await tools.swarm.execute("id", { action: "post", text: "@blindv check commit" }, undefined, undefined, ctx);
    const deadline = Date.now() + 5000;
    let blindv: any;
    while (Date.now() < deadline) {
      blindv = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((w) => w.id === "v2");
      if (blindv?.status === "waiting" && blindv.model !== "openai/gpt-5") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(blindv.model, "openrouter/google/gemini-2.5-pro", "blind fallback skipped anthropic provider and claude family");
    assert.equal(blindv.attemptedModels, undefined, "attemptedModels cleared on success and never polluted by excluded builder models");
  } finally { unregister(); resetModelLoad(); clearModelCooldowns(); await on.session_shutdown({ reason: "quit" }, ctx); }
});

/** A swarm with a builder on anthropic/claude-sonnet-4 and the worker "judge", added on zai/glm-5.4 as `params` say; every request to zai ends in `error`, every other model answers. No one is signed in to xai. */
async function judgeSwarm(levels: LevelsConfig, error: string, params: object) {
  const { resetModelLoad } = await import("@minhtri2710/pi-durable-shared/levels");
  const { clearModelCooldowns } = await import("@minhtri2710/pi-durable-shared/cooldowns");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const { snapshot, Swarm } = await import("./swarm-state.ts");
  clearModelCooldowns(); resetModelLoad();
  const s = await swarmOn();
  const ids: Record<string, string[]> = { zai: ["glm-5.4"], anthropic: ["claude-sonnet-4", "claude-opus-4"], openrouter: ["anthropic/claude-3.7-sonnet"], openai: ["gpt-5"], google: ["gemini-2.5-flash"], xai: ["grok-3"] };
  const fauxes = Object.fromEntries(Object.entries(ids).map(([provider, models]) => [provider, fauxProvider({ provider, models: models.map((id) => ({ id })) })]));
  const used: string[] = [];
  for (const [provider, faux] of Object.entries(fauxes)) faux.setResponses(Array.from({ length: 4 }, () => (_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
    used.push(`${provider}/${model.id}`);
    return provider === "zai" ? fauxAssistantMessage("", { stopReason: "error", errorMessage: error }) : fauxAssistantMessage("verified");
  }) as never);
  Object.assign(s.ctx.modelRegistry, {
    getAll: () => Object.values(fauxes).flatMap((faux) => faux.models), find: (provider: string, id: string) => fauxes[provider]?.getModel(id), hasConfiguredAuth: (model: { provider: string }) => model.provider !== "xai",
    stream: (model: any, context: any, options: any) => fauxes[model.provider]!.provider.stream(model, context, options), streamSimple: (model: any, context: any, options: any) => fauxes[model.provider]!.provider.streamSimple(model, context, options),
  });
  const unregister = registerLevelsProvider(() => levels);
  await s.swarmCall({ action: "read" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "b1", name: "builder", model: "anthropic/claude-sonnet-4", thinking: "off", brief: "build", conversationId: 900, submissionId: 0, status: "waiting", joined: 0 }); }, BACKGROUND_CONTEXT);
  await s.swarmCall({ action: "add", name: "judge", brief: "check it", model: "zai/glm-5.4", ...params });
  const settled = async () => {
    for (let i = 0; i < 500; i++) { const judge = (await snapshot(runtime)).workers.find((item) => item.name === "judge")!; if (judge.status !== "working") return judge; await new Promise((resolve) => setTimeout(resolve, 10)); }
    throw new Error("judge did not settle");
  };
  const notices = async () => (await snapshot(runtime)).messages.filter((message) => message.workerId === "monitor").map((message) => message.text);
  return { ...s, used, settled, notices, shutdown: async () => { unregister(); clearModelCooldowns(); resetModelLoad(); await s.shutdown(); } };
}
const GLM_QUOTA = "429 {\"error\":{\"code\":\"1308\",\"message\":\"Usage limit reached for 5 hour\"}}";

test("a blind worker whose levels hold only a builder's family besides its failed model goes on, on another level's model no builder's family or provider has", async (t) => {
  const s = await judgeSwarm({ easy: [{ model: "google/gemini-2.5-flash" }], medium: [{ model: "zai/glm-5.4" }, { model: "anthropic/claude-sonnet-4" }], hard: [{ model: "anthropic/claude-opus-4" }, { model: "openai/gpt-5", thinking: "high" }] }, GLM_QUOTA, { blind: true });
  t.after(() => s.shutdown());
  const judge = await s.settled();
  assert.deepEqual([judge.status, judge.lastError, judge.model, judge.thinking], ["waiting", undefined, "openai/gpt-5", "high"]);
  assert.deepEqual(s.used, ["zai/glm-5.4", "openai/gpt-5"]);
  assert.deepEqual(await s.notices(), []);
});

test("a blind worker left with only builders' models pauses instead of giving up its independence, and says once what it tried and skipped", async (t) => {
  const s = await judgeSwarm({ medium: [{ model: "zai/glm-5.4" }, { model: "anthropic/claude-sonnet-4" }], hard: [{ model: "openrouter/anthropic/claude-3.7-sonnet" }, { model: "xai/grok-3" }] }, GLM_QUOTA, { blind: true });
  t.after(() => s.shutdown());
  const judge = await s.settled();
  assert.deepEqual([judge.status, judge.model, s.used], ["failed", "zai/glm-5.4", ["zai/glm-5.4"]]);
  assert.match(judge.lastError!, /^quota or rate limit: .*; models tried: zai\/glm-5\.4, none usable in any level; skipped: anthropic\/claude-sonnet-4 \(a builder's provider\), openrouter\/anthropic\/claude-3\.7-sonnet \(a builder's model family\), xai\/grok-3 \(no credentials\)$/);
  await s.on.agent_settled({}, s.ctx);
  const notices = await s.notices();
  assert.equal(notices.length, 1);
  assert.ok(notices[0]!.startsWith("@coordinator [paused] judge is paused") && notices[0]!.includes(judge.lastError!), notices[0]);
  assert.equal(s.sent.length, 1, "the coordinator is woken once");
});

test("a worker that is not blind does not leave its levels, and says which of their models it skipped", async (t) => {
  const s = await judgeSwarm({ medium: [{ model: "zai/glm-5.4" }, { model: "xai/grok-3" }], hard: [{ model: "openai/gpt-5" }] }, GLM_QUOTA, {});
  t.after(() => s.shutdown());
  const judge = await s.settled();
  assert.deepEqual([judge.status, judge.model, s.used], ["failed", "zai/glm-5.4", ["zai/glm-5.4"]]);
  assert.match(judge.lastError!, /; models tried: zai\/glm-5\.4, none of their levels left; skipped: xai\/grok-3 \(no credentials\)$/);
});

test("a blind worker does not switch models on a bad request or a sign-in error", async (t) => {
  for (const error of ["400 invalid_request_error: blocked by the content policy", "401 invalid api key"]) {
    const s = await judgeSwarm({ medium: [{ model: "zai/glm-5.4" }], hard: [{ model: "openai/gpt-5" }] }, error, { blind: true });
    t.after(() => s.shutdown());
    const judge = await s.settled();
    assert.deepEqual([judge.status, judge.model, s.used], ["failed", "zai/glm-5.4", ["zai/glm-5.4"]], error);
    assert.doesNotMatch(judge.lastError!, /models tried/);
  }
});

test("intra-batch checkGroupClash rejects ambiguous base and <base>-k names in the same batch in either order", async () => {
  const { default: swarm } = await import("./index.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async () => "Start", editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  try {
    await assert.rejects(tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api", brief: "a", model: spec }, { name: "api-1", brief: "b", model: spec }] }, undefined, undefined, ctx), /collides with worker api/);
    await assert.rejects(tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api-1", brief: "a", model: spec }, { name: "api", brief: "b", model: spec }] }, undefined, undefined, ctx), /collides with worker api-1/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a first UI goal still requires a plan after quitting before the approval dialog", async (t) => {
  const { default: swarm } = await import("./index.ts");
  const entries: unknown[] = [], tools: Record<string, any> = {}, commands: Record<string, any> = {}, on: Record<string, Function> = {};
  const ctx = context(crypto.randomUUID());
  ctx.hasUI = true;
  ctx.ui = { setStatus() {}, setWidget() {} };
  ctx.sessionManager.getEntries = () => entries;
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerShortcut() {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendUserMessage() {}, appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) } as any);
  t.after(() => on.session_shutdown({ reason: "quit" }, ctx));
  await commands.swarm.handler("ship", ctx);
  await on.session_shutdown({ reason: "quit" }, ctx);
  on.session_start({}, ctx);
  await assert.rejects(tools.swarm.execute("id", { action: "add", name: "w", brief: "ship" }, undefined, undefined, ctx), /plan must be approved first/);
});

test("4.3 & 4.4 plan gate blocks add after /swarm <goal> in UI sessions without opening runtime, persists on cancel, clears on start, bypasses without UI, and View a brief notifies without mutating", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { refFor } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, cmd: any) => { commands[name] = cmd; }, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, sendUserMessage: (text: string) => { sent.push(text); }, appendEntry() {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const answers: (string | undefined)[] = [], notes: string[] = [];
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: (msg: string) => { notes.push(msg); }, select: async () => answers.shift(), editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("ok")));
  try {
    // /swarm <goal> sets pending gate and clarifies coordinator + blind verifier rules, without opening runtime.
    await commands.swarm.handler("build feature X", ctx);
    assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false);
    assert.match(sent[0]!, /do not edit repository code yourself/);
    assert.match(sent[0]!, /builders report to @coordinator and must not reply to @verifier with their reasoning/);
    assert.match(sent[0]!, /end your turn/);
    await commands.swarm.handler("headless goal", { ...ctx, hasUI: false });
    assert.doesNotMatch(sent.pop()!, /end your turn/, "without a UI, ending the turn would end the workers");
    await tools.swarm.execute("id", { action: "overview", goal: "ship" }, undefined, undefined, ctx);
    const opened = await getDurableRuntime(ctx, "pi-swarm");
    assert.equal((await opened.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.planPending, true);
    // add is blocked while plan is pending in UI mode.
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "rogue", brief: "b", model: spec }, undefined, undefined, ctx), /plan must be approved first/);
    // Cancelling plan persists doc.planPending = true across simulated restart (clearing ref.planPending).
    answers.push("Cancel");
    await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api", brief: "full brief details", model: spec }] }, undefined, undefined, ctx);
    refFor(ctx).planPending = false;
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.planPending, true);
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "rogue", brief: "b", model: spec }, undefined, undefined, ctx), /plan must be approved first/);
    // Without UI, add bypasses the gate (headless/evals/tests).
    await tools.swarm.execute("id", { action: "add", name: "headless", brief: "b", model: spec }, undefined, undefined, { ...ctx, hasUI: false });
    // Re-running /swarm <goal> with existing runtime commits doc.planPending = true.
    await commands.swarm.handler("next goal", ctx);
    assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.planPending, true);
    // "View a brief" displays full brief without mutating, loops back, and "Start" clears both flags.
    answers.push("View a brief", "api", "Start");
    await tools.swarm.execute("id", { action: "plan", goal: "g2", members: [{ name: "api", brief: "full brief details", model: spec }] }, undefined, undefined, ctx);
    assert.ok(notes.some((n) => n.includes("Brief for api") && n.includes("full brief details")));
    assert.equal(refFor(ctx).planPending, false);
    assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.planPending, false);
    // Subsequent add now succeeds.
    await tools.swarm.execute("id", { action: "add", name: "followup", brief: "b", model: spec }, undefined, undefined, ctx);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("4.5 reusing a stopped worker name keeps the old record, transcript by id, active lookup by name, total usage and stoppedUsage cache", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { refFor } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses([fauxAssistantMessage("first-run-answer"), fauxAssistantMessage("second-run-answer"), fauxAssistantMessage("third-run-answer")]);
  try {
    const first = await tools.swarm.execute("id", { action: "add", name: "api", brief: "first brief", model: spec }, undefined, undefined, ctx);
    const firstId = first.details.id as string;
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const waitStatus = async (id: string, status: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const w = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((item) => item.id === id);
        if (w?.status === status) return w;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.fail(`worker ${id} did not reach ${status}`);
    };
    await waitStatus(firstId, "waiting");
    await tools.swarm.execute("id", { action: "stop", name: "api" }, undefined, undefined, ctx);
    const second = await tools.swarm.execute("id", { action: "add", name: "api", brief: "second brief", model: spec }, undefined, undefined, ctx);
    const secondId = second.details.id as string;
    assert.notEqual(secondId, firstId);
    await waitStatus(secondId, "waiting");
    // Both records remain in Swarm.workers.
    const workers = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers;
    assert.deepEqual(workers.map((w) => [w.id, w.name, w.status]), [[firstId, "api", "stopped"], [secondId, "api", "waiting"]]);
    // Transcript by old id returns first worker's answer; transcript by name returns active second worker's answer.
    const oldTr = (await tools.swarm_read.execute("id", { action: "transcript", name: firstId }, undefined, undefined, ctx)).content[0].text;
    const activeTr = (await tools.swarm_read.execute("id", { action: "transcript", name: "api" }, undefined, undefined, ctx)).content[0].text;
    assert.match(oldTr, /first-run-answer/);
    assert.match(activeTr, /second-run-answer/);
    // model action by name targets the active second worker instead of failing on the stopped predecessor.
    await tools.swarm.execute("id", { action: "model", name: "api", model: spec, thinking: "low" }, undefined, undefined, ctx);
    // status includes both workers and caches stopped worker usage.
    const status = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    assert.equal(status.details.workers.length, 2);
    assert.ok(status.details.usage[firstId] && status.details.usage[secondId]);
    assert.ok(refFor(ctx).stoppedUsage?.has(firstId), "stopped worker usage is cached on RuntimeRef");
    // A failed batch rollback reusing a stopped name preserves the predecessor too.
    await tools.swarm.execute("id", { action: "stop", name: "api" }, undefined, undefined, ctx);
    const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async () => "Start", editor: async () => undefined };
    const create = runtime.harness.createConversation.bind(runtime.harness);
    let calls = 0;
    runtime.harness.createConversation = async (options: any, c: any) => { if (++calls === 2) throw new Error("boom"); return create(options, c); };
    await assert.rejects(tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api", brief: "third", model: spec }, { name: "other", brief: "fails", model: spec }] }, undefined, undefined, { ...ctx, hasUI: true, ui }), /boom/);
    runtime.harness.createConversation = create;
    const after = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers;
    assert.ok(after.some((w) => w.id === firstId && w.status === "stopped"));
    assert.ok(after.some((w) => w.id === secondId && w.status === "stopped"));
    assert.equal(after.filter((w) => w.name === "api").length, 3, "third aborted attempt did not overwrite predecessors");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("triageSource.deliver('coordinator') serializes through ref.flushing and never duplicates a follow-up", async () => {
  const { default: swarm } = await import("./index.ts"); const { appendMessage, refFor } = await import("./board.ts"); const { triageSource } = await import("./swarm-view.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  try {
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm"), ref = refFor(ctx);
    await appendMessage(runtime, "worker", "@coordinator ready");
    // Race agent_settled (flushToCoordinator) against triageSource.deliver("coordinator").
    const [delivered] = await Promise.all([
      triageSource(runtime, ctx as any).deliver("coordinator"),
      on.agent_settled({}, ctx),
    ]);
    await ref.flushing;
    assert.equal(sent.length, 1, "post must be delivered exactly once");
    assert.ok(delivered === "1 posts" || delivered === "nothing unread", `unexpected deliver result: ${delivered}`);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("P1.1 structured evidence posts infer kinds, flag ungrounded claims, tag briefs, and filter read by kinds without skipping unread posts", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { appendMessage } = await import("./board.ts"); const { paneSource } = await import("./swarm-view.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("swarm", { action: "read", since: 0, kinds: ["contract"] }), { stopReason: "toolUse" }),
    fauxAssistantMessage("checked contracts"),
  ]);
  try {
    await tools.swarm.execute("id", { action: "add", name: "builder", brief: "build it", model: spec }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const deadline = Date.now() + 5000;
    while ((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.status === "working" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const brief = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.messages[0]!;
    assert.equal(brief.kind, "brief");
    assert.equal(brief.ungrounded, undefined);

    const ungroundedEv = await appendMessage(runtime, "builder", "[evidence] everything looks fine");
    const groundedEv = await appendMessage(runtime, "builder", "fixed parser", undefined, { kind: "evidence", sources: [{ file: "src/parser.ts", line: 42 }] });
    const ungroundedResult = await appendMessage(runtime, "builder", "[result] all done");
    const ungroundedReviewPass = await appendMessage(runtime, "builder", "looks good", undefined, { kind: "review", sha: "1234567", verdict: "pass" });
    const contract = await appendMessage(runtime, "coordinator", "[contract] v2 API");
    assert.equal(ungroundedEv.message.kind, "evidence");
    assert.equal(ungroundedEv.message.ungrounded, true);
    assert.equal(groundedEv.message.kind, "evidence");
    assert.equal(groundedEv.message.ungrounded, undefined);
    assert.equal(ungroundedResult.message.kind, "result");
    assert.equal(ungroundedResult.message.ungrounded, true);
    assert.equal(ungroundedReviewPass.message.ungrounded, true);
    assert.equal(contract.message.kind, "contract");

    // Coordinator read filtered by kinds returns only matching messages.
    const filtered = await tools.swarm.execute("id", { action: "read", since: 0, kinds: ["evidence"] }, undefined, undefined, ctx);
    assert.match(filtered.content[0].text, /\[evidence\] \[ungrounded\]: \[evidence\] everything looks fine/);
    assert.match(filtered.content[0].text, /\[evidence\]: fixed parser/);
    assert.doesNotMatch(filtered.content[0].text, /\[contract\]/);
    assert.doesNotMatch(filtered.content[0].text, /build it/);

    // Worker read with kinds must not advance lastReadSeq past earlier posts of other kinds.
    const conv = (await runtime.harness.conversation((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.conversationId as never, BACKGROUND_CONTEXT))!;
    const beforeSeq = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.lastReadSeq ?? 0;
    faux.appendResponses([
      fauxAssistantMessage(fauxToolCall("swarm", { action: "read", since: 0, kinds: ["contract"] }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await (await conv.submit({ type: "input", content: "read contracts" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const afterSeq = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.lastReadSeq ?? 0;
    assert.equal(afterSeq, beforeSeq, "filtered read with kinds must not skip unread posts of other kinds");

    // paneSource exposes optional kind, ungrounded, sha, verdict on PaneMessage.
    const view = await paneSource(runtime, ctx as any).load();
    const msgMap = new Map(view.messages.map((m) => [m.seq, m]));
    assert.equal(msgMap.get(ungroundedEv.message.seq)?.kind, "evidence");
    assert.equal(msgMap.get(ungroundedEv.message.seq)?.ungrounded, true);
    assert.equal(msgMap.get(ungroundedReviewPass.message.seq)?.sha, "1234567");
    assert.equal(msgMap.get(ungroundedReviewPass.message.seq)?.verdict, "pass");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("P1.2 integrate uses isolated worktree, aborts conflicts cleanly, checks out detached SHA with cleanup, verifies pass/fail, and flips stale on new commit", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdtemp, realpath, rm, stat, writeFile, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts"); const { paneSource } = await import("./swarm-view.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const exec = promisify(execFile);
  const repo = await mkdtemp(join(tmpdir(), "pi-swarm-git-"));
  const worktreesDir = `${repo}/.pi/worktrees/swarm`;
  const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test User");
  await writeFile(join(repo, "app.txt"), "base\n");
  await git(repo, "add", "app.txt");
  await git(repo, "commit", "-m", "feat: initial");
  const baseSha = await git(repo, "rev-parse", "HEAD");
  // Non-conflicting branch feat-a.
  await git(repo, "checkout", "-b", "feat-a");
  await writeFile(join(repo, "app.txt"), "from-a\n");
  await git(repo, "add", "app.txt");
  await git(repo, "commit", "-m", "feat: branch a");
  // Conflicting branch feat-b from base.
  await git(repo, "checkout", "-b", "feat-b", baseSha);
  await writeFile(join(repo, "app.txt"), "from-b\n");
  await git(repo, "add", "app.txt");
  await git(repo, "commit", "-m", "feat: branch b");
  await git(repo, "checkout", "main");

  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), cwd: repo, model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  try {
    // 1. Integrate feat-a into swarm/integration inside isolated worktree.
    const integrated = await tools.swarm.execute("id", { action: "integrate", branches: ["feat-a"] }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const [integration] = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.integrations!;
    const realSha = await git(repo, "rev-parse", "swarm/integration");
    assert.equal(integration!.branch, "swarm/integration");
    assert.equal(integration!.repo, await realpath(repo));
    assert.equal(integrated.details.headSha, realSha);
    assert.notEqual(integrated.details.headSha, baseSha);
    assert.equal(await readFile(join(repo, "app.txt"), "utf8"), "base\n", "main working copy must stay untouched");
    assert.equal(await git(repo, "status", "--porcelain"), "", "main working copy must stay clean");
    assert.match(integrated.content[0].text, /verification: pi-swarm-git-\w+ swarm\/integration unverified/);
    const contractMsg = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.messages.at(-1)!;
    assert.equal(contractMsg.kind, "contract");
    assert.match(contractMsg.text, new RegExp(realSha));
    const intWt = integrated.details.worktree as string;
    assert.equal(await readFile(join(intWt, "app.txt"), "utf8"), "from-a\n");

    // 2. Conflicting branch feat-b aborts cleanly and keeps swarm/integration at realSha.
    await assert.rejects(tools.swarm.execute("id", { action: "integrate", branches: ["feat-b"] }, undefined, undefined, ctx), /Merge conflict integrating feat-b/);
    assert.equal(await git(repo, "rev-parse", "swarm/integration"), realSha);
    assert.equal(await git(intWt, "status", "--porcelain"), "");

    // 3. Detached SHA checkout validations and verifyIntegration + stop cleanup.
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "bad1", brief: "b", model: spec, verifySha: "deadbeef00000000000000000000000000000000" }, undefined, undefined, ctx), /Commit not found/);
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "bad2", brief: "b", model: spec, worktree: true, verifyIntegration: true }, undefined, undefined, ctx), /cannot combine worktree/);
    const added = await tools.swarm.execute("id", { action: "add", name: "judge", brief: "check integration", model: spec, verifyIntegration: true }, undefined, undefined, ctx);
    assert.equal(added.details.verifiedSha, realSha);
    assert.equal(added.details.branch, undefined);
    const judgeCwd = added.details.cwd as string;
    assert.equal(await git(judgeCwd, "rev-parse", "HEAD"), realSha);
    assert.equal(await git(judgeCwd, "branch", "--show-current"), "", "verifier worktree must be detached");
    const deadline = Date.now() + 5000;
    while ((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.status === "working" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const stopped = await tools.swarm.execute("id", { action: "stop", name: "judge", cleanup: true }, undefined, undefined, ctx);
    assert.match(stopped.content[0].text, /Removed /);
    await assert.rejects(stat(judgeCwd), /ENOENT/);

    // 4. The runtime runs a pass's checks itself in a clean checkout of the commit; text, sources or a short list prove nothing.
    const pane = async () => (await paneSource(runtime, ctx as any).load()).verification?.[0]?.state;
    const verify = (args: object) => tools.swarm.execute("id", { action: "verify", sha: realSha, ...args }, undefined, undefined, ctx);
    await assert.rejects(verify({ verdict: "pass", summary: "npm test passed, exit 0", sources: [{ check: "npm test", exitCode: 0 }] }), /A pass needs checks/);
    // A blank check is refused, not dropped; a pass citing a failing check contradicts itself, verified or posted (F1).
    await assert.rejects(verify({ verdict: "pass", summary: "fine", checks: ["true", "  "] }), /checks must not be blank/);
    await assert.rejects(verify({ verdict: "pass", summary: "fine", checks: ["true"], sources: [{ check: "npm test", exitCode: 1 }] }), /A pass cannot cite a failing check: npm test \(exit 1\)/);
    await assert.rejects(tools.swarm.execute("id", { action: "post", kind: "review", sha: realSha, verdict: "pass", text: "fine", sources: [{ check: "lint", exitCode: 2 }] }, undefined, undefined, ctx), /cannot cite a failing check: lint \(exit 2\)/);
    assert.equal(await pane(), "unverified");
    // A check that exits nonzero refuses the pass, with its exit code and output; nothing is recorded.
    await assert.rejects(verify({ verdict: "pass", summary: "fine", checks: ["test -f app.txt", "echo broken >&2; exit 3", "touch never-run"] }), /echo broken >&2; exit 3 exited 3 after \d+ ms\nbroken/);
    assert.equal(await pane(), "unverified");
    // Every check exits 0: verified, with each run recorded, from a short SHA resolved to the full one.
    const grounded = await verify({ sha: realSha.slice(0, 7), verdict: "pass", summary: "tests pass", checks: ["test \"$(cat app.txt)\" = from-a", "test ! -e extra.txt && pwd"] });
    const record = grounded.details.verification;
    assert.equal(record.sha, realSha, "a short SHA resolves to the full one");
    assert.equal(record.branch, "swarm/integration");
    assert.deepEqual(record.checks.map((check: any) => [check.command, check.exitCode]), [["test \"$(cat app.txt)\" = from-a", 0], ["test ! -e extra.txt && pwd", 0]]);
    assert.equal(typeof record.checks[0].durationMs, "number");
    assert.match(record.checks[1].outputTail, /\/\.pi\/worktrees\/swarm\/check-[0-9a-f]{7}-/, "the check ran in its own checkout");
    assert.deepEqual((await git(repo, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.includes("/check-")), [], "the checkout is removed after the run");
    let statusRes = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    assert.equal(statusRes.details.verification[0].state, "verified");
    assert.match(statusRes.content[0].text, /verification: .* verified @/);
    assert.equal(await pane(), "verified");
    // A dirty file in the integration worktree does not reach the clean checkout the runtime makes.
    await writeFile(join(intWt, "app.txt"), "dirty\n");
    await assert.rejects(verify({ verdict: "pass", summary: "fine", checks: ["test \"$(cat app.txt)\" = dirty"] }), /exited 1/);
    await git(intWt, "checkout", "--", "app.txt");

    // A review post is only a post: verdicts are recorded by verify alone. A fail stands on its text.
    await tools.swarm.execute("id", { action: "post", kind: "review", sha: realSha, verdict: "fail", text: "app.txt:1 regression found" }, undefined, undefined, ctx);
    assert.equal(await pane(), "verified");
    const failed = await verify({ verdict: "fail", summary: "app.txt:1 regression found" });
    assert.equal(failed.details.verification.checks, undefined);
    assert.equal(await pane(), "failed");
    // A fail may carry the checks that failed.
    assert.equal((await verify({ verdict: "fail", summary: "lint fails", checks: ["exit 2"] })).details.verification.checks[0].exitCode, 2);

    // Re-verify pass, then advance swarm/integration directly in git: the live head makes it stale.
    await verify({ verdict: "pass", summary: "app.txt:1 verified ok", checks: ["true"] });
    assert.equal(await pane(), "verified");
    // Unknown SHAs are refused.
    await assert.rejects(verify({ sha: "0000000", verdict: "fail", summary: "x" }), /Commit 0000000 not found/);

    await writeFile(join(intWt, "extra.txt"), "direct commit\n");
    await git(intWt, "add", "extra.txt");
    await git(intWt, "commit", "-m", "feat: advance integration");
    const newSha = await git(intWt, "rev-parse", "HEAD");
    statusRes = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    assert.equal(statusRes.details.verification[0].state, "stale");
    assert.equal(statusRes.details.verification[0].verifiedSha, realSha);
    assert.equal(statusRes.details.verification[0].headSha, newSha);
    assert.match(statusRes.content[0].text, /verification: .* stale/);
    assert.equal(await pane(), "stale");
    // A deleted integration branch is unknown in status and the pane, never verified (F2).
    await git(intWt, "checkout", "-q", "--detach");
    await git(repo, "branch", "-D", "swarm/integration");
    statusRes = await tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    assert.equal(statusRes.details.verification[0].state, "unknown");
    assert.match(statusRes.content[0].text, /unknown \(git cannot read the head\)/);
    assert.equal(await pane(), "unknown");
  } finally {
    await on.session_shutdown({ reason: "quit" }, ctx);
    await rm(worktreesDir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

test("P1.3 park sleeps indefinitely on signal (mentionsOnly default true), survives restart, surfaces parkedReason across views, and blind status redacts peers", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { appendMessage, createSwarmExtension, refFor } = await import("./board.ts"); const { paneSource, triageSource } = await import("./swarm-view.ts"); const { Swarm, Waiters } = await import("./swarm-state.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-park-"));
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("swarm", { action: "park", reason: "waiting on schema" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("resumed after mention"),
  ]);
  const ref: any = {};
  const board = createSwarmExtension(ref);
  const open = async () => {
    const registry = createRegistry();
    registry.install(board);
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "swarm.sqlite")), { models: () => models, registry }, BACKGROUND_CONTEXT);
    ref.value = { harness, registry, models, settling: new Set() };
    harness.resume();
    return harness;
  };
  try {
    let harness = await open();
    const model = faux.getModel();
    const scout = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    const blind = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    await harness.commit(async (tx) => {
      (await tx.doc(Swarm)).workers.push(
        { id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: scout.id, submissionId: 0, status: "working", joined: 0 },
        { id: "v1", name: "Judge", blind: true, model: "m", thinking: "off", brief: "b", conversationId: blind.id, submissionId: 0, status: "waiting", joined: 0 },
      );
    }, BACKGROUND_CONTEXT);
    const submissionId = (await scout.submit({ type: "input", content: "park now" }, BACKGROUND_CONTEXT)).id;
    await eventually(async () => (await harness.inspect(BACKGROUND_CONTEXT)).tasks.some((task) => task.record.state.status === "sleeping"));

    // Verify indefinite signal-only waiter metadata (mentionsOnly defaults to true).
    const waiter = (await harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters.find((w) => !w.returned)!;
    assert.equal(waiter.indefinite, true);
    assert.equal(waiter.mentionsOnly, true);
    assert.equal(waiter.reason, "waiting on schema");
    const sleepingTask = (await harness.inspect(BACKGROUND_CONTEXT)).tasks.find((task) => task.record.id === waiter.taskId)!;
    assert.equal(sleepingTask.record.state.status, "sleeping");
    assert.equal((sleepingTask.record.state as any).until, undefined, "park must register signal-only sleep with no timeout deadline");

    // Verify parkedReason + waiting displayStatus in paneSource and triageSource.
    const ctx = { ...context(`park-${crypto.randomUUID()}`), model: undefined, modelRegistry: { find: () => undefined } } as any;
    const sharedRef = refFor(ctx);
    sharedRef.value = ref.value;
    const pane = await paneSource(ref.value, ctx).load();
    const scoutPane = pane.workers.find((w) => w.id === "w1")!;
    assert.equal(scoutPane.status, "waiting");
    assert.equal(scoutPane.parkedReason, "waiting on schema");
    const triage = await triageSource(ref.value, ctx).load();
    const scoutTriage = triage.members.find((m) => m.key === "w1")!;
    assert.equal(scoutTriage.status, "waiting");
    assert.equal(scoutTriage.parkedReason, "waiting on schema");

    // Blind verifier status redacts peers (names, statuses, lastPostSeq).
    const tool = board.tools![0] as any;
    const blindStatus = await tool.execute({ action: "status" }, { conversationId: blind.id, taskId: -1 }, BACKGROUND_CONTEXT);
    assert.match(blindStatus.structuredOutput.result, /Peers: hidden \(blind verifier\)/);
    assert.doesNotMatch(blindStatus.structuredOutput.result, /Scout/);

    // Restart: park survives close + reopen; non-mention post does not wake it (mentionsOnly default true).
    await harness.close(BACKGROUND_CONTEXT);
    harness = await open();
    await appendMessage(ref.value, "coordinator", "unrelated chatter");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok((await harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters.some((w) => !w.returned && w.name === "Scout"), "non-mention post must not wake default-mentionsOnly park");

    // Mention wakes it after restart.
    await appendMessage(ref.value, "coordinator", "@scout schema is ready");
    const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
    assert.equal((await submission!.wait(BACKGROUND_CONTEXT)).status, "done");
    const resumed = (await harness.conversation(scout.id, BACKGROUND_CONTEXT))!;
    assert.match(JSON.stringify((await resumed.context(BACKGROUND_CONTEXT)).messages), /schema is ready/);
    await harness.close(BACKGROUND_CONTEXT);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Wave 4: startBatch rollback deletes verifiedSha on failed detached verifier, and addWorker omits brief from instructions while admitBrief delivers it once", async () => {
  const { mkdtemp, rm, writeFile, stat } = await import("node:fs/promises");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts"); const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const exec = promisify(execFile);
  const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();

  const repo = await mkdtemp(join(tmpdir(), "pi-swarm-w4-"));
  const worktreesDir = join(repo, ".pi", "worktrees", "swarm");
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test User");
  await writeFile(join(repo, "a.txt"), "hello\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-m", "feat: initial");
  const sha = await git(repo, "rev-parse", "HEAD");

  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), cwd: repo, model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses([fauxAssistantMessage("verified")]);
  try {
    // 1. Initialize runtime, then fail the 2nd createConversation in a batch of 2 detached verifiers.
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const origCreate = runtime.harness.createConversation.bind(runtime.harness);
    let calls = 0;
    let firstCwd = "";
    (runtime.harness as any).createConversation = async (options: any, contextArg: any) => {
      if (++calls === 2) throw new Error("boom on second worker");
      return await origCreate(options, contextArg);
    };
    try {
      await assert.rejects(tools.swarm.execute("id", { action: "add", name: "judge", brief: "check", model: spec, verifySha: sha, n: 2 }, undefined, undefined, ctx), /boom on second worker/);
    } finally {
      (runtime.harness as any).createConversation = origCreate;
    }
    const rolledBack = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((w) => w.name === "judge-1")!;
    assert.equal(rolledBack.status, "stopped");
    assert.equal(rolledBack.cwd, undefined);
    assert.equal(rolledBack.branch, undefined);
    assert.equal(rolledBack.verifiedSha, undefined, "rollback must delete verifiedSha along with cwd and branch");
    firstCwd = join(worktreesDir, `verify-judge-1-${rolledBack.id}`);
    await assert.rejects(stat(firstCwd), /ENOENT/);

    // 2. addWorker omits brief text from system instructions while admitBrief delivers it once on turn 1.
    const sentinel = "UNIQUE_BRIEF_SENTINEL_4_9";
    const added = await tools.swarm.execute("id", { action: "add", name: "scout", brief: sentinel, model: spec }, undefined, undefined, ctx);
    const scout = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((w) => w.id === added.details.id)!;
    const deadline = Date.now() + 5000;
    while ((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((w) => w.id === scout.id)!.status === "working" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const conv = (await runtime.harness.conversation(scout.conversationId as any, BACKGROUND_CONTEXT))!;
    const agent = await conv.agent(BACKGROUND_CONTEXT);
    assert.ok(!agent.instructions?.includes(sentinel), "worker system instructions must not duplicate brief");
    assert.match(agent.instructions ?? "", /Your brief is delivered in the first board message addressed to you\./);
    const briefPosts = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.messages.filter((m) => m.requestId === `brief:${scout.id}`);
    assert.equal(briefPosts.length, 1);
    assert.match(briefPosts[0]!.text, new RegExp(sentinel));
    const msgs = (await conv.context(BACKGROUND_CONTEXT)).messages;
    const firstUserText = JSON.stringify(msgs.filter((m: any) => m.role === "user"));
    assert.equal(firstUserText.split(sentinel).length - 1, 1, "admitBrief delivers brief exactly once on turn 1");
  } finally {
    await on.session_shutdown({ reason: "quit" }, ctx);
    await rm(worktreesDir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

test("a plan holds its members' level picks only while it may start: they spread members of one level, a cancelled plan releases them, and a model switch reserves nothing", async () => {
  const { default: swarm } = await import("./index.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const { modelLoad, resetModelLoad } = await import("@minhtri2710/pi-durable-shared/levels");
  const { clearModelCooldowns } = await import("@minhtri2710/pi-durable-shared/cooldowns");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  resetModelLoad(); clearModelCooldowns();
  const alpha = fauxProvider({ provider: "alpha", models: [{ id: "a-1" }] }), beta = fauxProvider({ provider: "beta", models: [{ id: "b-1" }] });
  const all = [alpha.getModel("a-1")!, beta.getModel("b-1")!];
  const unregister = registerLevelsProvider(() => ({ hard: [{ model: "alpha/a-1" }, { model: "beta/b-1" }] }));
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {}, setModel: async () => true, setThinkingLevel: () => {} } as any);
  const registry = {
    getAll: () => all, getAvailable: async () => all, getProvider: (p: string) => (p === "alpha" ? alpha : beta).provider,
    find: (p: string, id: string) => all.find((m) => m.provider === p && m.id === id), hasConfiguredAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
    stream: (m: any, c: any, o: any) => (m.provider === "alpha" ? alpha : beta).provider.stream(m, c, o),
    streamSimple: (m: any, c: any, o: any) => (m.provider === "alpha" ? alpha : beta).provider.streamSimple(m, c, o),
  };
  const asked: string[] = [], answers: string[] = [];
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async (title: string) => { asked.push(title); return answers.shift(); }, editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: all[0], thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  const plan = () => tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "one", brief: "b", level: "hard" }, { name: "two", brief: "b", level: "hard" }] }, undefined, undefined, ctx);
  try {
    answers.push("Cancel");
    await plan();
    assert.match(asked.at(-1)!, /one · alpha\/a-1\/off[\s\S]*two · beta\/b-1\/off/, "held picks spread the members of one level");
    assert.equal(modelLoad().size, 0, "a cancelled plan leaves no pick behind");
    await tools.swarm.execute("id", { action: "model", level: "hard" }, undefined, undefined, ctx);
    assert.equal(modelLoad().size, 0, "switching the coordinator's model by level reserves no pick");
    const controller = new AbortController();
    for (const close of [(pane: any) => pane.handleInput("\x1b"), () => controller.abort()]) {
      let held = 0;
      const custom = (factory: any) => new Promise((resolve) => {
        const pane = factory({ terminal: { rows: 30 }, requestRender: () => {} }, {}, new KeybindingsManager(TUI_KEYBINDINGS), resolve);
        held = modelLoad().size;
        close(pane);
      });
      const result = await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "one", brief: "b", level: "hard" }, { name: "two", brief: "b", level: "hard" }] }, controller.signal, undefined, { ...ctx, mode: "tui", ui: { ...ui, custom } });
      assert.equal(held, 2, "the pane holds both picks while it is open");
      assert.equal(result.details.cancelled, true);
      assert.equal(modelLoad().size, 0, "closing or aborting the pane releases them");
    }
    assert.equal(alpha.state.callCount + beta.state.callCount, 0, "no worker ran");
    alpha.setResponses([fauxAssistantMessage("ok")]); beta.setResponses([fauxAssistantMessage("ok")]);
    answers.push("Start");
    await plan();
    assert.deepEqual([...modelLoad()].sort(), [["alpha/a-1", 1], ["beta/b-1", 1]], "a started plan's picks count until its workers' requests take over");
  } finally { unregister(); resetModelLoad(); clearModelCooldowns(); await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("plan select dialogs forward signal and mark approval as blockedKind permission", async () => {
  const { default: swarm } = await import("./index.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const optsSeen: unknown[] = [];
  const answers = ["View a brief", "api", "Edit a brief", "api", "Cancel"];
  const ui = {
    setStatus: () => {}, setWidget: () => {}, notify: () => {},
    select: async (_title: string, _items: string[], opts?: unknown) => { optsSeen.push(opts); return answers.shift(); },
    editor: async () => undefined,
  };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  const controller = new AbortController();
  try {
    await tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api", brief: "b", model: spec }] }, controller.signal, undefined, ctx);
    assert.deepEqual(optsSeen, [
      { signal: controller.signal, blockedKind: "permission" },
      { signal: controller.signal },
      { signal: controller.signal, blockedKind: "permission" },
      { signal: controller.signal },
      { signal: controller.signal, blockedKind: "permission" },
    ]);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("paneSource.compact reports coordinator compaction completion and failure via CompactOptions", async () => {
  const { default: swarm } = await import("./index.ts");
  const { paneSource } = await import("./swarm-view.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  let mode: "ok" | "fail" = "ok";
  const ctx = {
    ...context(`memory-${crypto.randomUUID()}`),
    hasUI: false,
    ui: { setStatus: () => {} },
    compact(options?: { onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) {
      if (mode === "ok") queueMicrotask(() => options?.onComplete?.({ summary: "ok" }));
      else queueMicrotask(() => options?.onError?.(new Error("nothing to compact")));
    },
  };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    const source = paneSource(runtime, ctx as any);
    assert.equal(await source.compact("coordinator"), "done");
    mode = "fail";
    await assert.rejects(source.compact("coordinator"), /nothing to compact/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("swarm-git honors AbortSignal and timeout bounds", async () => {
  const { runGitWith } = await import("./swarm-git.ts");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runGitWith(process.cwd(), ["status"], { signal: controller.signal }), (error: any) => error?.name === "AbortError" || error?.code === "ABORT_ERR");
});

test("a post held by a wait that never returns survives a cut-off delivery and an aborted run, and arrives once", async (t) => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { Swarm, Waiters, snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "park" }), { stopReason: "toolUse" }), ...Array.from({ length: 6 }, () => fauxAssistantMessage("ok"))]);
  await s.swarmCall({ action: "add", name: "early", brief: "b" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), { harness } = runtime;
  const until = async (done: () => Promise<unknown>) => { for (const end = Date.now() + 3000; Date.now() < end && !await done();) await new Promise((r) => setTimeout(r, 10)); };
  const waiters = async () => (await harness.snapshot(Waiters, BACKGROUND_CONTEXT))?.waiters ?? [];
  await until(async () => (await waiters()).length);
  const { conversationId } = (await snapshot(runtime)).workers[0]!, open = harness.conversation.bind(harness);
  const conversation = (await open(conversationId as never, BACKGROUND_CONTEXT))!;
  const copies = async (text: string) => JSON.stringify((await conversation.context(BACKGROUND_CONTEXT)).messages).split(text).length - 1;
  /** A post whose wait took it over, stored without waking the wait: what is on disk just before the wake. */
  const hold = (text: string, taskId?: number) => harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm), parked = await tx.doc(Waiters), seq = ++doc.sequence;
    doc.messages.push({ seq, id: text, workerId: "coordinator", text: `@early ${text}`, mentions: ["early"], timestamp: "" });
    if (taskId) parked.waiters.push({ taskId, cursor: seq - 1, name: "early", conversationId, held: [seq] });
    else parked.waiters[0]!.held = [seq];
  }, BACKGROUND_CONTEXT);
  const settled = async (text: string) => { await until(async () => await copies(text) && (await snapshot(runtime)).workers[0]!.status === "waiting"); return [await copies(text), (await snapshot(runtime)).workers[0]!.status]; };

  await hold("aborted-run");
  await conversation.abort(BACKGROUND_CONTEXT);
  assert.deepEqual(await settled("aborted-run"), [1, "waiting"]);

  // Its task ended before it parked; Pi stops once the wait is gone and before the post is handed over.
  await hold("cut-off", 999999);
  (harness as any).conversation = async () => { throw new Error("stopped here"); };
  await s.on.session_start({}, s.ctx);
  await until(async () => !(await waiters()).length);
  (harness as any).conversation = open;
  await s.on.session_start({}, s.ctx);
  assert.deepEqual(await settled("cut-off"), [1, "waiting"]);
});

test("worker-only monitor notices never wake the coordinator, even with wake all", async (t) => {
  const { boardPost, deliverTaskNotices, flushToCoordinator, nextBoardRows, refFor } = await import("./board.ts");
  const { Swarm, snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(s.shutdown);
  await s.swarmCall({ action: "wake", wake: "all" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), ref = refFor(s.ctx);
  const notice = async (text: string) => {
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(Swarm)).taskNotices = [{ id: crypto.randomUUID(), author: "monitor", text }];
    }, BACKGROUND_CONTEXT);
    await deliverTaskNotices(runtime, ref);
  };
  await notice("@scout first");
  await flushToCoordinator(ref);
  const waiting = nextBoardRows(ref, runtime, 1, true, false, 5000, undefined);
  await eventually(() => ref.waits?.size);
  await notice("@scout second");
  await boardPost(ref, runtime, "monitor", "@coordinator help");
  const { rows } = await waiting;
  await flushToCoordinator(ref);
  assert.deepEqual(rows.map((row) => row.text), ["@coordinator help"]);
  assert.deepEqual(s.sent, []);
  await notice("@coordinator report");
  await ref.flushing;
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0]!, /@coordinator report/);
  assert.doesNotMatch(s.sent[0]!, /@scout/);
  assert.equal((await snapshot(runtime)).messages.length, 4);
});

test("a wait returns a bounded first page and hands its five remaining mentions to the worker in one input", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { Swarm, Waiters, snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses([fauxAssistantMessage("idle"), fauxAssistantMessage("received")]);
  await s.swarmCall({ action: "add", name: "early", brief: "ask" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), { harness } = runtime;
  const current = async () => (await snapshot(runtime)).workers[0]!;
  for (const end = Date.now() + 3000; Date.now() < end && (await current()).status === "working";) await new Promise((r) => setTimeout(r, 10));
  const { conversationId } = await current();
  const board = runtime.registry.snapshot().extension("swarm")!;
  const api = { taskId: 100, conversationId, commit: harness.commit.bind(harness) };
  await (board.tools![0] as any).execute({ action: "read" }, api, BACKGROUND_CONTEXT);
  // Eleven mentions landed before the signalled wait got its turn to return.
  await harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm), held: number[] = [];
    for (let i = 0; i < 11; i++) {
      const seq = ++doc.sequence;
      held.push(seq);
      doc.messages.push({ seq, id: String(seq), workerId: "user", text: `@early order-${i} ${"x".repeat(7400)}`, mentions: ["early"], timestamp: "" });
    }
    (await tx.doc(Waiters)).waiters.push({ taskId: 100, cursor: 1, name: "early", conversationId, held });
  }, BACKGROUND_CONTEXT);
  const response = await (board.tools![0] as any).execute({ action: "park" }, { ...api, wake: { reason: "signal" }, checkpoint: { cursor: 1 } }, BACKGROUND_CONTEXT);
  const page = response.structuredOutput.result;
  assert.ok(Buffer.byteLength(page) <= 50 * 1024);
  assert.match(page, /the 5 later posts follow in a message\]$/, "a since number would have the worker read them twice");
  assert.equal((await current()).lastReadSeq, 7);
  const conversation = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  const last = await harness.submission((await current()).submissionId as never, BACKGROUND_CONTEXT);
  await last!.wait(BACKGROUND_CONTEXT);
  const { messages } = await conversation!.context(BACKGROUND_CONTEXT);
  const inputs = messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message).match(/order-\d+/g)).filter(Boolean);
  assert.deepEqual(inputs, [["order-6", "order-7", "order-8", "order-9", "order-10"]]);
  const all = page + JSON.stringify(messages);
  assert.deepEqual(all.match(/order-\d+/g), Array.from({ length: 11 }, (_, i) => `order-${i}`));
});

test("board and transcript tool outputs are truncated to 50KB/2000 lines with paging notices", async () => {
  const { default: swarm } = await import("./index.ts");
  const { Swarm } = await import("./swarm-state.ts");
  const { boardPage, capTranscriptOutput } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    // Seed enough large board posts to exceed 50KB and verify each caller can retrieve every post, without gaps.
    const big = "x".repeat(7_500);
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(Swarm);
      for (let i = 1; i <= 10; i++) {
        doc.sequence = i;
        doc.messages.push({ seq: i, id: `m${i}`, workerId: "Scout", text: `post-${i} ${big}`, mentions: [], timestamp: new Date().toISOString() });
      }
    }, BACKGROUND_CONTEXT);
    const first = await tools.swarm.execute("id", { action: "read", since: 0 }, undefined, undefined, ctx);
    const coordRead = first.content[0].text;
    assert.match(coordRead, /since: 6/);
    assert.ok(Buffer.byteLength(coordRead) <= 50 * 1024);
    assert.deepEqual(first.details.rows.map((row: any) => row.seq), [1, 2, 3, 4, 5, 6]);
    const second = await tools.swarm.execute("id", { action: "wait", timeoutMs: 100 }, undefined, undefined, ctx);
    assert.deepEqual(second.details.rows.map((row: any) => row.seq), [7, 8, 9, 10]);
    assert.match(second.content[0].text, /post-10 /);

    // Worker reads have the same page boundaries and cursor.
    runtime.models.setProvider(faux.provider);
    const board = runtime.registry.snapshot().extension("swarm")!;
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting", joined: 0 }); }, BACKGROUND_CONTEXT);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("swarm", { action: "read", since: 0 }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await (await worker.submit({ type: "input", content: "read board" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const msgs = (await worker.context(BACKGROUND_CONTEXT)).messages;
    const toolRes = msgs.find((m: any) => m.role === "toolResult" && m.toolName === "swarm");
    const workerText = typeof toolRes?.content === "string" ? toolRes.content : toolRes?.content?.map((c: any) => c.text ?? "").join("\n") ?? "";
    assert.match(workerText, /since: 6/);
    assert.ok(Buffer.byteLength(workerText) <= 50 * 1024);
    assert.equal(workerText, coordRead);
    const rest = await (board.tools![0] as any).execute({ action: "read" }, { conversationId: worker.id, taskId: -1, commit: runtime.harness.commit.bind(runtime.harness) }, BACKGROUND_CONTEXT);
    assert.equal(rest.structuredOutput.result, second.content[0].text);
    assert.match(rest.structuredOutput.result, /post-10 /);

    const hugeTranscript = Array.from({ length: 2100 }, (_, i) => `line ${i + 1}`).join("\n");
    const cappedTr = capTranscriptOutput(hugeTranscript, "Page with limit or beforeEntryId.");
    assert.match(cappedTr, /^line 1\n/);
    assert.match(cappedTr, /\[Transcript output truncated: showing 2000 of 2100 lines .* Page with limit or beforeEntryId\.\]$/);
    const hugeBoard = Array.from({ length: 2100 }, (_, i) => ({ seq: i + 1, id: String(i), workerId: "w", text: `row ${i + 1}`, mentions: [], timestamp: "" }));
    const cappedBoard = boardPage(hugeBoard);
    assert.equal(cappedBoard.output.split("\n").length, 2000);
    assert.match(cappedBoard.output, /since: 1999/);
    assert.match(boardPage(hugeBoard.slice(cappedBoard.rows.length)).output, /row 2100$/);
    const manyLines = boardPage([{ ...hugeBoard[0]!, text: "a\n".repeat(3000) + "end" }]);
    assert.ok(manyLines.output.split("\n").length <= 2000);
    assert.match(manyLines.output, /end/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("leading-only routing wakes only addressees and ignores mid-sentence @names", async () => {
  const { default: swarm } = await import("./index.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("done")));
  await tools.swarm.execute("id", { action: "add", name: "verifier", brief: "verify", model: spec }, undefined, undefined, ctx);
  await tools.swarm.execute("id", { action: "add", name: "copy-i18n", brief: "i18n", model: spec }, undefined, undefined, ctx);
  try {
    const routed = await tools.swarm.execute("id", { action: "post", text: "@verifier check branch (and if anything fails, post a fix request naming @copy-i18n)" }, undefined, undefined, ctx);
    assert.match(routed.content[0].text, /notified verifier\./);
    const unaddressed = await tools.swarm.execute("id", { action: "post", text: "note mentioning @verifier and @all in prose" }, undefined, undefined, ctx);
    assert.match(unaddressed.content[0].text, /notified no workers\./);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("multi-repo workspace: repo option supports worktree, plan, integrate, verifySha, and clear errors when not a git repo", async () => {
  const { mkdtemp, mkdir, realpath, rm, stat, writeFile } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts");
  const { Swarm } = await import("./swarm-state.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-multi-")));
  const subRepo = join(workspace, "sub-a");
  const notRepo = join(workspace, "plain-dir");
  const outsideRepo = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-outside-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
  await mkdir(subRepo, { recursive: true });
  await mkdir(notRepo, { recursive: true });
  git(subRepo, "init", "-b", "main");
  await writeFile(join(subRepo, "a.txt"), "base\n");
  git(subRepo, "add", ".");
  git(subRepo, "commit", "-m", "chore: init");
  git(subRepo, "checkout", "-b", "feat-sub");
  await writeFile(join(subRepo, "a.txt"), "sub-change\n");
  git(subRepo, "add", ".");
  git(subRepo, "commit", "-m", "feat: sub");
  const featSha = git(subRepo, "rev-parse", "HEAD");
  git(subRepo, "checkout", "main");
  git(outsideRepo, "init", "-b", "main");
  git(outsideRepo, "commit", "--allow-empty", "-m", "init");

  const ctx = { ...context(`memory-${crypto.randomUUID()}`), cwd: workspace, model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("done")));
  try {
    // 1. Clear errors when cwd is not a git repo and repo is omitted, non-git, or outside cwd.
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "w0", brief: "b", model: spec, worktree: true }, undefined, undefined, ctx), /not a git repository.*pass repo:/);
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "w0", brief: "b", model: spec, worktree: true, repo: "plain-dir" }, undefined, undefined, ctx), /is not inside a git repository/);
    await assert.rejects(tools.swarm.execute("id", { action: "add", name: "w0", brief: "b", model: spec, worktree: true, repo: outsideRepo }, undefined, undefined, ctx), /must be inside/);

    // 2. add with worktree:true + repo creates a worktree in sub-a, and stop cleanup works even when ctx.cwd is not a git repo.
    const added = await tools.swarm.execute("id", { action: "add", name: "subw", brief: "edit sub-a", model: spec, worktree: true, repo: "sub-a" }, undefined, undefined, ctx);
    assert.ok((added.details.cwd as string).startsWith(`${subRepo}/.pi/worktrees/swarm`));
    assert.match(added.details.branch, /^swarm\/subw-/);
    assert.ok((await stat(added.details.cwd)).isDirectory());
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    const deadline = Date.now() + 5000;
    while ((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers[0]!.status === "working" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const stopped = await tools.swarm.execute("id", { action: "stop", name: "subw", cleanup: true, force: true }, undefined, undefined, ctx);
    assert.match(stopped.content[0].text, /Removed .* and branch swarm\/subw-/);

    // 3. plan member with worktree:true + repo creates worktree from that repo.
    const uiCtx = { ...ctx, hasUI: true, ui: { setStatus: () => {}, select: async () => "Start", notify: () => {} } };
    const planned = await tools.swarm.execute("id", { action: "plan", goal: "Multi-repo", members: [{ name: "planw", brief: "work in sub-a", model: spec, worktree: true, repo: "sub-a" }] }, undefined, undefined, uiCtx);
    assert.match(planned.content[0].text, /Swarm plan started: planw/);
    assert.match(planned.content[0].text, /sub-a\/\.pi\/worktrees\/swarm/);
    await tools.swarm.execute("id", { action: "stop", name: "planw", cleanup: true, force: true }, undefined, undefined, uiCtx);

    const absent = await tools.swarm.execute("id", { action: "integrate", repo: "sub-a" }, undefined, undefined, ctx);
    const baseNotice = /does not exist yet; recorded HEAD .* as its base/;
    assert.match(absent.content[0].text, baseNotice);
    assert.match(absent.details.message.text, baseNotice);

    // 4. integrate with repo merges feat-sub in sub-a and verifySha with repo checks out featSha detached.
    const integrated = await tools.swarm.execute("id", { action: "integrate", repo: "sub-a", branches: ["feat-sub"] }, undefined, undefined, ctx);
    assert.equal(integrated.details.headSha, featSha);
    assert.equal(integrated.details.integration.repo, subRepo);
    const verified = await tools.swarm.execute("id", { action: "add", name: "judge", brief: "check commit", model: spec, verifySha: featSha, repo: "sub-a" }, undefined, undefined, ctx);
    assert.equal(verified.details.verifiedSha, featSha);
    assert.equal(git(verified.details.cwd, "rev-parse", "HEAD"), featSha);
    await tools.swarm.execute("id", { action: "stop", name: "judge", cleanup: true, force: true }, undefined, undefined, ctx);

    // 5. A worker given repo and no worktree records where it runs; its verify takes that repository, and stop keeps the repository.
    const plain = await tools.swarm.execute("id", { action: "add", name: "reader", brief: "read sub-a", model: spec, repo: "sub-a" }, undefined, undefined, ctx);
    const reader = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.find((item) => item.name === "reader")!;
    assert.equal(reader.cwd, subRepo);
    assert.equal(reader.repo, subRepo);
    assert.equal(plain.details.branch, undefined);
    const { verifyCommit } = await import("./board.ts");
    const record = (await verifyCommit(runtime, { verifier: "reader", home: workspace, cwd: reader.cwd, args: { sha: featSha, verdict: "pass", summary: "ok", checks: ["grep -q sub-change a.txt"] } })).verification!;
    assert.equal(record.repo, subRepo);
    const kept = await tools.swarm.execute("id", { action: "stop", name: "reader", cleanup: true, force: true }, undefined, undefined, ctx);
    assert.match(kept.content[0].text, /has no worktree/);
    assert.ok((await stat(join(subRepo, "a.txt"))).isFile(), "the repository itself is never removed");
  } finally {
    await on.session_shutdown({ reason: "quit" }, ctx);
    await rm(`${subRepo}/.pi/worktrees/swarm`, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(outsideRepo, { recursive: true, force: true });
  }
});

test("post cap rejects messages over 8000 characters with split guidance", async () => {
  const { default: swarm } = await import("./index.ts");
  const { appendMessage } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("done")));
  await tools.swarm.execute("id", { action: "add", name: "verifier", brief: "verify", model: spec }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    await assert.rejects(appendMessage(runtime, "coordinator", "x".repeat(8001)), /exceeds 8000 characters \(got 8001\).*split/i);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("explicit repo must lie inside cwd with its whole repository, an implicit subdirectory keeps working, and a base belongs to one repository and branch", async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { resolveRepoDir } = await import("./swarm-git.ts");
  const { integrateBranch } = await import("./workers.ts");
  const { stallInput } = await import("./board.ts");
  const { Swarm } = await import("./swarm-state.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-scope-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
  const initRepo = async (dir: string, file: string) => { await mkdir(dir, { recursive: true }); git(dir, "init", "-b", "main"); await writeFile(join(dir, file), file); git(dir, "add", "."); git(dir, "commit", "-m", "init"); };
  const parent = join(root, "parent"), work = join(parent, "work"), inner = join(work, "inner"), a = join(root, "ws", "a"), b = join(root, "ws", "b");
  await initRepo(parent, "p.txt");
  await mkdir(inner, { recursive: true });
  await initRepo(a, "a.txt");
  await initRepo(b, "b.txt");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    // A directory under cwd that belongs to a parent repository is not an explicit repo inside cwd.
    await assert.rejects(resolveRepoDir(work, "inner", "integrate"), /belongs to the git repository .*not inside/);
    await assert.rejects(integrateBranch(runtime, work, undefined, [], undefined, "inner"), /not inside/);
    // Implicit: cwd inside a repository resolves to its ancestor root, which keys the integration like an explicit repo.
    const implicit = await integrateBranch(runtime, work, undefined, []);
    assert.equal(implicit.integration.repo, parent);
    assert.equal((await resolveRepoDir(work, undefined, "verifyIntegration")).repoTop, parent);
    // Another repository on the same branch name starts its own base.
    const first = await integrateBranch(runtime, join(root, "ws"), undefined, [], undefined, "a");
    const baseA = first.integration.baseSha;
    git(a, "commit", "--allow-empty", "-m", "more");
    const again = await integrateBranch(runtime, join(root, "ws"), undefined, [], undefined, "a");
    assert.equal(again.integration.baseSha, baseA);
    const second = await integrateBranch(runtime, join(root, "ws"), undefined, [], undefined, "b");
    assert.equal(second.integration.baseSha, git(b, "rev-parse", "HEAD"));
    assert.notEqual(second.integration.baseSha, baseA);
    // Each repository keeps its own integration.
    assert.deepEqual((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.integrations!.map((item) => item.repo), [parent, a, b]);
    // The monitor reads git, not a cached head: a commit after the verification makes the pass stale.
    git(b, "branch", "swarm/integration");
    const head = second.headSha;
    await runtime.harness.commit(async (tx) => { const doc = await tx.doc(Swarm); doc.verifications = [...doc.verifications ?? [], { id: "v", gitDir: join(b, ".git"), repo: b, branch: "swarm/integration", sha: head, verifier: "v", verdict: "pass", summary: "ok", at: "t" }]; }, BACKGROUND_CONTEXT);
    const ref: any = { cwd: join(root, "ws") };
    const forB = async () => (await stallInput(ref, runtime)).input.verification.find((item) => item.repo === b)!;
    assert.equal((await forB()).headSha, head);
    assert.equal((await forB()).state, "verified");
    git(b, "checkout", "-q", "swarm/integration");
    git(b, "commit", "--allow-empty", "-m", "newer");
    const refreshed = await forB();
    assert.equal(refreshed.headSha, git(b, "rev-parse", "HEAD"));
    assert.notEqual(refreshed.headSha, head);
    assert.equal(refreshed.state, "stale");
  } finally {
    await closeDurableRuntime(ctx, "pi-swarm");
    await rm(root, { recursive: true, force: true });
  }
});

test("the tool schemas let a post over 8000 characters reach appendMessage, whose error says how to split", async () => {
  const { validateToolArguments, fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const { default: swarm } = await import("./index.ts");
  const { stateSchema } = await import("./swarm-state.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const long = "@verifier " + "x".repeat(8000);
  for (const [action, field] of [["post", "text"], ["verify", "summary"]] as const) {
    const call = { type: "toolCall" as const, id: "1", name: "swarm", arguments: { action, [field]: long, ...(action === "verify" ? { sha: "abcdef1", verdict: "pass" } : {}) } };
    assert.doesNotThrow(() => validateToolArguments(tools.swarm, call));
    assert.doesNotThrow(() => validateToolArguments({ name: "swarm", description: "d", parameters: stateSchema } as any, call));
  }
  const registry = { getAll: () => [model], getAvailable: async () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  void fauxAssistantMessage;
  try {
    await assert.rejects(tools.swarm.execute("id", { action: "post", text: long }, undefined, undefined, ctx), /exceeds 8000 characters \(got 8010\).*split/);
    await assert.rejects(tools.swarm.execute("id", { action: "verify", summary: long, sha: "abcdef1", verdict: "pass" }, undefined, undefined, ctx), /split/);
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("stall dormancy needs a head git confirms now: a missing or deleted integration ref still pings, and a blank explicit repo is refused", async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { resolveRepoDir } = await import("./swarm-git.ts");
  const { integrateBranch } = await import("./workers.ts");
  const { stallInput } = await import("./board.ts");
  const { Swarm } = await import("./swarm-state.ts");
  const { evaluateStall } = await import("./swarm-utils.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-head-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
  await mkdir(root, { recursive: true });
  git(root, "init", "-b", "main");
  await writeFile(join(root, "f.txt"), "f");
  git(root, "add", ".");
  git(root, "commit", "-m", "init");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const ping = [{ seq: 1, id: "1", workerId: "coordinator", text: "@a check", mentions: ["a"], timestamp: "t" }];
  const verdict = async () => {
    const { input } = await stallInput({ cwd: root } as any, runtime);
    return evaluateStall({ ...input, workers: [{ name: "a", status: "waiting", joined: 0 }], messages: ping, sequence: 1, coordinatorLastReadSeq: 1 });
  };
  const verify = (sha: string) => runtime.harness.commit(async (tx) => { const doc = await tx.doc(Swarm); doc.verifications = [...doc.verifications ?? [], { id: "v" + sha.slice(0, 4), gitDir: join(root, ".git"), repo: root, branch: "swarm/integration", sha, verifier: "v", verdict: "pass", summary: "ok", at: "t" }]; }, BACKGROUND_CONTEXT);
  try {
    // A branchless integrate records HEAD, but no integration ref exists: the verified pass is unconfirmed and the ping stays.
    const branchless = await integrateBranch(runtime, root, undefined, []);
    await verify(branchless.headSha);
    const open = await verdict();
    assert.equal(typeof open, "object");
    assert.match((open as { sig: string }).sig, /^mention:a:1/);
    assert.equal((await stallInput({ cwd: root } as any, runtime)).input.verification[0]!.state, "unknown");
    // With the ref present and matching the verified head, the work is done.
    git(root, "branch", "swarm/integration");
    assert.equal(await verdict(), "dormant");
    // Deleting the branch makes the head unreadable again: the ping returns and the stored integration stays.
    git(root, "branch", "-D", "swarm/integration");
    assert.match(((await verdict()) as { sig: string }).sig, /^mention:a:1/);
    assert.equal((await stallInput({ cwd: root } as any, runtime)).state.integrations?.length, 1);
    assert.equal((await stallInput({ cwd: root } as any, runtime)).input.verification[0]!.state, "unknown");
    // An explicitly blank repo is an error, not the implicit path.
    for (const blank of ["", " ", "\t"]) await assert.rejects(resolveRepoDir(root, blank, "integrate"), /must not be blank/);
    await assert.rejects(integrateBranch(runtime, root, undefined, [], undefined, " "), /must not be blank/);
    assert.equal((await resolveRepoDir(root, undefined, "integrate")).repoTop, root);
  } finally {
    await closeDurableRuntime(ctx, "pi-swarm");
    await rm(root, { recursive: true, force: true });
  }
});

test("two repositories verify independently, even at the same commit; a re-integration starts unverified; verify needs no integration", async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { integrateBranch } = await import("./workers.ts");
  const { stallInput, verifyCommit } = await import("./board.ts");
  const { Swarm } = await import("./swarm-state.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-two-")));
  // A fixed author, committer and date make the same tree the same commit in both repositories.
  const env = { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env }).trim();
  const a = join(root, "a"), b = join(root, "b");
  for (const dir of [a, b]) { await mkdir(dir); git(dir, "init", "-q", "-b", "main"); await writeFile(join(dir, "f.txt"), "same\n"); git(dir, "add", "."); git(dir, "commit", "-q", "-m", "init"); git(dir, "branch", "swarm/integration"); }
  const sha = git(a, "rev-parse", "HEAD");
  assert.equal(git(b, "rev-parse", "HEAD"), sha, "both repositories hold the same commit");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  // Passes only in a checkout of the named repository: its git common dir is that repository's.
  const inRepo = (name: string) => `test "$(basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")")" = ${name}`;
  const verify = (args: object, cwd?: string) => verifyCommit(runtime, { verifier: "judge", home: root, ...(cwd ? { cwd } : {}), args: { sha, verdict: "pass", summary: "ok", ...args } });
  const states = async () => Object.fromEntries((await stallInput({ cwd: root } as any, runtime)).input.verification.map((item) => [item.repo, item.state]));
  try {
    // Before any integrate, a verify of a repository is recorded under it alone, with no branch.
    const standalone = await verify({ repo: "a", checks: [inRepo("a")] });
    assert.equal(standalone.verification!.repo, a);
    assert.equal(standalone.verification!.branch, undefined);
    assert.equal(standalone.status, undefined);
    await integrateBranch(runtime, root, undefined, [], undefined, "a");
    await integrateBranch(runtime, root, undefined, [], undefined, "b");
    assert.deepEqual(await states(), { [a]: "unverified", [b]: "unverified" }, "a record with no branch does not count for the integration");
    // Two integrations and no checkout of its own: verify must be told which repository.
    await assert.rejects(verify({ checks: ["true"] }), /several repositories are integrated/);
    // A verifier working in a checkout of a verifies a without naming it.
    const passA = await verify({ sha: sha.slice(0, 7), checks: [inRepo("a")] }, a);
    assert.equal(passA.verification!.repo, a);
    assert.equal(passA.verification!.sha, sha, "a short SHA resolves to the full one");
    assert.equal(passA.verification!.branch, "swarm/integration");
    assert.deepEqual(await states(), { [a]: "verified", [b]: "unverified" });
    // The same check against b runs in b's checkout, where it fails: the pass is refused and b stays unverified.
    await assert.rejects(verify({ repo: "b", checks: [inRepo("a")] }), /exited 1/);
    assert.deepEqual(await states(), { [a]: "verified", [b]: "unverified" });
    // A fail in b leaves a verified.
    await verify({ repo: "b", verdict: "fail", summary: "broken" });
    assert.deepEqual(await states(), { [a]: "verified", [b]: "failed" });
    // A commit that is not on the integration branch is recorded with no branch and changes nothing there.
    git(b, "checkout", "-q", "-b", "side"); git(b, "commit", "-q", "--allow-empty", "-m", "side");
    const side = await verify({ repo: "b", sha: git(b, "rev-parse", "HEAD"), checks: ["true"] });
    assert.equal(side.verification!.branch, undefined);
    assert.deepEqual(await states(), { [a]: "verified", [b]: "failed" });
    // Integrating a onto another branch replaces its integration; the pass of swarm/integration at the same SHA does not carry over.
    git(a, "branch", "release");
    await integrateBranch(runtime, root, "release", [], undefined, "a");
    const integrations = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.integrations!;
    assert.deepEqual(integrations.map((item) => [item.repo, item.branch]), [[b, "swarm/integration"], [a, "release"]]);
    assert.deepEqual(await states(), { [a]: "unverified", [b]: "failed" });
    // A commit the repository does not hold is refused.
    await assert.rejects(verify({ repo: "a", sha: "abcdef0", checks: ["true"] }), /Commit abcdef0 not found/);
  } finally {
    await closeDurableRuntime(ctx, "pi-swarm");
    await rm(root, { recursive: true, force: true });
  }
});

test("finish refuses with every unmet condition and, once all hold, posts [done], records finished and rests the monitor", async () => {
  const { mkdtemp, realpath, rm, writeFile } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { integrateBranch } = await import("./workers.ts");
  const { finishSwarm, stallInput, verifyCommit } = await import("./board.ts");
  const { Swarm } = await import("./swarm-state.ts");
  const { evaluateStall } = await import("./swarm-utils.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-finish-")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); await writeFile(join(root, "f.txt"), "x\n"); git("add", "."); git("commit", "-q", "-m", "init"); git("branch", "swarm/integration");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const ref: any = { cwd: root, monitor: setInterval(() => {}, 1_000_000) };
  const edit = (fn: (doc: any) => void) => runtime.harness.commit(async (tx) => { fn(await tx.doc(Swarm)); }, BACKGROUND_CONTEXT);
  const worker = { id: "w1", name: "coder", model: "m", thinking: "off", brief: "b", conversationId: 999, submissionId: 0, status: "working", joined: 0 };
  try {
    // Nothing tracked yet, and a worker is still working.
    assert.deepEqual(await finishSwarm(ref, runtime), { finished: false, reasons: ["nothing to prove it: no required task and no integration"] });
    await edit((doc) => { doc.workers = [worker]; doc.overview = { goal: "g", groups: [{ id: "g1", title: "G" }] }; doc.tasks = [{ id: "t1", title: "T", group: "g1", owner: "coder", status: "review", required: true }]; });
    const { integration } = await integrateBranch(runtime, root, undefined, []);
    const refused = await finishSwarm(ref, runtime);
    assert.equal(refused.finished, false);
    assert.deepEqual((refused as { reasons: string[] }).reasons, ["still working: coder", "1 required task open: t1 (review, coder)", `${root.split("/").at(-1)} swarm/integration is unverified at @${git("rev-parse", "HEAD").slice(0, 7)}`]);
    assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.finished, undefined, "a refusal records nothing");
    // The worker finishes and the task is done, but the head has only a fail: still refused.
    await edit((doc) => { doc.workers[0].status = "waiting"; doc.tasks[0].status = "done"; });
    await verifyCommit(runtime, { verifier: "judge", home: root, args: { sha: git("rev-parse", "HEAD"), verdict: "fail", summary: "broken" } });
    assert.match((await finishSwarm(ref, runtime) as { reasons: string[] }).reasons.join(), /is failed/);
    // A pass whose checks the runtime ran; now it finishes.
    await verifyCommit(runtime, { verifier: "judge", home: root, args: { sha: git("rev-parse", "HEAD"), verdict: "pass", summary: "checked", checks: ["test -f f.txt"] } });
    const { Waiters } = await import("./swarm-state.ts");
    const waiting = { taskId: 100, cursor: 0, conversationId: worker.conversationId, name: worker.name };
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(Swarm), parked = await tx.doc(Waiters);
      const seq = ++doc.sequence;
      doc.messages.push({ seq, id: "outstanding", workerId: "coordinator", text: "@coder follow up", mentions: ["coder"], timestamp: "" });
      doc.workers[0]!.pending = [seq];
      parked.waiters = [waiting];
    }, BACKGROUND_CONTEXT);
    assert.deepEqual(await finishSwarm(ref, runtime), { finished: false, reasons: ["still working: coder"] });
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(Swarm), parked = await tx.doc(Waiters);
      delete doc.workers[0]!.pending;
      doc.workers[0]!.status = "working";
      parked.waiters = [{ ...waiting, held: [doc.sequence] }];
    }, BACKGROUND_CONTEXT);
    assert.deepEqual(await finishSwarm(ref, runtime), { finished: false, reasons: ["still working: coder"] });
    await runtime.harness.commit(async (tx) => { (await tx.doc(Waiters)).waiters = [waiting]; }, BACKGROUND_CONTEXT);
    const done = await finishSwarm(ref, runtime);
    assert.equal(done.finished, true);
    const state = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!;
    assert.equal(state.finished!.seq, (done as { seq: number }).seq);
    assert.match(state.messages.at(-1)!.text, /^\[done\] finish: .* swarm\/integration verified @[0-9a-f]{7}; 1 required tasks done\.$/);
    assert.equal(ref.monitor, undefined, "the monitor timer is stopped");
    assert.equal(evaluateStall((await stallInput(ref, runtime)).input), "dormant");
    void integration;
  } finally {
    clearInterval(ref.monitor);
    await closeDurableRuntime(ctx, "pi-swarm");
    await rm(root, { recursive: true, force: true });
  }
});


test("finish judges workers, waits, tasks and verdicts in the commit that posts [done], so a change landing meanwhile refuses it; a task-only swarm finishes", async () => {
  const { finishSwarm, appendMessage } = await import("./board.ts");
  const { Swarm, Waiters } = await import("./swarm-state.ts");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const ref: any = {};
  const edit = (fn: (doc: any) => void) => runtime.harness.commit(async (tx) => { fn(await tx.doc(Swarm)); }, BACKGROUND_CONTEXT);
  try {
    // A task-only swarm with no Waiters doc yet finishes, and does not hang.
    assert.equal(await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT), undefined);
    await edit((doc) => { doc.overview = { goal: "g", groups: [{ id: "g1", title: "G" }] }; doc.tasks = [{ id: "t1", title: "T", group: "g1", owner: "coder", status: "done", required: true }]; });
    // A task reopened after finish read the state, but before its commit, refuses it: the commit judges its own state.
    const harness = runtime.harness, commit = harness.commit.bind(harness);
    let raced = false;
    (harness as any).commit = async (fn: any, context: any) => {
      if (!raced) { raced = true; await commit(async (tx: any) => { (await tx.doc(Swarm)).tasks[0].status = "review"; }, context); }
      return commit(fn, context);
    };
    const refused = await finishSwarm(ref, runtime);
    (harness as any).commit = commit;
    assert.deepEqual(refused, { finished: false, reasons: ["1 required task open: t1 (review, coder)"] });
    const after = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!;
    assert.equal(after.finished, undefined, "nothing recorded");
    assert.equal(after.messages.some((message) => message.text.startsWith("[done]")), false, "nothing posted");
    // Done again: it finishes, the [done] post and the record in one commit.
    await edit((doc) => { doc.tasks[0].status = "done"; });
    const done = await finishSwarm(ref, runtime);
    assert.equal(done.finished, true);
    const state = (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!;
    assert.equal(state.finished!.seq, state.messages.at(-1)!.seq);
    assert.match(state.messages.at(-1)!.text, /^\[done\] finish: no integration; 1 required tasks done\.$/);
    // A post's own text still meets the cap and the blank check when built in the commit.
    await assert.rejects(appendMessage(runtime, "coordinator", () => " "), /non-empty/);
  } finally {
    await closeDurableRuntime(ctx, "pi-swarm");
  }
});

test("verify isolates its checks: a timeout fails even after the shell exits, background writers die, node_modules is a private copy, a change to the checkout fails, a locked checkout is removed", async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile, readFile, readdir, stat } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runCheck, runChecksAt } = await import("./swarm-git.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-iso-")));
  const repo = join(root, "app");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  await mkdir(join(repo, "node_modules", "dep"), { recursive: true });
  git("init", "-q", "-b", "main");
  await writeFile(join(repo, ".gitignore"), "node_modules\n"); await writeFile(join(repo, "a.txt"), "a\n"); await writeFile(join(repo, "node_modules", "dep", "index.js"), "original\n");
  git("add", "."); git("commit", "-q", "-m", "init");
  const sha = git("rev-parse", "HEAD");
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const checkouts = async () => (await readdir(`${repo}/.pi/worktrees/swarm`).catch(() => [] as string[])).filter((name) => name.startsWith("check-"));
  try {
    // The shell exits 0 before the timeout fires, but its background child holds on: the timeout still fails it.
    const marker = join(root, "late.txt");
    const timed = await runCheck(repo, `(sleep 1; echo late > ${marker}) & exit 0`, undefined, 300);
    assert.equal(timed.exitCode, 0, "the shell itself exited 0 before the timeout");
    await sleep(1500);
    await assert.rejects(stat(marker), /ENOENT/, "the background writer died with its group");
    const slow = await runCheck(repo, "sleep 5", undefined, 200);
    assert.equal(slow.exitCode, null);
    assert.match(slow.outputTail, /killed after 200 ms/);
    // An abort fails the run too.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    assert.equal((await runCheck(repo, "sleep 5", controller.signal)).exitCode, null);
    // A check that writes into node_modules changes its own copy, never the repository's.
    const wrote = await runChecksAt(repo, sha, ["echo changed > node_modules/dep/index.js && test ! -L node_modules"]);
    assert.equal(wrote[0]!.exitCode, 0);
    assert.equal(await readFile(join(repo, "node_modules", "dep", "index.js"), "utf8"), "original\n");
    // A check that edits a tracked file, or adds one, fails the verify, naming the files; later checks never run.
    await assert.rejects(runChecksAt(repo, sha, ["echo x >> a.txt", "touch never"]), /check modified the checkout: echo x >> a\.txt: a\.txt/);
    await assert.rejects(runChecksAt(repo, sha, ["touch new.txt"]), /check modified the checkout: touch new\.txt: new\.txt/);
    // A check that locks its checkout does not leak it.
    assert.equal((await runChecksAt(repo, sha, ["git worktree lock --reason test ."]))[0]!.exitCode, 0);
    assert.deepEqual(await checkouts(), [], "every checkout is removed, the locked one too");
    assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.includes("/check-")).length, 0);
  } finally {
    await rm(`${repo}/.pi/worktrees/swarm`, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("verify keeps HEAD at the commit, gives the checkout private copies of links leading out of it, and posts every check it ran", async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile, readFile, symlink, readdir } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runChecksAt } = await import("./swarm-git.ts");
  const { verifyCommit } = await import("./board.ts");
  const { Swarm, MAX_POST_LENGTH } = await import("./swarm-state.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-swarm-links-")));
  const repo = join(root, "app"), local = join(root, "local-dep");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  await mkdir(join(repo, "node_modules", "pkg"), { recursive: true }); await mkdir(join(repo, "node_modules", ".bin"), { recursive: true }); await mkdir(local, { recursive: true });
  git("init", "-q", "-b", "main");
  await writeFile(join(repo, ".gitignore"), "node_modules\n"); await writeFile(join(repo, "a.txt"), "a\n");
  await writeFile(join(repo, "node_modules", "pkg", "index.js"), "pkg\n"); await writeFile(join(local, "index.js"), "local\n");
  // A relative link inside the tree, an absolute one leading out of it, and a relative one escaping with ../../.
  await symlink("../pkg/index.js", join(repo, "node_modules", ".bin", "pkg"));
  await symlink(local, join(repo, "node_modules", "abs-dep"));
  await symlink("../../local-dep", join(repo, "node_modules", "rel-dep"));
  git("add", "."); git("commit", "-q", "-m", "one");
  const first = git("rev-parse", "HEAD");
  await writeFile(join(repo, "a.txt"), "b\n"); git("commit", "-q", "-am", "two");
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    // Writes through both escaping links reach only the copies; the link inside the tree stays a link.
    const wrote = await runChecksAt(repo, first, ["test -L node_modules/.bin/pkg && test ! -L node_modules/abs-dep && test ! -L node_modules/rel-dep && echo x > node_modules/abs-dep/index.js && echo y > node_modules/rel-dep/index.js"]);
    assert.equal(wrote[0]!.exitCode, 0, wrote[0]!.outputTail);
    assert.equal(await readFile(join(local, "index.js"), "utf8"), "local\n");
    // A check that moves HEAD, even to another commit with a clean status, fails the verify.
    await assert.rejects(runChecksAt(repo, first, ["git checkout -q --detach main", "true"]), /check moved HEAD: git checkout -q --detach main/);
    // A link that cannot be read fails closed, and so does one leading back into what is being copied.
    await symlink(join(root, "missing"), join(repo, "node_modules", "gone"));
    await assert.rejects(runChecksAt(repo, first, ["true"]), /node_modules link .*gone cannot be read/);
    await rm(join(repo, "node_modules", "gone"));
    // A relative link the copy keeps inside the checkout is no cycle; an absolute one back to the dependency itself is.
    await symlink("..", join(local, "up"));
    assert.equal((await runChecksAt(repo, first, ["test -L node_modules/abs-dep/up"]))[0]!.exitCode, 0);
    await rm(join(local, "up"));
    await symlink(local, join(local, "self"));
    await assert.rejects(runChecksAt(repo, first, ["true"]), /leads back into .*, a cycle/);
    await rm(join(local, "self"));
    // An absolute link inside the dependency to one of its own files is no cycle: it is copied too, privately.
    await symlink(join(local, "index.js"), join(local, "absolute-file"));
    assert.equal((await runChecksAt(repo, first, ["test ! -L node_modules/abs-dep/absolute-file && echo z > node_modules/abs-dep/absolute-file"]))[0]!.exitCode, 0);
    assert.equal(await readFile(join(local, "index.js"), "utf8"), "local\n");
    await rm(join(local, "absolute-file"));
    // A dependency linking back to the repository's node_modules is a cycle as well.
    await symlink(join(repo, "node_modules"), join(local, "back"));
    await assert.rejects(runChecksAt(repo, first, ["true"]), /leads back into .*node_modules, a cycle/);
    await rm(join(local, "back"));
    assert.deepEqual((await readdir(`${repo}/.pi/worktrees/swarm`)).filter((name) => name.startsWith("check-")), [], "no checkout is left behind");
    // The verify post lists every check after the summary; the record keeps the summary alone.
    const verified = await verifyCommit(runtime, { verifier: "coordinator", home: repo, args: { sha: first, verdict: "pass", summary: "both pass", checks: ["true", "test -f a.txt"] } });
    assert.match(verified.message.text, /^both pass\nChecks the runtime ran:\n- `true`: exit 0, \d+ ms\n- `test -f a.txt`: exit 0, \d+ ms$/);
    assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.verifications!.at(-1)!.summary, "both pass");
    // A summary that would leave no room for the checks is refused before anything runs.
    await assert.rejects(verifyCommit(runtime, { verifier: "coordinator", home: repo, args: { sha: first, verdict: "fail", summary: "x".repeat(7990), checks: ["true"] } }), /summary and its checks exceed/);
    // A text-only fail has no list, so a summary of the full post length is kept whole.
    const textOnly = await verifyCommit(runtime, { verifier: "coordinator", home: repo, args: { sha: first, verdict: "fail", summary: "y".repeat(MAX_POST_LENGTH) } });
    assert.equal(textOnly.message.text.length, MAX_POST_LENGTH);
  } finally {
    await closeDurableRuntime(ctx, "pi-swarm");
    await rm(`${repo}/.pi/worktrees/swarm`, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

async function integrationRepo(run: (repo: string, git: (...args: string[]) => string, runtime: Awaited<ReturnType<typeof getDurableRuntime>>) => Promise<void>) {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, realpath, rm } = await import("node:fs/promises");
  const repo = await realpath(await mkdtemp(agentJoin(agentTmp(), "pi-swarm-integration-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const ctx = context("memory-" + crypto.randomUUID());
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "test"); git("config", "user.email", "test@example.test"); git("config", "core.hooksPath", "/dev/null");
    git("commit", "-q", "--allow-empty", "-m", "base");
    await run(repo, git, runtime);
  } finally {
    await closeDurableRuntime(ctx, "pi-swarm");
    await rm(repo, { recursive: true, force: true });
  }
}

test("parallel checks of the same SHA in the same millisecond get separate worktrees", (t) => integrationRepo(async (repo, git) => {
  const { runChecksAt } = await import("./swarm-git.ts");
  const sha = git("rev-parse", "HEAD");
  t.mock.method(Date, "now", () => 123456);
  const runs = await Promise.allSettled([runChecksAt(repo, sha, ["pwd"]), runChecksAt(repo, sha, ["pwd"])]);
  const paths = runs.map((run) => {
    if (run.status === "rejected") throw run.reason;
    assert.equal(run.value[0]!.exitCode, 0);
    return run.value[0]!.outputTail.trim();
  });
  assert.notEqual(paths[0], paths[1]);
  assert.equal(git("worktree", "list").split("\n").length, 1);
}));

test("plan rejects an unknown verifySha before asking for approval", () => integrationRepo(async (repo) => {
  const s = await swarmOn(undefined, repo);
  let asked = false;
  Object.assign(s.ctx, { hasUI: true, ui: { setStatus() {}, setWidget() {}, select: async () => { asked = true; return "Start"; } } });
  try {
    const member = { name: "judge", brief: "check", model: s.spec, verifySha: "deadbeef".repeat(5) };
    await assert.rejects(s.swarmCall({ action: "plan", goal: "verify", members: [member] }), /Commit not found for judge/);
    assert.equal(asked, false);
  } finally { await s.shutdown(); }
}));

test("integrate refuses a live worker's checkout even after it switches branches", () => integrationRepo(async (repo, git) => {
  const { writeFileSync, existsSync } = await import("node:fs");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  git("switch", "-qc", "feature");
  writeFileSync(agentJoin(repo, "feature.txt"), "feature");
  git("add", "feature.txt"); git("commit", "-qm", "feature"); git("switch", "-q", "main");
  const s = await swarmOn(undefined, repo);
  try {
    s.faux.setResponses([fauxAssistantMessage("ready")]);
    const { cwd, branch } = (await s.swarmCall({ action: "add", name: "scout", brief: "inspect", worktree: true })).details;
    const head = git("-C", cwd, "rev-parse", "HEAD");
    for (const target of [branch, "other"]) {
      if (target !== branch) git("-C", cwd, "switch", "-qc", target);
      await assert.rejects(s.swarmCall({ action: "integrate", branch: target, branches: ["feature"] }), /worker scout/);
      assert.equal(git("-C", cwd, "rev-parse", "HEAD"), head);
      assert.equal(git("-C", cwd, "branch", "--show-current"), target);
      assert.equal(git("-C", cwd, "status", "--porcelain"), "");
      assert.equal(existsSync(agentJoin(cwd, "feature.txt")), false);
    }
  } finally { await s.shutdown(); }
}));

test("integrate merges a source branch rather than its same-named tag", () => integrationRepo(async (repo, git, runtime) => {
  const { integrateBranch } = await import("./workers.ts");
  git("tag", "feature");
  git("switch", "-qc", "feature");
  git("commit", "-q", "--allow-empty", "-m", "feature");
  const head = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  const result = await integrateBranch(runtime, repo, undefined, ["feature"]);
  assert.equal(result.headSha, head);
  assert.equal(git("rev-parse", "refs/heads/swarm/integration"), head);
}));

test("integrate commits all sources even when branch config requests squash", () => integrationRepo(async (repo, git, runtime) => {
  const { integrateBranch } = await import("./workers.ts");
  const { writeFile } = await import("node:fs/promises");
  git("config", "branch.swarm/integration.mergeOptions", "--squash");
  git("switch", "-qc", "feature");
  await writeFile(agentJoin(repo, "feature.txt"), "feature\n");
  git("add", "feature.txt"); git("commit", "-qm", "feature");
  const feature = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  const result = await integrateBranch(runtime, repo, undefined, ["feature"]);
  git("merge-base", "--is-ancestor", feature, result.headSha);
  assert.equal(git("-C", result.worktree!, "status", "--porcelain"), "");
}));

test("integrate refuses the session checkout even when repo selects a nested worktree", () => integrationRepo(async (repo, git, runtime) => {
  const { integrateBranch } = await import("./workers.ts");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(agentJoin(repo, ".git", "info", "exclude"), "/nested/\n");
  const session = agentJoin(repo, "session");
  git("worktree", "add", "-qb", "session", session);
  git("worktree", "add", "-qb", "nested", agentJoin(session, "nested"));
  git("switch", "-qc", "feature"); git("commit", "-q", "--allow-empty", "-m", "feature"); git("switch", "-q", "main");
  const before = git("-C", session, "rev-parse", "HEAD");
  await assert.rejects(integrateBranch(runtime, session, "session", ["feature"], undefined, "nested"), /primary or session working copy/);
  assert.equal(git("-C", session, "rev-parse", "HEAD"), before);
}));

test("integrate preserves hidden edits on a refused merge and a multi-source conflict", () => integrationRepo(async (repo, git, runtime) => {
  const { integrateBranch } = await import("./workers.ts");
  const { readFile, writeFile } = await import("node:fs/promises");
  const commit = async (file: string, text: string) => { await writeFile(agentJoin(repo, file), text); git("add", file); git("commit", "-qm", text); };
  await commit("hidden.txt", "base"); await commit("conflict.txt", "base");
  git("switch", "-qc", "seed"); await commit("conflict.txt", "seed");
  git("switch", "-qc", "refused"); await commit("hidden.txt", "refused");
  git("switch", "-q", "main"); git("switch", "-qc", "conflict"); await commit("conflict.txt", "conflict");
  git("switch", "-q", "main"); git("switch", "-qc", "earlier"); await commit("earlier.txt", "earlier");
  git("switch", "-q", "main");
  const { worktree, headSha } = await integrateBranch(runtime, repo, undefined, ["seed"]);
  const hidden = agentJoin(worktree!, "hidden.txt");
  git("-C", worktree!, "update-index", "--assume-unchanged", "hidden.txt");
  await writeFile(hidden, "local edit");
  await assert.rejects(integrateBranch(runtime, repo, undefined, ["refused"]), /Merge conflict integrating refused/);
  assert.equal(await readFile(hidden, "utf8"), "local edit");
  await assert.rejects(integrateBranch(runtime, repo, undefined, ["earlier", "conflict"]), /Merge conflict integrating conflict/);
  assert.equal(git("-C", worktree!, "rev-parse", "HEAD"), headSha);
  assert.equal(git("-C", worktree!, "status", "--porcelain"), "");
  assert.equal(await readFile(hidden, "utf8"), "local edit");
}));

test("only commits compete for a verification prefix", () => integrationRepo(async (repo, git) => {
  const { resolveCommit } = await import("./swarm-git.ts");
  const { execFileSync } = await import("node:child_process");
  const hash = (type: string, input: string) => execFileSync("git", ["hash-object", "-w", "-t", type, "--stdin"], { cwd: repo, input, encoding: "utf8" }).trim();
  const commit = (n: number) => hash("commit", `tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor T <t@t> 1000000000 +0000\ncommitter T <t@t> 1000000000 +0000\n\n${n}\n`);
  const head = commit(10602);
  hash("blob", "10236");
  assert.equal(git("rev-parse", "--disambiguate=c83f350").split("\n").length, 2);
  assert.equal(await resolveCommit(repo, "c83f350"), head);
  commit(13102); commit(18270);
  await assert.rejects(resolveCommit(repo, "9303597"), /ambiguous/);
}));

test("verify resolves a hex prefix as an object even when a tag uses the same name", () => integrationRepo(async (repo, git) => {
  const { createDetachedWorktree, resolveCommit } = await import("./swarm-git.ts");
  const base = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "verify this");
  const head = git("rev-parse", "HEAD"), prefix = head.slice(0, 12);
  git("tag", prefix, base);
  const tree = await createDetachedWorktree(repo, "prefix-test", prefix);
  assert.deepEqual([await resolveCommit(repo, prefix), tree.sha, git("-C", tree.path, "rev-parse", "HEAD")], [head, head, head]);
}));

test("verify refuses a symlinked dependency root before running checks", () => integrationRepo(async (repo, git) => {
  const { runChecksAt } = await import("./swarm-git.ts");
  const { mkdir, readFile, symlink, writeFile } = await import("node:fs/promises");
  const deps = agentJoin(repo, "deps"), file = agentJoin(deps, "keep");
  await mkdir(deps); await writeFile(file, "original");
  await symlink(deps, agentJoin(repo, "node_modules"));
  git("add", "node_modules"); git("commit", "-qm", "track dependency root");
  const sha = git("rev-parse", "HEAD");
  await assert.rejects(runChecksAt(repo, sha, ["echo changed > node_modules/keep"]), /node_modules.*symbolic link/);
  assert.equal(await readFile(file, "utf8"), "original");
}));

test("worker reads and waits leave filtered-out posts unread without repeating shown posts", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { appendMessage } = await import("./board.ts");
  const { snapshot, Swarm, Waiters } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses([fauxAssistantMessage("idle")]);
  await s.swarmCall({ action: "add", name: "early", brief: "start" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), { harness } = runtime;
  const { conversationId } = (await snapshot(runtime)).workers[0]!;
  const tool = runtime.registry.snapshot().extension("swarm")!.tools![0] as any;
  const api = { taskId: 100, conversationId, commit: harness.commit.bind(harness) };
  const call = async (action: string, args = {}, wake = {}) => (await tool.execute({ action, ...args }, { ...api, ...wake }, BACKGROUND_CONTEXT)).structuredOutput.result as string;
  await call("read");
  for (const mode of ["read", "wait", "wake"] as const) {
    const hidden = await appendMessage(runtime, "coordinator", "unaddressed-" + mode);
    const shown = await harness.commit(async (tx) => {
      const doc = await tx.doc(Swarm);
      const seq = ++doc.sequence;
      doc.messages.push({ seq, id: mode, workerId: "coordinator", text: "@early addressed-" + mode, mentions: ["early"], timestamp: "" });
      return seq;
    }, BACKGROUND_CONTEXT);
    if (mode === "wake") await harness.commit(async (tx) => {
      (await tx.doc(Waiters)).waiters = [{ taskId: 100, conversationId, name: "early", cursor: hidden.message.seq - 1, mentionsOnly: true, held: [shown] }];
    }, BACKGROUND_CONTEXT);
    const filtered = await call(mode === "wake" ? "park" : mode, { mentionsOnly: true, ...(mode === "wait" ? { since: hidden.message.seq - 1 } : {}) }, mode === "wake" ? { wake: { reason: "signal" }, checkpoint: { cursor: hidden.message.seq - 1 } } : {});
    assert.match(filtered, new RegExp("@early addressed-" + mode));
    assert.doesNotMatch(filtered, /unaddressed-/);
    const all = await call("read");
    assert.match(all, new RegExp("unaddressed-" + mode));
    assert.doesNotMatch(all, /@early addressed-/);
    assert.equal(await call("read"), "No new board messages.");
  }
});

test("a failed checkout hook leaves neither an integration branch nor a worktree", () => integrationRepo(async (repo, git, runtime) => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { integrateBranch } = await import("./workers.ts");
  const { createDetachedWorktree } = await import("./swarm-git.ts");
  const hooks = agentJoin(repo, ".git", "test-hooks");
  await mkdir(hooks);
  await writeFile(agentJoin(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git("-c", "core.hooksPath=/dev/null", "branch", "feature");
  git("config", "core.hooksPath", hooks);
  const before = git("worktree", "list", "--porcelain"), head = git("rev-parse", "HEAD");
  await assert.rejects(createDetachedWorktree(repo, "hook-failure", head));
  const afterDetached = git("worktree", "list", "--porcelain");
  await assert.rejects(integrateBranch(runtime, repo, undefined, ["feature"]));
  assert.deepEqual([afterDetached, git("worktree", "list", "--porcelain"), git("branch", "--list", "swarm/integration")], [before, before, ""]);
}));

test("integration refuses to overwrite an ignored local file", () => integrationRepo(async (repo, git, runtime) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const { integrateBranch } = await import("./workers.ts");
  await writeFile(agentJoin(repo, ".git", "info", "exclude"), "cache.txt\n");
  git("branch", "seed");
  git("switch", "-qc", "feature");
  await writeFile(agentJoin(repo, "cache.txt"), "tracked upstream\n");
  git("add", "-f", "cache.txt"); git("commit", "-qm", "track cache");
  git("switch", "-q", "main");
  const { worktree, headSha } = await integrateBranch(runtime, repo, undefined, ["seed"]);
  const local = agentJoin(worktree!, "cache.txt");
  await writeFile(local, "local data\n");
  await assert.rejects(integrateBranch(runtime, repo, undefined, ["feature"]), /cache\.txt/);
  assert.equal(await readFile(local, "utf8"), "local data\n");
  assert.equal(git("rev-parse", "swarm/integration"), headSha);
}));

test("recovery does not start the recorded members of an incomplete batch", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { refFor } = await import("./board.ts");
  const { snapshot, Swarm } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  let turns = 0;
  s.faux.setResponses([() => { turns++; return fauxAssistantMessage("started"); }]);
  await assert.rejects(s.swarmCall({ action: "stop", name: "missing" }), /worker/i);
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), ref = refFor(s.ctx);
  const model = s.faux.getModel();
  await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id } }, init: async (tx, conversationId) => {
    (await tx.doc(Swarm)).workers.push({ id: "partial", batch: "uncommitted", name: "first", brief: "do not start", thinking: "off", model: s.spec, conversationId, submissionId: 0, status: "working" });
  } }, BACKGROUND_CONTEXT);
  await s.on.session_start({}, s.ctx);
  await eventually(() => ref.monitor);
  // Recovery has either marked it stopped or admitted it. Neither the brief nor a live worker may escape.
  await eventually(async () => (await snapshot(runtime)).workers[0]!.status !== "working");
  const state = await snapshot(runtime);
  assert.deepEqual([state.workers[0]?.status, state.messages.length, turns], ["stopped", 0, 0]);
});

test("a committed task assignment still reaches its owner after an interrupted delivery", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses([fauxAssistantMessage("idle"), fauxAssistantMessage("received")]);
  await s.swarmCall({ action: "add", name: "owner", brief: "idle" });
  await s.swarmCall({ action: "overview", goal: "Goal", groups: [{ id: "g", title: "Group" }] });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), { harness } = runtime;
  await eventually(async () => (await snapshot(runtime)).workers[0]!.status === "waiting");
  const commit = harness.commit.bind(harness);
  harness.commit = async (fn, ctx) => {
    if ((await snapshot(runtime)).tasks?.length) throw new Error("interrupted after the task commit");
    return commit(fn, ctx);
  };
  try {
    await assert.rejects(s.swarmCall({ action: "task", items: [{ id: "T1", title: "Assignment to recover", owner: "owner", group: "g" }] }), /interrupted/);
  } finally { harness.commit = commit; }
  await s.on.session_start({}, s.ctx);
  const report = () => snapshot(runtime).then((state) => state.messages.filter((message) => message.text.includes("Assignment to recover")));
  await eventually(async () => (await report()).length);
  assert.equal((await report()).length, 1);
  const worker = (await snapshot(runtime)).workers[0]!;
  const conversation = (await harness.conversation(worker.conversationId as never, BACKGROUND_CONTEXT))!;
  const received = async () => JSON.stringify((await conversation.context(BACKGROUND_CONTEXT)).messages).match(/Assignment to recover/g)?.length;
  await eventually(() => received());
  assert.equal(await received(), 1);
});

test("parallel board waits by one worker return a post only once", async (t) => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { snapshot, Waiters } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  s.faux.setResponses([fauxAssistantMessage([
    fauxToolCall("swarm", { action: "wait", timeoutMs: 60_000 }), fauxToolCall("swarm", { action: "wait", timeoutMs: 60_000 }),
  ], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await s.swarmCall({ action: "add", name: "scout", brief: "wait" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), { harness } = runtime;
  const parked = async () => (await harness.snapshot(Waiters, BACKGROUND_CONTEXT))?.waiters.filter((item) => !item.returned).length ?? 0;
  await eventually(() => parked());
  assert.ok(await parked());
  await s.swarmCall({ action: "post", text: "@scout single-delivery-marker" });
  const { conversationId, submissionId } = (await snapshot(runtime)).workers[0]!;
  await (await harness.submission(submissionId as never, BACKGROUND_CONTEXT))!.wait(BACKGROUND_CONTEXT);
  const conversation = (await harness.conversation(conversationId as never, BACKGROUND_CONTEXT))!;
  const messages = (await conversation.context(BACKGROUND_CONTEXT)).messages;
  assert.equal(JSON.stringify(messages).match(/single-delivery-marker/g)?.length, 1);
});

test("a wait with an older cursor does not also return a queued steer", async (t) => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  s.faux.setResponses([async () => {
    entered();
    await gate;
    return fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", since: 1, mentionsOnly: true }), { stopReason: "toolUse" });
  }, fauxAssistantMessage("received")]);
  try {
    await s.swarmCall({ action: "add", name: "scout", brief: "review" });
    await started;
    await s.swarmCall({ action: "post", text: "@scout queued-once" });
    release();
    const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), { harness } = runtime;
    const { conversationId, submissionId } = (await snapshot(runtime)).workers[0]!;
    await (await harness.submission(submissionId as never, BACKGROUND_CONTEXT))!.wait(BACKGROUND_CONTEXT);
    const conversation = (await harness.conversation(conversationId as never, BACKGROUND_CONTEXT))!;
    const messages = (await conversation.context(BACKGROUND_CONTEXT)).messages;
    assert.equal(JSON.stringify(messages).match(/queued-once/g)?.length, 1);
  } finally { release(); }
});

test("a check may write ignored output for the next check, but not a new file git would see", () => integrationRepo(async (repo, git) => {
  const { writeFile } = await import("node:fs/promises");
  const { runChecksAt } = await import("./swarm-git.ts");
  await writeFile(agentJoin(repo, ".git", "info", "exclude"), "build/\n");
  const head = git("rev-parse", "HEAD");
  const runs = await runChecksAt(repo, head, ["mkdir build && echo built > build/result", "grep -qx built build/result"]);
  assert.deepEqual(runs.map((run) => run.exitCode), [0, 0]);
  await assert.rejects(runChecksAt(repo, head, ["touch new.txt"]), /check modified the checkout: touch new\.txt: new\.txt/);
}));

test("a verify of a task is stored on it, and failures on two commits since the last pass are reported to the coordinator once", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { verifyCommit } = await import("./board.ts");
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-taskverify-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  const commit = (name: string) => { writeFileSync(agentJoin(root, name), name); git("add", "."); git("commit", "-qm", name); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  const one = commit("one"), two = commit("two"), three = commit("three"), four = commit("four");
  // A session on disk, so reopening it reads the stored swarm.
  const session = `disk-${crypto.randomUUID()}`, dir = agentJoin(root, ".git", "session");
  const open = async () => { const opened = await swarmOn(session, root); opened.ctx.sessionManager.getSessionDir = () => dir; return opened; };
  let s = await open();
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  s.faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", name: "maker", brief: "build" });
  await s.swarmCall({ action: "overview", goal: "g", groups: [{ id: "g", title: "G" }] });
  await s.swarmCall({ action: "task", items: [{ id: "a", group: "g", title: "A", owner: "maker" }] });
  const verify = (sha: string, args: object) => s.swarmCall({ action: "verify", taskId: "a", sha, summary: "looked", ...args });
  const status = () => s.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, s.ctx);
  const task = async () => (await status()).details.tasks[0];
  const notices = async () => (await s.swarmCall({ action: "read", since: 0 })).content[0].text.split("failed verification on two commits").length - 1;
  const bad = { verdict: "pass", checks: ["echo boom-$(git rev-parse --short=7 HEAD); exit 3"] };

  await assert.rejects(s.swarmCall({ action: "verify", taskId: "nope", sha: one, verdict: "fail", summary: "x" }), { message: "No task nope" });
  await assert.rejects(verify(one, { verdict: "pass" }), /pass needs checks/);
  const cancel = new AbortController();
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  setTimeout(() => cancel.abort(), 200);
  await assert.rejects(verifyCommit(runtime, { verifier: "judge", home: root, signal: cancel.signal, args: { taskId: "a", sha: one, verdict: "pass", summary: "x", checks: ["sleep 30"] } }));
  assert.equal((await task()).verdict, undefined, "an unknown task, an invalid argument and a cancelled run store nothing");

  await assert.rejects(verify(one, bad), /recorded as a failure of task a\n/);
  const refused = await task();
  assert.deepEqual([refused.verdict.verdict, refused.verdict.sha, refused.verdict.verifier, refused.verdict.exitCode, refused.verdict.summary], ["fail", one, "coordinator", 3, undefined]);
  assert.match(refused.verdict.outputTail, /boom-/);
  assert.equal((await status()).details.verifications, undefined, "a refused pass leaves no verification record");
  await assert.rejects(verify(one, bad), /exited 3/);
  assert.equal(await notices(), 0, "the same commit failing twice is one failure");
  // A pass forgets the failure, so the next one is the first again. A task update keeps the record.
  await verify(two, { verdict: "pass", checks: ["true"] });
  await s.swarmCall({ action: "task", items: [{ id: "a", status: "in_progress" }] });
  assert.equal((await task()).verdict.verdict, "pass");
  await verify(two, { verdict: "fail", summary: "first-reason" });
  assert.equal(await notices(), 0);

  // The count survives a restart.
  await s.shutdown();
  s = await open();
  s.faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("ok")));
  await assert.rejects(verify(three, bad), /exited 3/);
  assert.equal(await notices(), 1);
  const board = (await s.swarmCall({ action: "read", since: 0 })).content[0].text;
  assert.match(board, /first-reason/);
  assert.match(board, /boom-/);
  assert.equal(s.sent.filter((text) => /failed verification on two commits/.test(text)).length, 1, "the coordinator is woken");
  await verify(four, { verdict: "fail", summary: "again" });
  await s.shutdown();
  s = await open();
  assert.equal(await notices(), 1, "neither a third failure nor a restart repeats it");
  assert.match((await status()).content[0].text, new RegExp(`verify fail ${four.slice(0, 12)} by coordinator`));

  // A blind verifier records on the task it was given, and learns nothing about a task from a wrong id.
  s.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("swarm", { action: "verify", taskId: "nope", sha: four, verdict: "fail", summary: "x" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("swarm", { action: "verify", taskId: "a", sha: four, verdict: "fail", summary: "blind-finding" }), { stopReason: "toolUse" }),
    ...Array.from({ length: 4 }, () => fauxAssistantMessage("ok"))
  ]);
  await s.swarmCall({ action: "add", name: "judge", brief: "verify task a", blind: true });
  const deadline = Date.now() + 10_000;
  while ((await task()).verdict.verifier !== "judge" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([(await task()).verdict.verifier, (await task()).verdict.summary], ["judge", "blind-finding"]);
  const results = (await s.tools.swarm_read.execute("id", { action: "transcript", name: "judge" }, undefined, undefined, s.ctx)).content[0].text;
  assert.match(results, /No task nope/);
  assert.doesNotMatch(results, /maker/);
});

test("both callers meet the rules of done, and only a pass on the integration head closes a split task", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-done-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "base"); git("branch", "swarm/integration");
  const s = await swarmOn(undefined, root);
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  const idle = () => s.faux.setResponses(Array.from({ length: 30 }, () => fauxAssistantMessage("ok")));
  idle();
  await s.swarmCall({ action: "add", name: "maker", brief: "build" });
  await s.swarmCall({ action: "integrate" });
  const head = git("rev-parse", "swarm/integration");
  git("commit", "-q", "--allow-empty", "-m", "beside");
  const side = git("rev-parse", "HEAD");
  await s.swarmCall({ action: "overview", goal: "g", groups: [{ id: "g", title: "G" }] });
  const set = (...items: object[]) => s.swarmCall({ action: "task", items });
  const fresh = (id: string, over: object = {}) => ({ id, group: "g", title: id, owner: "maker", ...over });
  await set(fresh("p"), fresh("c1", { parent: "p" }), fresh("c2", { parent: "p" }), fresh("d", { dependsOn: ["p"] }));
  const statuses = async () => Object.fromEntries((await s.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, s.ctx)).details.tasks.map((task: any) => [task.id, task.status]));
  const until = async (done: () => Promise<boolean>) => { const deadline = Date.now() + 10_000; while (!await done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10)); };
  const transcript = async () => (await s.tools.swarm_read.execute("id", { action: "transcript", name: "maker" }, undefined, undefined, s.ctx)).content[0].text;
  const worker = async (taskId: string, taskStatus: string, said: RegExp) => {
    s.faux.setResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "task", taskId, taskStatus }), { stopReason: "toolUse" }), ...Array.from({ length: 10 }, () => fauxAssistantMessage("ok"))]);
    await s.swarmCall({ action: "post", text: `@maker set ${taskId}` });
    await until(async () => said.test(await transcript()));
    assert.match(await transcript(), said);
    idle();
  };

  await assert.rejects(set({ id: "p", status: "done" }), /cannot be done before c1, c2/);
  await worker("p", "done", /cannot be done before c1, c2/);
  assert.equal((await statuses()).p, "open");

  const verify = (sha: string, verdict = "pass") => s.swarmCall({ action: "verify", taskId: "p", sha, verdict, summary: "looked", checks: ["true"] });
  assert.match((await verify(head)).content[0].text, /does not prove task p .*not all done/);
  await set({ id: "c1", status: "done" }, { id: "c2", status: "done" });
  await assert.rejects(set({ id: "p", status: "done" }), /needs a pass verify/);
  assert.match((await verify(side)).content[0].text, /does not prove task p .*integration branch/);
  await assert.rejects(set({ id: "p", status: "done" }), /needs a pass verify/);
  assert.doesNotMatch((await verify(head)).content[0].text, /does not prove/);
  await worker("p", "done", /Task p · g · done/);
  await set({ id: "d", status: "done" });

  await worker("c1", "in_progress", /Reopened with it: p, d/);
  assert.deepEqual(await statuses(), { p: "open", c1: "in_progress", c2: "done", d: "open" });
  await assert.rejects(s.swarmCall({ action: "finish" }), /required tasks open: p \(open/);

  await set({ id: "c1", status: "done" });
  await assert.rejects(set({ id: "p", status: "done" }), /needs a pass verify/, "the earlier pass is stale");
  await verify(head);
  await set({ id: "p", status: "done" }, { id: "d", status: "done" });
  await verify(head, "fail");
  assert.deepEqual(await statuses(), { p: "open", c1: "done", c2: "done", d: "open" });
});

test("a failed merge sends the named parts back once, then asks for the user", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-repair-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  const merge = (name: string) => { writeFileSync(agentJoin(root, name), name); git("add", name); git("commit", "-qm", name); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "base"); git("switch", "-qc", "swarm/integration");
  const session = `disk-${crypto.randomUUID()}`, dir = agentJoin(root, ".git", "session");
  const open = async () => {
    const opened = await swarmOn(session, root);
    opened.ctx.sessionManager.getSessionDir = () => dir;
    opened.faux.setResponses(Array.from({ length: 40 }, () => fauxAssistantMessage("ok")));
    return opened;
  };
  let s = await open();
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  await s.swarmCall({ action: "add", name: "maker", brief: "build" });
  await s.swarmCall({ action: "add", name: "other", brief: "build" });
  await s.swarmCall({ action: "integrate" });
  await s.swarmCall({ action: "overview", goal: "g", groups: [{ id: "g", title: "G" }] });
  const set = (...items: object[]) => s.swarmCall({ action: "task", items });
  await set({ id: "p", group: "g", title: "P", owner: "maker" }, { id: "c1", group: "g", title: "C1", owner: "maker", parent: "p" }, { id: "c2", group: "g", title: "C2", owner: "other", parent: "p" });
  const read = async (params: object) => (await s.tools.swarm_read.execute("id", params, undefined, undefined, s.ctx));
  const statuses = async () => Object.fromEntries((await read({ action: "status" })).details.tasks.map((task: any) => [task.id, task.status]));
  const board = async () => (await s.swarmCall({ action: "read", since: 0 })).content[0].text as string;
  const count = (text: string, part: string) => text.split(part).length - 1;
  const woken = async (name: string) => count((await read({ action: "transcript", name })).content[0].text, "Sent back:");
  const until = async (done: () => Promise<boolean>) => { const deadline = Date.now() + 10_000; while (!await done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10)); };
  const verify = async (sha: string, args: object) => (await s.swarmCall({ action: "verify", taskId: "p", sha, summary: "looked", checks: ["true"], ...args })).content[0].text as string;
  const broken = { verdict: "pass", checks: ["echo boom-$((40+2)); test -f fixed"] };
  const done = () => set({ id: "c1", status: "done" }, { id: "c2", status: "done" });

  await done();
  const merged = merge("merged");
  await assert.rejects(verify(merged, broken), /exited 1/);
  await assert.rejects(verify(merged, broken), /exited 1/);
  assert.equal(count(await board(), "nothing was sent back"), 1, "the coordinator is asked once per commit");
  assert.match(await board(), /nothing was sent back[^]*among c1, c2[^]*boom-42/);
  assert.deepEqual(await statuses(), { p: "open", c1: "done", c2: "done" });
  await assert.rejects(verify(merged, { verdict: "fail", failedTaskIds: ["p"] }), { message: "No part p of task p" });
  await assert.rejects(verify(merged, { failedTaskIds: ["c1"], verdict: "pass" }), /failedTaskIds needs verdict: 'fail'/);

  assert.match(await verify(merged, { verdict: "fail", checks: undefined, summary: "c1 lacks the file", failedTaskIds: ["c1"] }), /Sent back for repair: c1\./);
  assert.deepEqual(await statuses(), { p: "open", c1: "open", c2: "done" });
  await until(async () => await woken("maker") > 0);
  assert.deepEqual([await woken("maker"), await woken("other")], [1, 0]);
  assert.match(await board(), /@maker tasks:[^]*Sent back:[^]*boom-42[^]*c1 lacks the file/, "the error of the check, not only the naming call");

  await s.shutdown();
  s = await open();
  await done();
  const again = merge("again");
  await assert.rejects(verify(again, broken), /exited 1/);
  assert.match(await verify(again, { verdict: "fail", failedTaskIds: ["c2"] }), /No part was sent back\./);
  const third = merge("third");
  await assert.rejects(verify(third, broken), /exited 1/);
  assert.equal(count(await board(), "stop and ask the user"), 1);
  assert.match(await board(), new RegExp(`stop and ask the user[^]*${merged.slice(0, 12)}[^]*${again.slice(0, 12)}`));
  assert.equal(count(await board(), "failed verification on two commits"), 0, "a parent gets one notice, not both");
  assert.deepEqual([await woken("maker"), await woken("other")], [1, 0]);
  assert.deepEqual(await statuses(), { p: "open", c1: "done", c2: "done" });

  const fixed = merge("fixed");
  assert.doesNotMatch(await verify(fixed, broken), /does not prove/);
  await set({ id: "p", status: "done" });

  // The pass cleared the round, so a later failure has its own; a stopped owner is reported.
  await s.swarmCall({ action: "stop", name: "other" });
  git("rm", "-q", "fixed"); git("commit", "-qm", "regressed");
  const regressed = git("rev-parse", "HEAD");
  assert.match(await verify(regressed, { verdict: "fail", checks: ["test -f fixed"], failedTaskIds: ["c2"] }), /Sent back for repair: c2\./);
  assert.match(await board(), /Task c2 was sent back, but its owner other is stopped\. Reassign it[^]*test -f fixed: exit 1/);
  assert.deepEqual(await statuses(), { p: "open", c1: "done", c2: "open" });
  await set({ id: "c2", status: "done", owner: "maker" });
  await verify(merge("fixed"), broken);
  await set({ id: "p", status: "done" });
  await until(async () => (await read({ action: "status" })).details.workers.every((worker: any) => worker.status !== "working"));
  await s.swarmCall({ action: "finish" });
});

test("with the active preset's hard models out of quota a swarm worker goes on on the next preset's, and a pick after their reset returns to the active preset", async (t) => {
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  const { parsePresets, presetLevels } = await import("@minhtri2710/pi-durable-shared/levels");
  const { clearModelCooldowns, modelCooldowns } = await import("@minhtri2710/pi-durable-shared/cooldowns");
  const presets = parsePresets([
    { name: "gpt", levels: { hard: [{ model: "openai/gpt-5" }, { model: "openai/gpt-5-codex" }] } },
    { name: "claude", levels: { hard: [{ model: "anthropic/claude-opus-4" }] } },
  ], "gpt", "pi-utils.json");
  const fauxes: Record<string, ReturnType<typeof fauxProvider>> = {
    openai: fauxProvider({ provider: "openai", models: [{ id: "gpt-5" }, { id: "gpt-5-codex" }] }),
    anthropic: fauxProvider({ provider: "anthropic", models: [{ id: "claude-opus-4" }] }),
  };
  const used: string[] = [];
  const quota = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota: You exceeded your current quota. Resets in 2h" });
  const registry = {
    getAll: () => Object.values(fauxes).flatMap((faux) => faux.models), find: (provider: string, id: string) => fauxes[provider]?.getModel(id), getProvider: () => undefined,
    hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
    stream: (model: any, context: any, options: any) => fauxes[model.provider]!.provider.stream(model, context, options),
    streamSimple: (model: any, context: any, options: any) => fauxes[model.provider]!.provider.streamSimple(model, context, options),
  };
  clearModelCooldowns();
  const { resetModelLoad } = await import("@minhtri2710/pi-durable-shared/levels");
  resetModelLoad();
  const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  Object.assign(s.ctx.modelRegistry, registry);
  for (const [provider, faux] of Object.entries(fauxes)) faux.setResponses(Array.from({ length: 8 }, () => (_context: any, _options: any, _state: unknown, model: { id: string }) => {
    used.push(`${provider}/${model.id}`);
    return provider === "openai" ? quota() : fauxAssistantMessage("done");
  }) as never);
  const unregister = registerLevelsProvider(() => presetLevels(presets));
  t.after(async () => { unregister(); clearModelCooldowns(); resetModelLoad(); await s.shutdown(); });
  await s.swarmCall({ action: "add", name: "first", brief: "do", level: "hard" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  const worker = async (name: string) => (await snapshot(runtime)).workers.find((item) => item.name === name)!;
  for (let i = 0; i < 500 && (await worker("first")).status === "working"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const first = await worker("first");
  assert.deepEqual([first.status, first.lastError, first.model], ["waiting", undefined, "anthropic/claude-opus-4"]);
  assert.deepEqual(used, ["openai/gpt-5", "openai/gpt-5-codex", "anthropic/claude-opus-4"]);
  for (const model of ["openai/gpt-5", "openai/gpt-5-codex"]) assert.ok(modelCooldowns().get(model)! - Date.now() > 90 * 60_000, `${model} cools until the reset its error states`);
  await s.swarmCall({ action: "add", name: "second", brief: "do", level: "hard" });
  assert.equal((await worker("second")).model, "anthropic/claude-opus-4", "while GPT cools a pick borrows Claude");
  {
    const now = Date.now.bind(Date);
    t.mock.method(Date, "now", () => now() + 3 * 3_600_000);
    await s.swarmCall({ action: "add", name: "third", brief: "do", level: "hard" });
    assert.equal((await worker("third")).model, "openai/gpt-5");
  }
});

test("a blind member's model is an independent one with quota; when every independent one is cooling down, the one back soonest", async (t) => {
  const { default: swarm } = await import("./index.ts");
  const { resetModelLoad } = await import("@minhtri2710/pi-durable-shared/levels");
  const { clearModelCooldowns, demoteModel } = await import("@minhtri2710/pi-durable-shared/cooldowns");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  resetModelLoad(); clearModelCooldowns();
  const models = [["anthropic", "claude-opus-4"], ["openai", "gpt-5"], ["google", "gemini-2.5-pro"]].map(([provider, id]) => ({ provider: provider!, id: id!, cost: { input: 0, output: 0 } }));
  const unregister = registerLevelsProvider(() => ({ hard: models.map((model) => ({ model: `${model.provider}/${model.id}` })) }));
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, cards: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => models, getAvailable: async () => models, getProvider: () => undefined, find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id), hasConfiguredAuth: () => true };
  const ui = { setStatus: () => {}, setWidget: () => {}, notify: () => {}, select: async (title: string) => { cards.push(title); return undefined; }, editor: async () => undefined };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: models[0], thinkingLevel: "off", hasUI: true, ui, modelRegistry: registry };
  t.after(async () => { unregister(); resetModelLoad(); clearModelCooldowns(); await on.session_shutdown({ reason: "quit" }, ctx); });
  const plan = () => tools.swarm.execute("id", { action: "plan", goal: "g", members: [{ name: "api", brief: "build", model: "anthropic/claude-opus-4" }, { name: "judge", brief: "check", level: "hard", blind: true }] }, undefined, undefined, ctx);
  demoteModel("openai/gpt-5", "Resets in 1h");
  await plan();
  assert.match(cards.at(-1)!, /judge · google\/gemini-2\.5-pro\//);
  demoteModel("google/gemini-2.5-pro", "Resets in 2h");
  await plan();
  assert.match(cards.at(-1)!, /judge · openai\/gpt-5\//);
});
test("verify runs checks only for a worker that has a shell tool: not for one without, a fork of it, or after a restart", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { default: swarm } = await import("./index.ts"); const { snapshot } = await import("./swarm-state.ts");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-shell-")), repo = agentJoin(root, "repo"), marker = agentJoin(root, "ran");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", repo); git("-C", repo, "commit", "-q", "--allow-empty", "-m", "base");
  const sha = git("-C", repo, "rev-parse", "HEAD");
  const s = await swarmOn(undefined, repo);
  // On disk, so the session can be closed and opened again.
  s.ctx.sessionManager.getSessionDir = () => agentJoin(root, "session");
  (await import("node:fs")).mkdirSync(agentJoin(root, "session"));
  let stop = s.shutdown;
  t.after(async () => { await stop(); rmAgentDir(root, { recursive: true, force: true }); });
  const verify = (args: object) => fauxAssistantMessage(fauxToolCall("swarm", { action: "verify", sha, summary: "looked", ...args }), { stopReason: "toolUse" });
  const checks = ["touch " + marker];
  const worker = async (name: string) => (await snapshot(await getDurableRuntime(s.ctx, "pi-swarm"))).workers.find((item) => item.name === name)!;
  // How often the worker was refused, once its run has ended.
  const refusals = async (name: string, atLeast = 0) => {
    let found = 0;
    for (const end = Date.now() + 5000; Date.now() < end;) {
      const { harness } = await getDurableRuntime(s.ctx, "pi-swarm"), item = await worker(name);
      found = JSON.stringify((await (await harness.conversation(item.conversationId as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages).match(/Your tools include no shell/g)?.length ?? 0;
      if (item.status !== "working" && found >= atLeast) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return found;
  };
  const verdicts = async () => ((await snapshot(await getDurableRuntime(s.ctx, "pi-swarm"))).verifications ?? []).map((item) => [item.verifier, item.verdict, item.checks?.length ?? 0]);
  s.faux.setResponses([verify({ verdict: "pass", checks }), verify({ verdict: "fail", checks }), verify({ verdict: "pass" }), verify({ verdict: "fail" }), fauxAssistantMessage("done")]);
  await s.swarmCall({ action: "add", name: "reader", brief: "check", tools: ["read", "grep", "find"] });
  assert.equal(await refusals("reader"), 3, "a pass or a fail with checks, and a pass without, tell it what to do instead");
  assert.equal(existsSync(marker), false, "no check ran");
  assert.deepEqual(await verdicts(), [["reader", "fail", 0]], "a fail verdict without checks is recorded");
  // A fork is given no tools of its own: it keeps the ones its parent's conversation stores.
  s.faux.setResponses([verify({ verdict: "pass", checks }), fauxAssistantMessage("done")]);
  await s.swarmCall({ action: "add", name: "copy", brief: "again", fork: "reader" });
  assert.equal(await refusals("copy"), 4);
  assert.equal(existsSync(marker), false, "no check ran for the fork");
  // The session closes and a next instance opens it: the stored tools still decide.
  await s.shutdown();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  stop = () => on.session_shutdown({ reason: "quit" }, s.ctx);
  s.faux.setResponses([verify({ verdict: "pass", checks }), fauxAssistantMessage("done")]);
  await tools.swarm.execute("id", { action: "post", text: "@reader verify it again" }, undefined, undefined, s.ctx);
  assert.equal(await refusals("reader", 4), 4);
  assert.equal(existsSync(marker), false, "no check ran after the restart");
  s.faux.setResponses([verify({ verdict: "pass", checks }), fauxAssistantMessage("done")]);
  await tools.swarm.execute("id", { action: "add", model: s.spec, name: "runner", brief: "check", tools: ["read", "bash"] }, undefined, undefined, s.ctx);
  assert.equal(await refusals("runner"), 0);
  assert.equal(existsSync(marker), true, "a worker with bash has its checks run");
  assert.deepEqual((await verdicts()).at(-1), ["runner", "pass", 1]);
});

test("a reload keeps the workers for the next instance; when none takes the session over they are closed after the grace, and resume later", async (t) => {
  const { RELOAD_GRACE_MS } = await import("@minhtri2710/pi-durable-shared/reload-grace");
  const { isOpen } = await import("@minhtri2710/pi-durable-shared/durable-runtime");
  const { snapshot } = await import("./swarm-state.ts"); const { refFor } = await import("./board.ts");
  const dir = mkAgentDir(agentJoin(agentTmp(), "swarm-reload-"));
  const s = await swarmOn();
  s.ctx.sessionManager.getSessionDir = () => dir;
  t.after(async () => { t.mock.timers.reset(); await s.shutdown(); rmAgentDir(dir, { recursive: true, force: true }); });
  let calls = 0, aborted = 0;
  const hang = (_context: unknown, options: { signal: AbortSignal }) => new Promise((_resolve, reject) => { calls++; options.signal.addEventListener("abort", () => { aborted++; reject(new Error("aborted")); }, { once: true }); });
  const until = async (check: () => boolean) => { for (const end = Date.now() + 5000; !check() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10)); };
  s.faux.setResponses([hang, hang] as any);
  await s.swarmCall({ action: "add", name: "w", brief: "x" });
  await until(() => calls === 1);
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await s.on.session_shutdown({ reason: "reload" }, s.ctx);
  await s.on.session_start({}, s.ctx);
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.ok(isOpen(s.ctx, "pi-swarm", runtime), "a next instance keeps the runtime");
  assert.equal(aborted, 0, "and its worker goes on");
  // Pi invalidates the old ctx once the shutdown handlers are done.
  let stale = false;
  const retiring = { ...s.ctx, get sessionManager() { if (stale) throw new Error("stale ctx"); return s.ctx.sessionManager; } };
  await s.on.session_shutdown({ reason: "reload" }, retiring);
  // A handler of the retired instance that Pi still runs after its shutdown is no next instance.
  await s.on.agent_settled({}, retiring);
  await s.on.agent_start({}, retiring);
  assert.equal(refFor(s.ctx).notifyCoordinator, undefined, "nor does it take the session's posts back");
  await assert.rejects(s.swarmCall({ action: "wake", wake: "all" }), /was reloaded/);
  stale = true;
  t.mock.timers.tick(RELOAD_GRACE_MS - 1);
  assert.ok(isOpen(s.ctx, "pi-swarm", runtime), "not before the grace is over");
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await until(() => !isOpen(s.ctx, "pi-swarm", runtime) && aborted === 1);
  assert.equal(isOpen(s.ctx, "pi-swarm", runtime), false, "no instance took the session over");
  assert.equal(aborted, 1, "its worker stopped running");
  // The swarm is still there for the next instance of the session.
  await s.on.session_start({}, s.ctx);
  await until(() => calls === 2);
  assert.equal(calls, 2, "the worker takes its run up again");
  assert.deepEqual((await snapshot(await getDurableRuntime(s.ctx, "pi-swarm"))).workers.map((item) => [item.name, item.status]), [["w", "working"]]);
});

test("an instance that returns after the grace waits for the close in progress", async (t) => {
  const { RELOAD_GRACE_MS } = await import("@minhtri2710/pi-durable-shared/reload-grace");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const dir = mkAgentDir(agentJoin(agentTmp(), "swarm-reload-"));
  const s = await swarmOn();
  s.ctx.sessionManager.getSessionDir = () => dir;
  let release!: () => void, calls = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => { t.mock.timers.reset(); release(); await s.shutdown(); rmAgentDir(dir, { recursive: true, force: true }); });
  // This model does not stop when it is aborted, so the close lasts until release.
  s.faux.setResponses([async () => { calls++; await gate; return fauxAssistantMessage("ok"); }, fauxAssistantMessage("ok")] as any);
  await s.swarmCall({ action: "add", name: "w", brief: "x" });
  for (const end = Date.now() + 5000; calls === 0 && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10));
  const old = await getDurableRuntime(s.ctx, "pi-swarm");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await s.on.session_shutdown({ reason: "reload" }, s.ctx);
  t.mock.timers.tick(RELOAD_GRACE_MS);
  t.mock.timers.reset();
  let answered = false;
  await s.on.session_start({}, s.ctx);
  const next = s.swarmCall({ action: "wake", wake: "all" }).finally(() => { answered = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(answered, false, "the close is still running");
  release();
  await next;
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  assert.notEqual(runtime, old, "a runtime opened after the close");
  // The close gives back the session's claim last: taken before that, the new instance's claim would go with it.
  assert.equal((globalThis as any)[Symbol.for("pi-worker-mcp")].holders.has(`pi-swarm:${s.ctx.sessionManager.getSessionId()}`), true, "the new instance holds the worker connections");
  assert.deepEqual((await snapshot(runtime)).workers.map((item) => item.name), ["w"]);
});
test("a quit during a reload's usage flush leaves no close pending", async (t) => {
  const s = await swarmOn();
  t.after(() => s.shutdown());
  await s.swarmCall({ action: "wake", wake: "all" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), usage = runtime.harness.usage.bind(runtime.harness);
  let release!: () => void, held = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Only the reload's flush, the first to ask, is held.
  runtime.harness.usage = async (context: any) => { if (held++ === 0) await gate; return usage(context); };
  const reload = s.on.session_shutdown({ reason: "reload" }, s.ctx);
  await s.on.session_shutdown({ reason: "quit" }, s.ctx);
  release();
  await reload;
  assert.equal(held > 0, true, "the reload's flush was held");
  assert.equal((globalThis as any)[Symbol.for("pi-swarm.handoffs")].has(s.ctx.sessionManager.getSessionId()), false, "no timer is left to close a session that already quit");
});
test("after /tree a worker's posts wait for the branch its work was asked on: held, shown on request, delivered once on return", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { appendMessage, boardPost, refFor } = await import("./board.ts"); const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  const tree = await sessionTree(s.ctx.sessionManager.getSessionId()), notes: string[] = [];
  tree.manager.branch(tree.b);
  s.ctx.sessionManager = tree.manager;
  let idle = true, bar: string | undefined;
  Object.assign(s.ctx, { isIdle: () => idle, hasUI: true, ui: { setStatus: (_key: string, text?: string) => { bar = text; }, setWidget: () => {}, notify: (text: string) => notes.push(text) } });
  const moveTo = async (id: string) => { tree.manager.branch(id); await s.on.session_tree({}, s.ctx); };
  s.faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", name: "w", brief: "x" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), ref = refFor(s.ctx);
  const state = () => snapshot(runtime), worker = async (name: string) => (await state()).workers.find((item) => item.name === name)!;
  const post = async (author: string, text: string) => { const { message } = await appendMessage(runtime, author, text); await s.on.agent_settled({}, s.ctx); return message.seq; };
  const got = (text: string) => s.sent.filter((item) => item.includes(text)).length;
  assert.equal((await worker("w")).anchor, tree.b, "a worker is anchored where it was added");
  await post("w", "@coordinator first");
  assert.equal(got("first"), 1, "on its branch a post is sent as before");

  await moveTo(tree.c);
  const second = await post("w", "@coordinator second");
  assert.equal(got("second"), 0, "held on another branch");
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /post from w .*another branch.*\/tree.*read the swarm board/);
  assert.match(bar ?? "", /1 held for another branch/);
  // A note about no one worker waits while every active worker is off the branch.
  const note = await post("monitor", "@coordinator [stall] nobody works");
  assert.equal(got("nobody works"), 0);
  assert.equal(notes.length, 1, "told once, then counted");
  assert.match(bar ?? "", /2 held for another branch/);

  await s.swarmCall({ action: "add", name: "v", brief: "y" });
  const third = await post("v", "@coordinator third");
  assert.deepEqual([got("third"), got("nobody works"), got("second")], [1, 1, 0], "a worker of this branch is heard, and with one here the monitor's note is too");
  assert.deepEqual([(await state()).delivered, (await state()).coordinatorSeen], [second - 1, [note, third]], "the cursor stops before the held post; what was sent after it is recorded");
  // A note about one worker follows that worker, as a failure notice does.
  await appendMessage(runtime, "monitor", "@coordinator [failed] w gave up", undefined, { about: "w" });
  await s.on.agent_settled({}, s.ctx);
  assert.equal(got("w gave up"), 0);
  // A restart forgets what this process sent: the record keeps it from going out again.
  ref.seen = undefined;
  await s.on.agent_settled({}, s.ctx);
  assert.equal(got("third"), 1);

  // Shown on request from any branch, and still owed to its own.
  const read = (await s.swarmCall({ action: "read" })).content[0].text as string;
  assert.match(read, /@coordinator second/);
  assert.match(read, /2 of these belong to another branch/);
  assert.match((await s.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, s.ctx)).content[0].text, new RegExp("Held for another branch[^\\n]*#" + second + " w"));
  assert.equal((await state()).coordinatorSeen.includes(second) || refFor(s.ctx).seen?.has(second) === true, false, "reading it elsewhere does not mark it seen");
  assert.match((await s.swarmCall({ action: "wait", timeoutMs: 100 })).content[0].text, /timed out/, "a wait on another branch is not ended by it");

  // Back on its branch while Pi is not idle (a /tree still writing its summary): sent once Pi is idle, with no event to say so.
  idle = false;
  await moveTo(tree.b);
  assert.equal(got("second"), 0);
  idle = true;
  for (const end = Date.now() + 5000; !got("second") && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20));
  await ref.flushing;
  assert.deepEqual([got("second"), got("w gave up")], [1, 1], "delivered on return");
  await s.on.agent_settled({}, s.ctx);
  assert.equal(got("second"), 1, "and only once");
  assert.equal((await state()).delivered >= third, true);
  assert.doesNotMatch(bar ?? "", /held/);

  // The coordinator asking a worker for more moves its anchor here; a user's post does not.
  await s.swarmCall({ action: "post", text: "@v go on" });
  assert.deepEqual([(await worker("v")).anchor, (await worker("w")).anchor], [tree.b, tree.b]);
  await moveTo(tree.c);
  await boardPost(ref, runtime, "user", "@v a word from the user");
  assert.equal((await worker("v")).anchor, tree.b);
  await post("v", "@coordinator fourth");
  assert.equal(got("fourth"), 0, "its answer now belongs to the branch it was asked on");
  assert.equal(notes.length, 2, "told again when posts start to wait anew");
  const { triageSource } = await import("./swarm-view.ts");
  // The pane's push carries what is unread here, the user's own post, and not the held one.
  await triageSource(runtime, s.ctx as any).deliver("coordinator");
  assert.deepEqual([got("a word from the user"), got("fourth")], [1, 0]);
});

test("a stall note on one worker waits for that worker's branch, once, while a note on the whole board arrives where a worker is active", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm, snapshot } = await import("./swarm-state.ts"); const { refFor, stallTick } = await import("./board.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  const tree = await sessionTree("memory-" + crypto.randomUUID());
  const ctx = { ...context(""), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, sessionManager: tree.manager };
  await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm"), ref = refFor(ctx);
  const got = (text: string) => sent.filter((item) => item.includes(text)).length;
  try {
    runtime.models.setProvider(faux.provider);
    const board = runtime.registry.snapshot().extension("swarm")!;
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [board] } }, BACKGROUND_CONTEXT);
    // Scout was asked on branch b; Other belongs to c.
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push(
      { id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting", joined: 0, anchor: tree.b },
      { id: "w2", name: "Other", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting", joined: 0, anchor: tree.c }); }, BACKGROUND_CONTEXT);
    await stallTick(ref);
    await ref.flushing;
    assert.equal(got("[stall] no one is working"), 1, "a note on the whole board arrives: a worker of this branch is active");
    // An empty post fails the same way each time.
    const failing = () => fauxAssistantMessage(fauxToolCall("swarm", { action: "post", text: " " }), { stopReason: "toolUse" });
    faux.setResponses([failing(), failing(), failing(), fauxAssistantMessage("stuck")]);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers[0]!.status = "working"; }, BACKGROUND_CONTEXT);
    // Ticks enough for the same stall to be posted again.
    for (let tick = 0; tick < 4; tick++) { await stallTick(ref); await ref.flushing; }
    const notes = (await snapshot(runtime)).messages.filter((message) => message.text.includes("[stall] Scout is looping"));
    assert.deepEqual(notes.map((message) => [message.workerId, message.about]), [["monitor", "Scout"]], "one note, on Scout, however many ticks pass");
    assert.equal(got("Scout is looping"), 0, "held: Scout belongs to another branch");
    tree.manager.branch(tree.b);
    await on.session_tree({}, ctx);
    await on.agent_settled({}, ctx);
    assert.equal(got("Scout is looping"), 1, "arrives once after the return");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("each stall note on a worker of another branch is posted once and arrives once after the return: an escalation after its reminder, and a stall beside a held failure notice", async () => {
  const { default: swarm } = await import("./index.ts"); const { Swarm, snapshot } = await import("./swarm-state.ts"); const { appendMessage, refFor, stallTick } = await import("./board.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  // Scout was asked on branch b and Other on c, where the session is; the coordinator has asked Scout something it never answered.
  const scene = async (status: "waiting" | "failed", run: (at: { runtime: any; ref: any; ticks: (count: number) => Promise<void>; got: (text: string) => number; count: (text: string) => Promise<number>; back: () => Promise<void> }) => Promise<void>) => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
    const tree = await sessionTree("memory-" + crypto.randomUUID());
    const ctx = { ...context(""), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, sessionManager: tree.manager };
    await tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm"), ref = refFor(ctx);
    try {
      await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push(
        { id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status, joined: 0, anchor: tree.b },
        { id: "w2", name: "Other", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting", joined: 0, anchor: tree.c }); }, BACKGROUND_CONTEXT);
      await appendMessage(runtime, "coordinator", "@Scout what did you find?");
      await run({ runtime, ref, got: (text) => sent.filter((item) => item.includes(text)).length,
        ticks: async (count) => { for (let tick = 0; tick < count; tick++) { await stallTick(ref); await ref.flushing; } },
        count: async (text) => (await snapshot(runtime)).messages.filter((message) => message.text.includes(text)).length,
        back: async () => { tree.manager.branch(tree.b); await on.session_tree({}, ctx); await on.agent_settled({}, ctx); } });
    } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
  };
  await scene("waiting", async ({ ticks, got, count, back }) => {
    // Ticks enough for the reminder and its escalation, and a few more.
    await ticks(7);
    assert.deepEqual([await count("@Scout [stall] #1 names you"), await count("Scout was reminded of #1")], [1, 1], "the reminder does not stand in for the escalation, which is posted once");
    assert.equal(got("Scout was reminded"), 0, "held: Scout belongs to another branch");
    await back();
    assert.equal(got("Scout was reminded"), 1);
  });
  await scene("failed", async ({ runtime, ticks, got, count, back }) => {
    await appendMessage(runtime, "monitor", "@coordinator [failed] Scout gave up", undefined, { about: "Scout" });
    await ticks(1);
    assert.equal(await count("Scout failed and never answered #1"), 1, "a held failure notice does not use up a different note on the same worker");
    assert.deepEqual([got("Scout gave up"), got("never answered")], [0, 0]);
    await back();
    assert.deepEqual([got("Scout gave up"), got("never answered")], [1, 1]);
  });
});

test("two workers of different branches posting in turn are each heard on their own branch, in order and once, also after a restart", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: swarm } = await import("./index.ts"); const { Swarm, snapshot } = await import("./swarm-state.ts"); const { appendMessage } = await import("./board.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-tree-"));
  const tree = await sessionTree("disk-" + crypto.randomUUID(), dir);
  const ctx = { ...context(""), sessionManager: tree.manager, hasUI: false, ui: { setStatus: () => {} } };
  let open: Record<string, Function> | undefined;
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
    open = on;
    // The posts of every follow-up, in the order they arrived.
    return { tools, on, heard: () => sent.flatMap((text) => text.match(/(left|right) \d/g) ?? []), moveTo: async (id: string) => { tree.manager.branch(id); await on.session_tree({}, ctx); await on.agent_settled({}, ctx); } };
  };
  try {
    const first = instance();
    await first.tools.swarm.execute("id", { action: "read" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    // Left was asked on branch b, Right on c, where the session is.
    await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push(
      { id: "w1", name: "Left", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting", joined: 0, anchor: tree.b },
      { id: "w2", name: "Right", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting", joined: 0, anchor: tree.c }); }, BACKGROUND_CONTEXT);
    const seqs: number[] = [];
    for (const [author, text] of [["Left", "left 1"], ["Right", "right 1"], ["Left", "left 2"], ["Right", "right 2"]] as const) {
      seqs.push((await appendMessage(runtime, author, "@coordinator " + text)).message.seq);
      await first.on.agent_settled({}, ctx);
    }
    assert.deepEqual(first.heard(), ["right 1", "right 2"], "on c only Right is heard");
    const state = await snapshot(runtime);
    assert.deepEqual([state.delivered < seqs[0]!, state.coordinatorLastReadSeq < seqs[0]!, state.coordinatorSeen], [true, true, [seqs[1], seqs[3]]], "no cursor passes the oldest held post; what was sent past it is recorded");
    // A restart while Left's posts still wait: what c already got is not sent there again.
    await first.on.session_shutdown({ reason: "quit" }, ctx);
    const second = instance();
    second.on.session_start({}, ctx);
    await second.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    await second.on.agent_settled({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(second.heard(), []);
    await second.moveTo(tree.b);
    assert.deepEqual(second.heard(), ["left 1", "left 2"], "on b Left's posts arrive, in order");
    assert.equal((await snapshot(await getDurableRuntime(ctx, "pi-swarm"))).delivered, seqs[3]);
    await second.moveTo(tree.c);
    await second.moveTo(tree.b);
    assert.equal(second.heard().length, 2, "nothing again once both branches were visited");
    await second.on.session_shutdown({ reason: "quit" }, ctx);
    const third = instance();
    third.on.session_start({}, ctx);
    await third.tools.swarm_read.execute("id", { action: "status" }, undefined, undefined, ctx);
    await third.moveTo(tree.c);
    await third.moveTo(tree.b);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(third.heard(), [], "nor after another restart from the same storage");
  } finally { await open?.session_shutdown({ reason: "quit" }, ctx); await rm(dir, { recursive: true, force: true }); }
});

test("a stopped worker's name used again on another branch: the old one's held post follows the old branch, the new one's its own", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { appendMessage } = await import("./board.ts"); const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  const tree = await sessionTree(s.ctx.sessionManager.getSessionId());
  tree.manager.branch(tree.b);
  s.ctx.sessionManager = tree.manager;
  const moveTo = async (id: string) => { tree.manager.branch(id); await s.on.session_tree({}, s.ctx); await s.on.agent_settled({}, s.ctx); };
  s.faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("ok")));
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  const post = async (text: string) => { await appendMessage(runtime, "scout", "@coordinator " + text); await s.on.agent_settled({}, s.ctx); };
  const got = (text: string) => s.sent.filter((item) => item.includes(text)).length;
  await s.swarmCall({ action: "add", model: s.spec, name: "scout", brief: "x" });
  tree.manager.branch(tree.c);
  await post("from the old one");
  await s.swarmCall({ action: "stop", name: "scout" });
  await s.swarmCall({ action: "add", model: s.spec, name: "scout", brief: "y" });
  assert.deepEqual((await snapshot(runtime)).workers.map((worker) => [worker.name, worker.status === "stopped", worker.anchor]), [["scout", true, tree.b], ["scout", false, tree.c]]);
  await post("from the new one");
  assert.deepEqual([got("from the old one"), got("from the new one")], [0, 1], "on c the new one is heard, the old one's post still waits");
  await moveTo(tree.b);
  assert.deepEqual([got("from the old one"), got("from the new one")], [1, 1], "on b the old one's post arrives");
  await post("more from the new one");
  assert.equal(got("more from the new one"), 0, "and the new one's now wait for c");
  await moveTo(tree.c);
  assert.deepEqual([got("from the old one"), got("more from the new one")], [1, 1]);
});

test("a hand-over past a held post whose save fails once is not sent again, and the next save records it", async (t) => {
  const { Swarm, snapshot } = await import("./swarm-state.ts"); const { appendMessage } = await import("./board.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  const tree = await sessionTree(s.ctx.sessionManager.getSessionId());
  s.ctx.sessionManager = tree.manager;
  await s.swarmCall({ action: "read" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  // Left was asked on branch b, Right on c, where the session is.
  await runtime.harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push(
    { id: "w1", name: "Left", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting", joined: 0, anchor: tree.b },
    { id: "w2", name: "Right", model: "m", thinking: "off", brief: "b", conversationId: 0, submissionId: 0, status: "waiting", joined: 0, anchor: tree.c }); }, BACKGROUND_CONTEXT);
  const got = (text: string) => s.sent.filter((item) => item.includes(text)).length;
  const held = (await appendMessage(runtime, "Left", "@coordinator held one")).message.seq;
  await s.on.agent_settled({}, s.ctx);
  const sentOne = (await appendMessage(runtime, "Right", "@coordinator sent one")).message.seq;
  // The send succeeds; the save that records it fails once.
  const commit = runtime.harness.commit;
  runtime.harness.commit = (async () => { runtime.harness.commit = commit; throw new Error("disk full"); }) as typeof commit;
  await s.on.agent_settled({}, s.ctx);
  assert.deepEqual([got("sent one"), (await snapshot(runtime)).coordinatorSeen], [1, []], "sent, and not recorded");
  await s.on.agent_settled({}, s.ctx);
  assert.equal(got("sent one"), 1, "not sent again in this process");
  const state = await snapshot(runtime);
  assert.deepEqual([state.coordinatorSeen, state.delivered < held], [[sentOne], true], "the next save records it, behind the held post");
  tree.manager.branch(tree.b);
  await s.on.session_tree({}, s.ctx);
  assert.deepEqual([got("held one"), got("sent one")], [1, 1]);
});

test("a worker's parked call is shown and answered from another branch than the worker's", async (t) => {
  const { paneSource } = await import("./swarm-view.ts"); const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  const key = Symbol.for("pi-guards.host");
  t.after(async () => { delete (globalThis as any)[key]; await s.shutdown(); });
  const tree = await sessionTree(s.ctx.sessionManager.getSessionId());
  tree.manager.branch(tree.b);
  s.ctx.sessionManager = tree.manager;
  s.faux.setResponses(Array.from({ length: 4 }, () => abortableHang) as never);
  await s.swarmCall({ action: "add", model: s.spec, name: "w", brief: "x" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm"), worker = (await snapshot(runtime)).workers[0]!;
  assert.deepEqual([worker.anchor, worker.status], [tree.b, "working"]);
  // pi-guards parked a call of that worker; the session has moved to c.
  const decided: unknown[] = [];
  (globalThis as any)[key] = { version: 1, extensions: () => [], opened: () => {}, closed: () => {}, subscribe: () => () => {}, watch: () => () => {},
    pending: () => [{ taskId: 7, conversationId: worker.conversationId, command: "git push", reason: "pushes" }],
    decide: async (...args: unknown[]) => { decided.push(args); return "delivered"; } };
  tree.manager.branch(tree.c);
  await s.on.session_tree({}, s.ctx);
  const pane = paneSource(runtime, s.ctx as any);
  assert.deepEqual((await pane.load()).workers.find((item) => item.name === "w")!.parked.map((call) => [call.taskId, call.command]), [[7, "git push"]]);
  assert.equal(await pane.decide!(7, true), "delivered");
  assert.deepEqual(decided, [["swarm", 7, true]]);
});

test("a post whose text is in a field the tool does not have names that field and text: for a worker's call, its call from a script, and the coordinator's", async () => {
  const { fauxProvider, fauxAssistantMessage, fauxToolCall, validateToolArguments } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const faux = fauxProvider(), model = faux.getModel();
  const registry = { getAll: () => [model], getAvailable: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context("memory-" + crypto.randomUUID()), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  const { default: swarm } = await import("./index.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({ defaultTools: ["codemode"] }), sendMessage: () => {}, setModel: async () => true, setThinkingLevel: () => {} } as any);
  try {
    // The coordinator's call, through Pi's own preparation and validation of the arguments.
    const coordinator = (args: object) => tools.swarm.execute("id", validateToolArguments(tools.swarm, { type: "toolCall", id: "c", name: "swarm", arguments: tools.swarm.prepareArguments(args) }), undefined, undefined, ctx);
    await assert.rejects(coordinator({ action: "post", message: "@w hello" }), /^Error: post has no "message"; put the text in "text" \(\w+ takes [^)]*\)$/);
    await assert.rejects(coordinator({ action: "post", message: "a", body: "b" }), /post has no "message", "body"; put the text in "text"/);
    await assert.rejects(coordinator({ action: "post", constructor: "a", message: "b" }), /post has no "constructor", "message"; put the text in "text"/, "a name every object inherits is no parameter");
    await assert.rejects(coordinator({ action: "post" }), /^Error: post requires non-empty text$/);
    await assert.rejects(coordinator({ action: "post", text: "" }), /post requires non-empty text/);
    await assert.rejects(coordinator({ action: "post", text: " \n" }), /post requires non-empty text/);
    await assert.rejects(coordinator({ action: "post", text: " \n", message: "x" }), /^Error: post has no "message" \(\w+ takes [^)]*\)$/, "with a text given, the unknown field is what is named");
    await assert.rejects(coordinator({ action: "post", summary: "x" }), /^Error: post has no "summary"; put the text in "text" \(post takes text, kind, sources, sha, verdict\)$/, "summary is verify's");
    await assert.rejects(coordinator({ action: "post", text: "@w hello", message: "extra" }), /^Error: post has no "message" \(\w+ takes [^)]*\)$/, "an unknown field beside the text is refused too");
    assert.match((await coordinator({ action: "post", text: "@w hello" })).content[0].text, /Posted swarm message #1/);
    // The worker's calls: direct, then from a script.
    const call = (args: Record<string, string>) => fauxAssistantMessage(fauxToolCall("swarm", args), { stopReason: "toolUse" });
    const script = (args: object) => fauxAssistantMessage(fauxToolCall("codemode", { code: "return await tools.swarm(" + JSON.stringify(args) + ").catch((error) => String(error));" }), { stopReason: "toolUse" });
    faux.setResponses([call({ action: "post", message: "found it" }), call({ action: "post" }), call({ action: "post", text: " " }), call({ action: "verify", verdict: "fail", sha: "abcdef1", message: "bad" }),
      script({ action: "post", message: "found it" }), script({ action: "post" }), fauxAssistantMessage("done")]);
    await tools.swarm.execute("id", { action: "add", name: "w", brief: "look", model: model.provider + "/" + model.id }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    let results: string[] = [];
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const state = await snapshot(runtime), worker = state.workers[0]!;
      const { messages } = await (await runtime.harness.conversation(worker.conversationId as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT);
      results = messages.filter((message: any) => message.role === "toolResult").map((message: any) => JSON.stringify(message.content));
      if (worker.status !== "working" && results.length >= 6) break;
    }
    assert.equal(results.length, 6);
    assert.match(results[0]!, /post has no \\"message\\"; put the text in \\"text\\"/);
    assert.match(results[1]!, /post requires non-empty text/);
    assert.match(results[2]!, /post requires non-empty text/);
    assert.match(results[3]!, /verify has no \\"message\\"/);
    assert.match(results[4]!, /post has no \\+"message\\+"; put the text in \\+"text\\+"/, "from a script too");
    assert.match(results[5]!, /post requires non-empty text/);
    assert.deepEqual((await snapshot(runtime)).messages.map((message) => message.workerId), ["coordinator", "coordinator"], "nothing of these was posted: only the coordinator's post and the brief");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("a call with a field its tool does not have is refused before it does anything, naming the field, its place and the action", async () => {
  const { fauxProvider, fauxAssistantMessage, fauxToolCall, validateToolArguments } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const faux = fauxProvider(), model = faux.getModel(), spec = model.provider + "/" + model.id;
  const registry = { getAll: () => [model], getAvailable: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context("memory-" + crypto.randomUUID()), model, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  const { default: swarm } = await import("./index.ts");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({ defaultTools: ["codemode"] }), sendMessage: () => {}, setModel: async () => true, setThinkingLevel: () => {} } as any);
  try {
    // The coordinator's calls, through Pi's own preparation and validation of the arguments.
    const through = (tool: any) => (args: object) => tool.execute("id", validateToolArguments(tool, { type: "toolCall", id: "c", name: tool.name, arguments: tool.prepareArguments?.(args) ?? args }), undefined, undefined, ctx);
    const coordinator = through(tools.swarm), look = through(tools.swarm_read);
    await coordinator({ action: "read" });
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    await assert.rejects(coordinator({ action: "add", name: "w", brief: "look", model: spec, worktre: true }), /^Error: add has no "worktre" \(\w+ takes [^)]*\)$/);
    await assert.rejects(coordinator({ action: "add", name: "w", brief: "look", model: spec, tool: ["read"] }), /^Error: add has no "tool" \(\w+ takes [^)]*\)$/);
    assert.deepEqual((await snapshot(runtime)).workers, [], "no worker starts without what was asked for it");
    const started = Date.now();
    await assert.rejects(coordinator({ action: "wait", timeout: 5 }), /^Error: wait has no "timeout" \(\w+ takes [^)]*\)$/);
    assert.ok(Date.now() - started < 5000, "refused, not waited out");
    await assert.rejects(coordinator({ action: "read", after: 0 }), /^Error: read has no "after" \(\w+ takes [^)]*\)$/);
    await assert.rejects(coordinator({ action: "task", items: [{ id: "a" }, { id: "b", state: "done" }] }), /^Error: task has no "items\[1\]\.state" \(\w+ takes [^)]*\)$/);
    await assert.rejects(coordinator({ action: "plan", goal: "g", members: [{ name: "w", brief: "b", estimatedTokens: { input: 1, output: 1, cached: 1 } }], extra: 1 }), /^Error: plan has no "members\[0\]\.estimatedTokens\.cached", "extra" \(\w+ takes [^)]*\)$/);
    await assert.rejects(coordinator({ action: "post", text: "@w see", sources: [{ file: "a.ts", lines: 3 }] }), /^Error: post has no "sources\[0\]\.lines" \(\w+ takes [^)]*\)$/);
    await assert.rejects(look({ action: "status", verbose: true }), /^Error: status has no "verbose" \(\w+ takes [^)]*\)$/);
    await assert.rejects(look({ action: "transcript", name: "w", before: 3 }), /^Error: transcript has no "before" \(\w+ takes [^)]*\)$/);
    assert.equal((await snapshot(runtime)).messages.length, 0, "nothing was posted");
    // The worker's calls: direct, then from a script.
    const call = (args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall("swarm", args as never), { stopReason: "toolUse" });
    const script = (args: object) => fauxAssistantMessage(fauxToolCall("codemode", { code: "return await tools.swarm(" + JSON.stringify(args) + ").catch((error) => String(error));" }), { stopReason: "toolUse" });
    faux.setResponses([call({ action: "task", taskId: "t", status: "done" }), call({ action: "wait", timeout: 5 }), call({ action: "read", after: 0 }), call({ action: "post", text: "found", sources: [{ file: "a.ts", lines: 3 }] }),
      script({ action: "wait", timeout: 5 }), script({ action: "post", text: "found", sources: [{ file: "a.ts", lines: 3 }] }), fauxAssistantMessage("done")]);
    await coordinator({ action: "add", name: "w", brief: "look", model: spec });
    let results: string[] = [];
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const worker = (await snapshot(runtime)).workers[0]!;
      const { messages } = await (await runtime.harness.conversation(worker.conversationId as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT);
      results = messages.filter((message: any) => message.role === "toolResult").map((message: any) => JSON.stringify(message.content));
      if (worker.status !== "working" && results.length >= 6) break;
    }
    assert.equal(results.length, 6);
    assert.match(results[0]!, /task has no \\"status\\"/);
    assert.match(results[1]!, /wait has no \\"timeout\\"/);
    assert.match(results[2]!, /read has no \\"after\\"/);
    assert.match(results[3]!, /post has no \\"sources\[0\]\.lines\\"/);
    assert.match(results[4]!, /wait has no \\+"timeout\\+"/, "from a script too");
    assert.match(results[5]!, /post has no \\+"sources\[0\]\.lines\\+"/);
    assert.deepEqual((await snapshot(runtime)).messages.map((message) => message.workerId), ["coordinator"], "only the brief is on the board");
  } finally { await on.session_shutdown({ reason: "quit" }, ctx); }
});

test("every action refuses a parameter it does not read, naming it, the action and what the action takes, and changes nothing", async (t) => {
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension } = await import("./board.ts"); const { snapshot } = await import("./swarm-state.ts");
  const s = await swarmOn();
  t.after(() => s.shutdown());
  const verify = ["sha", "verdict", "summary", "text", "sources", "taskId", "failedTaskIds", "checks", "repo"];
  // What each action takes, stated here apart from the code.
  const tables: [string, any, (args: object) => Promise<unknown>, Record<string, string[]>][] = [
    ["coordinator", s.tools.swarm, (args) => s.tools.swarm.execute("id", args, undefined, undefined, s.ctx), {
      add: ["name", "brief", "tasks", "n", "model", "level", "thinking", "tools", "worktree", "repo", "verifySha", "verifyIntegration", "blind", "fork"],
      model: ["name", "model", "level", "thinking"], stop: ["name", "cleanup", "force"], post: ["text", "kind", "sources", "sha", "verdict"],
      read: ["since", "mentionsOnly", "kinds"], wait: ["since", "mentionsOnly", "timeoutMs"], wake: ["wake"], title: ["title"], overview: ["goal", "subtitle", "groups"],
      task: ["items"], plan: ["goal", "members"], integrate: ["branch", "branches", "repo"], verify, finish: [] }],
    ["swarm_read", s.tools.swarm_read, (args) => s.tools.swarm_read.execute("id", args, undefined, undefined, s.ctx), { status: [], models: [], transcript: ["name", "limit", "beforeEntryId", "entryId"] }],
    ["worker", createSwarmExtension({} as any).tools![0], (args) => (createSwarmExtension({} as any).tools![0] as any).execute(args, {}, {}), {
      post: ["text", "kind", "sources", "sha", "verdict"], read: ["since", "mentionsOnly", "kinds"], wait: ["since", "mentionsOnly", "timeoutMs", "reason"], park: ["since", "mentionsOnly", "reason"],
      status: [], verify, task: ["taskId", "taskStatus"] }],
  ];
  s.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", model: s.spec, name: "w", brief: "x" });
  await s.swarmCall({ action: "title", title: "T" });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  await eventually(async () => (await snapshot(runtime)).workers[0]!.status !== "working");
  const before = await snapshot(runtime);
  const error = async (call: Promise<unknown>) => String(await call.then(() => "accepted", (reason) => reason));
  for (const [tool, { parameters }, call, takes] of tables) {
    const all = Object.keys(parameters.properties).filter((name) => name !== "action");
    assert.deepEqual(parameters.properties.action.enum.toSorted(), Object.keys(takes).toSorted(), tool);
    for (const [action, list] of Object.entries(takes)) {
      const tail = " (" + action + " takes " + (list.join(", ") || "no parameters") + ")";
      // All it takes at once, and one field no tool has: only that one is named.
      assert.equal(await error(call({ action, ...Object.fromEntries(list.map((name) => [name, 1])), zz: 1 })), "Error: " + action + ' has no "zz"' + tail, tool + " " + action);
      // Each parameter of the tool that this action does not read.
      for (const name of all.filter((item) => !list.includes(item)))
        assert.equal(await error(call({ action, [name]: 1 })), "Error: " + action + " has no " + JSON.stringify(name) + (action === "post" ? '; put the text in "text"' : "") + tail, tool + " " + action + " " + name);
    }
  }
  // Names every object inherits are no parameters, and no action.
  assert.equal(await error(s.swarmCall({ action: "wake", wake: "all", constructor: 1, toString: 1 })), 'Error: wake has no "constructor", "toString" (wake takes wake)');
  assert.equal(await error(s.swarmCall({ action: "constructor", name: "w" })), 'Error: constructor has no "name" (constructor takes no parameters)');
  // A long name is cut and many are counted, so the error stays short.
  const long = await error(s.swarmCall({ action: "stop", name: "w", ["x".repeat(5000)]: 1, ...Object.fromEntries(Array.from({ length: 40 }, (_item, index) => ["extra" + index, 1])) }));
  assert.equal(long, "Error: stop has no " + JSON.stringify("x".repeat(48) + "…") + ', "extra0", "extra1", "extra2", "extra3" and 36 more (stop takes name, cleanup, force)');
  assert.equal(await error(s.swarmCall({ action: "task", items: [{ id: "a", ["y".repeat(300)]: 1 }] })), "Error: task has no " + JSON.stringify("items[0]." + "y".repeat(39) + "…") + " (task takes items)");
  // A name's control characters and its direction and line marks stay out of the error, at the top and nested; other scripts read as they are.
  const marked = "a\u007fb\u009bc\u202ed\u2028e\u2066f\u2029g\u001bh";
  assert.equal(await error(s.swarmCall({ action: "wake", wake: "all", [marked]: 1, "名前": 1 })), 'Error: wake has no "a b cd ef g h", "名前" (wake takes wake)');
  assert.equal(await error(s.swarmCall({ action: "task", items: [{ id: "a", [marked]: 1 }] })), 'Error: task has no "items[0].a b cd ef g h" (task takes items)');
  assert.equal(await error(s.swarmCall({ action: "stop\u202e\u009b", name: "w" })), 'Error: stop  has no "name" (stop  takes no parameters)');
  // The cut falls between characters, not inside one.
  assert.equal(await error(s.swarmCall({ action: "wake", wake: "all", ["x".repeat(47) + "😀😀"]: 1 })), "Error: wake has no " + JSON.stringify("x".repeat(47) + "😀…") + " (wake takes wake)");
  assert.deepEqual(await snapshot(runtime), before, "no refused call changed anything: the worker runs on, the title stands, nothing was posted");
});

test("integrations of one branch run one after another: a failing one undoes only its own work, and a success means the merge is on the branch", () => integrationRepo(async (repo, git, runtime) => {
  const { execFileSync, spawn } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { integrateBranch, integrationLock } = await import("./workers.ts");
  const branchWith = (name: string, file: string, text: string) => { git("switch", "-qc", name, "main"); writeFileSync(agentJoin(repo, file), text); git("add", file); git("commit", "-qm", name); git("switch", "-q", "main"); };
  branchWith("one", "f", "one");
  branchWith("two", "f", "two");
  await integrateBranch(runtime, repo, undefined, ["one"]);
  const merged = (name: string) => { try { execFileSync("git", ["merge-base", "--is-ancestor", name, "swarm/integration"], { cwd: repo }); return true; } catch { return false; } };
  for (let round = 0; round < 6; round++) {
    branchWith("ok-" + round, "ok-" + round, "x");
    // Started together: one cannot merge, the other can.
    const [bad, good] = await Promise.allSettled(round % 2 ? [integrateBranch(runtime, repo, undefined, ["two"]), integrateBranch(runtime, repo, undefined, ["ok-" + round])] : [integrateBranch(runtime, repo, undefined, ["ok-" + round]), integrateBranch(runtime, repo, undefined, ["two"])].reverse());
    assert.match(String((bad as PromiseRejectedResult).reason), /Merge conflict integrating two/, "round " + round);
    assert.equal(good!.status, "fulfilled", "round " + round + ": " + String((good as PromiseRejectedResult).reason));
    assert.equal(merged("ok-" + round), true, "round " + round + ": reported as merged, and is");
    assert.equal(git("rev-parse", "swarm/integration"), (good as PromiseFulfilledResult<{ headSha: string }>).value.headSha);
  }
  // Another Pi process integrating this branch: this one waits for it.
  const holder = spawn(process.execPath, ["--input-type=module", "-e", 'import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"; import { processLock } from "@earendil-works/chord/workers/child"; const lock = await processLock(process.argv[1], BACKGROUND_CONTEXT); console.log("held"); process.stdin.once("end", () => lock.release()); process.stdin.resume();', integrationLock(git("rev-parse", "--path-format=absolute", "--git-common-dir"), "swarm/integration")], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve, reject) => { holder.stdout.once("data", () => resolve()); holder.once("exit", () => reject(new Error("the lock holder ended"))); });
    branchWith("late", "late", "x");
    let done = false;
    const waiting = integrateBranch(runtime, repo, undefined, ["late"]).then((result) => { done = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual([done, merged("late")], [false, false], "nothing is merged while another process holds the branch");
    holder.stdin.end();
    await waiting;
    assert.equal(merged("late"), true);
  } finally { holder.kill(); }
}));

test("a verify judges with the integration recorded when its checks end, not the one read before them", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-late-")), repo = agentJoin(root, "repo"), marker = agentJoin(root, "go");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", repo); git("-C", repo, "commit", "-q", "--allow-empty", "-m", "base"); git("-C", repo, "branch", "swarm/integration");
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "beside");
  const side = git("-C", repo, "rev-parse", "HEAD");
  const s = await swarmOn(undefined, repo);
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  s.faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", name: "maker", brief: "build" });
  await s.swarmCall({ action: "overview", goal: "g", groups: [{ id: "g", title: "G" }] });
  await s.swarmCall({ action: "task", items: [{ id: "p", group: "g", title: "p", owner: "maker" }, { id: "c", group: "g", title: "c", owner: "maker", parent: "p" }] });
  await s.swarmCall({ action: "task", items: [{ id: "c", status: "done" }] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  // No integration is recorded when the verify starts; one is while its check runs, and the commit is not on it.
  const verify = s.swarmCall({ action: "verify", sha: side, verdict: "pass", summary: "looked", taskId: "p", checks: ['while [ ! -f "' + marker + '" ]; do sleep 0.05; done'] });
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await s.swarmCall({ action: "integrate" });
  writeFileSync(marker, "");
  assert.match((await verify).content[0].text, /does not prove task p as the whole of its parts: the commit is not the head of the integration branch/);
  assert.notEqual((await snapshot(runtime)).tasks!.find((task) => task.id === "p")!.proven, true);
});

test("after a reload the coordinator counts as busy only while Pi is: a run the old instance saw start does not hold posts back", async () => {
  const { default: swarm } = await import("./index.ts"); const { appendMessage, refFor } = await import("./board.ts");
  let idle = true;
  const ctx = { ...context("memory-" + crypto.randomUUID()), isIdle: () => idle, model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, registerShortcut: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
    return { tools, on, sent };
  };
  const old = instance();
  let last = old;
  try {
    await old.tools.swarm.execute("id", { action: "wake", wake: "all" }, undefined, undefined, ctx);
    const runtime = await getDurableRuntime(ctx, "pi-swarm");
    // The run starts, and the reload comes before the old instance hears it settle.
    old.on.agent_start({}, ctx);
    await old.on.session_shutdown({ reason: "reload" }, ctx);
    await old.on.agent_settled({}, ctx);
    await appendMessage(runtime, "Scout", "found it");
    const fresh = last = instance();
    fresh.on.session_start({}, ctx);
    await eventually(() => fresh.sent.length);
    assert.deepEqual([refFor(ctx).busy, fresh.sent.map((text) => /found it/.test(text))], [false, [true]]);
    // A session that starts while Pi runs is busy until that run settles.
    idle = false;
    await fresh.on.session_shutdown({ reason: "reload" }, ctx);
    const third = last = instance();
    third.on.session_start({}, ctx);
    assert.equal(refFor(ctx).busy, true);
  } finally { await last.on.session_shutdown({ reason: "quit" }, ctx); }
});

test("an integration branch named in another letter case is the existing branch where the file system keeps the two as one ref, also when both start together", () => integrationRepo(async (repo, git, runtime) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { integrateBranch, integrationLock } = await import("./workers.ts");
  const branchWith = (name: string, file: string) => { git("switch", "-qc", name, "main"); writeFileSync(agentJoin(repo, file), name); git("add", file); git("commit", "-qm", name); git("switch", "-q", "main"); };
  const merged = (name: string, into: string) => { try { execFileSync("git", ["merge-base", "--is-ancestor", name, into], { cwd: repo }); return true; } catch { return false; } };
  const integrationBranches = () => git("for-each-ref", "--format=%(refname:short)", "refs/heads/swarm").split("\n").filter(Boolean);
  const checkedOut = () => git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("branch refs/heads/swarm/"));
  // As git sets it on macOS and Windows; set here so the test says the same on every file system.
  git("config", "core.ignorecase", "true");
  branchWith("one", "a"); branchWith("ok", "b"); branchWith("more", "c");
  assert.equal(integrationLock("/r/.git", "swarm/Integration"), integrationLock("/r/.git", "swarm/integration"));
  // Neither exists yet: the first to run makes its spelling the branch, and the other merges into that one.
  const names = ["swarm/integration", "swarm/Integration"];
  const both = await Promise.allSettled([integrateBranch(runtime, repo, names[0], ["one"]), integrateBranch(runtime, repo, names[1], ["ok"])]);
  assert.deepEqual(both.map((item) => item.status), ["fulfilled", "fulfilled"], both.map((item) => item.status === "rejected" ? String(item.reason) : "ok").join(" | "));
  const [a, b] = both.map((item) => (item as PromiseFulfilledResult<Awaited<ReturnType<typeof integrateBranch>>>).value);
  const [kept] = integrationBranches(), other = names.find((name) => name !== kept)!;
  assert.deepEqual([integrationBranches(), names.includes(kept!), a!.integration.branch, b!.integration.branch, a!.worktree, checkedOut()], [[kept], true, kept, kept, b!.worktree, ["branch refs/heads/" + kept]]);
  assert.deepEqual([merged("one", kept!), merged("ok", kept!), [a!.headSha, b!.headSha].includes(git("rev-parse", kept!))], [true, true, true]);
  // Later too, with sources or without: the other spelling is the same branch, in the same folder, under the name git lists.
  const later = await integrateBranch(runtime, repo, other, ["more"]), bare = await integrateBranch(runtime, repo, other);
  assert.deepEqual([later.integration.branch, bare.integration.branch, later.worktree, bare.headSha, git("rev-parse", kept!), merged("more", kept!)], [kept, kept, a!.worktree, later.headSha, later.headSha, true]);
  assert.deepEqual([integrationBranches(), checkedOut()], [[kept], ["branch refs/heads/" + kept]]);
}));
test("an integration refuses while a merge is open in the integration folder, names the folder and both ways out, and changes nothing there", () => integrationRepo(async (repo, git, runtime) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, existsSync } = await import("node:fs");
  const { integrateBranch } = await import("./workers.ts");
  const branchWith = (name: string, file: string) => { git("switch", "-qc", name, "main"); writeFileSync(agentJoin(repo, file), name); git("add", file); git("commit", "-qm", name); git("switch", "-q", "main"); };
  const at = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const merged = (name: string) => { try { at(repo, "merge-base", "--is-ancestor", name, "swarm/integration"); return true; } catch { return false; } };
  branchWith("one", "f"); branchWith("two", "f"); branchWith("three", "g"); branchWith("four", "h");
  git("switch", "-qc", "empty", "main"); git("commit", "-q", "--allow-empty", "-m", "empty"); git("switch", "-q", "main");
  const folder = (await integrateBranch(runtime, repo, undefined, ["one"])).worktree!;
  const head = at(folder, "rev-parse", "HEAD");
  const refusal = "Error: Integration worktree " + folder + " has a merge open, left by a Pi that was stopped or started by hand: finish it there, or undo it with git merge --abort, then integrate again";
  const refused = async (status: string, open: string) => {
    assert.equal(at(folder, "status", "--porcelain"), status);
    for (const round of [1, 2]) assert.equal(String(await integrateBranch(runtime, repo, undefined, ["four"]).then(() => "merged", (error) => error)), refusal, "call " + round);
    assert.deepEqual([at(folder, "status", "--porcelain"), at(folder, "rev-parse", "HEAD"), at(folder, "rev-parse", "MERGE_HEAD"), merged("four")], [status, head, at(repo, "rev-parse", open), false]);
  };
  // Cut off between the merge and its commit, with nothing staged: no false merge conflict.
  at(folder, "merge", "--no-ff", "--no-commit", "empty");
  await refused("", "empty");
  at(folder, "merge", "--abort");
  // In a conflict, as a person resolving it by hand leaves it.
  assert.throws(() => at(folder, "merge", "two"));
  await refused("AA f", "two");
  at(folder, "merge", "--abort");
  // With the result staged; finished by hand, it is kept and the next integration merges on top of it.
  at(folder, "merge", "--no-ff", "--no-commit", "three");
  await refused("A  g", "three");
  at(folder, "commit", "-q", "--no-edit");
  await integrateBranch(runtime, repo, undefined, ["four"]);
  assert.deepEqual([merged("three"), merged("four"), merged("two"), merged("empty"), at(folder, "status", "--porcelain")], [true, true, false, false, ""]);
  // A change with no merge open is refused as before, and kept.
  writeFileSync(agentJoin(folder, "note"), "mine");
  await assert.rejects(integrateBranch(runtime, repo, undefined, ["one"]), /has 1 uncommitted file/);
  assert.equal(existsSync(agentJoin(folder, "note")), true);
}));
test("a verify whose verdict is being stored as an integration is recorded judges again with that integration", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { snapshot } = await import("./swarm-state.ts");
  const { integrateBranch } = await import("./workers.ts");
  const root = mkAgentDir(agentJoin(agentTmp(), "swarm-store-")), repo = agentJoin(root, "repo"), marker = agentJoin(root, "go");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", repo); git("-C", repo, "commit", "-q", "--allow-empty", "-m", "base"); git("-C", repo, "branch", "swarm/integration");
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "beside");
  const side = git("-C", repo, "rev-parse", "HEAD");
  const s = await swarmOn(undefined, repo);
  t.after(async () => { await s.shutdown(); rmAgentDir(root, { recursive: true, force: true }); });
  s.faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("ok")));
  await s.swarmCall({ action: "add", name: "maker", brief: "build" });
  await s.swarmCall({ action: "overview", goal: "g", groups: [{ id: "g", title: "G" }] });
  await s.swarmCall({ action: "task", items: [{ id: "p", group: "g", title: "p", owner: "maker" }, { id: "c", group: "g", title: "c", owner: "maker", parent: "p" }] });
  await s.swarmCall({ action: "task", items: [{ id: "c", status: "done" }] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const runtime = await getDurableRuntime(s.ctx, "pi-swarm");
  const verify = s.swarmCall({ action: "verify", sha: side, verdict: "pass", summary: "looked", taskId: "p", checks: ['while [ ! -f "' + marker + '" ]; do sleep 0.05; done'] });
  await new Promise((resolve) => setTimeout(resolve, 300));
  // The integration is recorded after the verify read the board for its verdict and before the verdict is stored.
  const harness = runtime.harness as { commit: (...args: unknown[]) => Promise<unknown> }, commit = harness.commit.bind(harness);
  let first = true;
  harness.commit = async (...args) => { if (first) { first = false; await integrateBranch(runtime, repo); } return commit(...args); };
  t.after(() => { harness.commit = commit; });
  writeFileSync(marker, "");
  assert.match((await verify).content[0].text, /does not prove task p as the whole of its parts: the commit is not the head of the integration branch/);
  const state = await snapshot(runtime);
  assert.notEqual(state.tasks!.find((task) => task.id === "p")!.proven, true);
  assert.equal(state.messages.filter((message) => message.text.startsWith("looked")).length, 1, "the verdict is stored once");
});

test("with a branch folder of another letter case the default integration branch keeps working call after call, in one folder", (t) => integrationRepo(async (repo, git, runtime) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, existsSync } = await import("node:fs");
  const { integrateBranch } = await import("./workers.ts");
  const { snapshot } = await import("./swarm-state.ts");
  if (!existsSync(agentJoin(repo, ".GIT"))) return t.skip("needs a file system that ignores letter case");
  const branchWith = (name: string, file: string) => { git("switch", "-qc", name, "main"); writeFileSync(agentJoin(repo, file), name); git("add", file); git("commit", "-qm", name); git("switch", "-q", "main"); };
  const merged = (name: string, into: string) => { try { execFileSync("git", ["merge-base", "--is-ancestor", name, into], { cwd: repo }); return true; } catch { return false; } };
  const checkedOut = () => git("worktree", "list", "--porcelain").split("\n").filter((line) => /^branch refs\/heads\/swarm\/integration$/i.test(line)).length;
  branchWith("one", "a"); branchWith("ok", "b");
  // Git then lists a new swarm/integration under the folder that exists: Swarm/integration.
  git("branch", "Swarm/mine", "main");
  const first = await integrateBranch(runtime, repo, undefined, ["one"]);
  const second = await integrateBranch(runtime, repo, undefined, ["ok"]);
  const third = await integrateBranch(runtime, repo);
  const fourth = await integrateBranch(runtime, repo, "Swarm/integration");
  const name = first.integration.branch;
  assert.deepEqual([second.integration.branch, third.integration.branch, fourth.integration.branch, second.worktree, checkedOut()], [name, name, name, first.worktree, 1]);
  assert.deepEqual([merged("one", name), merged("ok", name), third.headSha, fourth.headSha, second.integration.baseSha], [true, true, second.headSha, second.headSha, first.integration.baseSha]);
  assert.deepEqual((await snapshot(runtime)).integrations!.map((item) => item.branch), [name]);
}));

test("an integration branch that differs from an existing one in the case of letters outside a to z is refused, also once refs are packed", (t) => integrationRepo(async (repo, git, runtime) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, existsSync } = await import("node:fs");
  const { integrateBranch, integrationLock } = await import("./workers.ts");
  if (!existsSync(agentJoin(repo, ".GIT"))) return t.skip("needs a file system that ignores letter case");
  const branchWith = (name: string, file: string) => { git("switch", "-qc", name, "main"); writeFileSync(agentJoin(repo, file), name); git("add", file); git("commit", "-qm", name); git("switch", "-q", "main"); };
  const merged = (name: string, into: string) => { try { execFileSync("git", ["merge-base", "--is-ancestor", name, into], { cwd: repo }); return true; } catch { return false; } };
  const checkedOut = () => git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("branch refs/heads/swarm/")).length;
  branchWith("one", "a"); branchWith("ok", "b");
  for (const [made, other] of [["swarm/été", "swarm/ÉTÉ"], ["swarm/straße", "swarm/STRASSE"], ["swarm/oσ", "swarm/oς"]] as const) {
    assert.equal(integrationLock("/r/.git", made), integrationLock("/r/.git", other));
    const head = (await integrateBranch(runtime, repo, made, ["one"])).headSha, folders = checkedOut();
    const refusal = "Error: Integration branch " + other + " may be the existing branch " + made + " on this file system, which does not tell letter case apart: use " + made;
    const refused = async () => {
      assert.equal(String(await integrateBranch(runtime, repo, other, ["ok"]).then(() => "merged", (error) => error)), refusal);
      assert.equal(String(await integrateBranch(runtime, repo, other).then(() => "recorded", (error) => error)), refusal);
      assert.deepEqual([git("rev-parse", "refs/heads/" + made), checkedOut(), merged("ok", made)], [head, folders, false]);
    };
    await refused();
    // Packed, the ref is no file: git alone no longer finds it under the other spelling.
    git("pack-refs", "--all");
    await refused();
  }
  await integrateBranch(runtime, repo, "swarm/été", ["ok"]);
  assert.deepEqual([merged("one", "swarm/été"), merged("ok", "swarm/été")], [true, true]);
}));

test("a verify aborted while it reads the integration branch stores nothing", () => integrationRepo(async (repo, git, runtime) => {
  const { verifyCommit } = await import("./board.ts");
  const { integrateBranch } = await import("./workers.ts");
  const { snapshot } = await import("./swarm-state.ts");
  git("branch", "swarm/integration");
  const { headSha } = await integrateBranch(runtime, repo);
  const before = (await snapshot(runtime)).messages.length;
  // Aborted after the checks, as the verify reads the board for the integration.
  const abort = new AbortController(), harness = runtime.harness as { snapshot: (...args: unknown[]) => Promise<unknown> }, read = harness.snapshot.bind(harness);
  let reads = 0;
  harness.snapshot = async (...args) => { const state = await read(...args); if (++reads === 2) abort.abort(); return state; };
  try {
    await assert.rejects(verifyCommit(runtime, { verifier: "coordinator", home: repo, args: { sha: headSha, verdict: "pass", summary: "looked", checks: ["true"] }, signal: abort.signal }), { name: "AbortError" });
  } finally { harness.snapshot = read; }
  assert.equal(reads, 2);
  const state = await snapshot(runtime);
  assert.deepEqual([state.messages.length, state.verifications?.length ?? 0], [before, 0]);
}));
