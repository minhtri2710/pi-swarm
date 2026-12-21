import { rgbColor, styleText, type Color, type TerminalColorMode } from "@earendil-works/pi-tui";

/** A pixel is a palette key; `.` is empty. Two pixel rows make one terminal row, with half blocks. */
type Palette = Record<string, Color>;
type Overlay = { row: number; col: number; char: string; color: Color };

const rgb = (r: number, g: number, b: number) => rgbColor(r, g, b);

/** Two vertically stacked pixels as one cell: empty, upper half, lower half, full, or upper over lower. */
function cell(top: Color | undefined, bottom: Color | undefined, mode: TerminalColorMode): string {
  if (!top && !bottom) return " ";
  if (top && !bottom) return styleText("▀", { fg: top }, mode);
  if (!top && bottom) return styleText("▄", { fg: bottom }, mode);
  const same = top!.kind === "rgb" && bottom!.kind === "rgb" && top!.r === bottom!.r && top!.g === bottom!.g && top!.b === bottom!.b;
  return same ? styleText("█", { fg: top }, mode) : styleText("▀", { fg: top, bg: bottom }, mode);
}

/** Pixel rows `(2y, 2y+1)` of `pixels` as terminal rows of half blocks; `.` and unknown keys are empty. */
export function render(pixels: readonly string[], palette: Palette, mode: TerminalColorMode, overlays: readonly Overlay[] = []): string[] {
  const rows: string[] = [];
  for (let y = 0; y < pixels.length; y += 2) {
    const upper = pixels[y], lower = pixels[y + 1] ?? "";
    const cells: string[] = [];
    for (let x = 0; x < upper.length; x++) cells.push(cell(palette[upper[x]], palette[lower[x] ?? "."], mode));
    for (const overlay of overlays) if (overlay.row === rows.length) cells[overlay.col] = styleText(overlay.char, { fg: overlay.color }, mode);
    rows.push(cells.join(""));
  }
  return rows;
}

const HEADER_BEE = [
  "........C.C.C",
  "........CCJCC",
  "..WWW...YYYY.",
  ".WWWWW.YYEYYY",
  "..WW.YYYYYYYY",
  ".TYKYKYKYYYY.",
  "..SKSKSKSSS..",
  "...K...K.....",
];
const GOLD = rgb(255, 200, 40), CROWN = rgb(255, 225, 90), JEWEL = rgb(220, 40, 60), WING = rgb(205, 235, 250), DARK = rgb(45, 32, 20), EYE = rgb(255, 255, 255);
const GRAY = rgb(120, 120, 120), DIM_GRAY = rgb(70, 70, 70), LIGHT_GRAY = rgb(160, 160, 160);
const ZZZ = rgb(150, 160, 190);
const shade = (color: Color) => color.kind === "rgb" ? rgb(Math.round(color.r * 0.6), Math.round(color.g * 0.6), Math.round(color.b * 0.6)) : color;

/** Columns and rows of `renderHeaderBee`. */
export const HEADER_BEE_WIDTH = HEADER_BEE[0]!.length, HEADER_BEE_HEIGHT = HEADER_BEE.length / 2;
/**
 * The header bee, a queen: gold with dark stripes, a shaded belly, light wings and a crown with a red jewel.
 * Asleep, its eye closes and a `Z` sits in the top left corner, which the crown and wings leave empty.
 */
export function renderHeaderBee(mode: TerminalColorMode, sleeping = false): string[] {
  const palette: Palette = { Y: GOLD, S: shade(GOLD), K: DARK, T: DARK, W: WING, C: CROWN, J: JEWEL, E: sleeping ? DARK : EYE };
  return render(HEADER_BEE, palette, mode, sleeping ? [{ row: 0, col: 0, char: "Z", color: ZZZ }] : []);
}

/** What a member is doing, as its sprite shows it. */
export type MemberBeeState = "working" | "waiting" | "approval" | "paused" | "failed" | "stopped";
const WORKER_BODIES: readonly Color[] = [rgb(64, 200, 230), rgb(255, 140, 50), rgb(80, 130, 255), rgb(170, 100, 230), rgb(90, 200, 110), rgb(240, 120, 180)];
/** Column 0 of the top row stays empty for the `z` of a member that waits; the coordinator wears a crown over its head. */
const MEMBER_BEE = [
  "..WW.W.",
  ".YKYKYE",
  "TYKYKYY",
  "..SKSK.",
];
const COORDINATOR_BEE = ["..WWCJC", ...MEMBER_BEE.slice(1)];
/** Columns and rows of `renderMemberBee`. */
export const MEMBER_BEE_WIDTH = MEMBER_BEE[0]!.length, MEMBER_BEE_HEIGHT = MEMBER_BEE.length / 2;

const stripeOf = (state: MemberBeeState) => {
  if (state === "approval") return rgb(255, 150, 0);
  if (state === "paused") return rgb(110, 130, 220);
  return state === "failed" ? rgb(225, 45, 45) : DARK;
};
const bodyOf = (hueIndex: number, isCoordinator: boolean) => isCoordinator ? GOLD : WORKER_BODIES[((hueIndex % WORKER_BODIES.length) + WORKER_BODIES.length) % WORKER_BODIES.length];
/** `text` in a member's body colour, the same tint its bee has. */
export const tintMember = (text: string, member: { hueIndex: number; isCoordinator: boolean }, mode: TerminalColorMode) => styleText(text, { fg: bodyOf(member.hueIndex, member.isCoordinator) }, mode);
/**
 * A member's bee, `MEMBER_BEE_WIDTH` columns by 2 rows: a crowned gold queen for the coordinator, one tint per worker by `hueIndex`,
 * each with a shaded belly. A waiting member shows a `z` in the top left corner. An approval request turns the stripes amber,
 * a quota pause blue, a failure red, a stop gray.
 */
export function renderMemberBee(member: { hueIndex: number; state: MemberBeeState; isCoordinator: boolean }, mode: TerminalColorMode): string[] {
  const { state } = member;
  const body = bodyOf(member.hueIndex, member.isCoordinator);
  const stripe = stripeOf(state);
  const palette: Palette = state === "stopped"
    ? { Y: GRAY, S: DIM_GRAY, K: DIM_GRAY, T: DIM_GRAY, W: LIGHT_GRAY, E: LIGHT_GRAY, C: LIGHT_GRAY, J: DIM_GRAY }
    : { Y: body, S: shade(body), K: stripe, T: stripe, W: WING, E: EYE, C: CROWN, J: JEWEL };
  return render(member.isCoordinator ? COORDINATOR_BEE : MEMBER_BEE, palette, mode, state === "waiting" ? [{ row: 0, col: 0, char: "z", color: ZZZ }] : []);
}
