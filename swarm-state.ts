import { Type, type TUnsafe } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineSignal, type Extension } from "@earendil-works/pi-durable";
import { type Tracked } from "@minhtri2710/pi-durable-shared/status";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { POST_KINDS, TASK_STATUSES, type BoardMessage, type IntegrationState, type OverviewSpec, type StallHistory, type SwarmTask, type VerificationRecord, type VerificationSummary, type WorkerUsage } from "./swarm-utils.ts";
import { type TriageView } from "./triage-pane.ts";

/** The swarm and waiter documents, the board tool's schemas, and the per-session runtime reference shape. */
/**
 * `joined`: the board's sequence when it was added; earlier posts under its name are a predecessor's.  `lastReadSeq`,
 * `lastPostSeq`: the contiguous read cursor and the newest post it wrote; `readAhead` holds reads beyond a gap.
 * `lastError`: why its last run failed (quota, auth or other), until it works again.
 * `pending`: addressed post sequences awaiting delivery, removed with the admission or board read that takes them.
 * `repo`: the checkout its worktree or verify belongs to; `gitDir`: that repository's git common dir, for a cleanup once that checkout is gone.
 * `blind`: a verifier reached only by posts naming it itself (see `reaches`), never forked from or into.
 * `anchor`: the session entry its work was asked for under, the leaf when it was added or when the coordinator last posted to it; its posts reach the coordinator only on a branch holding that entry (see `heldIn`).
 * `attemptedModels`: the models its runs failed on with a transient error since its last answer, each left for the next one.
 */
export type WorkerRecord = {
  id: string;
  name: string;
  blind?: true;
  model: string;
  thinking: string;
  brief: string;
  conversationId: number;
  submissionId: number;
  batch?: string;
  status: "working" | "waiting" | "stopped" | "failed";
  joined?: number;
  pending?: number[];
  lastReadSeq?: number;
  readAhead?: number[];
  lastPostSeq?: number;
  lastError?: string;
  startedAt?: string;
  cwd?: string;
  treePath?: string;
  repo?: string;
  gitDir?: string;
  branch?: string;
  verifiedSha?: string;
  anchor?: string;
  attemptedModels?: string[]
};
/**
 * `delivered`: every worker post up to it was handed to the coordinator, by a follow-up turn or a read or wait before one;
 * with `coordinatorWake` `mentions`, a post that names neither it nor @all is passed over, left to a read or the stall
 * monitor. `coordinatorLastReadSeq`: every post up to it the coordinator has read or been sent; `coordinatorSeen`: those
 * after it that it has, so a restart neither sends them again nor reports them unread.
 */
export type SwarmState = {
  workers: WorkerRecord[];
  messages: BoardMessage[];
  sequence: number;
  delivered: number;
  coordinatorWake: "mentions" | "all";
  coordinatorLastReadSeq: number;
  coordinatorSeen: number[];
  title?: string;
  overview?: OverviewSpec;
  tasks?: SwarmTask[];
  taskNotices?: { id: string; text: string; author?: "monitor" }[];
  planPending?: boolean;
  integrations?: IntegrationState[];
  verifications?: VerificationRecord[];
  finished?: FinishRecord
} & Record<string, JsonValue>;
/** The coordinator's accepted `finish`: when, and its `[done]` post, which rests the stall monitor until a later worker joins. */
export type FinishRecord = { at: string; seq: number };
const initialSwarm = (): SwarmState => ({ workers: [], messages: [], sequence: 0, delivered: 0, coordinatorWake: "mentions", coordinatorLastReadSeq: 0, coordinatorSeen: [] });
export const Swarm = defineDoc<SwarmState>({ kind: "swarm.state", version: 1, scope: "session", initial: initialSwarm, checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 64 });
/**
 * A parked wait; `held` are the posts it took over from a steer, which its cancel delivers. A wait that read the board
 * stays listed as `returned` (no post is due to it), as an abort may still drop its result; the worker's next wait
 * replaces it.
 */
