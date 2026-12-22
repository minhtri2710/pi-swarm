import { crc32, deflateSync } from "node:zlib";
import { allocateImageId, getCapabilities, getCellDimensions, getTerminalColorMode, renderImage } from "@earendil-works/pi-tui";
import { HEADER_BEE_HEIGHT, HEADER_BEE_WIDTH, MEMBER_BEE_HEIGHT, MEMBER_BEE_WIDTH, renderHeaderBee, renderMemberBee, type MemberBeeState } from "./sprites.ts";

// 20 x 18. The first eight rows carry the wings and antennae. The crown
// replaces the antennae; a closed eye is a three-pixel bar on row 11.
const flying = [
  "..........ww........",
  ".........w*Vw.......",
  ".....a...wVVWwwww...",
  ".aa...a..wVWWwVWWw..",
  "...a..a..wVWwwVWw...",
  "....a.a...wWwwWw....",
  "....a.SSSKwwKww.....",
  "....SSLLkkLLkkOO....",
];
const folded = [
  "........ZZZ.........",
  "..........Z.........",
  ".....a...Z..........",
  ".aa...a.ZZZ.........",
  "...a..a.............",
  "....a.a.....wwwww...",
  "....a.SSSKOwVVWWWw..",
  "....SSLLkkLLwwwwww..",
];
const crown = ["..C..", "C.C.C", "cGJGc", "cGGGc"];
const body = [
  "...SLLHHLkkLLkkYO...",
  "..OLLLHLLssYYssYO...",
  "..OY*EYYYssYYssSSO..",
  "..OYEEYYYssYYssSSO..",
  "..OYYYYYYssYYssSSOOO",
  "..OPPYYYYKKYYKKSSO..",
  "...OSSSSSKKSSKKSO...",
  "....OOSSKKSSKKOO....",
  "......OOOOOOOO......",
  "....................",
];

const common = { "*": 0xffffff, E: 0x1c1018, P: 0xf58f94, Z: 0x9a9bb8,
  w: 0x7f95bd, V: 0xe9f2fc, W: 0xb9cbe4, C: 0xfff0b0, c: 0xb0701e, G: 0xf4c542, J: 0xe2355f };
const colors = (a: number, O: number, H: number, L: number, Y: number, S: number, k: number, s: number, K: number) =>
  ({ ...common, a, O, H, L, Y, S, k, s, K });
const palettes: Record<MemberBeeState, Record<string, number>> = {
  working:  colors(0x5d3a34, 0x43201a, 0xfff6d0, 0xfbdf7c, 0xeebb42, 0xb8622c, 0x5c4a3c, 0x38261f, 0x1f1216),
  waiting:  colors(0x4d3d39, 0x33231f, 0xeadabf, 0xc9a67c, 0xa57f5a, 0x74503a, 0x54443a, 0x33251f, 0x1c1416),
  approval: colors(0x61352c, 0x471b12, 0xffe9cc, 0xffb566, 0xf28830, 0xb8441c, 0x664034, 0x40211a, 0x22100f),
  paused:   colors(0x383d6a, 0x1e2350, 0xe6f1ff, 0xa3c4ff, 0x6c93f0, 0x3f4fb8, 0x3f4a78, 0x222a52, 0x10122a),
  failed:   colors(0x5d2a3c, 0x431022, 0xfbdcd2, 0xf08c82, 0xdc4c58, 0x9c2f58, 0x5e3543, 0x3b1a29, 0x1f0d18),
  stopped:  { ...colors(0x44444a, 0x2a2a30, 0xd8d8de, 0xaeaeb7, 0x888892, 0x5b5b64, 0x4a4a52, 0x2b2b31, 0x17171b),
    w: 0x66666f, V: 0xa2a2aa, W: 0x85858e, P: 0x888892 },
};

