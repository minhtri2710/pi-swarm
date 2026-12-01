import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { closeDurableRuntime, getDurableRuntime, hasDurableRuntime } from "./durable-runtime.ts";

const TestState = defineDoc<{ value: number }>({ kind: "swarm.runtime-test", version: 1, scope: "session", initial: () => ({ value: 0 }), checkpointWhen: () => false });

const abortableHang = (_c: unknown, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
  if (options?.signal?.aborted) { reject(new Error("aborted")); return; }
  options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
});

function context(sessionId: string) {
  return {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "" },
    modelRegistry: { getAll: () => [], getProvider: () => undefined },
  } as any;
}

test("no-session runtime uses memory storage and shares concurrent opens", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false);
  const [first, second] = await Promise.all([getDurableRuntime(ctx, "pi-swarm"), getDurableRuntime(ctx, "pi-swarm")]);
  assert.equal(first.harness, second.harness);
  assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), true);
  await first.harness.commit(async (tx) => { (await tx.doc(TestState)).value = 7; }, BACKGROUND_CONTEXT);
  assert.equal((await second.harness.snapshot(TestState, BACKGROUND_CONTEXT))?.value, 7);
  await closeDurableRuntime(ctx, "pi-swarm");
  assert.equal(await hasDurableRuntime(ctx, "pi-swarm"), false);
});

