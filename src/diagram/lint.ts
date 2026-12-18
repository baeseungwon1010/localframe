import type { SceneNode } from '../../shared/schema.ts';
import { linePoints } from '../engine/geometry.ts';
import { labelNode } from '../engine/labels.ts';
import { type Point, type Rect, apply } from '../engine/math.ts';
import type { Built } from './build.ts';
import { groupPath } from './spec.ts';

/**
 * What a reader would trip over, measured on the built diagram: words too small to read at the
 * size it will be seen, boxes on top of each other, connectors that cross or run through boxes,
 * boxes with too much in them, colour that no longer means anything. Each issue says what to change
 * in the spec, so whoever wrote it can fix it without looking at coordinates.
 */

export type Issue = { level: 'error' | 'warn' | 'info'; code: string; message: string; at?: string };

/** How wide the diagram is shown when it fits a screen or a slide. */
export const VIEW_WIDTH = 1600;
/** Smallest text size (px, as shown) that still reads comfortably. */
export const MIN_SHOWN = 12;
const MAX_TEXT = 40;
const MAX_NOTE = 90;
/** About where words on an edge start to wrap. */
const MAX_EDGE = 24;
const MAX_LAYER = 7;

export function lintDiagram(b: Built): { issues: Issue[]; size: { width: number; height: number }; scale: number } {
  const { doc, diagram: d } = b;
  const issues: Issue[] = [];
  const all = [...doc.all()];
  const bounds = all.filter((n) => n.parentId === null).map((n) => doc.worldBounds(n.id));
  const right = Math.max(...bounds.map((r) => r.x + r.width));
  const bottom = Math.max(...bounds.map((r) => r.y + r.height));
  const size = { width: Math.ceil(right + 48), height: Math.ceil(bottom + 48) };
  const scale = Math.min(1, VIEW_WIDTH / size.width);

  // text too small once the whole diagram fits the view
  const sizes = all.flatMap((n) => [...(n.text ? [n.text.fontSize, ...(n.text.runs ?? []).map((r) => r.fontSize ?? n.text!.fontSize)] : []), ...(n.label ? [n.label.fontSize, ...(n.label.runs ?? []).map((r) => r.fontSize ?? n.label!.fontSize)] : [])]);
  const smallest = Math.min(...sizes);
  if (smallest * scale < MIN_SHOWN) {
    issues.push({
      level: 'warn',
      code: 'tiny-text',
      message: `The diagram is ${size.width}px wide, so at ${VIEW_WIDTH}px its ${smallest}px text shows at ${(smallest * scale).toFixed(1)}px. Split it into two diagrams (an overview and a detail), or shorten the longest labels. If it is one long chain of steps, direction "down" also helps; a wide system of many boxes side by side doesn't get better going down.`,
    });
  }

  const box = (id: string) => doc.get(id)!;
  const specOf = new Map([...b.ids.nodes].map(([spec, id]) => [id, spec]));
  const boxes = [...b.ids.nodes.values()].map(box);

  // boxes on top of each other
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlap(boxes[i], boxes[j], 2)) issues.push({ level: 'error', code: 'overlap', message: `"${specOf.get(boxes[i].id)}" and "${specOf.get(boxes[j].id)}" overlap.`, at: specOf.get(boxes[i].id) });
    }
  }
  // group frames that run into each other
  const frames = [...b.ids.groups].map(([g, id]) => [g, box(id)] as const);
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      const [a, c] = [frames[i], frames[j]];
      // a group inside another is drawn inside it, all of it
      const inner = groupPath(d, a[0]).includes(c[0]) ? a : groupPath(d, c[0]).includes(a[0]) ? c : null;
      if (inner) {
        const outer = inner === a ? c : a;
        const [r, o] = [inner[1], outer[1]];
        if (r.x < o.x || r.y < o.y || r.x + r.width > o.x + o.width || r.y + r.height > o.y + o.height) {
          issues.push({ level: 'warn', code: 'group-overlap', message: `Group "${inner[0]}" is in "${outer[0]}" but isn't drawn inside it. Report it: the builder draws a group inside the one it's in.`, at: inner[0] });
        }
        continue;
      }
      if (overlap(frames[i][1], frames[j][1], 0)) {
        issues.push({ level: 'warn', code: 'group-overlap', message: `Groups "${frames[i][0]}" and "${frames[j][0]}" overlap: their boxes share layers of the flow. Put each group's boxes in a run of steps of their own, or, for groups that take turns, put every box in a group (none inside another) to draw them as lanes.`, at: frames[i][0] });
      }
    }
  }

  // a box drawn inside a group it isn't in reads as part of that group
  const groupOfBox = new Map(d.nodes.map((n) => [b.ids.nodes.get(n.id)!, n.group]));
  for (const [g, frame] of frames) {
    for (const other of boxes) {
      if (!groupPath(d, groupOfBox.get(other.id)).includes(g) && overlap(frame, other, 0)) {
        issues.push({ level: 'warn', code: 'box-in-group', message: `"${specOf.get(other.id)}" is drawn inside group "${g}" but isn't in it. Put it in the group, or list it apart from the group's nodes.`, at: specOf.get(other.id) });
      }
    }
  }

  // words that don't fit, and boxes that say too much
  for (const n of d.nodes) {
    const node = box(b.ids.nodes.get(n.id)!);
    const ln = labelNode(node);
    if (ln && ln.height > node.height + 1) issues.push({ level: 'error', code: 'overflow', message: `The words of "${n.id}" don't fit its box.`, at: n.id });
    if ([...n.text].length > MAX_TEXT) issues.push({ level: 'warn', code: 'long-text', message: `"${n.id}" has ${[...n.text].length} characters; keep a box's text under ${MAX_TEXT} and move detail into its note.`, at: n.id });
    if (n.note && [...n.note].length > MAX_NOTE) issues.push({ level: 'warn', code: 'long-note', message: `The note of "${n.id}" has ${[...n.note].length} characters; keep it under ${MAX_NOTE}, or make it a box of its own.`, at: n.id });
  }

  // words on an edge wrap past a width: then they read as two labels
  b.ids.edges.forEach((id, i) => {
    const e = d.edges[i];
    const ln = labelNode(box(id));
    if (e.label && ln && ln.height > (ln.text?.fontSize ?? 15) * 1.8) {
      issues.push({ level: 'warn', code: 'long-edge-label', message: `The words on ${e.from} → ${e.to} ("${e.label}") wrap onto two lines; keep an edge's words to a few (name what passes, not how), about ${MAX_EDGE} characters at most.`, at: e.from });
    }
  });

  // connectors: through boxes, and across each other
  const paths = b.ids.edges.map((id) => worldPath(doc.get(id)!, doc));
  b.ids.edges.forEach((id, i) => {
    const line = box(id);
    const e = d.edges[i];
    const ends = new Set([line.startBind?.nodeId, line.endBind?.nodeId]);
    for (const other of boxes) {
      if (ends.has(other.id)) continue;
      if (pathHits(paths[i], shrink(other, 3))) {
        issues.push({ level: 'warn', code: 'edge-through-box', message: `The edge ${e.from} → ${e.to} runs through "${specOf.get(other.id)}". Reorder the nodes or edges, or split a long jump into steps.`, at: e.from });
      } else if (headsInto(paths[i], other) && !d.edges.some((o) => o.from === e.from && specOf.get(other.id) === o.to)) {
        // (a trunk shared with an edge to that box, from the same box, does go there)
        // a long run that stops just short of another box, heading at it, reads as going there
        issues.push({ level: 'warn', code: 'edge-along-box', message: `The edge ${e.from} → ${e.to} runs right next to "${specOf.get(other.id)}", so it looks like it goes there. Reorder the nodes, or report it: the builder keeps edges clear of other boxes.`, at: e.from });
      }
    }
  });
  // an edge run along a group's dashed side, close by, reads as part of the frame
  b.ids.edges.forEach((_, i) => {
    const e = d.edges[i];
    const p = paths[i];
    for (const [g, f] of frames) {
      const hugs = p.slice(1).some((q, k) => {
        const a = p[k];
        const level = Math.abs(a.y - q.y) < 0.5;
        const [lo, hi] = level ? [Math.min(a.x, q.x), Math.max(a.x, q.x)] : [Math.min(a.y, q.y), Math.max(a.y, q.y)];
        const [sLo, sHi] = level ? [f.x, f.x + f.width] : [f.y, f.y + f.height];
        const sides = level ? [f.y, f.y + f.height] : [f.x, f.x + f.width];
        const at = level ? a.y : a.x;
        return Math.min(hi, sHi) - Math.max(lo, sLo) >= 60 && sides.some((s) => Math.abs(at - s) < 6);
      });
      if (hugs) {
        issues.push({ level: 'warn', code: 'edge-along-frame', message: `The edge ${e.from} → ${e.to} runs along the side of group "${g}", so it reads as part of the frame. Reorder the nodes or groups, or report it: the builder keeps edges off frames.`, at: e.from });
        break;
      }
    }
  });
  // an edge drawn over a group's title hides the name of the group
  const titles = frames.flatMap(([g, frame]) => {
    const t = all.find((n) => n.type === 'TEXT' && n.parentId === null && n.x >= frame.x && n.x < frame.x + 40 && n.y >= frame.y && n.y < frame.y + 30);
    return t ? [[g, t] as const] : [];
  });
  b.ids.edges.forEach((_, i) => {
    const e = d.edges[i];
    for (const [g, t] of titles) {
      // (a title drawn over the edges, on a backing, breaks the line as an edge's words do)
      if ((t.order ?? '') > (box(b.ids.edges[i]).order ?? '')) continue;
      if (pathHits(paths[i], shrink(t, -2))) {
        issues.push({ level: 'warn', code: 'edge-over-title', message: `The edge ${e.from} → ${e.to} runs over the title of group "${g}". Reorder the nodes or groups so the edge doesn't pass the group's top.`, at: e.from });
      }
    }
  });
  // two edges drawn along the same path: the one on top hides the other
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      const p = paths[i];
      const q = paths[j];
      const same = (a: typeof p, b: typeof p) => a.length === b.length && a.every((pt, k) => Math.abs(pt.x - b[k].x) < 2 && Math.abs(pt.y - b[k].y) < 2);
      if (!same(p, q) && !same(p, [...q].reverse())) continue;
      const [e, f] = [d.edges[i], d.edges[j]];
      issues.push({ level: 'warn', code: 'same-path', message: `The edges ${e.from} → ${e.to} and ${f.from} → ${f.to} are drawn on the same path, so one hides the other. Make them one edge: "${e.from} <-> ${e.to}: ${e.label ?? 'there'} / ${f.label ?? 'back'}".`, at: e.from });
    }
  }
  // an edge drawn through another's words: they're struck through, or read as its own
  b.ids.edges.forEach((id, i) => {
    const ln = labelNode(box(id));
    if (!d.edges[i].label || !ln) return;
    const c = apply(doc.world(id), { x: ln.x + ln.width / 2, y: ln.y + ln.height / 2 });
    const words = { x: c.x - ln.width / 2 + 2, y: c.y - ln.height / 2 + 2, width: ln.width - 4, height: ln.height - 4 };
    paths.forEach((p, j) => {
      if (j === i || !pathHits(p, words)) return;
      const [e, f] = [d.edges[i], d.edges[j]];
      issues.push({ level: 'warn', code: 'edge-over-words', message: `The edge ${f.from} → ${f.to} runs through the words on ${e.from} → ${e.to} ("${e.label}"). Reorder the nodes, or report it: the builder places words clear of other edges.`, at: e.from });
    });
  });
  // two edges between different boxes running along one line for a stretch: they read as one
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      const [e, f] = [d.edges[i], d.edges[j]];
      if ([e.from, e.to].some((x) => x === f.from || x === f.to)) continue;
      if (sharedRun(paths[i], paths[j]) < 16) continue;
      issues.push({ level: 'warn', code: 'shared-run', message: `The edges ${e.from} → ${e.to} and ${f.from} → ${f.to} run along the same line for a stretch, so they read as one. Reorder the nodes, or report it: the builder gives each its own lane.`, at: e.from });
    }
  }
  let crossings = 0;
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      // (edges from or to the same box share a trunk where they fan out: that runs along, it doesn't
      // cross, so only real crossings count, and edges sharing a box can still cross on the way)
      crossings += crossCount(paths[i], paths[j]);
    }
  }
  if (crossings > 0) {
    issues.push({ level: crossings > 2 ? 'warn' : 'info', code: 'crossings', message: `${crossings} place${crossings === 1 ? '' : 's'} where edges cross. Listing nodes in the order the flow visits them, or grouping related nodes, usually removes them.` });
  }

  // too much in one step of the flow
  const perLayer = new Map<number, string[]>();
  for (const n of d.nodes) {
    const node = box(b.ids.nodes.get(n.id)!);
    const key = Math.round(d.direction === 'right' ? node.x + node.width / 2 : node.y + node.height / 2);
    perLayer.set(key, [...(perLayer.get(key) ?? []), n.id]);
  }
  for (const ids of perLayer.values()) {
    if (ids.length > MAX_LAYER) issues.push({ level: 'warn', code: 'crowded-layer', message: `${ids.length} nodes side by side (${ids.slice(0, 3).join(', ')}, …). Group them, or split the diagram.`, at: ids[0] });
  }

  // colour that has stopped meaning something
  const coloured = d.nodes.filter((n) => n.role !== 'default' && n.role !== 'muted').length;
  if (d.nodes.length >= 5 && coloured / d.nodes.length > 0.6) {
    issues.push({ level: 'info', code: 'too-much-colour', message: `${coloured} of ${d.nodes.length} nodes have a role colour. Keep roles for the few nodes they single out (outcomes, warnings, the main path).` });
  }
  if (d.nodes.length > 40) issues.push({ level: 'warn', code: 'too-big', message: `${d.nodes.length} nodes is a lot for one diagram; split it by group.` });

  return { issues, size, scale };
}

