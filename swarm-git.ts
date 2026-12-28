import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { cp, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { worktreesDir } from "@minhtri2710/pi-durable-shared/worktree";
import { type CheckRun, type IntegrationState, type VerificationSummary, verificationStatus } from "./swarm-utils.ts";
import { SHA_RE, type SwarmState } from "./swarm-state.ts";

/** Git helpers for swarm worktrees and the integration branch. */
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const execFileAsync = promisify(execFile);
export type GitExecOptions = { signal?: AbortSignal; timeout?: number; maxBuffer?: number };
export const git = (file: string, args: readonly string[], options: { cwd: string } & GitExecOptions) =>
  execFileAsync(file, args, { ...options, timeout: options.timeout ?? GIT_TIMEOUT_MS, maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER });
export const runGit = async (dir: string, ...args: string[]) => (await git("git", args, { cwd: dir })).stdout.trim();
export const runGitWith = async (dir: string, args: readonly string[], options?: GitExecOptions) => (await git("git", args, { cwd: dir, ...options })).stdout.trim();
export function checkBranchName(branch: string) {
  if (!branch || branch.startsWith("-") || branch.includes("..") || /\s/.test(branch) || /[\u0000-\u001f\u007f~^:?*\[\\]/.test(branch) || branch.endsWith(".") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw new Error(`Invalid branch name: ${JSON.stringify(branch)}`);
  }
}
export async function branchExists(repoTop: string, branch: string, signal?: AbortSignal): Promise<boolean> {
  try { await runGitWith(repoTop, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { signal }); return true; }
  catch (error) { if ((error as { code?: number }).code === 1) return false; throw error; }
}
/** A branch name with letter case and composition folded: names that a file system may keep as one ref have one form. */
export const foldBranch = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase();
const foldAscii = (name: string) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
/**
 * The name git lists for the existing branch `branch`, undefined when there is none. Where the file system keeps
 * names that differ in letter case as one ref (`core.ignorecase`, as on macOS), git reads the ref under any spelling
 * only while it is a file, and a checkout under another spelling than the listed one loses commits once refs are
 * packed. So a spelling that differs in the case of a to z is that branch; one that differs in other letters may or
 * may not be, by the file system, and is refused.
 */
export async function listedBranch(repoTop: string, branch: string, signal?: AbortSignal): Promise<string | undefined> {
  const names = (await runGitWith(repoTop, ["for-each-ref", "--format=%(refname)", "refs/heads"], { signal })).split("\n").filter(Boolean).map((ref) => ref.slice("refs/heads/".length));
  if (names.includes(branch)) return branch;
  if (await runGitWith(repoTop, ["config", "--type=bool", "core.ignorecase"], { signal }).catch(() => "false") !== "true") return undefined;
  const twins = names.filter((name) => foldBranch(name) === foldBranch(branch)), same = twins.find((name) => foldAscii(name) === foldAscii(branch));
  if (!same && twins.length) throw new Error(`Integration branch ${branch} may be the existing branch ${twins[0]} on this file system, which does not tell letter case apart: use ${twins[0]}`);
  return same;
}
/** Git lists the primary checkout first, even when invoked in a linked one. */
export async function findWorktreeForBranch(repoTop: string, branch: string, signal?: AbortSignal) {
  const raw = await runGitWith(repoTop, ["worktree", "list", "--porcelain", "-z"], { signal });
  for (const [index, record] of raw.split("\0\0").entries()) {
    const [entry, ...fields] = record.split("\0");
    if (entry?.startsWith("worktree ") && fields.includes(`branch refs/heads/${branch}`)) return { path: entry.slice("worktree ".length), primary: index === 0 };
  }
  return undefined;
}
/** Whether `path` is `root` or below it. */
const isInside = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };
/**
 * Resolves the git repository directory for worktrees, `integrate`, and `verifySha`. When `repo` is provided, it must
 * resolve inside `cwd` and be a git repository; when omitted, `cwd` itself must be inside a git repository. Throws a
 * clear error naming the path and suggesting `repo` when neither is a git repository.
 */
export async function resolveRepoDir(cwd: string, repo: string | undefined, purpose: string, signal?: AbortSignal): Promise<{ targetDir: string; repoTop: string }> {
  const baseReal = await realpath(cwd);
  if (repo !== undefined && !repo.trim()) throw new Error(`${purpose} repo must not be blank: omit it to use cwd`);
  const trimmed = repo?.trim();
  let targetDir = baseReal;
  if (trimmed) {
    const candidate = resolve(baseReal, trimmed);
    let candidateReal: string;
    try { candidateReal = await realpath(candidate); }
    catch { throw new Error(`${purpose} repo ${JSON.stringify(trimmed)} does not exist under ${baseReal}`); }
    if (!isInside(baseReal, candidateReal)) throw new Error(`${purpose} repo ${JSON.stringify(trimmed)} must be inside ${baseReal}`);
    targetDir = candidateReal;
  }
  let repoTop: string;
  try {
    repoTop = await runGitWith(targetDir, ["rev-parse", "--show-toplevel"], { signal });
  } catch {
    if (trimmed) throw new Error(`${purpose} needs a git repository: ${targetDir} (repo ${JSON.stringify(trimmed)}) is not inside a git repository`);
    throw new Error(`${purpose} needs a git repository: ${baseReal} is not a git repository (pass repo: "<subdir>" to pick a git repository under it)`);
  }
  // An explicit repo must have its whole repository inside cwd: a directory of a parent repository would let git act outside it.
  if (trimmed && !isInside(baseReal, await realpath(repoTop))) throw new Error(`${purpose} repo ${JSON.stringify(trimmed)} belongs to the git repository ${repoTop}, which is not inside ${baseReal}`);
  return { targetDir, repoTop };
}
/** The head of each integration branch as git reads it now, in order; undefined where git cannot read the repository or the branch. */
export async function integrationHeads(integrations: readonly IntegrationState[] | undefined, signal?: AbortSignal): Promise<(string | undefined)[]> {
  return await Promise.all((integrations ?? []).map((item) => runGitWith(item.gitDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}^{commit}`], { signal }).then((sha) => sha || undefined, () => undefined)));
}
/** Every integration's verification at its live head: the one reading of git that status, the pane, the widget, the monitor and finish share. */
export async function verificationSummaries(state: Pick<SwarmState, "integrations" | "verifications">, signal?: AbortSignal): Promise<VerificationSummary[]> {
  const heads = await integrationHeads(state.integrations, signal);
  return (state.integrations ?? []).map((item, index) => verificationStatus(item, heads[index], state.verifications));
}
/** The full 40-hex commit `sha` names in `repo`; throws for a commit git does not know or a prefix of several. */
export async function resolveCommit(repo: string, sha: string, signal?: AbortSignal): Promise<string> {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid commit SHA: ${JSON.stringify(sha)}`);
  const matches = (await runGitWith(repo, ["rev-parse", `--disambiguate=${sha}`], { signal })).split("\n").filter(Boolean);
  let commit: string | undefined;
  for (const match of matches) {
    if (await runGitWith(repo, ["cat-file", "-t", match], { signal }) !== "commit") continue;
    if (commit) throw new Error(`Commit ${sha} is ambiguous in ${repo}: give more of its SHA`);
    commit = match;
  }
  if (commit) return commit;
  throw new Error(`Commit ${sha} not found in ${repo}`);
}
/** Claim the path before Git can leave a partially registered checkout behind. */
export async function addWorktree(top: string, path: string, args: readonly string[], signal?: AbortSignal, newBranch?: { name: string; head: string }) {
  await mkdir(path);
  try {
    await runGitWith(top, ["worktree", "add", ...args], { signal });
  } catch (error) {
    await runGit(top, "worktree", "remove", "--force", "--force", path).catch(() => {});
    await rm(path, { recursive: true, force: true });
    if (newBranch && !await findWorktreeForBranch(top, newBranch.name)) {
      // Only delete the ref if it is still the head this checkout was asked to create.
      await runGit(top, "update-ref", "-d", 'refs/heads/' + newBranch.name, newBranch.head).catch(() => {});
    }
    throw error;
  }
}
/** Creates a clean detached worktree at `sha`, among the swarm's worktrees, for independent verification. */
export async function createDetachedWorktree(cwd: string, name: string, sha: string, signal?: AbortSignal, repo?: string) {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid commit SHA: ${JSON.stringify(sha)}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || /[.]$|[.]lock$/.test(name)) throw new Error(`worktree name must be one path segment of letters, digits, ., _ or -: ${JSON.stringify(name)}`);
  const { targetDir: here, repoTop: top } = await resolveRepoDir(cwd, repo, "verifySha", signal);
  const fullSha = await resolveCommit(top, sha, signal);
  const base = await worktreesDir(top, "swarm", signal);
  const path = join(base, name);
  const inside = relative(base, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`worktree path leaves ${base}: ${path}`);
  await addWorktree(top, path, ["--detach", path, fullSha], signal);
  return {
    cwd: join(path, relative(top, here)),
    path,
    repoTop: top,
    sha: fullSha,
    branch: undefined as string | undefined,
    /** Removes the worktree, a locked one too (`--force` twice), then prunes; reports a failure instead of hiding it. */
    remove: async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      try { await runGitWith(top, ["worktree", "remove", "--force", "--force", path]); }
      catch (error) { await runGitWith(top, ["worktree", "prune"]).catch(() => {}); return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
      await runGitWith(top, ["worktree", "prune"]).catch(() => {});
      return { ok: true };
    },
    /** Removes it on a rollback, where the error that caused the rollback is the one to report (as the shared `createWorktree`'s `undo` does). */
    undo: async () => { await runGitWith(top, ["worktree", "remove", "--force", "--force", path]).catch(() => {}); await runGitWith(top, ["worktree", "prune"]).catch(() => {}); },
  };
}
/** The top level of the checkout `dir` is in, or undefined outside git. */
export async function repoTopOf(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  try { return await runGitWith(dir, ["rev-parse", "--show-toplevel"], { signal }); }
  catch { return undefined; }
}
/** The git common dir of the repository `dir` is in: one for all its checkouts, so it says which repository a path belongs to. */
export const gitDirOf = (dir: string, signal?: AbortSignal) => runGitWith(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { signal });
/** Whether `sha` is `head` or one of its ancestors in `repo`. */
export async function isAncestor(repo: string, sha: string, head: string, signal?: AbortSignal): Promise<boolean> {
  try { await runGitWith(repo, ["merge-base", "--is-ancestor", sha, head], { signal }); return true; }
  catch { return false; }
}
/** How long one verify check may run before it is killed. */
export const CHECK_TIMEOUT_MS = 10 * 60_000;
const CHECK_TAIL = 2_000;
/**
 * Runs `command` through `/bin/sh -c` in `cwd`, in a process group of its own, and reports its exit code, duration
 * and the end of its combined output. A run the timeout or `signal` ended is a failure whatever the shell returned
 * (`exitCode` null). When the shell ends, for any reason, its process group is killed; detached processes are not contained.
 */
export function runCheck(cwd: string, command: string, signal?: AbortSignal, timeoutMs = CHECK_TIMEOUT_MS): Promise<CheckRun> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = "", settled = false, stopped: string | undefined;
    const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-CHECK_TAIL * 2); };
    const child = spawn("/bin/sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const killGroup = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ } };
    const stop = (why: string) => { stopped ??= why; killGroup(); };
    const timer = setTimeout(() => stop(`killed after ${timeoutMs} ms`), timeoutMs);
    const onAbort = () => stop("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killGroup();
      if (stopped) output += `\n[${stopped}]`;
      resolve({ command, exitCode: stopped ? null : code, durationMs: Date.now() - started, outputTail: output.slice(-CHECK_TAIL) });
    };
    child.on("error", (error) => { output += `\n${error.message}`; done(null); });
    // "exit", not "close": a background child holding the pipes open must not keep the check running.
    child.on("exit", (code) => done(code));
  });
}
/**
 * Makes the copied \`node_modules\` at \`copy\` private. A link that resolves inside \`root\` (the checkout the copy is in)
 * stays; one that leads out of it (an absolute link, or a relative one that escapes, as \`file:\` and workspace
 * dependencies are) is replaced by a copy of what it led to in \`source\`, the tree \`copy\` was copied from, which is
 * made private the same way. A link that cannot be read, or that leads to a directory already on the stack of trees
 * being copied (`source` first), fails closed.
 */
