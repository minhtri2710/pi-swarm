import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DIAGRAM_FALLBACK, drawGraph } from "./graph.ts";

const members = (...names: string[]) => names.map((name) => ({ name }));

test("two members: boxed names, one lane with an arrow and count at each end that was named", () => {
  const lines = drawGraph([{ from: "lead", to: "scout", count: 1 }, { from: "scout", to: "lead", count: 2 }], members("lead", "scout"), 40, 10);
  assert.deepEqual(lines, [
    "╭──────╮   ╭───────╮",
    "│ lead │   │ scout │",
    "╰───┬──╯   ╰───┬───╯",
    "    ┕◀2━━━━━━1▶┙",
  ]);
});

test("three members and @all: a lane crossing a trunk bridges it, @all is a double box, weight follows the count", () => {
  const lines = drawGraph([
    { from: "lead", to: "coder", count: 4 },
    { from: "lead", to: "scout", count: 1 },
    { from: "scout", to: "all", count: 1 },
  ], members("lead", "scout", "coder"), 60, 10);
  assert.deepEqual(lines, [
    "╭──────╮   ╭───────╮   ╭───────╮   ╔══════╗",
    "│ lead │   │ scout │   │ coder │   ║ @all ║",
    "╰───┬──╯   ╰───┬───╯   ╰───┬───╯   ╚═══╤══╝",
    "    ├────────1▶┤           │           │",
    "    ╘══════════╪═════════4▶╛           │",
    "               ╰─────────────────────1▶╯",
  ]);
});

test("six members fit at 100 columns within the width and height; a seventh or a small pane falls back", () => {
  const names = ["coordinator", "alpha", "bravo", "charlie", "delta", "echo"];
  const edges = names.slice(1).map((to) => ({ from: "coordinator", to, count: 2 }));
  const painted = names.map((name) => ({ name, paint: (text: string) => `\u001b[31m${text}\u001b[39m` }));
  const lines = drawGraph(edges, painted, 96, 20);
  assert.equal(lines.length, 3 + edges.length);
  for (const line of lines) assert.ok(visibleWidth(line) <= 96, line);
  assert.match(lines[1]!, /\u001b\[31mcoordin/);
  assert.ok(lines.slice(3).every((line) => line.includes("━2▶┙")), "two posts each: a heavy lane ending at its recipient");
  assert.deepEqual(drawGraph([...edges, { from: "echo", to: "foxtrot", count: 1 }], painted, 200, 40), [DIAGRAM_FALLBACK]);
  assert.deepEqual(drawGraph(edges, painted, 40, 20), [DIAGRAM_FALLBACK], "too narrow");
  assert.deepEqual(drawGraph(edges, painted, 96, 7), [DIAGRAM_FALLBACK], "too short");
});
