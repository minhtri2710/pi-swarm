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

/**
 * The keys of a bee's pixels: O outline; H L Y S its body from the lit top left to the shaded belly; k K a stripe in light
 * and in shade; V W w a wing's glint, pane and edge; E the eye's lid line, e its glint, F the rest of an open eye, l of a closed one; P the
 * blush; C c J the crown, its band and its jewel; A the antennae.
 */
const QUEEN = [
  ".....ww...ww............",
  "....wVVw.wVVw.C..C..C...",
  "....wVWWwwVWWwCC.C.CC...",
  "....wVWWWwVWWwCCCJCCC...",
  "....wWWWWwVWWwccccccc...",
  ".....wwWWwWWwOOHHHLOO...",
  "....OOwwwwwwOHHHLLLLLO..",
  "...OkkHLLkkOHHLLLLLLYYO.",
  "..OHLkkLLkkOLLLLLYYeFYO.",
  "OOOLLKKLYKKOLLLYYYYEEYO.",
  "OOLLLKKYYKKOLYYYYYYFFYO.",
  "..OYYKKYYKKOYYYYYYYYPPO.",
  "..OYYKKYYKKSOYYYYSSSSSO.",
  "...OKKYSSKKSOYYSSSSSSO..",
  "....OOSSKKSSOOOSSSSOO...",
  "......OOOOOO...OOOO.....",
];
/** One round body like the queen's, a large tilted wing before a small one. Its stripes are never as dark as a terminal, or they read as gaps. */
const WORKER = [
  ".www......A.A.",
  "wVVWw.ww.A.A..",
  "wVWWWwVwOOOO..",
  ".wwwOOwHHHLLO.",
  ".OHkLLkHLLLeLO",
  "OOLkLLkLLYlEYO",
  ".OYkYYkYYYYPPO",
  "..OOSSkSSSOO..",
];
const COORDINATOR = [".www....C.C.C.", "wVVWw.wwCCJCC.", ...WORKER.slice(2)];

const DARK = rgb(44, 28, 26), GRAY = rgb(120, 120, 126);
const CROWN = { C: rgb(255, 226, 110), c: rgb(206, 140, 36), J: rgb(224, 50, 84) };
const WINGS = { V: rgb(240, 250, 255), W: rgb(186, 212, 240), w: rgb(120, 146, 190) };
/** A bee's colours from its outline, its four body tones (lit to shaded) and its stripe in light; the eye open or closed. */
const bee = (outline: Color, [H, L, Y, S]: readonly [Color, Color, Color, Color], k: Color, asleep: boolean): Palette =>
  ({ ...WINGS, ...CROWN, O: outline, A: outline, H, L, Y, S, k, K: DARK, P: rgb(250, 140, 120), E: DARK, e: asleep ? Y : rgb(255, 255, 255), F: asleep ? Y : DARK, l: asleep ? DARK : Y });
const GOLD = [rgb(255, 244, 190), rgb(255, 220, 96), rgb(246, 184, 46), rgb(196, 112, 30)] as const;
const ZZZ = rgb(150, 160, 190);

/** Columns and rows of `renderHeaderBee`. */
export const HEADER_BEE_WIDTH = QUEEN[0]!.length, HEADER_BEE_HEIGHT = QUEEN.length / 2;
/** The header bee, a queen with a jewelled crown. Asleep, her eye is closed and a `z` and a `Z` rise to the top right corner. */
export function renderHeaderBee(mode: TerminalColorMode, sleeping = false): string[] {
  return render(QUEEN, bee(rgb(92, 44, 28), GOLD, rgb(88, 46, 40), sleeping), mode, sleeping ? [{ row: 0, col: HEADER_BEE_WIDTH - 1, char: "Z", color: ZZZ }, { row: 1, col: HEADER_BEE_WIDTH - 2, char: "z", color: ZZZ }] : []);
}

/** What a member is doing, as its sprite shows it. */
export type MemberBeeState = "working" | "waiting" | "approval" | "paused" | "failed" | "stopped";
/** Columns and rows of `renderMemberBee`. */
export const MEMBER_BEE_WIDTH = WORKER[0]!.length, MEMBER_BEE_HEIGHT = WORKER.length / 2;
const MEMBER_BEES: Record<MemberBeeState, Palette> = {
  working: bee(rgb(150, 82, 36), GOLD, rgb(88, 44, 30), false),
  waiting: bee(rgb(104, 60, 52), [rgb(215, 180, 135), rgb(178, 136, 92), rgb(140, 98, 44), rgb(118, 84, 30)], rgb(74, 46, 34), true),
  approval: bee(rgb(166, 66, 14), [rgb(255, 222, 170), rgb(255, 168, 70), rgb(255, 128, 20), rgb(190, 74, 10)], rgb(100, 40, 20), false),
  paused: bee(rgb(52, 62, 160), [rgb(206, 226, 255), rgb(134, 170, 255), rgb(88, 118, 236), rgb(62, 78, 190)], rgb(38, 42, 110), true),
  failed: bee(rgb(150, 24, 44), [rgb(255, 200, 190), rgb(255, 112, 104), rgb(226, 50, 56), rgb(172, 28, 32)], rgb(96, 14, 30), false),
  stopped: { ...bee(rgb(84, 84, 90), [rgb(168, 168, 174), rgb(142, 142, 148), GRAY, rgb(96, 96, 102)], rgb(66, 66, 72), true), V: rgb(150, 150, 156), W: GRAY, w: rgb(84, 84, 90), P: GRAY, C: rgb(168, 168, 174), c: GRAY, J: rgb(88, 88, 94) },
};
/** What rises from a bee's top right corner: it dozes, or asks for its person. */
const CORNER: Partial<Record<MemberBeeState, Pick<Overlay, "char" | "color">>> = { waiting: { char: "z", color: ZZZ }, approval: { char: "!", color: rgb(255, 210, 60) } };
/**
 * A member's bee, coloured by its state alone: gold while it works, a dull brown dozing with a `z` while it waits, orange
 * with a `!` for an approval, blue and asleep for a quota pause, red for a failure, gray once stopped. The coordinator
 * wears a crown in place of antennae.
 */
export function renderMemberBee(member: { state: MemberBeeState; isCoordinator: boolean }, mode: TerminalColorMode): string[] {
  const corner = CORNER[member.state];
  return render(member.isCoordinator ? COORDINATOR : WORKER, MEMBER_BEES[member.state], mode, corner ? [{ row: 0, col: MEMBER_BEE_WIDTH - 1, ...corner }] : []);
}