function grid(state: MemberBeeState, queen: boolean) {
  const closed = state === "waiting" || state === "paused" || state === "stopped";
  const rows = [...(closed ? folded : flying), ...body];
  if (queen) {
    for (let i = 0; i < 7; i++) rows[i] = rows[i].replaceAll("a", ".");
    crown.forEach((band, i) => rows[i + 3] = "..." + band + rows[i + 3].slice(8));
  }
  if (closed) {
    rows[10] = "..OYYYYYYssYYssSSO..";
    rows[11] = "..OYEEEYYssYYssSSO..";
  }
  if (state === "stopped") return rows.map(row => row.replaceAll("Z", "."));
  return rows;
}

function chunk(name: string, data = Buffer.alloc(0)) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(name, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

export type BeeSlot = { x: number; state: MemberBeeState; coordinator: boolean };
export type BeeFrame = ReturnType<ReturnType<typeof beeRenderer>>;

function rowPng(width: number, height: number, scale: number, bees: BeeSlot[]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8); // RGBA
  const stride = width * 4 + 1;
  const pixels = Buffer.alloc(stride * height); // filter byte 0, transparent gaps
  const y = Math.floor((height - 18 * scale) / 2);
  for (const bee of bees) {
    const palette = palettes[bee.state];
    grid(bee.state, bee.coordinator).forEach((row, j) => {
      for (let i = 0; i < row.length; i++) {
        if (row[i] === ".") continue;
        const rgba = palette[row[i]] * 256 + 255;
        const start = 1 + (y + j * scale) * stride + (bee.x + i * scale) * 4;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++)
          pixels.writeUInt32BE(rgba, start + dy * stride + dx * 4);
      }
    });
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND")]).toString("base64");
}

/** Each pane owns its image ids. A frame reserves the sprite cells before the board clips its text. */
export function beeRenderer(showImages: boolean) {
  const cache = new Map<number, { id: number; key: string; sequence: string }>();
  return (width: number) => {
    const { widthPx: cw, heightPx: ch } = getCellDimensions();
    const scale = Math.min(Math.max(1, Math.round(cw / 4)), Math.floor(HEADER_BEE_HEIGHT * ch / 36));
    const images = showImages && getCapabilities().images === "kitty" && scale > 0;
    const memberWidth = images ? Math.ceil(20 * scale / cw) : MEMBER_BEE_WIDTH;
    const headerWidth = images ? Math.ceil(40 * scale / cw) : HEADER_BEE_WIDTH;
    const mode = getTerminalColorMode();
    const blank = (cols: number, rows: number) => Array<string>(rows).fill(" ".repeat(cols));
    return {
      memberWidth, headerWidth,
      header: (sleeping: boolean) => images ? blank(headerWidth, HEADER_BEE_HEIGHT) : renderHeaderBee(mode, sleeping),
      member: ({ state, coordinator }: Omit<BeeSlot, "x">) => images ? blank(memberWidth, MEMBER_BEE_HEIGHT) : renderMemberBee({ state, isCoordinator: coordinator }, mode),
      // pi-tui tracks one placement per line. Anchor the whole transparent strip at column zero,
      // after clipping, and leave the cursor there for the text. Never draw into the next section.
      place(lines: string[], at: number, row: number, bees: BeeSlot[], large = false) {
        const rows = large ? HEADER_BEE_HEIGHT : MEMBER_BEE_HEIGHT, cols = large ? headerWidth : memberWidth;
        if (!images || at + rows > lines.length || bees.some(bee => bee.x + cols > width)) return;
        const old = cache.get(row);
        const key = [width, cw, ch, large, ...bees.flatMap(bee => [bee.x, bee.state, bee.coordinator])].join(":");
        if (old?.key === key) {
          lines[at] = old.sequence + lines[at];
          return;
        }
        const id = old?.id ?? allocateImageId(), step = large ? 2 * scale : scale;
        const pad = Math.floor((cols * cw - 20 * step) / 2);
        const dims = { widthPx: width * cw, heightPx: rows * ch };
        const png = rowPng(dims.widthPx, dims.heightPx, step, bees.map(bee => ({ ...bee, x: bee.x * cw + pad })));
        const { sequence } = renderImage(png, dims, { maxWidthCells: width, maxHeightCells: rows, imageId: id, moveCursor: false })!;
        cache.set(row, { id, key, sequence });
        lines[at] = sequence + lines[at];
      },
    };
  };
}
