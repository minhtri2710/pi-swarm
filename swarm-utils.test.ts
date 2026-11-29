import assert from "node:assert/strict";
import test from "node:test";
import { checkWorkerName, mentionsIn, overview, selectMessages, settleWorkerSubmission, setWorkerSubmission, type BoardMessage } from "./swarm-utils.ts";

const rows = [
  { seq: 1, id: "a", workerId: "lead", channel: "main", text: "hello", mentions: ["worker"], timestamp: "now" },
  { seq: 2, id: "b", workerId: "worker", channel: "other", text: "own", mentions: [], timestamp: "now" },
  { seq: 3, id: "c", workerId: "lead", channel: "main", text: "all", mentions: ["all"], timestamp: "now" },
];

test("mentions normalize and deduplicate worker names", () => {
  assert.deepEqual(mentionsIn("Ping @Coder and @all; again @coder"), ["coder", "all"]);
});

test("an @ inside a word, as in an email address, mentions no one", () => {
  assert.deepEqual(mentionsIn("mail foo@scout.com, (@lead) and\n@all"), ["lead", "all"]);
});

test("coordinator and all cannot name a worker, in any case", () => {
  for (const name of ["coordinator", "ALL", "Coordinator"]) assert.throws(() => checkWorkerName(name), /reserved/, name);
  assert.doesNotThrow(() => checkWorkerName("coordinator-2"));
});

test("a late submission watcher cannot mark a newer worker task as waiting", () => {
  const worker = { submissionId: 1, status: "working" as const };
  setWorkerSubmission(worker, 2);
  settleWorkerSubmission(worker, 1);
  assert.deepEqual(worker, { submissionId: 2, status: "working" });
  settleWorkerSubmission(worker, 2);
  assert.equal(worker.status, "waiting");
  setWorkerSubmission(worker, 3);
  settleWorkerSubmission(worker, 3, "failed");
  assert.equal(worker.status, "failed");
});

test("durable board selection applies cursor and channel, and leaves out the reader's own posts", () => {
  assert.deepEqual(selectMessages(rows, "main", 1, "worker"), [rows[2]]);
  assert.deepEqual(selectMessages(rows, undefined, 0, "Worker"), [rows[0], rows[2]]);
  assert.deepEqual(selectMessages(rows, undefined, 0), rows);
});

test("the board overview counts workers by state and lists each with its latest post, newest activity first", () => {
  const row = (seq: number, workerId: string, text: string): BoardMessage => ({ seq, id: String(seq), workerId, channel: "main", text, mentions: [], timestamp: "" });
  const workers = [
    { name: "api", id: "a1", status: "working" as const },
    { name: "ui", id: "u1", status: "waiting" as const },
    { name: "db", id: "d1", status: "working" as const },
    { name: "old", id: "o1", status: "stopped" as const },
  ];
  assert.deepEqual(overview(workers, [row(1, "api", "starting"), row(2, "UI", "done:\n  forms"), row(3, "api", "tests pass"), row(4, "coordinator", "go")], new Set(["d1"])), [
    "Overview · 4 workers · 1 working · 1 awaiting approval · 1 waiting · 1 stopped",
    "  api · working · #3: tests pass",
    "  ui · waiting · #2: done: forms",
    "  db · awaiting approval",
    "  old · stopped",
  ]);
  assert.deepEqual(overview([], []), []);
});

test("a worker that took a stopped worker's name shows only its own posts", () => {
  const row = (seq: number, workerId: string, text: string): BoardMessage => ({ seq, id: String(seq), workerId, channel: "main", text, mentions: [], timestamp: "" });
  assert.deepEqual(overview([{ name: "api", id: "a2", status: "working", joined: 1 }], [row(1, "api", "old work")]), ["Overview · 1 workers · 1 working", "  api · working"]);
});
