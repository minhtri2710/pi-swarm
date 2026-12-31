import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { processLock } from "@earendil-works/chord/workers/child";
import { type CompactionSettings, type ConversationId, type Tx, type ToolRegistration } from "@earendil-works/pi-durable";
import { selectWorkerTools } from "@minhtri2710/pi-durable-shared/worker-tools";
import { type WorkerCodemode } from "@minhtri2710/pi-durable-shared/worker-codemode";
import { resolveModel } from "@minhtri2710/pi-durable-shared/model";
import { resolveLevel, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { createWorktree, worktreesDir } from "@minhtri2710/pi-durable-shared/worktree";
import { projectRulesBlock, workerAgentOptions } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { checkWorkerName, coordinatorDigest, groupOf, pickIntegration, workerInstructions, type IntegrationState } from "./swarm-utils.ts";
import { addWorktree, branchExists, foldBranch, listedBranch, checkBranchName, createDetachedWorktree, findWorktreeForBranch, git, gitDirOf, integrationHeads, repoTopOf, resolveCommit, resolveRepoDir, runGit, runGitWith } from "./swarm-git.ts";
import { MAX_WORKERS, SHA_RE, Swarm, type SwarmState, type Waiter, Waiters, type WorkerRecord, detached, snapshot } from "./swarm-state.ts";
import { admitBrief, appendMessage, applyWaiters, ensureMonitor, refFor, refs, settleWorker } from "./board.ts";

/** Starting, stopping and cleaning up swarm workers, and integrating their branches. */
/** The process lock one integration of `branch` in the repository of `gitDir` holds. */
export const integrationLock = (gitDir: string, branch: string) => `pi-swarm.integrate:${gitDir}:${foldBranch(branch)}`;
/**
 * Integrates `branches` into `branch` inside an isolated worktree so the main working copy is never dirtied. One call
 * at a time per repository and branch, in this process and across Pi processes: the next waits, so a failed merge
 * resets only what it did itself and a reported head is the branch's.
 */
export async function integrateBranch(runtime: DurableRuntime, cwd: string, branchArg?: string, branches?: readonly string[], signal?: AbortSignal, repo?: string) {
  const branch = branchArg?.trim() || "swarm/integration";
  checkBranchName(branch);
  const { repoTop } = await resolveRepoDir(cwd, repo, "integrate", signal);
  await runGitWith(repoTop, ["rev-parse", "--verify", "-q", "HEAD"], { signal }).catch(() => { throw new Error("integrate needs a git repository with at least one commit"); });
  const gitDir = await gitDirOf(repoTop, signal);
  const lock = await processLock(integrationLock(gitDir, branch), signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT);
  try { return await integrateLocked(runtime, cwd, { asked: branch, repoTop, gitDir }, branches, signal); }
  finally { await lock.release(); }
}
/** Whether a merge was started in the checkout `dir` and neither committed nor undone. */
const mergeOpen = (dir: string, signal?: AbortSignal) => runGitWith(dir, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { signal }).then(() => true, (error) => {
  if (error.code === 1) return false;
  throw error;
});
async function integrateLocked(runtime: DurableRuntime, cwd: string, { asked, repoTop, gitDir }: { asked: string; repoTop: string; gitDir: string }, branches?: readonly string[], signal?: AbortSignal) {
  const gitAt = (dir: string, ...args: string[]) => runGitWith(dir, args, { signal });
  // Everything below names the branch as git lists it: see `listedBranch`.
  const listed = await listedBranch(repoTop, asked, signal), exists = listed !== undefined;
  let branch = listed ?? asked;
  // The base belongs to one branch of one repository; another branch or repository starts its own.
  const known = (await snapshot(runtime)).integrations?.find((item) => item.gitDir === gitDir);
  const prev = known?.branch === branch ? known : undefined;
  /** Keeps `integration` as its repository's one integration, replacing any earlier one of that repository. */
  const record = (integration: IntegrationState) =>
    runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(Swarm);
      doc.integrations = [...(doc.integrations ?? []).filter((item) => item.gitDir !== gitDir).map((item) => ({ ...item })), integration];
    }, BACKGROUND_CONTEXT);
  const list = (branches ?? []).map((item) => item.trim()).filter(Boolean);
  if (!list.length) {
    const headSha = exists ? await gitAt(repoTop, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`) : await gitAt(repoTop, "rev-parse", "HEAD");
    const baseSha = prev?.baseSha ?? headSha;
    const integration: IntegrationState = { gitDir, repo: repoTop, branch, baseSha, updatedAt: new Date().toISOString() };
    await record(integration);
    const notice = exists ? `Integration branch ${branch} of ${repoTop} at ${headSha}`
      : `Integration branch ${branch} of ${repoTop} does not exist yet; ${prev ? `kept ${baseSha} as its recorded base` : `recorded HEAD ${headSha} as its base`}`;
    const posted = await appendMessage(runtime, "coordinator", notice, undefined, { kind: "contract", sha: headSha });
    return { integration, headSha, message: posted.message, missingBranch: !exists };
  }
  const sources = [];
  for (const src of list) {
    checkBranchName(src);
    const sha = await gitAt(repoTop, "rev-parse", "--verify", `refs/heads/${src}^{commit}`).catch(() => { throw new Error(`Branch not found: ${src}`); });
    sources.push({ src, sha });
  }
  let existingWt = await findWorktreeForBranch(repoTop, branch, signal);
  if (existingWt && !await stat(existingWt.path).then(() => true, () => false)) {
    // A folder deleted by hand stays registered, and holds the branch, until git prunes it.
    await gitAt(repoTop, "worktree", "prune");
    existingWt = await findWorktreeForBranch(repoTop, branch, signal);
  }
  const sessionTop = existingWt && await repoTopOf(cwd, signal);
  const existingPath = existingWt && await realpath(existingWt.path);
  if (existingWt && (existingWt.primary || existingPath === await realpath(repoTop) || (sessionTop && existingPath === await realpath(sessionTop)))) {
    throw new Error(`Integration branch ${branch} is checked out in the primary or session working copy; use another branch name`);
  }
  // A worker can switch branches after it starts. Protect the checkout git would actually write to.
  if (existingPath) {
    for (const worker of (await snapshot(runtime)).workers) {
      const checkout = worker.treePath ?? worker.repo;
      if (worker.status === "stopped" || !checkout) continue;
      const path = await realpath(checkout).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (path === existingPath) throw new Error(`Integration branch ${branch} is checked out by active worker ${worker.name}; use another branch name`);
    }
  }
  let wtPath = existingWt?.path, createdWt = false;
  if (!wtPath) {
    wtPath = join(await worktreesDir(repoTop, "swarm", signal), `integration-${randomUUID().slice(0, 8)}`);
    if (exists) await addWorktree(repoTop, wtPath, [wtPath, branch], signal);
    else {
      const head = await gitAt(repoTop, "rev-parse", "HEAD");
      // Made first and then asked for: beside a folder of another case git lists it under that folder's spelling.
      await gitAt(repoTop, "branch", "--no-track", branch, head);
      branch = await listedBranch(repoTop, branch, signal) ?? branch;
      await addWorktree(repoTop, wtPath, [wtPath, branch], signal, { name: branch, head });
    }
    createdWt = true;
  }
  // The lock shows that no integration runs, not whose merge this is: a person may be resolving a conflict here.
  if (!createdWt && await mergeOpen(wtPath, signal)) throw new Error(`Integration worktree ${wtPath} has a merge open, left by a Pi that was stopped or started by hand: finish it there, or undo it with git merge --abort, then integrate again`);
  const dirty = (await gitAt(wtPath, "status", "--porcelain")).split("\n").filter(Boolean).length;
  if (dirty) throw new Error(`Integration worktree ${wtPath} has ${dirty} uncommitted file${dirty === 1 ? "" : "s"}`);
  const startSha = await gitAt(wtPath, "rev-parse", "HEAD");
  const baseSha = prev?.baseSha ?? startSha;
  for (const { src, sha } of sources) {
    try {
      await gitAt(wtPath, "merge", "--no-overwrite-ignore", "--no-squash", "--commit", "--no-edit", sha);
      if (await mergeOpen(wtPath, signal) || await gitAt(wtPath, "status", "--porcelain")) throw new Error("Merge left an unfinished or dirty checkout");
      await gitAt(wtPath, "merge-base", "--is-ancestor", sha, "HEAD");
    } catch (error) {
      await runGit(wtPath, "merge", "--abort").catch(() => {});
      // Unlike --hard, --merge leaves unrelated local changes alone and refuses to overwrite them.
      await runGit(wtPath, "reset", "--merge", startSha).catch(() => {});
      if (createdWt) {
        await runGit(repoTop, "worktree", "remove", "--force", wtPath).catch(() => {});
        await runGit(repoTop, "worktree", "prune").catch(() => {});
        if (!exists) await runGit(repoTop, "branch", "-D", branch).catch(() => {});
      }
      const err = error as { stderr?: string; stdout?: string; message?: string };
      const detail = (err.stderr || err.stdout || err.message || String(error)).replace(/\s+/g, " ").trim();
      throw new Error(`Merge conflict integrating ${src} into ${branch}: ${detail}`);
    }
  }
  const headSha = await gitAt(wtPath, "rev-parse", "HEAD");
  const integration: IntegrationState = { gitDir, repo: repoTop, branch, baseSha, updatedAt: new Date().toISOString() };
  await record(integration);
  const posted = await appendMessage(runtime, "coordinator", `Integration branch ${branch} of ${repoTop} at ${headSha} (merged: ${list.join(", ")})`, undefined, { kind: "contract", sha: headSha });
  return { integration, headSha, worktree: wtPath, message: posted.message };
}
/** Throws when `name` would make an @group ambiguous: it is the group base of an active worker, or its own group base is an active worker's name. */
function checkGroupClash(name: string, active: readonly string[]) {
  const lower = name.toLowerCase(), base = groupOf(lower);
  const clash = active.find((other) => groupOf(other) === lower || (base !== undefined && other.toLowerCase() === base));
  if (clash) throw new Error(`Worker name ${name} collides with worker ${clash}: @group names must stay unambiguous`);
}
export type AddParams = { model?: string; level?: TaskLevel; thinking?: ModelThinkingLevel; worktree?: boolean; repo?: string; verifySha?: string; verifyIntegration?: boolean; blind?: boolean; fork?: string; tools?: ToolRegistration[] };
/** The latest messages of the coordinator's session, as bounded untrusted text for a worker forked from it. */
const coordinatorContext = (ctx: ExtensionContext) => coordinatorDigest(ctx.sessionManager.getBranch() as never);
/**
 * Creates one worker: its worktree if asked, then its conversation, recorded in the creating commit so a refused add
 * leaves none. A `fork` starts it from a copy of a peer's conversation, or from a digest of the coordinator's session.
 * Brief and start are the caller's, once every worker of a batch exists.
 */
/**
 * The model and thinking a new worker gets: a named model over the level's least busy available one over the session's;
 * the record keeps the result, so a restart reuses it. Throws for a model that is unknown or unauthenticated. A level's
 * pick counts as load (`reserve`) unless the caller reserves it itself, as a plan does until it starts.
 */
export function workerModel(ctx: ExtensionContext, params: Pick<AddParams, "model" | "level" | "thinking">, reserve = true) {
  const level = params.model ? undefined : resolveLevel(ctx.modelRegistry, params.level, undefined, { reserve });
  const modelSpec = params.model ?? level?.spec ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "");
  return { modelSpec, model: resolveModel(ctx.modelRegistry, modelSpec), thinking: params.thinking ?? level?.thinking ?? ctx.thinkingLevel ?? "medium", fromLevel: level !== undefined };
}
async function addWorker(
  runtime: DurableRuntime,
  ctx: ExtensionContext,
  compaction: CompactionSettings | undefined,
  codemode: WorkerCodemode,
  params: AddParams,
  name: string,
  brief: string,
  state: readonly WorkerRecord[],
  batch: string,
  signal?: AbortSignal
) {
  const { modelSpec, model, thinking } = workerModel(ctx, params);
  const id = randomUUID().slice(0, 8), anchor = ctx.sessionManager.getLeafId(),
    record: WorkerRecord = {
      id,
      name,
      batch,
      ...(anchor ? { anchor } : {}),
      ...(params.blind ? { blind: true as const } : {}),
      model: modelSpec,
      thinking,
      brief,
      conversationId: 0,
      submissionId: 0,
      status: "working",
      startedAt: new Date().toISOString()
    };
  const parent = params.fork && params.fork.toLowerCase() !== "coordinator" ? state.find((item) => item.name.toLowerCase() === params.fork!.toLowerCase() && item.status !== "stopped") : undefined;
  if (params.fork && params.fork.toLowerCase() !== "coordinator" && !parent) throw new Error(`fork names no active worker: ${params.fork}`);
  // A verifyIntegration item comes here as the integration head's verifySha (see `verifyTargets`).
  const targetSha = params.verifySha, verifyRepo = params.repo;
  const resolvedRepo = (params.worktree || params.repo) && !targetSha
    ? await resolveRepoDir(ctx.cwd, params.repo, params.worktree ? "worktree" : "repo", signal)
    : undefined;
  const detached = targetSha ? await createDetachedWorktree(ctx.cwd, `verify-${name}-${id}`, targetSha, signal, verifyRepo) : undefined;
  const tree = detached ?? (params.worktree ? await createWorktree(resolvedRepo!.targetDir, "swarm", `${name}-${id}`) : undefined);
  if (tree) record.treePath = tree.path;
  if (tree?.branch) record.branch = tree.branch;
  const repoRoot = resolvedRepo?.repoTop ?? detached?.repoTop;
  if (repoRoot) record.repo = repoRoot;
  if (detached) record.verifiedSha = detached.sha;
  const cwd = tree?.cwd ?? resolvedRepo?.targetDir ?? ctx.cwd;
  // Tools run in cwd; verification uses the originating checkout, which may itself be linked.
  if (tree || params.repo?.trim()) record.cwd = cwd;
  const baseInstructions = workerInstructions(name, undefined, detached ? undefined : tree?.branch, params.fork?.toLowerCase() === "coordinator" ? coordinatorContext(ctx) : undefined, projectRulesBlock(cwd, getAgentDir()), params.blind);
  const instructions = detached ? `${baseInstructions}\nYour working directory is a clean detached git worktree at commit ${detached.sha}.` : baseInstructions;
  // Everything after the worktree exists undoes it on failure, so a refused add leaves no checkout behind.
  try {
    if (repoRoot) record.gitDir = await gitDirOf(repoRoot, signal);
    const agent = await workerAgentOptions(runtime, {
      model,
      thinkingLevel: thinking,
      cwd,
      agentDir: getAgentDir(),
      compaction,
      codemode,
      ...(params.tools ? { tools: params.tools, extraTools: refFor(ctx).board!.tools! } : {}),
      instructions
    });
    const options = { ownership: { kind: "ownerless" as const }, agent, init: async (tx: Tx, conversationId: number) => {
      const doc = await tx.doc(Swarm);
      if (doc.workers.some((item: WorkerRecord) => item.name.toLowerCase() === name.toLowerCase() && item.status !== "stopped")) throw new Error(`Worker ${name} already exists`);
      checkGroupClash(name, doc.workers.filter((item: WorkerRecord) => item.status !== "stopped").map((item: WorkerRecord) => item.name));
      const uncleaned = doc.workers.find((item: WorkerRecord) => item.name.toLowerCase() === name.toLowerCase() && item.status === "stopped" && ownsCheckout(item));
      if (uncleaned) throw new Error(`Stopped worker ${uncleaned.name} still has uncleaned worktree or branch (${uncleaned.branch ?? uncleaned.cwd}); run stop with cleanup first`);
      if (doc.workers.filter((item: WorkerRecord) => item.status !== "stopped").length >= MAX_WORKERS) throw new Error(`At most ${MAX_WORKERS} workers are allowed`);
      record.conversationId = conversationId;
      record.joined = doc.sequence;
      doc.workers.push({ ...record });
    } };
    // A fork starts from the peer's latest entry, with its history.
    if (parent) {
      const source = await runtime.harness.conversation(parent.conversationId as ConversationId, BACKGROUND_CONTEXT);
      const at = (await source?.entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT))?.items[0]?.id;
      if (!source || at === undefined) throw new Error(`Worker ${parent.name} has no history to fork yet`);
      await source.fork(at, options as never, BACKGROUND_CONTEXT);
    } else await runtime.harness.createConversation(options as never, BACKGROUND_CONTEXT);
  } catch (error) { await tree?.undo(); throw error; }
  return { record, tree };
}
/** One worker of a batch: its name, brief and own add options (tools still as names). */
export type BatchItem = { name: string; brief: string; params: Omit<AddParams, "tools"> & { tools?: string[] } };
/** Throws unless every item can start next to `workers`: names free and unambiguous, no uncleaned namesake, room left. */
function checkBatch(workers: readonly WorkerRecord[], items: readonly BatchItem[]) {
  const active = workers.filter((other) => other.status !== "stopped");
  const names = new Set<string>();
  for (const item of items) {
    checkWorkerName(item.name);
    if (names.has(item.name.toLowerCase())) throw new Error(`Worker ${item.name} is named twice`);
    if (active.some((other) => other.name.toLowerCase() === item.name.toLowerCase())) throw new Error(`Worker ${item.name} already exists`);
    checkGroupClash(item.name, [...active.map((other) => other.name), ...names]);
    names.add(item.name.toLowerCase());
    const uncleaned = workers.find((other) => other.name.toLowerCase() === item.name.toLowerCase() && other.status === "stopped" && ownsCheckout(other));
    if (uncleaned) throw new Error(`Stopped worker ${uncleaned.name} still has uncleaned worktree or branch (${uncleaned.branch ?? uncleaned.cwd}); run stop with cleanup first`);
    const { fork, blind, worktree, verifySha, verifyIntegration } = item.params;
    if (verifySha && verifyIntegration) throw new Error(`Worker ${item.name}: give verifySha or verifyIntegration, not both`);
    if (worktree && (verifySha || verifyIntegration)) throw new Error(`Worker ${item.name}: cannot combine worktree with verifySha or verifyIntegration`);
    if (verifySha && !SHA_RE.test(verifySha)) throw new Error(`Worker ${item.name}: invalid verifySha ${JSON.stringify(verifySha)}`);
    // A blind worker starts from its brief alone, and no copy of one carries what it saw.
    if (blind && fork) throw new Error(`Blind worker ${item.name} cannot be forked: it starts from its brief alone`);
    const parent = fork && active.find((other) => other.name.toLowerCase() === fork.toLowerCase());
    if (parent && parent.blind) throw new Error(`Worker ${parent.name} is blind: no worker may be forked from it`);
  }
  if (active.length + items.length > MAX_WORKERS) throw new Error(`At most ${MAX_WORKERS} workers are allowed`);
}
/**
 * The items with each `verifyIntegration` turned into the `verifySha` of its integration's head as git reads it now,
 * and a `repo` that resolves to that integration's repository: the item's own `repo`, or the only integration.
 * Throws when there is no such integration, several match, or git cannot read the head.
 */
async function verifyTargets(cwd: string, integrations: readonly IntegrationState[] | undefined, items: readonly BatchItem[], signal?: AbortSignal): Promise<BatchItem[]> {
  return await Promise.all(items.map(async (item) => {
    if (!item.params.verifyIntegration) return item;
    const repoTop = item.params.repo === undefined ? undefined : (await resolveRepoDir(cwd, item.params.repo, "verifyIntegration", signal)).repoTop;
    const integration = pickIntegration(integrations, repoTop === undefined ? undefined : { gitDir: await gitDirOf(repoTop, signal), repo: repoTop }, `Worker ${item.name}: verifyIntegration`);
    const [head] = await integrationHeads([integration], signal);
    if (!head) throw new Error(`Worker ${item.name}: git cannot read the head of ${integration.branch} in ${integration.repo}`);
    // A repository below cwd is named relative to it; one cwd itself is in is cwd's own (no repo).
    const here = await realpath(cwd), inside = relative(here, integration.repo);
    const repo = item.params.repo ?? (inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : undefined);
    const { verifyIntegration: _, ...rest } = item.params;
    return { ...item, params: { ...rest, verifySha: head, ...(repo ? { repo } : {}) } };
  }));
}
/** Validate before approval and again at start: the repository and integration head can change while the plan is open. */
export async function prepareBatch(cwd: string, state: SwarmState, batch: readonly BatchItem[], signal?: AbortSignal) {
  checkBatch(state.workers, batch);
  const items = await verifyTargets(cwd, state.integrations, batch, signal);
  for (const item of items) {
    const sha = item.params.verifySha;
    if (sha) {
      const { repoTop: top } = await resolveRepoDir(cwd, item.params.repo, "verifySha", signal);
      try { await resolveCommit(top, sha, signal); }
      catch (error) {
        if (error instanceof Error && error.message.includes(" not found in ")) throw new Error(`Commit not found for ${item.name}: ${sha}`);
        throw error;
      }
    } else if (item.params.worktree || item.params.repo) {
      await resolveRepoDir(cwd, item.params.repo, item.params.worktree ? "worktree" : "repo", signal);
    }
  }
  return await Promise.all(items.map(async (item) => ({ ...item, tools: item.params.tools ? await selectWorkerTools(item.params.tools, getAgentDir()) : undefined })));
}
/**
 * Starts a batch, all or none: every name, the capacity and each item's tools are checked before any worktree or
 * conversation exists; a failure stops the workers already made and removes their worktrees.
 */
export async function startBatch(runtime: DurableRuntime, ctx: ExtensionContext, settings: { compaction?: CompactionSettings; codemode: WorkerCodemode }, batch: readonly BatchItem[], signal?: AbortSignal) {
  const state = await snapshot(runtime);
  const resolved = await prepareBatch(ctx.cwd, state, batch, signal);
  const batchId = randomUUID();
  const started: { record: WorkerRecord; tree?: Awaited<ReturnType<typeof createWorktree>> | Awaited<ReturnType<typeof createDetachedWorktree>> }[] = [];
  try {
    for (const item of resolved) started.push(await addWorker(runtime, ctx, settings.compaction, settings.codemode, { ...item.params, tools: item.tools }, item.name, item.brief, state.workers, batchId, signal));
    await runtime.harness.commit(async (tx) => {
      for (const worker of (await tx.doc(Swarm)).workers) if (worker.batch === batchId) delete worker.batch;
    }, BACKGROUND_CONTEXT);
    for (const { record } of started) await admitBrief(runtime, record);
  } catch (error) {
    for (const done of started) {
      await stopWorker(runtime, done.record).catch(() => {}); await done.tree?.undo();
      // The worktree is gone, so the stopped record must not point at it.
      if (done.tree)
        await runtime.harness
          .commit(async (tx) => {
            const target = (await tx.doc(Swarm)).workers.find((item) => item.id === done.record.id);
            if (target) {
              delete target.cwd;
              delete target.treePath;
              delete target.repo;
              delete target.gitDir;
              delete target.branch;
              delete target.verifiedSha;
            }
          }, BACKGROUND_CONTEXT)
          .catch(() => {});
    }
    throw error;
  }
  for (const { record } of started) void settleWorker(runtime, record);
  const registered = refs.get(ctx.sessionManager.getSessionId());
  if (registered?.value === runtime) ensureMonitor(registered);
  return started;
}
/**
 * Removes a stopped worker's worktree and branch. Refuses while it holds uncommitted files, and keeps an unmerged
 * branch, unless `force`; says what it did, as nothing here is undone.
 */
/** Whether `worker` still has a checkout of its own to clean up: a branch, or a detached verification worktree; a worker that runs in a repository it was given does not. */
const ownsCheckout = (worker: Pick<WorkerRecord, "treePath" | "branch">) => Boolean(worker.branch || worker.treePath);
export async function removeWorktree(runtime: DurableRuntime, worker: WorkerRecord, force: boolean, signal?: AbortSignal) {
  const branch = worker.branch;
  if (!ownsCheckout(worker)) return `${worker.name} has no worktree.`;
  const at = (dir: string, ...args: string[]) => runGitWith(dir, args, { signal });
  // What is gone leaves the record, so a later cleanup deletes a kept branch instead of failing in a removed directory.
  const forget = async (key: "cwd" | "branch") => {
    await runtime.harness.commit(async (tx) => {
      const target = (await tx.doc(Swarm)).workers.find((item) => item.id === worker.id);
      if (!target) return;
      delete target[key];
      if (key === "cwd") delete target.treePath;
    }, BACKGROUND_CONTEXT);
  };
  try {
    const { treePath: top } = worker;
    // Run cleanup from the recorded common directory, not a checkout path that could have been reused.
    if (!worker.gitDir) throw new Error("Missing worktree repository");
    const repo = await realpath(worker.gitDir);
    if (repo !== worker.gitDir || await realpath(await gitDirOf(repo, signal)) !== repo) throw new Error("Worktree repository no longer matches the recorded Git directory");
    let removed: string | undefined;
    if (top) {
      const exists = await stat(top).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
      if (exists) {
        if (await realpath(await gitDirOf(top, signal)) !== repo) throw new Error("Worktree checkout belongs to another repository");
        if (!force) {
          const dirty = (await at(top, "status", "--porcelain", "--untracked-files=normal")).split("\n").filter(Boolean).length;
          if (dirty) return `Kept ${top} and ${branch ?? "worktree"}: ${dirty} uncommitted file${dirty === 1 ? "" : "s"} (stop with force: true to discard).`;
          const { stdout } = await git("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { cwd: top, signal });
          const ignored: string[] = [];
          for (const path of stdout.split("\0")) {
            if (!path || /(?:^|\/)node_modules\/$/.test(path)) continue;
            if (/(?:^|\/)node_modules$/.test(path) && (await lstat(join(top, path))).isSymbolicLink()) continue;
            ignored.push(path);
          }
          if (ignored.length) {
            const sample = ignored.slice(0, 5).map((path) => JSON.stringify(path)).join(", ");
            return `Kept ${top}: ignored files: ${sample}${ignored.length > 5 ? ` and ${ignored.length - 5} more` : ""} (stop with force: true to discard).`;
          }
          const log = await at(top, "reflog", "show", "--format=%H%x09%gs", "HEAD");
          if (!log) return `Kept ${top}: its HEAD reflog is missing or disabled (stop with force: true to discard).`;
          const entries = log.split("\n");
          // An explicit amend replaces the previous commit (rather than abandoning it through a move).
          const left = entries.flatMap((entry, index) => entries[index - 1]?.split("\t", 2)[1]?.startsWith("commit (amend):") ? [] : [entry.split("\t", 1)[0]!]);
          // Read in the repository, whose refs outlive this folder's own (refs/worktree/).
          const lost = await at(repo, "rev-list", "--max-count=1", await at(top, "rev-parse", "HEAD"), ...new Set(left), "--not", ...(worker.verifiedSha ? [worker.verifiedSha] : []), "--glob=refs/*");
          if (lost) {
            return `Kept ${top}: commit ${lost} has no ref. Save it on a branch or stop with force: true to discard.`;
          }
        }
        await at(repo, "worktree", "remove", ...(force ? ["--force"] : []), top);
        removed = `Removed ${top}`;
      } else {
        await at(repo, "worktree", "prune");
        removed = `Pruned missing worktree ${worker.name}`;
      }
      await forget("cwd");
    }
    if (!branch) return `${removed}.`;
    if (!await branchExists(repo, branch, signal)) {
      await forget("branch");
      return `${removed ? `${removed}; ` : ""}branch ${branch} is already gone.`;
    }
    try { await at(repo, "branch", force ? "-D" : "-d", branch); await forget("branch"); return `${removed ? `${removed} and branch` : "Removed branch"} ${branch}.`; }
    catch { return `${removed ? `${removed}; kept` : "Kept"} branch ${branch}, which ${force ? "could not be deleted" : "is not merged (force: true deletes it)"}.`; }
  } catch (error) { return `Could not clean up ${worker.name}'s worktree: ${error instanceof Error ? error.message : String(error)}`; }
}
/** Stops `worker` and aborts its conversation. */
export async function stopWorker(runtime: DurableRuntime, worker: WorkerRecord) {
  // Marked first, so a post landing while the abort runs cannot hand the worker new input. Its returned waits go
  // too: no later wait of this worker replaces them. One still parked leaves when the abort cancels it.
  let nextWaiters: Waiter[] = [];
  await runtime.harness.commit(async (tx) => {
    const target = (await tx.doc(Swarm)).workers.find((item) => item.id === worker.id), parked = await tx.doc(Waiters);
    if (target) { target.status = "stopped"; delete target.pending; delete target.batch; }
    parked.waiters = parked.waiters.filter((waiter) => !(waiter.returned && waiter.conversationId === worker.conversationId)).map((waiter) => ({ ...waiter }));
    nextWaiters = detached(parked.waiters);
  }, BACKGROUND_CONTEXT);
  applyWaiters([...refs.values()].find((item) => item.value === runtime), nextWaiters);
  const conversation = await runtime.harness.conversation(worker.conversationId as ConversationId, BACKGROUND_CONTEXT);
  await conversation?.abort(BACKGROUND_CONTEXT);
}
