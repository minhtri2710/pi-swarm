import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "rules-agent-"));
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "rules-root-")));
process.once("exit", () => { rmSync(AGENT_DIR, { recursive: true, force: true }); rmSync(ROOT, { recursive: true, force: true }); });
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const { projectRules } = await import("./project-rules.ts");

test("rules come from the agent directory and each directory down to cwd, nearest last, cut from the far end", () => {
  const inner = join(ROOT, "pkg");
  mkdirSync(inner);
  assert.equal(projectRules(inner), "");
  writeFileSync(join(AGENT_DIR, "AGENTS.md"), "user rule");
  writeFileSync(join(ROOT, "CLAUDE.md"), "repo rule");
  writeFileSync(join(inner, "AGENTS.md"), "package rule");
  const text = projectRules(inner);
  assert.ok(text.indexOf("user rule") < text.indexOf("repo rule") && text.indexOf("repo rule") < text.indexOf("package rule"));
  const cut = projectRules(inner, 20);
  assert.match(cut, /^\.\.\./);
  assert.match(cut, /package rule$/);
  assert.doesNotMatch(cut, /user rule/);
});

test("a cwd inside the agent directory lists its rules once", () => {
  writeFileSync(join(AGENT_DIR, "AGENTS.md"), "user rule");
  assert.equal(projectRules(AGENT_DIR).split("user rule").length - 1, 1);
});
