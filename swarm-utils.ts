export type BoardMessage = { seq: number; id: string; workerId: string; channel: string; text: string; mentions: string[]; timestamp: string };
export type WorkerSubmission = { submissionId: number; status: "working" | "waiting" | "stopped" | "failed" };
export function setWorkerSubmission(worker: WorkerSubmission, submissionId: number) {
  worker.submissionId = submissionId;
  worker.status = "working";
}
export function settleWorkerSubmission(worker: WorkerSubmission, submissionId: number, status: "waiting" | "failed" = "waiting") {
  if (worker.submissionId === submissionId && worker.status === "working") worker.status = status;
}
/** Rows after `since` on `channel` (any when omitted), leaving out those `author` posted. */
export function selectMessages(messages: readonly BoardMessage[], channel?: string, since = 0, author?: string): BoardMessage[] {
  return messages.filter((row) => row.seq > since && (!channel || row.channel === channel) && (!author || row.workerId.toLowerCase() !== author.toLowerCase()));
}
export function mentionsIn(text: string): string[] {
  // Only an @ that starts a word, so `foo@scout.com` names no one.
  return [...new Set((text.match(/(?<!\w)@[a-z0-9_-]+/gi) ?? []).map((value) => value.slice(1).toLowerCase()))];
}
/** Throws unless `name` can name a worker: `coordinator` and `all` are the board's own author and broadcast. */
export function checkWorkerName(name: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(name)) throw new Error("Worker names must use letters, digits, _ or -");
  if (/^(coordinator|all)$/i.test(name)) throw new Error(`Worker name ${name} is reserved`);
}

const ORDER = ["working", "approval", "waiting", "failed", "stopped"] as const;
/**
 * The board's overview: how many workers are in each state, then each worker with its state and latest board post,
 * newest activity first. `approval` names the workers whose call pi-guards parked; they count as awaiting approval.
 */
export function overview(workers: readonly { name: string; id: string; status: WorkerSubmission["status"]; joined?: number }[], messages: readonly BoardMessage[], approval: ReadonlySet<string> = new Set()): string[] {
  if (!workers.length) return [];
  const state = (worker: (typeof workers)[number]) => worker.status === "working" && approval.has(worker.id) ? "approval" : worker.status;
  const counts = ORDER.map((name) => [name, workers.filter((worker) => state(worker) === name).length] as const).filter(([, count]) => count);
  // A post's author is the worker's name, as the board tool records it; a post from before the worker joined is by an
  // earlier worker of that name.
  const postOf = (worker: (typeof workers)[number]) => messages.findLast((message) => message.seq > (worker.joined ?? 0) && message.workerId.toLowerCase() === worker.name.toLowerCase());
  const rows = [...workers].sort((a, b) => (postOf(b)?.seq ?? 0) - (postOf(a)?.seq ?? 0)).map((worker) => {
    const post = postOf(worker);
    const label = state(worker) === "approval" ? "awaiting approval" : state(worker);
    return `  ${worker.name} · ${label}${post ? ` · #${post.seq}: ${post.text.replace(/\s+/g, " ").slice(0, 80)}` : ""}`;
  });
  return [`Overview · ${workers.length} workers · ${counts.map(([name, count]) => `${count} ${name === "approval" ? "awaiting approval" : name}`).join(" · ")}`, ...rows];
}