function overlap(a: Rect, b: Rect, slack: number): boolean {
  return a.x + slack < b.x + b.width && b.x + slack < a.x + a.width && a.y + slack < b.y + b.height && b.y + slack < a.y + a.height;
}

const shrink = (r: Rect, by: number): Rect => ({ x: r.x + by, y: r.y + by, width: r.width - by * 2, height: r.height - by * 2 });

function worldPath(line: SceneNode, doc: Built['doc']): Point[] {
  const m = doc.world(line.id);
  // to the half pixel: a turned line's points come back a hair off, and a shared trunk would
  // otherwise read as two edges crossing
  const snap = (v: number) => Math.round(v * 2) / 2;
  return linePoints(line).map((p) => apply(m, p)).map((p) => ({ x: snap(p.x), y: snap(p.y) }));
}

function pathHits(path: Point[], r: Rect): boolean {
  for (let i = 1; i < path.length; i++) if (segmentHitsRect(path[i - 1], path[i], r)) return true;
  return false;
}

function segmentHitsRect(a: Point, b: Point, r: Rect): boolean {
  // clip the segment to the rectangle (Liang–Barsky)
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const edges: [number, number][] = [
    [-dx, a.x - r.x],
    [dx, r.x + r.width - a.x],
    [-dy, a.y - r.y],
    [dy, r.y + r.height - a.y],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
      if (t0 > t1) return false;
    }
  }
  return true;
}

