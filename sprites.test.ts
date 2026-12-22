import assert from "node:assert/strict";
import test from "node:test";
import { rgbColor, visibleWidth, type TerminalColorMode } from "@earendil-works/pi-tui";
import { HEADER_BEE_HEIGHT, HEADER_BEE_WIDTH, MEMBER_BEE_HEIGHT, MEMBER_BEE_WIDTH, render, renderHeaderBee, renderMemberBee, type MemberBeeState } from "./sprites.ts";

const MODES: TerminalColorMode[] = ["truecolor", "256color"];
const STATES: MemberBeeState[] = ["working", "waiting", "approval", "paused", "failed", "stopped"];
// Anything but a styling sequence (ESC [ ... m) is a control character.
const stray = (row: string) => row.replace(/\u001b\[[0-9;:]*m/g, "").match(/[\u0000-\u001f\u007f-\u009f]/);

const plain = (row: string) => row.replace(/\u001b\[[0-9;:]*m/g, "");

test("the header bee fills its declared size with only styling sequences; asleep, a Z sits in its top right corner", () => {
  assert.deepEqual([HEADER_BEE_WIDTH, HEADER_BEE_HEIGHT], [24, 8]);
  for (const mode of MODES) for (const sleeping of [false, true]) {
    const rows = renderHeaderBee(mode, sleeping);
    assert.equal(rows.length, HEADER_BEE_HEIGHT);
    for (const row of rows) { assert.equal(visibleWidth(row), HEADER_BEE_WIDTH); assert.equal(stray(row), null); }
  }
  assert.equal(plain(renderHeaderBee("truecolor", true)[0]!).at(-1), "Z");
  assert.doesNotMatch(renderHeaderBee("truecolor", false).map(plain).join(""), /z/i);
});

test("a member bee is 4 rows of its declared width with only styling sequences, in every state", () => {
  assert.deepEqual([MEMBER_BEE_WIDTH, MEMBER_BEE_HEIGHT], [14, 4]);
  for (const mode of MODES) for (const state of STATES) for (const isCoordinator of [false, true]) {
    const rows = renderMemberBee({ state, isCoordinator }, mode);
    assert.equal(rows.length, MEMBER_BEE_HEIGHT);
    for (const row of rows) { assert.equal(visibleWidth(row), MEMBER_BEE_WIDTH); assert.equal(stray(row), null); }
  }
});

test("member bees differ by state and for the coordinator in both colour modes; only a waiting one shows a z, only an approval a !", () => {
  for (const mode of MODES) {
    const sprite = (state: MemberBeeState, isCoordinator = false) => renderMemberBee({ state, isCoordinator }, mode).join("\n");
    assert.equal(new Set(STATES.map((state) => sprite(state))).size, STATES.length);
    assert.notEqual(sprite("working", true), sprite("working"));
    for (const state of STATES) {
      const corner = plain(sprite(state)).split("\n")[0]!.at(-1);
      assert.equal(corner === "z", state === "waiting", state);
      assert.equal(corner === "!", state === "approval", state);
    }
    // The coordinator's crown changes the shape of its top row, not only its colour.
    assert.notEqual(plain(sprite("working", true).split("\n")[0]!), plain(sprite("working").split("\n")[0]!));
  }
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