async function privatizeLinks(copy: string, source: string, root: string, chain: ReadonlySet<string> = new Set([source])): Promise<void> {
  for (const entry of await readdir(copy, { withFileTypes: true })) {
    const at = join(copy, entry.name), from = join(source, entry.name);
    if (entry.isDirectory()) { await privatizeLinks(at, from, root, chain); continue; }
    if (!entry.isSymbolicLink()) continue;
    const here = await realpath(at).catch(() => undefined);
    if (here !== undefined && within(root, here)) continue;
    const target = await realpath(from).catch((error: Error) => { throw new Error(`node_modules link ${at} cannot be read: ${error.message}`); });
    // Only a directory already being copied is a cycle; a file, or a directory beside the stack, is copied.
    if (chain.has(target) && (await lstat(target)).isDirectory()) throw new Error(`node_modules link ${at} leads back into ${target}, a cycle`);
    await rm(at);
    await cp(target, at, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true });
    if ((await lstat(at)).isDirectory()) await privatizeLinks(at, target, root, new Set([...chain, target]));
  }
}
const within = (dir: string, path: string) => path === dir || path.startsWith(dir + sep);
/**
 * Runs `commands` in order in a clean detached worktree of `repo` at the full commit `sha`, made for the run and
 * removed after it, stopping at the first that does not exit 0. The repository's top-level `node_modules`, when it has
 * one and the commit does not track it, is cloned in (a copy-on-write clone where the file system has them), so checks
 * need no install and cannot change the repository's own. A check that leaves a tracked or untracked change in the
 * checkout (`node_modules` aside), or moves its HEAD off `sha`, fails the verify, as later checks would test something
 * else. Ignored output is left in place for the later checks of the run. Links in the copy that lead out of the checkout are replaced by copies (`privatizeLinks`). The checkout is removed
 * even when a check locked it; a removal that still fails fails the verify, naming the path left behind.
 */
