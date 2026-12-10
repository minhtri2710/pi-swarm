import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { MentionEdge } from "./pane.ts";

/** A member as the diagram draws it: its name, and how to colour it (its hue in the pane). */
export type GraphMember = { name: string; paint?: (text: string) => string };
/** Members the diagram has room for in one row; `@all` comes on top as the broadcast node. */
export const DIAGRAM_MAX_MEMBERS = 6;
export const DIAGRAM_FALLBACK = "diagram needs a larger pane";
const GAP = 3, MIN_LABEL = 3;
/** The strokes of a lane by how many posts it carries: ─ for one, ━ for two or three, ═ for four or more. */
const STROKES = [
  { line: "─", tee: ["├", "┤"], end: ["╰", "╯"], cross: "┼" },
  { line: "━", tee: ["┝", "┥"], end: ["┕", "┙"], cross: "┿" },
  { line: "═", tee: ["╞", "╡"], end: ["╘", "╛"], cross: "╪" },
];
export const strokeOf = (count: number) => STROKES[count >= 4 ? 2 : count >= 2 ? 1 : 0]!;

/**
 * The mention graph as a diagram, every line within `width` and at most `height` lines: the members boxed in one row
 * (their order, then names only the edges know, then `@all` in a double box), a trunk down from each box, and one lane
 * per pair of members with an arrow and the post count at each end that was named. `[DIAGRAM_FALLBACK]` when more than
 * six members talk or the pane is too small for them.
 */
export function drawGraph(edges: readonly MentionEdge[], members: readonly GraphMember[], width: number, height: number): string[] {
  const nodes: { name: string; paint?: (text: string) => string; broadcast: boolean }[] = [];
  const indexOf = (name: string) => nodes.findIndex((node) => node.name === name);
  const add = (name: string, paint?: (text: string) => string) => { if (name !== "all" && indexOf(name) < 0) nodes.push({ name, paint, broadcast: false }); };
  const talking = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  for (const member of members) if (talking.has(member.name.toLowerCase())) add(member.name.toLowerCase(), member.paint);
  for (const edge of edges) { add(edge.from); add(edge.to); }
  if (nodes.length > DIAGRAM_MAX_MEMBERS) return [DIAGRAM_FALLBACK];
  if (talking.has("all")) nodes.push({ name: "all", broadcast: true });
  const pairs = new Map<string, { left: number; right: number; toRight: number; toLeft: number }>();
  for (const edge of edges) {
    const from = indexOf(edge.from), to = indexOf(edge.to);
    if (from === to) continue;
    const [left, right] = from < to ? [from, to] : [to, from], key = `${left}:${right}`;
    const pair = pairs.get(key) ?? pairs.set(key, { left, right, toRight: 0, toLeft: 0 }).get(key)!;
    if (from < to) pair.toRight += edge.count; else pair.toLeft += edge.count;
  }
  const lanes = [...pairs.values()].sort((a, b) => a.left - b.left || a.right - b.right);
  const labelRoom = Math.floor((width - GAP * (nodes.length - 1)) / Math.max(1, nodes.length)) - 4;
  if (!lanes.length || labelRoom < MIN_LABEL || height < 3 + lanes.length) return [DIAGRAM_FALLBACK];
  const labels = nodes.map((node) => truncateToWidth(node.broadcast ? "@all" : node.name, labelRoom, "…"));
  const boxes = labels.map((label) => visibleWidth(label) + 4);
  const starts = boxes.map((_, index) => boxes.slice(0, index).reduce((sum, box) => sum + box + GAP, 0));
  const centers = starts.map((start, index) => start + Math.floor(boxes[index]! / 2));
  const total = starts.at(-1)! + boxes.at(-1)!;
  const lastLane = nodes.map((_, index) => lanes.findLastIndex((lane) => lane.left === index || lane.right === index));
  const join = (part: (index: number) => string) => nodes.map((_, index) => part(index)).join(" ".repeat(GAP));
  const frame = (index: number) => nodes[index]!.broadcast ? { h: "═", v: "║", corners: "╔╗╚╝", tee: "╤" } : { h: "─", v: "│", corners: "╭╮╰╯", tee: "┬" };
  const out = [
    join((index) => { const f = frame(index); return f.corners[0] + f.h.repeat(boxes[index]! - 2) + f.corners[1]; }),
    join((index) => { const f = frame(index), label = nodes[index]!.paint?.(labels[index]!) ?? labels[index]!; return `${f.v} ${label} ${f.v}`; }),
    join((index) => {
      const f = frame(index), half = Math.floor(boxes[index]! / 2), stem = lastLane[index]! >= 0 ? f.tee : f.h;
      return f.corners[2] + f.h.repeat(half - 1) + stem + f.h.repeat(boxes[index]! - half - 2) + f.corners[3];
    }),
  ];
  lanes.forEach((lane, row) => {
    const cells = Array.from({ length: total }, () => " ");
    nodes.forEach((_, index) => { if (row <= lastLane[index]!) cells[centers[index]!] = "│"; });
    const stroke = strokeOf(lane.toRight + lane.toLeft), from = centers[lane.left]!, to = centers[lane.right]!;
    for (let x = from + 1; x < to; x++) cells[x] = cells[x] === "│" ? stroke.cross : stroke.line;
    cells[from] = row === lastLane[lane.left] ? stroke.end[0]! : stroke.tee[0]!;
    cells[to] = row === lastLane[lane.right] ? stroke.end[1]! : stroke.tee[1]!;
    const inside = to - from - 1, back = lane.toLeft ? String(lane.toLeft) : "", ahead = lane.toRight ? String(lane.toRight) : "";
    const counted = (back ? 1 + back.length : 0) + (ahead ? 1 + ahead.length : 0) + 1 <= inside;
    if (back) [..."◀" + (counted ? back : "")].forEach((char, offset) => { cells[from + 1 + offset] = char; });
    if (ahead) [...(counted ? ahead : "") + "▶"].reverse().forEach((char, offset) => { cells[to - 1 - offset] = char; });
    out.push(cells.join("").trimEnd());
  });
  return out;
}
