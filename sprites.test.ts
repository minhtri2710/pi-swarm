import assert from "node:assert/strict";
import test from "node:test";
import { rgbColor, visibleWidth, type TerminalColorMode } from "@earendil-works/pi-tui";
import { HEADER_BEE_HEIGHT, HEADER_BEE_WIDTH, MEMBER_BEE_HEIGHT, MEMBER_BEE_WIDTH, render, renderHeaderBee, renderMemberBee, type MemberBeeState } from "./sprites.ts";

const MODES: TerminalColorMode[] = ["truecolor", "256color"];
const STATES: MemberBeeState[] = ["working", "waiting", "approval", "paused", "failed", "stopped"];
// Anything but a styling sequence (ESC [ ... m) is a control character.
const stray = (row: string) => row.replace(/\u001b\[[0-9;:]*m/g, "").match(/[\u0000-\u001f\u007f-\u009f]/);

const plain = (row: string) => row.replace(/\u001b\[[0-9;:]*m/g, "");

test("the header bee fills its declared size with only styling sequences; asleep, a Z sits in its top left corner", () => {
  assert.equal(HEADER_BEE_HEIGHT, 4);
  for (const mode of MODES) for (const sleeping of [false, true]) {
    const rows = renderHeaderBee(mode, sleeping);
    assert.equal(rows.length, HEADER_BEE_HEIGHT);
    for (const row of rows) { assert.equal(visibleWidth(row), HEADER_BEE_WIDTH); assert.equal(stray(row), null); }
  }
  assert.equal(plain(renderHeaderBee("truecolor", true)[0]!)[0], "Z");
  assert.doesNotMatch(renderHeaderBee("truecolor", false).map(plain).join(""), /z/i);
});

test("a member bee is 2 rows of its declared width with only styling sequences, in every state and tint", () => {
  assert.equal(MEMBER_BEE_HEIGHT, 2);
  for (const mode of MODES) for (const state of STATES) for (const isCoordinator of [false, true]) for (let hueIndex = 0; hueIndex < 7; hueIndex++) {
    const rows = renderMemberBee({ hueIndex, state, isCoordinator }, mode);
    assert.equal(rows.length, MEMBER_BEE_HEIGHT);
    for (const row of rows) { assert.equal(visibleWidth(row), MEMBER_BEE_WIDTH); assert.equal(stray(row), null); }
  }
});

test("member bees differ by state, by worker tint and for the coordinator; only a waiting one shows a z", () => {
  const sprite = (hueIndex: number, state: MemberBeeState, isCoordinator = false) => renderMemberBee({ hueIndex, state, isCoordinator }, "truecolor").join("\n");
  assert.equal(new Set(STATES.map((state) => sprite(0, state))).size, STATES.length);
  assert.equal(new Set([0, 1, 2, 3, 4, 5].map((hue) => sprite(hue, "working"))).size, 6);
  assert.equal(sprite(6, "working"), sprite(0, "working"));
  assert.notEqual(sprite(0, "working", true), sprite(0, "working"));
  for (const state of STATES) assert.equal(plain(sprite(0, state))[0] === "z", state === "waiting", state);
  // The coordinator's crown changes the shape of its top row, not only its colour.
  assert.notEqual(plain(sprite(0, "working", true).split("\n")[0]!), plain(sprite(0, "working").split("\n")[0]!));
});

test("a pixel pair renders as empty, upper half, lower half, full block, or upper over lower", () => {
  const a = rgbColor(10, 20, 30), b = rgbColor(200, 100, 50);
  const rows = render(["ab.a.a", "aa.b.."], { a, b }, "truecolor");
  // Columns: 0 same color twice; 1 different colors; 2 both empty; 3 different colors; 4 both empty; 5 upper only.
  const plain = rows[0].replace(/\u001b\[[0-9;:]*m/g, "");
  assert.equal(plain, "█▀ ▀ ▀");
  assert.match(rows[0], /▀/);
  assert.notEqual(render(["a"], { a }, "truecolor")[0], render([".a"], { a }, "truecolor")[0]);
  const lowerOnly = render([".", "a"], { a }, "truecolor")[0];
  assert.equal(lowerOnly.replace(/\u001b\[[0-9;:]*m/g, ""), "▄");
  assert.equal(render(["a"], { a }, "truecolor")[0].replace(/\u001b\[[0-9;:]*m/g, ""), "▀");
  assert.match(rows[0], /\u001b\[[0-9;:]*4[0-9;:]*m/);
});
