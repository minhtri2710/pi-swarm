import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { SHA_RE, Swarm, type SwarmState, snapshot } from "./swarm-state.ts";

/** Git helpers for swarm worktrees and the integration branch. */
export const git = promisify(execFile);
export const runGit = async (dir: string, ...args: string[]) => (await git("git", args, { cwd: dir })).stdout.trim();
export function checkBranchName(branch: string) {
  if (!branch || branch.startsWith("-") || branch.includes("..") || /\s/.test(branch) || /[\u0000-\u001f\u007f~^:?*\[\\]/.test(branch) || branch.endsWith(".") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw new Error(`Invalid branch name: ${JSON.stringify(branch)}`);
  }
}
export async function branchExists(repoTop: string, branch: string): Promise<boolean> {
  try { await runGit(repoTop, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); return true; }
  catch { return false; }
}
export async function findWorktreeForBranch(repoTop: string, branch: string): Promise<string | undefined> {
  const raw = await runGit(repoTop, "worktree", "list", "--porcelain");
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
/** Refreshes `doc.integration.headSha` from real git when `doc.integration` is present so direct commits flip verification status to `stale`. */
export async function refreshIntegration(runtime: DurableRuntime, cwd: string | undefined): Promise<SwarmState> {
  const current = await snapshot(runtime);
  if (!current.integration || !cwd) return current;
  let headSha: string;
  try {
    const here = await realpath(cwd);
    const repoTop = await runGit(here, "rev-parse", "--show-toplevel");
    headSha = await runGit(repoTop, "rev-parse", "--verify", `refs/heads/${current.integration.branch}^{commit}`);
  } catch { return current; }
  if (!headSha || headSha === current.integration.headSha) return current;
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(Swarm);
    if (doc.integration && doc.integration.headSha !== headSha) doc.integration = { ...doc.integration, headSha, updatedAt: new Date().toISOString() };
  }, BACKGROUND_CONTEXT);
  return await snapshot(runtime);
}
/** Creates a clean detached worktree at `sha` beside the repository for independent verification. */
export async function createDetachedWorktree(cwd: string, name: string, sha: string) {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid commit SHA: ${JSON.stringify(sha)}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || /[.]$|[.]lock$/.test(name)) throw new Error(`worktree name must be one path segment of letters, digits, ., _ or -: ${JSON.stringify(name)}`);
  const here = await realpath(cwd);
  const top = await runGit(here, "rev-parse", "--show-toplevel");
  const fullSha = await runGit(top, "rev-parse", "--verify", `${sha}^{commit}`);
  const base = join(dirname(top), `${basename(top)}.swarm-worktrees`);
  const path = join(base, name);
  const inside = relative(base, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`worktree path leaves ${base}: ${path}`);
  await mkdir(base, { recursive: true });
  await runGit(top, "worktree", "add", "--detach", path, fullSha);
  return {
    cwd: join(path, relative(top, here)),
    path,
    sha: fullSha,
    branch: undefined as string | undefined,
    undo: async () => { await runGit(top, "worktree", "remove", "--force", path).catch(() => {}); await runGit(top, "worktree", "prune").catch(() => {}); },
  };
}
