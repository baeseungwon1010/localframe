import type { Binding, SceneNode } from '../../shared/schema.ts';
import type { SceneDoc } from './doc.ts';
import { lineEnds, lineFromEnds } from './geometry.ts';
import { hitDeepest } from './hit.ts';
import { type Point, type Rect, DEG, apply, invert, round2 } from './math.ts';
import { pathBlocked, routeAround } from './route.ts';

type Side = 'top' | 'right' | 'bottom' | 'left';
const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];

const SIDE_POS: Record<Side, Point> = {
  top: { x: 0.5, y: 0 },
  right: { x: 1, y: 0.5 },
  bottom: { x: 0.5, y: 1 },
  left: { x: 0, y: 0.5 },
};

/** Can a line end attach to this layer? Lines and containers can't. */
export function canBindTo(n: SceneNode | undefined): boolean {
  return !!n && n.visible && n.type !== 'LINE' && n.type !== 'FRAME' && n.type !== 'COMPONENT';
}

/** A point on a side: `at` runs along it from its top or left end, 0.5 being the middle. */
export function sidePoint(doc: SceneDoc, n: SceneNode, side: Side, at = 0.5): Point {
  const p = SIDE_POS[side];
  const q = side === 'top' || side === 'bottom' ? { x: at, y: p.y } : { x: p.x, y: at };
  // a diamond or an ellipse doesn't fill its box: off the middle of a side, the point moves in to
  // its outline, so the connector touches the shape and not the air beside it
  const inset = outlineInset(n, Math.abs(at - 0.5) * 2) || slantInset(n, side, at);
  if (inset > 0) {
    if (side === 'top') q.y += inset;
    else if (side === 'bottom') q.y -= inset;
    else if (side === 'left') q.x += inset;
    else q.x -= inset;
  }
  return apply(doc.world(n.id), { x: q.x * n.width, y: q.y * n.height });
}

/** How far in from a side (as a share of the box) the outline is, `off` of the way from its middle to its end. */
function outlineInset(n: SceneNode, off: number): number {
  if (off <= 0) return 0;
  if (n.type === 'ELLIPSE') return (1 - Math.sqrt(Math.max(0, 1 - off * off))) / 2;
  if (n.type === 'VECTOR' && n.shape?.kind === 'diamond') return Math.min(off, 1) / 2;
  return 0;
}

/**
 * How far in from a left or right side (as a share of the width) a slanted outline is at `at` down
 * it: a parallelogram leans, a chevron points and is notched. 0 for every other shape and side.
 */
function slantInset(n: SceneNode, side: Side, at: number): number {
  if (n.type !== 'VECTOR' || (side !== 'left' && side !== 'right') || n.width <= 0) return 0;
  const [w, h] = [n.width, n.height];
  if (n.shape?.kind === 'parallelogram') {
    const k = Math.min(w * 0.2, h);
    return (side === 'right' ? k * at : k * (1 - at)) / w;
  }
  if (n.shape?.kind === 'chevron') {
    const k = Math.min(w * 0.25, h / 2);
    const off = Math.abs(at - 0.5) * 2;
    return (side === 'right' ? k * off : k * (1 - off)) / w;
  }
  return 0;
}

/** Where along `side` of `n` the point `p` is (0 to 1), or null if it is more than `reach` off that side. */
function alongSide(doc: SceneDoc, n: SceneNode, side: Side, p: Point, reach: number): number | null {
  const q = apply(invert(doc.world(n.id)), p);
  const horizontal = side === 'top' || side === 'bottom';
  const len = horizontal ? n.width : n.height;
  const off = side === 'top' ? q.y : side === 'bottom' ? q.y - n.height : side === 'left' ? q.x : q.x - n.width;
  const run = horizontal ? q.x : q.y;
  if (len <= 0 || Math.abs(off) > reach || run < -reach || run > len + reach) return null;
  return Math.max(0, Math.min(1, run / len));
}

export function centerPoint(doc: SceneDoc, n: SceneNode): Point {
  return apply(doc.world(n.id), { x: n.width / 2, y: n.height / 2 });
}