export type Waiter = { taskId: number; cursor: number; name?: string; conversationId?: number; mentionsOnly?: true; held?: number[]; returned?: true; reason?: string; indefinite?: true };
export const Waiters = defineDoc<{ waiters: Waiter[] } & Record<string, JsonValue>>({
  kind: "swarm.waiters",
  version: 1,
  scope: "session",
  initial: () => ({ waiters: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 64
});
export const BoardPosted = defineSignal({ name: "swarm.board-posted", version: 1, schema: Type.Object({ seq: Type.Integer() }) });
export type WaitCheckpoint = { cursor: number };
export const MAX_WORKERS = 16;
export const MAX_MESSAGES = 10_000;
/** Maximum length of a single board post. Long reports should be split across multiple posts. */
export const MAX_POST_LENGTH = 8_000;
/** A brief is posted as `@<name> <brief>`, which appendMessage caps at MAX_POST_LENGTH: 8000 less the 48-character name, the @ and the space. */
export const MAX_BRIEF = 7_950;
/** Models ask for longer waits than this; one is shortened rather than refused, which costs a turn to retry. */
const MAX_WAIT_MS = 120_000;
export const waitMs = (timeoutMs: number | undefined) => Math.min(timeoutMs ?? 30000, MAX_WAIT_MS);
export const SHA_RE = /^[0-9a-f]{7,40}$/i;
/** `StringEnum` typed for TypeBox's `Static<...>` outside Pi's extension virtual module shim. */
export const stringEnum = <const T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }): TUnsafe<T[number]> => StringEnum(values, options) as unknown as TUnsafe<T[number]>;
export const postKindSchema = stringEnum(POST_KINDS);
export const postSourceSchema = Type.Object({
  file: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
  commit: Type.Optional(Type.String({ minLength: 7, maxLength: 40 })),
  check: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  exitCode: Type.Optional(Type.Integer())
});
export const shaSchema = Type.String({ minLength: 7, maxLength: 40, pattern: "^[0-9a-fA-F]{7,40}$" });
export const verdictSchema = stringEnum(["pass", "fail"]);
export const mentionsOnly = Type.Optional(Type.Boolean({ description: "read, wait, park: only posts that name you or @all (default true for park)" }));
/** What verify takes, for a worker and the coordinator alike. */
export const VERIFY_TAKES = ["sha", "verdict", "summary", "text", "sources", "taskId", "failedTaskIds", "checks", "repo"] as const;
/** What each action of the workers' board tool takes. */
export const STATE_TAKES = {
  post: ["text", "kind", "sources", "sha", "verdict"],
  read: ["since", "mentionsOnly", "kinds"],
  wait: ["since", "mentionsOnly", "timeoutMs", "reason"],
  park: ["since", "mentionsOnly", "reason"],
  status: [],
  verify: VERIFY_TAKES,
  task: ["taskId", "taskStatus"]
} as const;
export const stateSchema = Type.Object({
  mentionsOnly,
  action: stringEnum(Object.keys(STATE_TAKES) as (keyof typeof STATE_TAKES)[]),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 48, description: "task: the id of one of your tasks; verify: the task the verdict is about" })),
  taskStatus: Type.Optional(stringEnum(TASK_STATUSES, { description: "task: the new status of your task" })),
  text: Type.Optional(
    Type.String({ description: "post: board message text, at most 8000 characters; split longer reports across several posts" })),
  summary: Type.Optional(
    Type.String({
      description:
        "verify: concise verification summary (alias for text; at most 8000 characters, split longer reports across several posts). A pass needs checks, which the runtime runs itself"
    })),
  since: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        "read: only posts after this number; without it, the posts you have not read, and 0 is the whole board. wait/park: start after this number"
    })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 100, description: "wait: at most 120000; a longer wait ends then" })),
  reason: Type.Optional(Type.String({ maxLength: 200, description: "park, wait: short reason why the worker is waiting" })),
  kind: Type.Optional(postKindSchema),
  kinds: Type.Optional(
    Type.Array(postKindSchema, { minItems: 1, maxItems: POST_KINDS.length, description: "read: only posts of these kinds" })),
  sources: Type.Optional(Type.Array(postSourceSchema, { maxItems: 32, description: "post, verify: structured evidence citations" })),
  sha: Type.Optional(shaSchema),
  verdict: Type.Optional(verdictSchema),
  failedTaskIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 48 }), { maxItems: 200, description: "verify with verdict fail and the taskId of a task with parts: the parts that are at fault; they are reopened and their owners told the error, once per task until it passes" })),
  checks: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 500 }), {
      maxItems: 8,
      description:
        "verify: commands (test, typecheck, lint, build) the runtime runs itself, in order, in a clean detached checkout" +
          " of the commit, with its own copy of the repository's node_modules and a 10-minute limit each; a check must not" +
          " change the checkout; a pass needs at least one and is refused unless every one exits 0; refused for a worker" +
          " whose tools include no shell (bash)"
    })),
  repo: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 300,
      description:
        "verify: the repository the commit belongs to (a path inside the coordinator's cwd); default: the repository of your own checkout, else the only integrated one"
    }))
});
/**
 * `openStall`: the stall the last check found, and since when it names that member; `lastCheck`: when the stall rules last ran; `redrawStatus`: redraws the status bar and widget.
 * `usage`: each worker's spend and context by id, as the widget last loaded it; `waits`: the coordinator's open board waits; `seen`: posts a read, wait or follow-up showed the coordinator in this
 * process, known before `noteRead` commits them as `coordinatorSeen`; `busy`: between its run's start and Pi settling; `flushing`: the follow-up hand-over running now.
 * `session`, `idle`, `tell`: the live instance's session tree, whether Pi can take a follow-up now, and a notice to the user; `held`: how many posts wait for another branch, as the status bar last showed; `heldTold`: the user was told of them;
 * `retry`: the timer that tries a hand-over again while Pi is not idle.
 */