test("a worker's board wait parks across a restart until a post wakes it", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { appendMessage, createSwarmExtension, snapshot, Swarm } = await import("./index.ts");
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
    // A registered worker, so its wait is a named one: a post on its channel wakes it without naming it.
    await harness.commit(async (tx) => { (await tx.doc(Swarm)).workers.push({ id: "w1", name: "Scout", model: "m", thinking: "off", brief: "b", conversationId: worker.id, submissionId: 0, status: "waiting" }); }, BACKGROUND_CONTEXT);
    const submissionId = (await worker.submit({ type: "input", content: "wait for the board" }, BACKGROUND_CONTEXT)).id;
    while (!(await harness.inspect(BACKGROUND_CONTEXT)).tasks.some((task) => task.record.state.status === "sleeping")) await new Promise((resolve) => setTimeout(resolve, 10));
    await harness.close(BACKGROUND_CONTEXT);
    harness = await open();
    await appendMessage(ref.value, "coordinator", "main", "go ahead");
    const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
    assert.equal((await submission!.wait(BACKGROUND_CONTEXT)).status, "done");
    const resumed = (await harness.conversation(worker.id, BACKGROUND_CONTEXT))!;
    assert.match(JSON.stringify((await resumed.context(BACKGROUND_CONTEXT)).messages), /go ahead/);
    // A wait whose message is already on the board returns at once, without parking.
    faux.appendResponses([fauxAssistantMessage(fauxToolCall("swarm", { action: "wait", since: 0 }), { stopReason: "toolUse" }), fauxAssistantMessage("seen")]);
    assert.equal((await (await resumed.submit({ type: "input", content: "read" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(JSON.stringify((await resumed.context(BACKGROUND_CONTEXT)).messages).match(/#1 @main coordinator: go ahead/g)?.length, 2);
    assert.equal((await snapshot(ref.value)).sequence, 1);
    await harness.close(BACKGROUND_CONTEXT);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("add refuses review and testCommand without pi-guards, and installs its guards in the worker's harness", async () => {
  const { default: swarm } = await import("./index.ts");
  const key = Symbol.for("pi-guards.host");
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "medium", modelRegistry: { getAll: () => [], getProvider: () => undefined, find: () => undefined, hasConfiguredAuth: () => false } };
  const add = (params: object) => tools.swarm.execute("id", { action: "add", name: "w", brief: "b", ...params }, undefined, undefined, ctx);
  delete (globalThis as any)[key];
  await assert.rejects(add({ review: true }), /pi-guards/);
  await assert.rejects(add({}), /unknown or unauthenticated/);
  // pi-guards arriving while the runtime stays open, as after a /reload that added it: its guards still join.
  const opened: string[] = [];
  (globalThis as any)[key] = { version: 1, extensions: (host: string) => [{ name: `guard-for-${host}` }], init: () => undefined, opened: (host: string) => opened.push(host), closed: () => {} };
  await assert.rejects(add({ review: true }), /unknown or unauthenticated/);
  assert.deepEqual(opened, ["swarm"]);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  assert.ok(runtime.registry.snapshot().extension("guard-for-swarm"));
  delete (globalThis as any)[key];
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("after a reload a worker's post reaches the live coordinator, not the reloaded-away instance", async () => {
  const { default: swarm, snapshot, Swarm } = await import("./index.ts");
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} } };
  // An instance whose pi Pi has invalidated throws on every call, as after /reload.
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    const pi = { stale: false, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}),
      sendMessage: (message: { content: string }) => { if (pi.stale) throw new Error("This extension ctx is stale after session replacement or reload."); sent.push(message.content); } };
    swarm(pi as any);
    return { pi, tools, on, sent };
  };
  const old = instance();
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  await old.tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
  await old.on.session_shutdown({ reason: "reload" }, ctx);
  old.pi.stale = true;
  const fresh = instance();
  await fresh.tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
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
  const { appendMessage, createSwarmExtension, Swarm } = await import("./index.ts");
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
    if (args[0] === Swarm && ++reads === 2) { posted = appendMessage(ref.value, "coordinator", "main", "@scout here it is"); await posted; }
    return value;
  };
  await (await worker.submit({ type: "input", content: "wait" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  await posted;
  // Once: as the wait's result, not also as a steer.
  assert.equal(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).match(/here it is/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a worker added before pi-guards arrives gets its guards once they are installed", async () => {
  const { default: swarm } = await import("./index.ts");
  const { createModels, fauxProvider } = await import("@earendil-works/pi-ai");
  const { defineExtension } = await import("@earendil-works/pi-durable");
  const key = Symbol.for("pi-guards.host");
  delete (globalThis as any)[key];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => abortableHang) as never);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const early = (await runtime.harness.snapshot((await import("./index.ts")).Swarm, BACKGROUND_CONTEXT))!.workers[0];
  // pi-guards arrives while the runtime stays open.
  (globalThis as any)[key] = { version: 1, extensions: () => [defineExtension({ name: "guard-late" })], init: () => undefined, opened: () => {}, closed: () => {}, pending: () => [] };
  await tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
  const agent = await (await runtime.harness.conversation(early.conversationId as never, BACKGROUND_CONTEXT))!.agent(BACKGROUND_CONTEXT);
  assert.ok(agent.extensions.some((extension) => extension.name === "guard-late"));
  delete (globalThis as any)[key];
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a worker is recorded with its conversation: a refused add creates none, and a brief not yet sent goes out at the next session start", async () => {
  const { default: swarm, Swarm } = await import("./index.ts");
  const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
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

test("a worker whose run fails with a peer's message queued answers that message instead of staying busy", async () => {
  const { default: swarm, Swarm } = await import("./index.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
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
  while (faux.state.callCount < 1) await new Promise((resolve) => setTimeout(resolve, 10));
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

test("a post after a wait's deadline, before its wake reads the board, reaches the worker once", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension, Swarm } = await import("./index.ts");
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
  const idle = async () => { while ((await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === worker.id && record.state.status !== "terminal")) await new Promise((resolve) => setTimeout(resolve, 20)); };
  await idle();
  assert.equal(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).match(/here it is/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a mention posted right after another post woke a worker's wait reaches the worker once", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension, Swarm } = await import("./index.ts");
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
  while (!(await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.state.status === "sleeping")) await new Promise((resolve) => setTimeout(resolve, 10));
  // The first post wakes the wait; the second lands before the wake reads the board.
  const tool = board.tools![0] as any, post = (text: string) => tool.execute({ action: "post", text }, { conversationId: coordinator.id, taskId: -1 }, BACKGROUND_CONTEXT);
  await Promise.all([post("first"), post("@scout urgent")]);
  await run.wait(BACKGROUND_CONTEXT);
  while ((await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === worker.id && record.state.status !== "terminal")) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(JSON.stringify((await worker.context(BACKGROUND_CONTEXT)).messages).match(/@scout urgent/g)?.length, 1);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a mention a wait took over reaches the worker when the wait is aborted before returning it", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension, Swarm } = await import("./index.ts");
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
  while (!(await sleeping())) await new Promise((resolve) => setTimeout(resolve, 10));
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
  while ((await harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.conversationId === worker.id && record.state.status !== "terminal")) await new Promise((resolve) => setTimeout(resolve, 20));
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
  const { default: swarm, refFor } = await import("./index.ts");
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  await tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
  const ref = refFor(ctx);
  const racing = tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
  await on.session_shutdown({ reason: "quit" }, ctx);
  await assert.rejects(racing, /closed/);
  assert.equal(ref.value, undefined);
});

test("a failed open closes its storage and releases the lock; a lock left by a dead process is reclaimed", async () => {
  const { mkdtemp, readdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { Harness } = await import("@earendil-works/pi-durable");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-lock-"));
  const ctx = { ...context(`disk-${crypto.randomUUID()}`), sessionManager: { getSessionId: () => "disk", getSessionDir: () => dir } };
  const real = Harness.open;
  let storage: any;
  try {
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects(getDurableRuntime(ctx, "pi-swarm"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
    // A lock whose process has exited.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const sqlite = (await readdir(dir)).find((name) => name.endsWith(".sqlite"))!;
    await writeFile(join(dir, `${sqlite}.lock`), String(dead));
    await getDurableRuntime(ctx, "pi-swarm");
    await closeDurableRuntime(ctx, "pi-swarm");
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
  } finally {
    (Harness as any).open = real;
    await rm(dir, { recursive: true, force: true });
  }
});

test("reclaiming a dead process's lock does not remove the lock another Pi reclaimed meanwhile", async () => {
  const { mkdtemp, readdir, readFile, rm, writeFile } = await import("node:fs/promises");
  const { unlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { acquireLock } = await import("./session-lock.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-lock-")), lockPath = join(dir, "s.sqlite.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!, kill = process.kill;
  try {
    await writeFile(lockPath, String(dead));
    // Between this opener's read and its removal, another Pi (here: this pid, alive) reclaims the lock.
    (process as any).kill = (pid: number, signal?: number) => { if (pid === dead) { unlinkSync(lockPath); writeFileSync(lockPath, String(process.pid)); } return kill.call(process, pid, signal); };
    await assert.rejects(acquireLock(lockPath), /already open/);
    assert.equal(await readFile(lockPath, "utf8"), String(process.pid));
    assert.deepEqual(await readdir(dir), ["s.sqlite.lock"]);
  } finally {
    (process as any).kill = kill;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a post from a conversation that is no swarm worker is refused", async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { createModels } = await import("@earendil-works/pi-ai");
  const { createSwarmExtension, snapshot } = await import("./index.ts");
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
  const { default: swarm, Waiters } = await import("./index.ts");
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  faux.setResponses(Array.from({ length: 4 }, () => abortableHang) as never);
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  await runtime.harness.commit(async (tx) => { (await tx.doc(Waiters)).waiters.push({ taskId: 99, cursor: 0, name: "early", returned: true }, { taskId: 98, cursor: 0, name: "other", returned: true }); }, BACKGROUND_CONTEXT);
  await tools.swarm.execute("id", { action: "stop", name: "early" }, undefined, undefined, ctx);
  assert.deepEqual((await runtime.harness.snapshot(Waiters, BACKGROUND_CONTEXT))!.waiters.map((waiter) => waiter.name), ["other"]);
  // pi-orchestrator stops the workers its plan dispatched through the published host: by id, and only those.
  const { Swarm } = await import("./index.ts");
  const added = await tools.swarm.execute("id", { action: "add", name: "late", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  await tools.swarm.execute("id", { action: "add", name: "kept", brief: "b", model: `${model.provider}/${model.id}` }, undefined, undefined, ctx);
  await (globalThis as any)[Symbol.for("pi-swarm.host")].cancel(ctx, [added.details.id]);
  assert.deepEqual((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers.map((worker) => `${worker.name} ${worker.status}`), ["early stopped", "late stopped", "kept working"]);
  await on.session_shutdown({ reason: "quit" }, ctx);
});

test("a worker's board read in one session does not show another session's board", async () => {
  const { default: swarm, Swarm } = await import("./index.ts");
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {};
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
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
  const read = await tool.execute({ action: "read" }, { conversationId: 777, taskId: -1 }, BACKGROUND_CONTEXT);
  assert.match(read.output[0].text, /plan for a/);
  assert.doesNotMatch(read.output[0].text, /secret of b/);
  await first.on.session_shutdown({ reason: "quit" }, a);
  await second.on.session_shutdown({ reason: "quit" }, b);
});

test("on session start a stopped worker that still runs is aborted, and a wait cut off before parking hands back its posts", async () => {
  const { default: swarm, Swarm, Waiters } = await import("./index.ts");
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel();
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  // The stopped worker's run lasts until aborted.
  const hang = (_c: unknown, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  faux.setResponses([hang, fauxAssistantMessage("idle"), fauxAssistantMessage("got it")] as never);
  const spec = `${model.provider}/${model.id}`;
  await tools.swarm.execute("id", { action: "add", name: "gone", brief: "b", model: spec }, undefined, undefined, ctx);
  while (faux.state.callCount < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await tools.swarm.execute("id", { action: "add", name: "early", brief: "b", model: spec }, undefined, undefined, ctx);
  const runtime = await getDurableRuntime(ctx, "pi-swarm");
  const workers = async () => (await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.workers;
  while ((await workers()).find((item) => item.name === "early")!.status !== "waiting") await new Promise((resolve) => setTimeout(resolve, 10));
  // As left by a restart: a stop cut off before its abort, and a wait whose task ended before it parked, with a post.
  await runtime.harness.commit(async (tx) => {
    const state = await tx.doc(Swarm);
    state.workers.find((item) => item.name === "gone")!.status = "stopped";
    state.messages.push({ seq: 1, id: "m1", workerId: "coordinator", channel: "main", text: "@early here it is", mentions: ["early"], timestamp: "" });
    state.sequence = 1;
    (await tx.doc(Waiters)).waiters.push({ taskId: 999999, cursor: 0, name: "early", held: [1] });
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
  const { default: swarm, snapshot } = await import("./index.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  delete (globalThis as any)[Symbol.for("pi-guards.host")];
  const faux = fauxProvider(), model = faux.getModel(), spec = `${model.provider}/${model.id}`;
  const tools: Record<string, any> = {}, on: Record<string, Function> = {};
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: () => {} } as any);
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
    // A repository whose parent takes no writes: the error names the place the worktree needs.
    const { chmod } = await import("node:fs/promises");
    const locked = join(plain, "locked"), inner = join(locked, "repo");
    await mkdir(inner, { recursive: true });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", "init", "-q"], { cwd: inner });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "chore: init"], { cwd: inner });
    await chmod(locked, 0o555);
    try { await assert.rejects(tools.swarm.execute("id", { action: "add", name: "stuck", brief: "b", model: spec, worktree: true }, undefined, undefined, ctxFor(inner)), /write access beside the repository/); }
    finally { await chmod(locked, 0o755); }
    const added = await tools.swarm.execute("id", { action: "add", name: "tree", brief: "b", model: spec, worktree: true }, undefined, undefined, ctx);
    const { branch, cwd } = added.details, runtime = await getDurableRuntime(ctx, "pi-swarm");
    assert.match(branch, /^swarm\/tree-[0-9a-f]{8}$/);
    assert.ok((await stat(cwd)).isDirectory());
    assert.equal(cwd, join(`${repo}.swarm-worktrees`, branch.slice("swarm/".length), "pkg"));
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
    assert.match(git("branch", "--list", "swarm/*"), /swarm\/tree-/);
    assert.ok(git("worktree", "list", "--porcelain").includes(`branch refs/heads/${branch}`));
    assert.equal((await snapshot(runtime)).workers[0].branch, branch);
    // A worktree under .git would make pi-guards ask a person for every edit the worker makes.
    let fileRisk: ((tool: string, path: string, cwd?: string) => string | undefined) | undefined;
    try { ({ fileRisk } = await import("../pi-guards/risk.ts")); } catch { t.diagnostic("pi-guards is not a sibling of this checkout"); }
    if (fileRisk) assert.equal(fileRisk("edit", join(cwd, "src.ts"), cwd), undefined);
  } finally {
    await on.session_shutdown?.({ reason: "quit" }, ctxFor(join(repo, "pkg")));
    await rm(`${repo}.swarm-worktrees`, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
    await rm(plain, { recursive: true, force: true });
  }
});

test("a worker's post answering the coordinator's wait is not also sent as a follow-up turn", async () => {
  const { default: swarm, Swarm } = await import("./index.ts");
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider(), model = faux.getModel();
  // The session's registry: each swarm call syncs the runtime's models from it.
  const registry = { getAll: () => [model], getProvider: () => undefined, find: () => model, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), model: undefined, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {} }, modelRegistry: registry };
  const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
  swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
  await tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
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
  assert.match((await waited).content[0].text, /#1 @main Scout: found it/);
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
  assert.match(sent[0], /#4 from Scout on @main:\nfourth\n\nSwarm board #5 from Scout on @main:\nfifth/);
  assert.doesNotMatch(sent[0], /third/);
  await on.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  assert.equal((await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT))!.delivered, 5);
  // A post landing between two of the coordinator's waits comes back from the next wait, so none is left for a later turn.
  on.agent_start({}, ctx);
  await post("between waits");
  assert.match((await tools.swarm.execute("id", { action: "wait", timeoutMs: 1000 }, undefined, undefined, ctx)).content[0].text, /^#6 @main Scout: between waits$/);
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
  const { default: swarm, appendMessage } = await import("./index.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-deliver-"));
  const ctx = { ...context("disk"), sessionManager: { getSessionId: () => `disk-${crypto.randomUUID()}`, getSessionDir: () => dir }, hasUI: false, ui: { setStatus: () => {} } };
  const id = ctx.sessionManager.getSessionId();
  ctx.sessionManager.getSessionId = () => id;
  const instance = () => {
    const tools: Record<string, any> = {}, on: Record<string, Function> = {}, sent: string[] = [];
    swarm({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: () => {}, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: { content: string }) => { sent.push(message.content); } } as any);
    return { tools, on, sent };
  };
  const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10)); };
  try {
    const first = instance();
    await first.tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
    first.on.agent_start({}, ctx);
    await appendMessage(await getDurableRuntime(ctx, "pi-swarm"), "Scout", "main", "held over");
    await first.on.session_shutdown({ reason: "quit" }, ctx);
    assert.deepEqual(first.sent, []);
    const second = instance();
    second.on.session_start({}, ctx);
    await until(() => second.sent.length > 0);
    assert.equal(second.sent.length, 1);
    assert.match(second.sent[0], /#1 from Scout on @main:\nheld over/);
    await second.on.session_shutdown({ reason: "quit" }, ctx);
    const third = instance();
    third.on.session_start({}, ctx);
    await third.tools.swarm.execute("id", { action: "status" }, undefined, undefined, ctx);
    await third.on.agent_settled({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(third.sent, []);
    await third.on.session_shutdown({ reason: "quit" }, ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