/** The side of `n` whose midpoint is closest to `toward`. */
export function nearestSide(doc: SceneDoc, n: SceneNode, toward: Point): Side {
  let best: Side = 'top';
  let bestD = Infinity;
  for (const s of SIDES) {
    const q = sidePoint(doc, n, s);
    const d = Math.hypot(q.x - toward.x, q.y - toward.y);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

/**
 * The layer a line end dropped at `p` attaches to, and which side (or auto). An end first takes a
 * side at its middle; from then on (`prev`, the end's binding a moment ago) it slides along that
 * side while the pointer stays by it, settling back on the middle near it.
 */
export function bindingAt(doc: SceneDoc, p: Point, tolerance: number, skip: Set<string>, prev?: Binding): Binding | null {
  // other lines can't be attached to, so an end finds the shape under them
  const id = hitDeepest(doc, p, tolerance, skip, (n) => n.type === 'LINE');
  if (!id) return null;
  const n = doc.get(id)!;
  if (!canBindTo(n)) return null;
  if (prev && prev.nodeId === id && prev.anchor !== 'auto') {
    const at = alongSide(doc, n, prev.anchor, p, tolerance * 3);
    if (at !== null) {
      const len = prev.anchor === 'top' || prev.anchor === 'bottom' ? n.width : n.height;
      return Math.abs(at - 0.5) * len <= tolerance * 2 ? { nodeId: id, anchor: prev.anchor } : { nodeId: id, anchor: prev.anchor, at: Math.round(at * 1e4) / 1e4 };
    }
  }
  // Dropped right on a side's midpoint: stick to that side. Anywhere else: follow the other end.
  for (const s of SIDES) {
    const q = sidePoint(doc, n, s);
    if (Math.hypot(q.x - p.x, q.y - p.y) <= tolerance * 3) return { nodeId: id, anchor: s };
  }
  return { nodeId: id, anchor: 'auto' };
}

/** World position (and side) of a bound end, or null if the layer is gone or hidden. */
function boundPoint(doc: SceneDoc, b: Binding, other: Point): { at: Point; side: Side } | null {
  const n = doc.get(b.nodeId);
  if (!n || !doc.isEffectivelyVisible(n.id)) return null;
  if (b.anchor === 'auto') {
    const side = nearestSide(doc, n, other);
    return { at: sidePoint(doc, n, side), side };
  }
  return { at: sidePoint(doc, n, b.anchor, b.at), side: b.anchor };
}

const SIDE_DIR: Record<Side, Point> = { top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 } };
const ELBOW_PAD = 20;

/** Outward direction for a free end: along the main axis, away from the other end. */
function freeDir(from: Point, toward: Point): Point {
  const dx = toward.x - from.x;
  const dy = toward.y - from.y;
  return Math.abs(dx) >= Math.abs(dy) ? { x: Math.sign(dx) || 1, y: 0 } : { x: 0, y: Math.sign(dy) || 1 };
}

/**
 * Right-angle path from a to b, leaving a along `da` and arriving at b from `db` (both point
 * outward from their end). Returns the points between a and b.
 */
export function elbowRoute(a: Point, da: Point, padA: number, b: Point, db: Point, padB: number, at = 0.5): Point[] {
  const s = { x: a.x + da.x * padA, y: a.y + da.y * padA };
  const e = { x: b.x + db.x * padB, y: b.y + db.y * padB };
  const hA = da.x !== 0;
  const hB = db.x !== 0;
  let mid: Point[];
  // (both ends leaving the same way: the turn is past the further stub, or the nearer one would
  // run out past it and come back)
  if (hA && hB && da.x === db.x) {
    const mx = da.x > 0 ? Math.max(s.x, e.x) : Math.min(s.x, e.x);
    mid = [{ x: mx, y: s.y }, { x: mx, y: e.y }];
  } else if (!hA && !hB && da.y === db.y) {
    const my = da.y > 0 ? Math.max(s.y, e.y) : Math.min(s.y, e.y);
    mid = [{ x: s.x, y: my }, { x: e.x, y: my }];
  } else if (hA && hB) {
    const mx = s.x + (e.x - s.x) * at;
    mid = [{ x: mx, y: s.y }, { x: mx, y: e.y }];
  } else if (!hA && !hB) {
    const my = s.y + (e.y - s.y) * at;
    mid = [{ x: s.x, y: my }, { x: e.x, y: my }];
  } else if (hA) mid = [{ x: e.x, y: s.y }];
  else mid = [{ x: s.x, y: e.y }];
  const all = [a, s, ...mid, e, b];
  // drop repeated points and bends that sit on a straight run
  const out: Point[] = [];
  for (const p of all) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    out.push(p);
  }
  for (let i = out.length - 2; i >= 1; i--) {
    const [p, q, r] = [out[i - 1], out[i], out[i + 1]];
    // (a point where the path turns right round stays: without it the stub that leaves the shape
    // is lost, and the path runs back across the shape unseen)
    // (a few pixels back is only the stub meeting a run level with the end: that goes)
    const straight = Math.abs((q.x - p.x) * (r.y - q.y) - (q.y - p.y) * (r.x - q.x)) < 0.01;
    const onward = (q.x - p.x) * (r.x - q.x) + (q.y - p.y) * (r.y - q.y) >= 0;
    // (nor does a stub that runs a few pixels past the turn and comes back to it)
    const short = Math.hypot(r.x - p.x, r.y - p.y) < 10 || (i + 1 < out.length - 1 && Math.hypot(r.x - q.x, r.y - q.y) < 10);
    if (straight && (onward || short)) out.splice(i, 1);
  }
  return out.slice(1, -1);
}

/**
 * Shapes on the line's page a connector should go around: drawn layers, not text, lines or the
 * frames, sections and groups that hold them (their contents count instead).
 */