/** The longest stretch two paths run along together (straight runs on one line, overlapping). */
export function sharedRun(p: Point[], q: Point[]): number {
  let best = 0;
  for (let i = 0; i + 1 < p.length; i++) {
    for (let j = 0; j + 1 < q.length; j++) {
      const [a, b, c, d] = [p[i], p[i + 1], q[j], q[j + 1]];
      if (Math.abs(a.y - b.y) < 0.5 && Math.abs(c.y - d.y) < 0.5 && Math.abs(a.y - c.y) < 2) {
        best = Math.max(best, Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)));
      } else if (Math.abs(a.x - b.x) < 0.5 && Math.abs(c.x - d.x) < 0.5 && Math.abs(a.x - c.x) < 2) {
        best = Math.max(best, Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)));
      }
    }
  }
  return best;
}

/** A run of 40px or more that turns within 16px of the box's side, heading straight at it. */
function headsInto(path: Point[], r: Rect): boolean {
  for (let k = 1; k + 1 < path.length; k++) {
    const [p, q] = [path[k - 1], path[k]];
    const [dx, dy] = [q.x - p.x, q.y - p.y];
    if (Math.hypot(dx, dy) < 40) continue;
    if (Math.abs(dy) < 0.5 && q.y > r.y && q.y < r.y + r.height) {
      const gap = dx > 0 ? r.x - q.x : q.x - (r.x + r.width);
      if (gap >= 0 && gap < 16) return true;
    }
    if (Math.abs(dx) < 0.5 && q.x > r.x && q.x < r.x + r.width) {
      const gap = dy > 0 ? r.y - q.y : q.y - (r.y + r.height);
      if (gap >= 0 && gap < 16) return true;
    }
  }
  return false;
}

export function crossCount(p: Point[], q: Point[]): number {
  let n = 0;
  for (let i = 1; i < p.length; i++) for (let j = 1; j < q.length; j++) if (segmentsCross(p[i - 1], p[i], q[j - 1], q[j])) n++;
  return n;
}

/** Proper crossings only: sharing an end (edges leaving the same box) doesn't count. */
function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const o = (p: Point, q: Point, r: Point) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}
