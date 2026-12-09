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
  "...WW.WW..",
  "..WWWWWW..",
  "..YKYYKYY.",
  ".YYKYYKYEY",
  ".YYKYYKYYY",
  "..YKYYKYY.",
  "...KYYKY..",
  "....K..K..",
];
const GOLD = rgb(255, 200, 40), WING = rgb(190, 225, 245), DARK = rgb(45, 32, 20), EYE = rgb(255, 255, 255);
const GRAY = rgb(120, 120, 120), DIM_GRAY = rgb(70, 70, 70), LIGHT_GRAY = rgb(160, 160, 160);
const ZZZ = rgb(150, 160, 190);

/** The header bee, 10 columns by 4 rows: gold with dark stripes and small wings; asleep, its eye closes and a `z` floats up. */
export function renderHeaderBee(mode: TerminalColorMode, sleeping = false): string[] {
  const palette: Palette = { Y: GOLD, K: DARK, W: WING, E: sleeping ? DARK : EYE };
  return render(HEADER_BEE, palette, mode, sleeping ? [{ row: 0, col: 9, char: "z", color: ZZZ }] : []);
}

/** What a member is doing, as its sprite shows it. */
export type MemberBeeState = "working" | "waiting" | "approval" | "paused" | "failed" | "stopped";
const WORKER_BODIES: readonly Color[] = [rgb(64, 200, 230), rgb(255, 140, 50), rgb(80, 130, 255), rgb(170, 100, 230), rgb(90, 200, 110), rgb(240, 120, 180)];
const MEMBER_BEE = [
  ".WWW.",
  "YKYYE",
  "YKYKY",
  ".K.K.",
];

const stripeOf = (state: MemberBeeState) => {
  if (state === "approval") return rgb(255, 150, 0);
  if (state === "paused") return rgb(110, 130, 220);
  return state === "failed" ? rgb(225, 45, 45) : DARK;
};
const bodyOf = (hueIndex: number, isCoordinator: boolean) => isCoordinator ? GOLD : WORKER_BODIES[((hueIndex % WORKER_BODIES.length) + WORKER_BODIES.length) % WORKER_BODIES.length];
/** `text` in a member's body colour, the same tint its bee has. */
export const tintMember = (text: string, member: { hueIndex: number; isCoordinator: boolean }, mode: TerminalColorMode) => styleText(text, { fg: bodyOf(member.hueIndex, member.isCoordinator) }, mode);
/**
 * A member's bee, 6 columns by 2 rows: gold for the coordinator, one tint per worker by `hueIndex`. The last column stays
 * free for the `z` of a member that waits. An approval request turns the stripes amber, a quota pause blue, a failure red, a stop gray.
 */
export function renderMemberBee(member: { hueIndex: number; state: MemberBeeState; isCoordinator: boolean }, mode: TerminalColorMode): string[] {
  const { state } = member;
  const body = bodyOf(member.hueIndex, member.isCoordinator);
  const stripe = stripeOf(state);
  const palette: Palette = state === "stopped" ? { Y: GRAY, K: DIM_GRAY, W: LIGHT_GRAY, E: LIGHT_GRAY } : { Y: body, K: stripe, W: WING, E: EYE };
  const pixels = MEMBER_BEE.map((row) => `${row} `);
  return render(pixels, palette, mode, state === "waiting" ? [{ row: 0, col: 5, char: "z", color: ZZZ }] : []);
}