function obstaclesFor(doc: SceneDoc, line: SceneNode): { id: string; rect: Rect }[] {
  const out: { id: string; rect: Rect }[] = [];
  const walk = (ids: string[], depth: number) => {
    for (const id of ids) {
      const n = doc.get(id);
      if (!n || !n.visible || n.id === line.id || n.slice || n.type === 'LINE' || n.type === 'TEXT') continue;
      if (n.type === 'FRAME' || n.type === 'GROUP' || n.type === 'COMPONENT_SET' || n.section) {
        if (depth < 4) walk(doc.children(id), depth + 1);
        continue;
      }
      out.push({ id, rect: doc.worldBounds(id) });
      if (out.length > 400) return;
    }
  };
  walk(doc.pageChildren(doc.pageOf(line.id)), 0);
  return out;
}

const shrink = (r: Rect, d: number): Rect => ({ x: r.x + d, y: r.y + d, width: Math.max(0, r.width - d * 2), height: Math.max(0, r.height - d * 2) });

/**
 * An elbow route from a to b: the simple one when it is clear, else one around the shapes in the
 * way (the connected shapes included), else the simple one after all.
 */
function elbowAvoiding(doc: SceneDoc, line: SceneNode, ends: Binding[], a: Point, da: Point, padA: number, b: Point, db: Point, padB: number): Point[] {
  const simple = elbowRoute(a, da, padA, b, db, padB, line.elbowAt);
  const bound = new Set(ends.map((e) => e.nodeId));
  // a shape around a connected one (a backdrop, a group's frame) is crossed, not gone round:
  // as an obstacle it would leave no way in at all
  const boundRects = [...bound].map((id) => (doc.get(id) ? doc.worldBounds(id) : null)).filter((r): r is Rect => !!r);
  const encloses = (o: Rect, r: Rect) => o.x <= r.x && o.y <= r.y && o.x + o.width >= r.x + r.width && o.y + o.height >= r.y + r.height;
  const all = obstaclesFor(doc, line).filter((o) => bound.has(o.id) || !boundRects.some((r) => encloses(o.rect, r)));
  if (!all.length) return simple;
  const others = all.filter((o) => !bound.has(o.id)).map((o) => shrink(o.rect, -2));
  // the connected shapes only matter between the two short stubs that leave them
  const own = all.filter((o) => bound.has(o.id)).map((o) => shrink(o.rect, 1));
  if (!pathBlocked([a, ...simple, b], others) && !pathBlocked(simple, own)) return simple;
  return routeAround(all.map((o) => o.rect), a, da, padA, b, db, padB) ?? simple;
}

/** Re-places a line so its bound ends sit on their layers. Returns the same object if nothing moved. */
export function settleLine(doc: SceneDoc, line: SceneNode): SceneNode {
  if (line.type !== 'LINE') return line;
  if (!line.elbow && line.route) line = { ...line, route: undefined };
  if (!line.startBind && !line.endBind && !line.elbow) return line;
  const pw = doc.parentWorld(line);
  const [a0, b0] = lineEnds(line).map((q) => apply(pw, q));
  const ref = (b: Binding | undefined, fallback: Point) => {
    const n = b ? doc.get(b.nodeId) : undefined;
    return n ? centerPoint(doc, n) : fallback;
  };
  const sa = line.startBind ? boundPoint(doc, line.startBind, ref(line.endBind, b0)) : null;
  const sb = line.endBind ? boundPoint(doc, line.endBind, ref(line.startBind, a0)) : null;
  const a = sa?.at ?? a0;
  const b = sb?.at ?? b0;
  const toParent = invert(pw);
  let next = lineFromEnds(line, apply(toParent, a), apply(toParent, b));
  if (line.elbow) {
    const ends = [line.startBind, line.endBind].filter((x): x is Binding => !!x);
    // (an end moved in to a shape's outline leaves by a longer stub, so it clears the shape's box)
    const pad = (bind: Binding | undefined, end: { at: Point; side: Side } | null) => {
      const n = bind && end ? doc.get(bind.nodeId) : undefined;
      if (!n || !end) return 0;
      const r = doc.worldBounds(n.id);
      const inset =
        end.side === 'right' ? r.x + r.width - end.at.x : end.side === 'left' ? end.at.x - r.x : end.side === 'bottom' ? r.y + r.height - end.at.y : end.at.y - r.y;
      return ELBOW_PAD + Math.max(0, Math.min(inset, 200));
    };
    const world = elbowAvoiding(doc, line, ends, a, sa ? SIDE_DIR[sa.side] : freeDir(a, b), pad(line.startBind, sa), b, sb ? SIDE_DIR[sb.side] : freeDir(b, a), pad(line.endBind, sb));
    // into the line's own coordinates: parent space, then undo its position and rotation
    const r = -next.rotation * DEG;
    const route = world.slice(0, 8).map((w) => {
      const q = apply(toParent, w);
      const dx = q.x - next.x;
      const dy = q.y - next.y;
      return { x: round2(dx * Math.cos(r) - dy * Math.sin(r)), y: round2(dx * Math.sin(r) + dy * Math.cos(r)) };
    });
    next = { ...next, route: route.length ? route : undefined };
  }
  const same =
    next.x === line.x && next.y === line.y && next.width === line.width && next.rotation === line.rotation && JSON.stringify(next.route) === JSON.stringify(line.route);
  return same ? line : next;
}