export async function runChecksAt(repo: string, sha: string, commands: readonly string[], signal?: AbortSignal, timeoutMs?: number): Promise<CheckRun[]> {
  const tree = await createDetachedWorktree(repo, `check-${sha.slice(0, 7)}-${Date.now().toString(36)}`, sha, signal);
  let failure: unknown;
  try {
    const source = join(repo, "node_modules"), copy = join(tree.path, "node_modules");
    const inspect = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const [origin, target] = await Promise.all([inspect(source), inspect(copy)]);
    if (origin?.isSymbolicLink() || target?.isSymbolicLink()) throw new Error("Cannot isolate node_modules: the dependency root is a symbolic link");
    if (origin?.isDirectory() && !target) {
      await cp(source, copy, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true });
      await privatizeLinks(copy, await realpath(source), await realpath(tree.path));
    }
    const runs: CheckRun[] = [];
    for (const command of commands) {
      signal?.throwIfAborted();
      const run = await runCheck(tree.cwd, command, signal, timeoutMs);
      runs.push(run);
      if (run.exitCode !== 0) break;
      const head = (await git("git", ["rev-parse", "HEAD"], { cwd: tree.path, signal }).catch(() => ({ stdout: "" }))).stdout.trim();
      if (head !== sha) throw new Error(`check moved HEAD: ${command}: ${head || "unreadable"} is not ${sha}`);
      // -z keeps each entry's two status letters intact (a trimmed first line would lose a leading space) and paths unquoted.
      const changed = (
        await git(
          "git",
          ["status", "--porcelain", "-z", "--untracked-files=all", "--", ".", ":(exclude)node_modules", ":(exclude)**/node_modules"],
          { cwd: tree.path, signal }
      )).stdout
        .split("\0")
        .filter(Boolean)
        .map((entry) => entry.slice(3));
      if (changed.length) throw new Error(`check modified the checkout: ${command}: ${changed.join(", ")}`);
    }
    signal?.throwIfAborted();
    return runs;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const removed = await tree.remove();
    // A failed check or abort is the error to report; a checkout left behind is still named.
    if (!removed.ok && failure === undefined) throw new Error(`could not remove the check checkout ${tree.path}: ${removed.error}`);
    if (!removed.ok && failure instanceof Error) failure.message += ` (and could not remove the check checkout ${tree.path}: ${removed.error})`;
  }
}
