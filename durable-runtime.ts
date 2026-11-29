import { createHash } from "node:crypto";
import { access, chmod, link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Api, type AssistantMessageEventStream, type Model, type MutableModels, type ProviderStreams } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, type Extension, type Harness as DurableHarness, type Registry, type Storage, type ToolRegistration } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";

/** `settling`: the submissions this process watches, so each has one watcher. */
export type DurableRuntime = { harness: DurableHarness; registry: Registry; models: MutableModels; settling: Set<number> };
type CachedRuntime = DurableRuntime & { sessionId: string; releaseLock: () => Promise<void>; persistent: boolean };
const KEY = Symbol.for("pi-durable-extension.runtimes");
// Opens and closes in flight, process-wide like the runtimes, so an instance started by /reload sees them too.
const pending: Map<string, Promise<CachedRuntime>> = ((globalThis as Record<symbol, any>)[Symbol.for("pi-durable-extension.opening")] ??= new Map());
const closing: Map<string, Promise<void>> = ((globalThis as Record<symbol, any>)[Symbol.for("pi-durable-extension.closing")] ??= new Map());
function runtimes(): Map<string, CachedRuntime> {
  const global = globalThis as typeof globalThis & { [KEY]?: Map<string, CachedRuntime> };
  return (global[KEY] ??= new Map());
}
function syncModels(target: MutableModels, source: ModelRegistry) {
  const groups = new Map<string, Model<Api>[]>();
  for (const model of source.getAll()) groups.set(model.provider, [...(groups.get(model.provider) ?? []), model]);
  for (const provider of target.getProviders()) if (!groups.has(provider.id)) target.deleteProvider(provider.id);
  for (const [id, models] of groups) {
    const upstream = source.getProvider(id);
    const api: ProviderStreams = {
      stream: (model, context, options) => source.stream(model, context, options) as AssistantMessageEventStream,
      streamSimple: (model, context, options) => source.streamSimple(model, context, options),
    };
    target.setProvider(createProvider<Api>({ id, name: upstream?.name ?? id, baseUrl: upstream?.baseUrl, headers: upstream?.headers,
      auth: { apiKey: {
        name: `Pi session auth (${id})`,
        async check() { return models.some((model) => source.hasConfiguredAuth(model)) ? { type: "api_key", source: "Pi session" } : undefined; },
        async resolve() {
          const model = models.find((candidate) => source.hasConfiguredAuth(candidate));
          if (!model) return undefined;
          const result = await source.getApiKeyAndHeaders(model);
          return result.ok ? { auth: { apiKey: result.apiKey, headers: result.headers, baseUrl: result.baseUrl }, env: result.env, source: "Pi session" } : undefined;
        },
      } }, models, api,
    }));
  }
}
function pathFor(ctx: ExtensionContext) {
  const sessionId = ctx.sessionManager.getSessionId();
  const dir = ctx.sessionManager.getSessionDir();
  const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  return { sessionId, path: dir ? join(dir, `pi-swarm-${key}.sqlite`) : `memory:pi-swarm:${sessionId}`, persistent: Boolean(dir) };
}
export async function hasRuntime(ctx: ExtensionContext) {
  const { path, persistent } = pathFor(ctx);
  if (runtimes().has(path) || pending.has(path)) return true;
  if (!persistent) return false;
  try { await access(path); return true; }
  catch (error: any) { if (error.code === "ENOENT") return false; throw error; }
}
export async function getRuntime(ctx: ExtensionContext, extensions: readonly Extension<ToolRegistration>[] = []) {
  const { sessionId, path } = pathFor(ctx);
  let found = runtimes().get(path);
  const closingRuntime = closing.get(path);
  if (closingRuntime) await closingRuntime;
  found = runtimes().get(path);
  if (!found) {
    let opening = pending.get(path);
    if (!opening) { opening = createRuntime(ctx, sessionId, path, extensions); pending.set(path, opening); }
    try { found = await opening; } finally { if (pending.get(path) === opening) pending.delete(path); }
  }
  // A close that began while this open ran is a shutdown: its closer takes this runtime, so it is not reopened.
  const closingAgain = closing.get(path);
  if (closingAgain) { await closingAgain; throw new Error("Durable runtime closed while opening"); }
  if (!found) return getRuntime(ctx, extensions);
  if (found.sessionId !== sessionId) throw new Error("Durable session identity mismatch");
  // An install publishes a new registry, which wakes every call parked at a gate, so only a missing extension is
  // installed. One already there by name stays, also the copy an instance before /reload installed: the guards and the
  // board keep their per-instance state on globalThis, so an earlier copy reaches the live instance.
  for (const extension of extensions) if (!found.registry.snapshot().extension(extension.name)) found.registry.install(extension);
  syncModels(found.models, ctx.modelRegistry); found.harness.resume(); return found;
}
/** Creates `lockPath` exclusively, first removing a lock whose process is gone; returns the open lock file. */
export async function acquireLock(lockPath: string): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return openSync(lockPath, "wx", 0o600); }
    catch (error: any) { if (error.code !== "EEXIST") throw error; }
    const contents = await readFile(lockPath, "utf8").catch((error: any) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (contents === undefined) continue;
    if (!/^\d+$/.test(contents)) throw new Error("Durable runtime lock is incomplete; refusing to remove it");
    const pid = Number(contents);
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Durable runtime lock has an invalid process ID");
    let alive = true;
    try { process.kill(pid, 0); } catch (check: any) { if (check.code === "ESRCH") alive = false; else if (check.code !== "EPERM") throw check; }
    if (alive) throw new Error(`Durable runtime already open for this Pi session (pid ${pid})`);
    // Its process is gone. Removing the lock by path could remove one another reclaimer wrote since it was read, so one
    // reclaimer claims it first: a hard link named after the dead pid, which exists once. The claim holds the lock file
    // it linked, so reading it confirms that file is the dead one; the lock goes before the claim, so a late reclaimer's
    // link finds no lock or a live one.
    const claim = `${lockPath}.${pid}`;
    try { await link(lockPath, claim); }
    catch (error: any) {
      if (error.code === "ENOENT") continue;
      if (error.code === "EEXIST") throw new Error(`Durable runtime lock of exited pid ${pid} is being reclaimed; if no Pi opens this session, remove ${claim}`);
      throw error;
    }
    if (await readFile(claim, "utf8") === contents) await unlink(lockPath);
    await unlink(claim);
  }
  throw new Error("Durable runtime lock keeps changing; try again");
}
async function createRuntime(ctx: ExtensionContext, sessionId: string, path: string, extensions: readonly Extension<ToolRegistration>[]): Promise<CachedRuntime> {
  const { persistent } = pathFor(ctx);
  let releaseLock = async () => {}, storage: Storage | undefined;
  try {
    if (persistent) {
      await mkdir(ctx.sessionManager.getSessionDir(), { recursive: true, mode: 0o700 });
      const lockPath = `${path}.lock`;
      const lock = await acquireLock(lockPath);
      try { writeSync(lock, String(process.pid)); }
      catch (error) { closeSync(lock); await unlink(lockPath); throw error; }
      closeSync(lock);
      releaseLock = async () => {
        const pid = Number(await readFile(lockPath, "utf8").catch(() => ""));
        if (pid === process.pid) await unlink(lockPath).catch((error: any) => { if (error.code !== "ENOENT") throw error; });
      };
      const file = await open(path, "a", 0o600);
      await file.close();
      await chmod(path, 0o600);
      storage = await openNodeSqliteStorage(path, { busyTimeoutMs: 5000 });
    } else storage = new MemoryStorage();
    const registry = createRegistry(); for (const extension of extensions) registry.install(extension);
    // A failed run hands the messages queued behind it (peers' posts steered at a busy worker) to the next run, so
    // nothing a peer sent waits for an input that may never come, with its worker shown as busy.
    const models = createModels(); syncModels(models, ctx.modelRegistry);
    const harness = await Harness.open(storage, { models: () => models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? ctx.cwd }), settings: { restartLimit: 3, afterFailedRun: "continue" } }, BACKGROUND_CONTEXT);
    const runtime = { harness, registry, models, sessionId, releaseLock, persistent, settling: new Set<number>() };
    runtimes().set(path, runtime); harness.resume(); return runtime;
  } catch (error) { await storage?.close(BACKGROUND_CONTEXT).catch(() => {}); await releaseLock(); throw error; }
}
/** Whether `runtime` is still the open one for this session, so a caller racing a shutdown does not keep a closed one. */
export function isOpen(ctx: ExtensionContext, runtime: DurableRuntime) { const { path } = pathFor(ctx); return runtimes().get(path) === runtime && !closing.has(path); }
export async function closeRuntime(ctx: ExtensionContext) {
  const { path } = pathFor(ctx);
  const alreadyClosing = closing.get(path);
  if (alreadyClosing) return alreadyClosing;
  const found = runtimes().get(path), opening = pending.get(path);
  if (!found && !opening) return;
  // Registered before any await, so an open that finishes meanwhile sees the close and waits for it.
  const closingRuntime = (async () => {
    const runtime = found ?? await opening!.catch(() => undefined);
    if (!runtime) return;
    if (runtimes().get(path) === runtime) runtimes().delete(path);
    try { await runtime.harness.close(BACKGROUND_CONTEXT); }
    finally { await runtime.releaseLock(); }
  })().finally(() => closing.delete(path));
  closing.set(path, closingRuntime);
  await closingRuntime;
}