export type RuntimeRef = {
  value?: DurableRuntime;
  cwd?: string;
  modelRegistry?: ExtensionContext["modelRegistry"];
  notifyCoordinator?: (messages: BoardMessage[]) => void;
  session?: Pick<ExtensionContext["sessionManager"], "getEntry" | "getBranch">;
  idle?: () => boolean;
  tell?: (text: string) => void;
  held?: number;
  heldTold?: boolean;
  retry?: ReturnType<typeof setTimeout>;
  flushUsage?: () => Promise<void>;
  board?: Extension;
  waits?: Set<{ cursor: number; unseen: boolean; mentionsOnly: boolean; take: (rows: BoardMessage[]) => boolean }>;
  seen?: Set<number>;
  usage?: Readonly<Record<string, WorkerUsage>>;
  stoppedUsage?: Map<string, WorkerUsage>;
  usageLoad?: "loading" | "again";
  busy?: boolean;
  flushing?: Promise<void>;
  monitor?: ReturnType<typeof setInterval>;
  stall?: StallHistory;
  openStall?: TriageView["stall"];
  lastCheck?: string;
  redrawStatus?: () => void;
  tracked?: Tracked;
  state?: Readonly<SwarmState>;
  parkedWaiters?: ReadonlyMap<number, string>;
  verification?: readonly VerificationSummary[];
  verificationLoad?: "loading" | "again";
  dismissedSeq?: number;
  planPending?: boolean;
  widget?: { sync(): void }
};
/**
 * A copy of document values that outlives its commit. A value read in a commit is a view that throws once the commit has
 * settled, and so does every list inside it: a spread copies the top level only. Every record a commit returns goes through this.
 */
export const detached = <T>(value: T): T => copyJson(value) as T;
export async function snapshot(runtime: DurableRuntime) { return await runtime.harness.snapshot(Swarm, BACKGROUND_CONTEXT) ?? initialSwarm(); }
