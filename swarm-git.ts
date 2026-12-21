import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { type IntegrationState } from "./swarm-utils.ts";
import { SHA_RE, Swarm, type SwarmState, snapshot } from "./swarm-state.ts";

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
  try { await runGitWith(repoTop, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { signal }); return true; }
  catch { return false; }
}
export async function findWorktreeForBranch(repoTop: string, branch: string, signal?: AbortSignal): Promise<string | undefined> {
  const raw = await runGitWith(repoTop, ["worktree", "list", "--porcelain"], { signal });
  const fullRef = `refs/heads/${branch}`;
  let currentPath: string | undefined, currentBranch: string | undefined;
  for (const line of [...raw.split("\n"), ""]) {
    if (!line.trim()) {
      if (currentPath && currentBranch === fullRef) return currentPath;
      currentPath = undefined; currentBranch = undefined; continue;
    }
    if (line.startsWith("worktree ")) currentPath = line.slice("worktree ".length).trim();
    else if (line.startsWith("branch ")) currentBranch = line.slice("branch ".length).trim();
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
/** The integration branch head as git reports it now; undefined when the repository or the branch ref cannot be read (a branchless integration recorded HEAD, which is no branch head). */
export async function integrationHead(integration: IntegrationState | undefined, cwd: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
  const target = integration?.repo ?? cwd;
  if (!integration || !target) return undefined;
  try {
    const repoTop = await runGitWith(await realpath(target), ["rev-parse", "--show-toplevel"], { signal });
    return (await runGitWith(repoTop, ["rev-parse", "--verify", `refs/heads/${integration.branch}^{commit}`], { signal })) || undefined;
  } catch { return undefined; }
}
/** Refreshes `doc.integration.headSha` from real git when `doc.integration` is present so direct commits flip verification status to `stale`. */
export async function refreshIntegration(runtime: DurableRuntime, cwd: string | undefined, signal?: AbortSignal): Promise<SwarmState> {
  const current = await snapshot(runtime);
  const target = current.integration?.repo ?? cwd;
  if (!current.integration || !target) return current;
  let headSha: string;
  try {
    const here = await realpath(target);
    const repoTop = await runGitWith(here, ["rev-parse", "--show-toplevel"], { signal });
    headSha = await runGitWith(repoTop, ["rev-parse", "--verify", `refs/heads/${current.integration.branch}^{commit}`], { signal });
  } catch { return current; }
  if (!headSha || headSha === current.integration.headSha) return current;
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm);
    if (doc.integration && doc.integration.headSha !== headSha) doc.integration = { ...doc.integration, headSha, updatedAt: new Date().toISOString() };
  }, BACKGROUND_CONTEXT);
  return await snapshot(runtime);
}
/** Creates a clean detached worktree at `sha` beside the repository for independent verification. */
export async function createDetachedWorktree(cwd: string, name: string, sha: string, signal?: AbortSignal, repo?: string) {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid commit SHA: ${JSON.stringify(sha)}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || /[.]$|[.]lock$/.test(name)) throw new Error(`worktree name must be one path segment of letters, digits, ., _ or -: ${JSON.stringify(name)}`);
  const { targetDir: here, repoTop: top } = await resolveRepoDir(cwd, repo, "verifySha", signal);
  const fullSha = await runGitWith(top, ["rev-parse", "--verify", `${sha}^{commit}`], { signal });
  const base = join(dirname(top), `${basename(top)}.swarm-worktrees`);
  const path = join(base, name);
  const inside = relative(base, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`worktree path leaves ${base}: ${path}`);
  await mkdir(base, { recursive: true });
  await runGitWith(top, ["worktree", "add", "--detach", path, fullSha], { signal });
  return {
    cwd: join(path, relative(top, here)),
    path,
    repoTop: top,
    sha: fullSha,
    branch: undefined as string | undefined,
    undo: async () => { await runGit(top, "worktree", "remove", "--force", path).catch(() => {}); await runGit(top, "worktree", "prune").catch(() => {}); },
  };
}
