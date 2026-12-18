import { generateNKeysBetween } from 'fractional-indexing';
import { type ANCHORS, EXPORT_FORMAT, EXPORT_VERSION, type ExportedFile, type SceneNode, type TextRun, type TextStyle } from '../../shared/schema.ts';
import { settleLine } from '../engine/connectors.ts';
import { CONNECTOR_COLOR, DIAGRAM_COLORS, DIAGRAM_TEXT } from '../engine/diagramColors.ts';
import { ROLE_COLORS } from './roles.ts';
import { SceneDoc } from '../engine/doc.ts';
import { lineFromEnds, linePoints } from '../engine/geometry.ts';
import { heightForLabel, labelNode } from '../engine/labels.ts';
import { type Point, type Rect, apply, invert } from '../engine/math.ts';
import { createNode, solid } from '../engine/nodes.ts';
import { layoutText } from '../engine/text.ts';
import { crossCount, lintDiagram, sharedRun } from './lint.ts';
import { shapeVector } from '../engine/vector.ts';
import { type Diagram, type SpecNode, groupPath, readSpec } from './spec.ts';
import { buildSequence } from './sequence.ts';

/**
 * Turns a diagram spec into a localframe file: boxes sized to their words, laid out in layers
 * along the flow (a simple Sugiyama layout), connectors that route around boxes with their labels
 * on them, and one set of type sizes and colours for every diagram. The look is decided here,
 * once, so a diagram reads well however it was described.
 */

/** The type scale: four sizes, so the order of importance is plain. */
export const TYPE = {
  title: { size: 40, weight: 700 },
  subtitle: { size: 18, weight: 400 },
  group: { size: 18, weight: 700 },
  node: { size: 20, weight: 600 },
  note: { size: 15, weight: 400 },
  edge: { size: 15, weight: 500 },
} as const;

type Anchor = (typeof ANCHORS)[number];

export const MUTED_TEXT = '#55595F';
const FONT = 'Inter';
export const BACKGROUND = '#F7F7F5';
const PAD = 24; // inside a box, around its words
const NODE_MIN = { width: 150, height: 64 };
const NODE_MAX_WIDTH = 300;
const ROW_GAP = 40; // between boxes in one layer
const LAYER_GAP = 64; // between layers, before room for edge labels
const ROOM = 24; // more between boxes and layers, where edges squeezed between them hug a box
const GROUP_PAD = 28;
const ELBOW_LANE = 20; // a loop's run, out past the boxes beside it
const GROUP_TITLE = 34; // room above a group's boxes for its title
export const MARGIN = 48;

const color = (id: string) => DIAGRAM_COLORS.find((c) => c.id === id)!;
/** The size of a diamond with no words: a point where the flow branches. */
const BARE_POINT = 44;

/** How much of a shape's width its words may use (the middle of a diamond is narrow). */
const WIDTH_USE: Partial<Record<SpecNode['shape'], number>> = { diamond: 0.55, ellipse: 0.72, chevron: 0.7, parallelogram: 0.7 };

export type Built = {
  file: ExportedFile;
  doc: SceneDoc;
  /** The layer made for each node, edge and group of the spec. */
  ids: { nodes: Map<string, string>; edges: string[]; groups: Map<string, string> };
  diagram: Diagram;
};

export const textStyle = (characters: string, size: number, weight: number, extra: Partial<TextStyle> = {}): TextStyle => ({
  characters,
  fontFamily: FONT,
  fontWeight: weight,
  fontSize: size,
  lineHeight: null,
  letterSpacing: 0,
  align: 'center',
  autoResize: 'height',
  ...extra,
});

/** A box's words: its text, and its note smaller and quieter on the lines below. */
export function nodeLabel(n: SpecNode): TextStyle {
  if (!n.note) return textStyle(n.text, TYPE.node.size, TYPE.node.weight);
  const characters = `${n.text}\n${n.note}`;
  const runs: TextRun[] = [{ start: n.text.length + 1, end: characters.length, fontSize: TYPE.note.size, fontWeight: TYPE.note.weight, color: MUTED_TEXT }];
  return textStyle(characters, TYPE.node.size, TYPE.node.weight, { runs });
}

// ------------------------------------------------------------------ layout

type Placed = { id: string; layer: number; x: number; y: number; width: number; height: number };

/** Layers along the flow: every edge goes from an earlier layer to a later one, loops aside. */
function layers(d: Diagram, strictBands = false): { layer: Map<string, number>; back: Set<number> } {
  const out = new Map(d.nodes.map((n) => [n.id, [] as { to: string; i: number }[]]));
  // a plain line (no arrow) says two boxes are related, not that one comes after the other; so
  // does a two-way edge to a store only one box uses (its database, say): it sits beside that box
  const partners = (id: string) => new Set(d.edges.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])));
  const aside = new Set(
    d.nodes
      .filter((n) => {
        const ps = [...partners(n.id)];
        // (a store in a group of its own belongs with that group, not beside its user)
        const user = d.nodes.find((o) => o.id === ps[0]);
        return n.shape === 'cylinder' && ps.length === 1 && (!n.group || n.group === user?.group) && d.edges.every((e) => (e.from !== n.id && e.to !== n.id) || e.arrow === 'both' || e.arrow === 'none');
      })
      .map((n) => n.id),
  );
  // (where every edge is a plain line, an ER diagram say, they're followed anyway, as written:
  // otherwise every box would stand in one long row)
  const plainOnly = d.edges.every((e) => e.arrow === 'none' || e.from === e.to);
  const ordering = (e: Diagram['edges'][number]) => e.from !== e.to && (e.arrow !== 'none' || plainOnly) && !aside.has(e.from) && !aside.has(e.to);
  d.edges.forEach((e, i) => ordering(e) && out.get(e.from)!.push({ to: e.to, i }));
  // edges that close a loop are turned round for layering (depth-first, in the order given). The
  // solid edges go first: a dashed one is the way back more often than not (a retry, a backport),
  // so it's turned round only where it closes a loop of its own
  const back = new Set<number>();
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const { to, i } of out.get(id)!) {
      if (d.edges[i].dashed) continue;
      if (state.get(to) === 1) back.add(i);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, 2);
  };
  for (const n of d.nodes) if (!state.has(n.id)) visit(n.id);
  const ahead = new Map(d.nodes.map((n) => [n.id, out.get(n.id)!.filter(({ i }) => !d.edges[i].dashed && !back.has(i)).map(({ to }) => to)]));
  const reaches = (from: string, to: string) => {
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      for (const next of ahead.get(id)!) if (!seen.has(next)) seen.add(next), stack.push(next);
    }
    return false;
  };
  for (const n of d.nodes)
    for (const { to, i } of out.get(n.id)!) {
      if (!d.edges[i].dashed) continue;
      if (reaches(to, n.id)) back.add(i);
      else ahead.get(n.id)!.push(to);
    }
  // groups one after another in the flow: one group leads into another (and nothing solid comes
  // back) takes its steps before the other's, so their frames don't share steps and stack up
  // across the flow. A dashed edge back (to a dead-letter store, say) is drawn as a way back.
  const pathOfNode = new Map(d.nodes.map((n) => [n.id, groupPath(d, n.group)]));
  const inGroup = (id: string, g: string) => pathOfNode.get(id)!.includes(g);
  const after: { pair: [string, string]; back: number[]; weight: number }[] = []; // [earlier, later]
  for (const a of d.groups)
    for (const b of d.groups) {
      if (a.id >= b.id || groupPath(d, a.id).includes(b.id) || groupPath(d, b.id).includes(a.id)) continue;
      const cross = (x: string, y: string) =>
        d.edges.flatMap((e, i) => (ordering(e) && !back.has(i) && inGroup(e.from, x) && !inGroup(e.from, y) && inGroup(e.to, y) && !inGroup(e.to, x) ? [i] : []));
      const [ab, ba] = [cross(a.id, b.id), cross(b.id, a.id)];
      const solid = (is: number[]) => is.filter((i) => !d.edges[i].dashed);
      // (one way clearly more than the other counts too: the few going back are drawn as ways back;
      // not when drawing lanes, where both ways are fine)
      const leads = (x: number[], y: number[]) => solid(x).length > 0 && (solid(y).length === 0 || (!strictBands && solid(x).length >= 3 * solid(y).length));
      if (leads(ab, ba)) after.push({ pair: [a.id, b.id], back: ba, weight: ab.length });
      else if (leads(ba, ab)) after.push({ pair: [b.id, a.id], back: ab, weight: ba.length });
    }
  // longest path from the starts (keeping groups in their order, where that can be done)
  const layer = new Map(d.nodes.map((n) => [n.id, 0]));
  const orient = (turned: Set<number>) => d.edges.flatMap((e, i) => (!ordering(e) ? [] : [turned.has(i) ? { from: e.to, to: e.from } : e]));
  let forward = orient(back);
  const members = new Map(d.groups.map((g) => [g.id, d.nodes.filter((n) => inGroup(n.id, g.id)).map((n) => n.id)]));
  let bands: [string, string][] = [];
  // every edge one step on at least, and a later group's boxes past the earlier one's; false if it
  // doesn't settle (the groups' order and the edges disagree)
  const settle = () => {
    for (let pass = 0; pass <= d.nodes.length * 2; pass++) {
      let changed = false;
      for (const e of forward) {
        const next = layer.get(e.from)! + 1;
        if (next > layer.get(e.to)!) layer.set(e.to, next), (changed = true);
      }
      for (const [x, y] of bands) {
        const next = Math.max(...members.get(x)!.map((id) => layer.get(id)!)) + 1;
        for (const id of members.get(y)!) if (next > layer.get(id)!) layer.set(id, next), (changed = true);
      }
      if (!changed) return true;
    }
    return false;
  };
  // (the orders the edges hold, most edges first, each kept only if it can be: one the edges
  // contradict, through boxes outside the groups say, goes, and the rest still hold)
  const bandBack = new Set<number>();
  const fresh = () => {
    forward = orient(new Set([...back, ...bandBack]));
    for (const n of d.nodes) layer.set(n.id, 0);
    return settle();
  };
  for (const a of [...after].sort((p, q) => q.weight - p.weight)) {
    bands.push(a.pair);
    a.back.forEach((i) => bandBack.add(i));
    if (fresh()) continue;
    bands.pop();
    a.back.forEach((i) => bandBack.delete(i));
  }
  // (a dashed edge back is turned only if some kept order still needs it)
  for (const i of [...bandBack]) if (!after.some((a) => a.back.includes(i) && bands.includes(a.pair))) bandBack.delete(i);
  fresh();
  for (const i of bandBack) back.add(i);
  // a box where a flow starts sits just before what it leads to, not back at the very start: a
  // client of the serving side belongs next to it, not beside the first step of the whole flow
  for (let pass = 0; pass < d.nodes.length; pass++) {
    let changed = false;
    for (const n of d.nodes) {
      // (only a box nothing leads to: one that follows another stays right after it)
      const outs = forward.filter((e) => e.from === n.id).map((e) => layer.get(e.to)!);
      if (!outs.length || forward.some((e) => e.to === n.id)) continue;
      const want = Math.min(...outs) - 1;
      if (want > layer.get(n.id)!) {
        layer.set(n.id, want);
        changed = true;
      }
    }
    if (!changed) break;
  }
  if (bands.length) settle();
  // a box tied on only by plain lines (or a store, by its two-way edge) sits beside what it's tied
  // to, not up at the start
  const ordered = new Set(forward.flatMap((e) => [e.from, e.to]));
  for (let pass = 0; pass < 3; pass++) {
    for (const e of d.edges) {
      if (ordering(e)) continue;
      for (const [loose, tied] of [[e.to, e.from], [e.from, e.to]]) {
        if (!ordered.has(loose) && ordered.has(tied)) {
          layer.set(loose, layer.get(tied)!);
          ordered.add(loose);
        }
      }
    }
  }
  // (a layer nothing ended up in, between groups that follow one another say, goes)
  const used = [...new Set(layer.values())].sort((a, b) => a - b);
  for (const [id, l] of layer) layer.set(id, used.indexOf(l));
  return { layer, back };
}

/** The order of boxes in each layer: fewer crossings (barycentres), and a group's boxes kept together. */
function orderLayers(d: Diagram, layer: Map<string, number>, standIns: boolean, transpose = false, loopAware = transpose): { rows: string[][]; layers: Map<string, number>; chain: [string, string][] } {
  const count = Math.max(...layer.values()) + 1;
  const rows: string[][] = Array.from({ length: count }, () => []);
  for (const n of d.nodes) rows[layer.get(n.id)!].push(n.id);
  const groupOf = new Map(d.nodes.map((n) => [n.id, n.group]));
  const pathOf = (id: string) => groupPath(d, groupOf.get(id));
  const input = new Map(d.nodes.map((n, i) => [n.id, i]));
  // an edge that skips layers passes through those between: a stand-in in each keeps a place for
  // it, so the boxes there are ordered round it and not across it (taken out again at the end)
  const layer2 = new Map(layer);
  const links: [string, string][] = [];
  d.edges.forEach((e, i) => {
    const [a, b] = layer.get(e.from)! <= layer.get(e.to)! ? [e.from, e.to] : [e.to, e.from];
    const [la, lb] = [layer.get(a)!, layer.get(b)!];
    // (a loop back goes round the outside, not through the layers between: no stand-ins for it)
    const loop = layer.get(e.from)! > layer.get(e.to)!;
    let prev = a;
    for (let l = la + 1; standIns && !loop && l < lb; l++) {
      const v = `\u0000${i}:${l}`;
      layer2.set(v, l);
      rows[l].push(v);
      input.set(v, input.get(a)!);
      groupOf.set(v, undefined);
      links.push([prev, v]);
      prev = v;
    }
    links.push([prev, b]);
  });
  const neighbours = (id: string, dir: -1 | 1) =>
    links.flatMap(([a, b]) => (a === id ? [b] : b === id ? [a] : [])).filter((o) => layer2.get(o) === layer2.get(id)! + dir);
  // (a loop back joins two boxes layers apart: each is drawn toward where the other stands in its
  // own layer, scaled to this one, so the loop goes round the side they share)
  const loops = d.edges.filter((e) => e.from !== e.to && layer.get(e.from)! > layer.get(e.to)! + 1);
  const across = (o: string, row: string[]) => {
    const own = rows[layer2.get(o)!];
    return own.length > 1 ? (own.indexOf(o) / (own.length - 1)) * (row.length - 1) : (row.length - 1) / 2;
  };
  const place = (row: string[], pos: Map<string, number>, dir: -1 | 1) => {
    const bary = (id: string) => {
      const ns = neighbours(id, dir).filter((o) => pos.has(o));
      const far = loopAware ? loops.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])).map((o) => across(o, row)) : [];
      const all = [...ns.map((o) => pos.get(o)!), ...far];
      return all.length ? all.reduce((s, v) => s + v, 0) / all.length : null;
    };
    const key = new Map(row.map((id, i) => [id, bary(id) ?? i]));
    row.sort((a, b) => key.get(a)! - key.get(b)! || input.get(a)! - input.get(b)!);
    // a group's boxes side by side, where its first box falls: the innermost groups first, then
    // the groups they're in, so each holds together inside the next
    const depth = Math.max(0, ...row.map((id) => pathOf(id).length));
    for (let level = depth; level >= 1; level--) {
      const key = (id: string) => pathOf(id)[level - 1];
      const seen: string[] = [];
      for (const id of row) {
        const g = key(id);
        if (g && seen.some((s) => key(s) === g)) {
          const last = seen.map(key).lastIndexOf(g);
          seen.splice(last + 1, 0, id);
        } else seen.push(id);
      }
      row.splice(0, row.length, ...seen);
    }
  };
  for (let sweep = 0; sweep < 4; sweep++) {
    const down = sweep % 2 === 0;
    const range = down ? rows.map((_, i) => i).slice(1) : rows.map((_, i) => i).slice(0, -1).reverse();
    for (const r of range) {
      const pos = new Map(rows[r + (down ? -1 : 1)].map((id, i) => [id, i]));
      place(rows[r], pos, down ? -1 : 1);
    }
  }
  // then (asked for) neighbours in a layer (in one group, or two stand-ins) swap where that leaves
  // fewer edges crossing between it and the layers either side: what the averages can't see
  if (transpose) {
    const idx = new Map<string, number>();
    const index = (row: string[]) => row.forEach((id, i) => idx.set(id, i));
    rows.forEach(index);
    // (the links between each layer and the next, upper end first)
    const spans = rows.map((_, r) =>
      links.flatMap(([a, b]) => {
        const [la, lb] = [layer2.get(a)!, layer2.get(b)!];
        if (Math.min(la, lb) !== r || Math.abs(la - lb) !== 1) return [];
        return [la === r ? ([a, b] as const) : ([b, a] as const)];
      }),
    );
    const between = (r: number) => {
      const ls = spans[r].map(([a, b]) => [idx.get(a)!, idx.get(b)!]);
      let n = 0;
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) if ((ls[i][0] - ls[j][0]) * (ls[i][1] - ls[j][1]) < 0) n++;
      return n;
    };
    const near = (r: number) => (r > 0 ? between(r - 1) : 0) + (r + 1 < rows.length ? between(r) : 0);
    const same = (a: string, b: string) => pathOf(a).join('/') === pathOf(b).join('/');
    for (let pass = 0, better = true; better && pass < 4; pass++) {
      better = false;
      rows.forEach((row, r) => {
        let now = near(r);
        for (let i = 0; i + 1 < row.length; i++) {
          if (!same(row[i], row[i + 1])) continue;
          [row[i], row[i + 1]] = [row[i + 1], row[i]];
          idx.set(row[i], i).set(row[i + 1], i + 1);
          const after = near(r);
          if (after < now) (now = after), (better = true);
          else [row[i], row[i + 1]] = [row[i + 1], row[i]], idx.set(row[i], i).set(row[i + 1], i + 1);
        }
      });
    }
  }
  // two boxes joined in one step sit side by side: the later one moves next to the earlier (in
  // the same group, or neither in one), so the edge between them is short and straight
  for (const e of d.edges) {
    if (e.from === e.to || layer.get(e.from) !== layer.get(e.to)) continue;
    const row = rows[layer.get(e.from)!];
    const [i, j] = [row.indexOf(e.from), row.indexOf(e.to)];
    if (Math.abs(i - j) <= 1 || groupOf.get(e.from) !== groupOf.get(e.to)) continue;
    const [keep, move] = i < j ? [e.from, e.to] : [e.to, e.from];
    row.splice(row.indexOf(move), 1);
    row.splice(row.indexOf(keep) + 1, 0, move);
  }
  return { rows, layers: layer2, chain: links.filter(([a, b]) => a.startsWith('\u0000') || b.startsWith('\u0000')) };
}

/** A stand-in for an edge passing through a layer (see orderLayers). */
const isStandIn = (id: string) => id.startsWith('\u0000');

// ------------------------------------------------------------------ build

/** Builds the file for a spec (checked with readSpec first). Throws on a spec that doesn't hold together. */
export function buildDiagram(input: unknown): Built {
  // (a sequence isn't laid out by what leads to what: its messages go down the page in order)
  const spec = readSpec(input);
  if (spec.kind === 'sequence') return buildSequence(spec);
  // edges that skip layers can be ordered round (stand-ins) or not: usually round is better, but
  // not always, so where there are any both are drawn and the one that reads better is kept
  // (and likewise an edge kept straight where ends share a side: see the spread of ends)
  const first = buildWith(input, true);
  const ways = [first, ...(first.skips ? [buildWith(input, false)] : [])];
  for (const [k, w] of [...ways.entries()]) if (w.straightened) ways.push(buildWith(input, k === 0, false));
  // (frames that clash however the boxes are pushed: the groups as lanes instead, loose boxes too)
  const clash = (b: Built) => lintDiagram(b).issues.some((i) => i.code === 'group-overlap' || i.code === 'box-in-group');
  if (clash(first.built)) ways.push(buildWith(input, true, true, true));
  const score = (b: Built) =>
    // (an edge along a frame's side reads about as badly as a crossing or two, not as a box cut through)
    lintDiagram(b).issues.reduce((sum, i) => sum + (i.code === 'crossings' ? Number(i.message.split(' ')[0]) : i.code === 'edge-along-frame' ? 2 : i.level === 'warn' ? 100 : 0), 0);
  const scored = ways.map((w) => ({ built: w.built, score: score(w.built) }));
  let best = scored.reduce((b, w) => (w.score < b.score ? w : b));
  // (edges still crossing: the boxes in each layer swapped about too, which sometimes undoes them)
  if (best.score > 0) {
    for (const round of first.skips ? [true, false] : [true]) {
      const swapped = buildWith(input, round, true, false, true).built;
      const s = score(swapped);
      if (s < best.score) best = { built: swapped, score: s };
    }
  }
  // (an edge squeezed along a box: the boxes and layers further apart, which may make room for it)
  if (lintDiagram(best.built).issues.some((i) => i.code === 'edge-along-box')) {
    const roomy = buildWith(input, true, true, false, false, true).built;
    const s = score(roomy);
    if (s < best.score) best = { built: roomy, score: s };
  }
  return best.built;
}

export function buildWith(input: unknown, roundSkips: boolean, keepStraight = true, anyLanes = false, transpose = false, roomy = false): { built: Built; skips: boolean; straightened: boolean } {
  let straightened = false;
  const d = readSpec(input);
  const doc = new SceneDoc();
  const across = d.direction === 'right';

  // boxes, sized to their words
  const nodeIds = new Map<string, string>();
  const made = new Map<string, SceneNode>();
  for (const n of d.nodes) {
    const label = nodeLabel(n);
    const node = makeNode(doc, n, label, boxWidth(n, label));
    nodeIds.set(n.id, node.id);
    made.set(n.id, node);
  }

  const { layer, back } = layers(d, anyLanes);
  // the layers with their stand-ins (places kept for edges passing through), and without
  const ordered = orderLayers(d, layer, roundSkips, transpose);
  const placing = ordered.rows;
  const rows = placing.map((row) => row.filter((id) => !isStandIn(id)));
  const skips = d.edges.some((e) => Math.abs(layer.get(e.from)! - layer.get(e.to)!) > 1);
  const groupOf = new Map(d.nodes.map((n) => [n.id, n.group]));
  const pathOf = (id: string) => groupPath(d, groupOf.get(id));
  // room across the flow between two boxes side by side for the frames between them: each frame
  // closed after the first and opened before the second (and a title, going right, for each opened)
  const framesBetween = (a: string | undefined, b: string) => {
    const [pa, pb] = [a ? pathOf(a) : [], pathOf(b)];
    let c = 0;
    while (c < pa.length && c < pb.length && pa[c] === pb[c]) c++;
    const [closed, opened] = [pa.length - c, pb.length - c];
    if (!a) return across ? opened * GROUP_TITLE : 0;
    if (closed + opened === 0) return 0;
    return Math.max(2, closed + opened) * GROUP_PAD + (across ? opened * GROUP_TITLE : 0);
  };

  // going down, boxes share one width (ellipses and diamonds keep their own), so the column of
  // steps reads as one and the edges between them run straight
  if (!across) {
    const even = d.nodes.filter((n) => n.shape !== 'ellipse' && n.shape !== 'diamond').map((n) => n.id);
    const width = Math.max(0, ...even.map((id) => made.get(id)!.width));
    // an even number, so every box's middle falls on a whole pixel
    const w = Math.ceil(width / 2) * 2;
    for (const id of even) made.set(id, resized(made.get(id)!, w, made.get(id)!.height));
  }

  // every box an even size, so its middle falls on a whole pixel and a straight edge between two
  // middles doesn't kink by half a pixel
  for (const [id, n] of made) {
    const [w, h] = [Math.ceil(n.width / 2) * 2, Math.ceil(n.height / 2) * 2];
    if (w !== n.width || h !== n.height) made.set(id, resized(n, w, h));
  }

  // boxes in one layer share their size along the flow, so the layers line up
  for (const row of rows) {
    const along = Math.max(...row.map((id) => (across ? made.get(id)!.width : made.get(id)!.height)));
    // and, going right, one height too (diamonds and ellipses keep theirs): a column of sources
    // with a database among them reads as one column
    const even = row.filter((id) => !['diamond', 'ellipse'].includes(d.nodes.find((n) => n.id === id)!.shape));
    const tall = Math.max(0, ...even.map((id) => made.get(id)!.height));
    for (const id of row) {
      const n = made.get(id)!;
      if (across && n.type !== 'ELLIPSE') made.set(id, resized(n, along, even.includes(id) ? tall : n.height));
    }
  }

  // room between layers for the words on the edges that cross the gap
  const edgeLabelWidth = (e: Diagram['edges'][number]) =>
    e.label ? layoutText(textStyle(e.label, TYPE.edge.size, TYPE.edge.weight, { autoResize: 'width' }), null).width : 0;
  // room between two boxes side by side in a layer: more where a line with words joins them
  const rowGap = (a: string | undefined, b: string) => {
    const words = d.edges.filter((e) => e.label && ((e.from === a && e.to === b) || (e.from === b && e.to === a)));
    const need = Math.max(0, ...words.map((e) => (across ? TYPE.edge.size * 1.3 + 8 : edgeLabelWidth(e)) + 32));
    return Math.max(ROW_GAP + (roomy ? ROOM : 0), need);
  };
  const gaps = rows.map((_, r) => {
    const crossing = d.edges.filter((e) => Math.min(layer.get(e.from)!, layer.get(e.to)!) === r && Math.abs(layer.get(e.from)! - layer.get(e.to)!) === 1);
    // words on a fan of edges sit on the last half of the gap (after the shared trunk), so they need twice the room
    const fanned = (e: Diagram['edges'][number]) => d.edges.filter((o) => o.from === e.from).length > 1 || d.edges.filter((o) => o.to === e.to).length > 1;
    const words = Math.max(0, ...crossing.filter((e) => e.label).map((e) => (across ? edgeLabelWidth(e) : TYPE.edge.size * 1.3) * (fanned(e) ? 2 : 1) + (fanned(e) ? 40 : 0)));
    // leaving or entering a group: room for the frames on both sides
    const groupsIn = (row: string[] | undefined) => [...new Set((row ?? []).map((id) => groupOf.get(id) ?? ''))].sort().join('|');
    // (room for each frame an edge across the gap goes out of or into, a pair at a time)
    const boundaries = (a: string, b: string) => {
      const [pa, pb] = [pathOf(a), pathOf(b)];
      let c = 0;
      while (c < pa.length && c < pb.length && pa[c] === pb[c]) c++;
      return pa.length + pb.length - 2 * c;
    };
    const [here, next] = [rows[r] ?? [], rows[r + 1] ?? []];
    const fewest = (xs: number[]) => (xs.length ? Math.min(...xs) : 0);
    const most = Math.max(0, ...here.map((a) => fewest(next.map((b) => boundaries(a, b)))), ...next.map((b) => fewest(here.map((a) => boundaries(a, b)))));
    const depth = Math.max(1, Math.ceil(most / 2));
    const frames = groupsIn(rows[r]) !== groupsIn(rows[r + 1]) || groupsIn(rows[r]) !== '' ? (GROUP_PAD * 2 + (across ? 0 : GROUP_TITLE)) * depth : 0;
    const sameGroup = groupsIn(rows[r]) === groupsIn(rows[r + 1]) && groupsIn(rows[r]) !== '' && !groupsIn(rows[r]).includes('|');
    return Math.max(LAYER_GAP + (roomy ? ROOM : 0), words + 48) + (sameGroup ? 0 : frames);
  });

  // place: layers along the flow, boxes across it, each layer centred
  const placed = new Map<string, Placed>();
  let along = 0;
  // a stand-in takes a line's room across the flow and none along it
  const STAND_IN = 2;
  for (const row of placing) for (const id of row) if (isStandIn(id)) made.set(id, { width: across ? 0 : STAND_IN, height: across ? STAND_IN : 0, type: 'RECTANGLE' } as SceneNode);
  placing.forEach((row, r) => {
    const size = (id: string) => (across ? made.get(id)!.height : made.get(id)!.width);
    // (a layer left empty, between groups that follow one another, takes no room)
    const thick = Math.max(0, ...row.map((id) => (across ? made.get(id)!.width : made.get(id)!.height)));
    const spans: number[] = [];
    let acrossAt = 0;
    row.forEach((id, i) => {
      // a new group needs room for its frame and title
      // (a group's title sits above its boxes, so it takes room across the flow only when that is down the page)
      acrossAt += (i > 0 ? rowGap(row[i - 1], id) : 0) + framesBetween(i > 0 ? row[i - 1] : undefined, id);
      spans.push(acrossAt);
      acrossAt += size(id);
    });
    const shift = -acrossAt / 2;
    row.forEach((id, i) => {
      const n = made.get(id)!;
      const a = spans[i] + shift;
      const offset = (thick - (across ? n.width : n.height)) / 2;
      const [x, y] = across ? [along + offset, a] : [a, along + offset];
      placed.set(id, { id, layer: r, x, y, width: n.width, height: n.height });
    });
    along += thick + gaps[r];
  });

  // (each box in a chain, and the box before it: kept straight again after frames push boxes about)
  const chainPrev = new Map<string, string>();
  // then each box moves toward the middle of what it's joined to in the layers beside it, in order
  // and with its gaps kept, so a chain runs straight and a box sits under what it comes from
  {
    const pos = (id: string) => placed.get(id)!;
    const start = (p: Placed) => (across ? p.y : p.x);
    const size = (p: Placed) => (across ? p.height : p.width);
    const gapBefore = (row: string[], i: number) => {
      if (i === 0) return 0;
      return rowGap(row[i - 1], row[i]) + framesBetween(row[i - 1], row[i]);
    };
    const lay = ordered.layers;
    const links = [
      ...d.edges.filter((e) => e.from !== e.to && Math.abs(layer.get(e.from)! - layer.get(e.to)!) === 1),
      ...ordered.chain.map(([from, to]) => ({ from, to })),
    ];
    // (each once: a loop back alongside an edge doesn't make a second neighbour)
    const neighbours = (id: string, dirs: number[]) => [
      ...new Set(links.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])).filter((o) => dirs.includes(lay.get(o)! - lay.get(id)!))),
    ];
    const settle = (row: string[], dirs: number[]) => {
      // where each box would like its middle; a box joined to nothing there stays
      const want = row.map((id) => {
        const ns = neighbours(id, dirs);
        const mid = (o: string) => start(pos(o)) + size(pos(o)) / 2;
        return (ns.length ? ns.reduce((t, o) => t + mid(o), 0) / ns.length : mid(id)) - size(pos(id)) / 2;
      });
      // blocks of boxes pressed together, each at the mean of what its boxes want (pool adjacent violators)
      type Block = { first: number; last: number; at: number; sum: number; count: number; offsets: number[] };
      const blocks: Block[] = [];
      row.forEach((_, i) => {
        let b: Block = { first: i, last: i, at: want[i], sum: want[i], count: 1, offsets: [0] };
        for (;;) {
          const prev = blocks[blocks.length - 1];
          if (!prev) break;
          const prevEnd = prev.at + prev.offsets[prev.offsets.length - 1] + size(pos(row[prev.last]));
          if (prevEnd + gapBefore(row, b.first) <= b.at + 0.01) break;
          // merge: b's boxes follow prev's, each at its offset from the block's start
          const shift = prev.offsets[prev.offsets.length - 1] + size(pos(row[prev.last])) + gapBefore(row, b.first);
          const offsets = [...prev.offsets, ...b.offsets.map((o) => o + shift)];
          const sum = prev.sum + b.sum - b.count * shift;
          const count = prev.count + b.count;
          blocks.pop();
          b = { first: prev.first, last: b.last, at: sum / count, sum, count, offsets };
        }
        blocks.push(b);
      });
      for (const b of blocks) {
        b.offsets.forEach((o, k) => {
          const id = row[b.first + k];
          const p = pos(id);
          const at = Math.round(b.at + o);
          placed.set(id, across ? { ...p, y: at } : { ...p, x: at });
        });
      }
    };
    for (let sweep = 0; sweep < 4; sweep++) {
      if (sweep % 2 === 0) for (const row of placing.slice(1)) settle(row, [-1]);
      else for (const row of [...placing].reverse().slice(1)) settle(row, [1]);
    }
    // last, both sides at once; but a link in a chain (one edge in from a box with one edge out)
    // keeps to the box before it, so the chain runs straight
    // (boxes only: an edge passing on through a stand-in doesn't break a chain)
    const real = (ids: string[]) => ids.filter((o) => !isStandIn(o));
    const shapeOf = new Map(d.nodes.map((n) => [n.id, n.shape]));
    const chained = (id: string) => {
      if (isStandIn(id)) return false;
      const prev = real(neighbours(id, [-1]));
      if (prev.length !== 1) return false;
      const next = real(neighbours(prev[0], [1]));
      if (next.length === 1) return true;
      // (of a decision's three answers, the one in the middle goes straight on: it's under it)
      if (shapeOf.get(prev[0]) !== 'diamond' || next.length !== 3) return false;
      const row = placing[lay.get(id)!];
      return [...next].sort((a, b) => row.indexOf(a) - row.indexOf(b))[1] === id;
    };
    for (const row of placing) {
      settle(row, [-1, 1]);
      if (row.some(chained)) settleChain(row);
    }
    for (const row of placing) for (const id of row) if (chained(id)) chainPrev.set(id, real(neighbours(id, [-1]))[0]);
    function settleChain(row: string[]) {
      // the chained boxes want exactly the box before them; the rest stay where they are
      const keep = new Map(row.map((id) => [id, start(pos(id))]));
      for (const id of row) {
        if (!chained(id)) continue;
        const prev = pos(real(neighbours(id, [-1]))[0]);
        keep.set(id, start(prev) + size(prev) / 2 - size(pos(id)) / 2);
      }
      // in order, with their gaps: the other boxes before a chained one make room for it, pushed back
      // where they'd overlap; then anything still overlapping is pushed on
      const at = new Map(keep);
      let limit = Infinity;
      for (let i = row.length - 1; i >= 0; i--) {
        const id = row[i];
        const p = pos(id);
        // (a chained box keeps its place: of two chains in one step, the later gives way, as before)
        if (!chained(id)) at.set(id, Math.min(at.get(id)!, limit - size(p)));
        limit = at.get(id)! - gapBefore(row, i);
      }
      let end = -Infinity;
      row.forEach((id, i) => {
        const p = pos(id);
        const x = Math.round(Math.max(at.get(id)!, end + gapBefore(row, i)));
        placed.set(id, across ? { ...p, y: x } : { ...p, x });
        end = x + size(p);
      });
    }
  }

  // swimlanes: every box in a group (none inside another) and the groups taking turns along the
  // flow (a customer, a shop, a warehouse handing work back and forth). No order of groups gives
  // each its own steps, so each group gets a lane across the flow instead, its boxes in it
  const swim = (() => {
    if (d.groups.length < 2 || d.groups.some((g) => g.in)) return null;
    // (a box in no group only before the lanes start or after they end: where a flow starts or stops)
    const grouped = d.nodes.filter((n) => n.group).map((n) => layer.get(n.id)!);
    if (!grouped.length) return null;
    const [first, last] = [Math.min(...grouped), Math.max(...grouped)];
    // (or, tried where frames would clash otherwise, anywhere: a lane of their own, with no frame)
    const middle = d.nodes.filter((n) => !n.group && layer.get(n.id)! >= first && layer.get(n.id)! <= last);
    if (middle.length && !anyLanes) return null;
    const span = new Map(d.groups.map((g) => {
      const ls = d.nodes.filter((n) => n.group === g.id).map((n) => layer.get(n.id)!);
      return [g.id, ls.length ? [Math.min(...ls), Math.max(...ls)] : null] as const;
    }));
    const used = d.groups.filter((g) => span.get(g.id));
    const shared = used.some((a, i) => used.slice(i + 1).some((b) => {
      const [x, y] = [span.get(a.id)!, span.get(b.id)!];
      return x[0] <= y[1] && y[0] <= x[1];
    }));
    if (!shared) return null;
    // (in the order the flow reaches them, then as listed)
    const lanes = [...used].sort((a, b) => span.get(a.id)![0] - span.get(b.id)![0] || d.groups.indexOf(a) - d.groups.indexOf(b)).map((g) => g.id);
    if (middle.length) {
      // (the loose lane goes where the flow first reaches it)
      const at = Math.min(...middle.map((n) => layer.get(n.id)!));
      const k = lanes.findIndex((g) => span.get(g)![0] > at);
      lanes.splice(k < 0 ? lanes.length : k, 0, '');
    }
    return { lanes, first, last };
  })();
  const laneOf = (id: string) => groupOf.get(id) ?? (swim && layer.get(id)! >= swim.first && layer.get(id)! <= swim.last ? '' : undefined);
  if (swim) {
    const start = (p: Placed) => (across ? p.y : p.x);
    const size = (p: Placed) => (across ? p.height : p.width);
    let cursor = 0;
    for (const g of swim.lanes) {
      const rows = placing.map((row) => row.filter((id) => !isStandIn(id) && laneOf(id) === g));
      const thick = (row: string[]) => row.reduce((t, id, i) => t + size(placed.get(id)!) + (i ? ROW_GAP : 0), 0);
      const lane = Math.max(...rows.map(thick));
      const inner = g ? cursor + GROUP_PAD + (across ? GROUP_TITLE : 0) : cursor;
      for (const row of rows) {
        let at = inner + (lane - thick(row)) / 2;
        for (const id of row) {
          const q = placed.get(id)!;
          placed.set(id, across ? { ...q, y: Math.round(at) } : { ...q, x: Math.round(at) });
          at += size(q) + ROW_GAP;
        }
      }
      cursor = inner + lane + (g ? GROUP_PAD : 0) + ROW_GAP;
    }
    // (a box before or after the lanes lines up with what it's joined to)
    const loose = placing.map((row) => row.filter((id) => !isStandIn(id) && laneOf(id) === undefined));
    // (outward from the lanes: the steps before them back to the start, then those after on to the end)
    const firstLane = placing.findIndex((row) => row.some((id) => groupOf.get(id)));
    const steps = [...loose.keys()].filter((l) => loose[l].length);
    for (const l of [...steps.filter((l) => l < firstLane).reverse(), ...steps.filter((l) => l > firstLane)]) {
      let end = -Infinity;
      for (const id of loose[l]) {
        const q = placed.get(id)!;
        const ns = d.edges.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])).filter((o) => o !== id).map((o) => placed.get(o)!);
        const want = ns.length ? ns.reduce((t, o) => t + start(o) + size(o) / 2, 0) / ns.length - size(q) / 2 : start(q);
        const at = Math.round(Math.max(want, end + ROW_GAP));
        placed.set(id, across ? { ...q, y: at } : { ...q, x: at });
        end = at + size(q);
      }
    }
    // (an edge's stand-ins go between the lanes it joins)
    for (const row of placing)
      for (const id of row) {
        if (!isStandIn(id)) continue;
        const q = placed.get(id)!;
        const near = row.filter((o) => !isStandIn(o)).map((o) => placed.get(o)!);
        const mid = near.length ? near.reduce((t, o) => t + start(o) + size(o) / 2, 0) / near.length : start(q);
        placed.set(id, across ? { ...q, y: Math.round(mid - size(q) / 2) } : { ...q, x: Math.round(mid - size(q) / 2) });
      }
  }

  // a frame spans every layer its group is in, and each layer is centred on its own: a box outside
  // the group can land inside the frame. Push such boxes (and the boxes beyond them in their layer) clear.
  // (pushes that feed on each other, frames that can't be cleared, can carry a box off thousands of
  // pixels: then the pushing is undone, and the frames left clashing for lanes to sort out)
  const unpushed = new Map(placed);
  const acrossExtent = () => {
    const ps = [...placed.values()];
    return Math.max(...ps.map((p) => (across ? p.y + p.height : p.x + p.width))) - Math.min(...ps.map((p) => (across ? p.y : p.x)));
  };
  const extentBefore = acrossExtent();
  // (a box pushed out of a frame can land in the next frame along, and be pushed back, pass after
  // pass. If the pushing doesn't settle, it starts again making room as it goes: everything further
  // along than the box, in every step, moves on with it)
  let settled = false;
  for (const room of [false, true]) {
    if (room) {
      if (settled || swim) break;
      for (const [id, p] of unpushed) placed.set(id, p);
    }
    pushing(room);
  }
  function pushing(room: boolean) {
    for (let pass = 0; pass < (swim ? 0 : 12); pass++) {
      let moved = false;
      for (const { id: g, rect: r } of groupRects(d, placed)) {
        for (const p of [...placed.values()]) {
          if (isStandIn(p.id) ? false : pathOf(p.id).includes(g)) continue;
          const gap = ROW_GAP / 2;
          if (!(p.x < r.x + r.width + gap && r.x < p.x + p.width + gap && p.y < r.y + r.height + gap && r.y < p.y + p.height + gap)) continue;
          const row = placing[p.layer];
          const i = row.indexOf(p.id);
          const [start, size, rStart, rSize] = across ? [p.y, p.height, r.y, r.height] : [p.x, p.width, r.x, r.width];
          const before = start + size / 2 < rStart + rSize / 2;
          const by = before ? start + size - rStart + gap : rStart + rSize - start + gap;
          const beyond = room
            ? [...placed.values()].filter((q) => !pathOf(q.id).includes(g) && (before ? (across ? q.y : q.x) <= start : (across ? q.y : q.x) >= start)).map((q) => q.id)
            : before
              ? row.slice(0, i + 1)
              : row.slice(i);
          for (const id of beyond) {
            const q = placed.get(id)!;
            placed.set(id, across ? { ...q, y: q.y + (before ? -by : by) } : { ...q, x: q.x + (before ? -by : by) });
          }
          moved = true;
        }
      }
      // two groups side by side in the same steps (parallel branches): the later one moves clear
      const frames = groupRects(d, placed);
      for (let i = 0; i < frames.length && !moved; i++) {
        for (let j = i + 1; j < frames.length && !moved; j++) {
          const [a, b] = [frames[i].rect, frames[j].rect];
          // (one inside the other is meant to be)
          if (groupPath(d, frames[i].id).includes(frames[j].id) || groupPath(d, frames[j].id).includes(frames[i].id)) continue;
          const gap = ROW_GAP / 2;
          if (!(a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap)) continue;
          const [aStart, aSize, bStart, bSize] = across ? [a.y, a.height, b.y, b.height] : [a.x, a.width, b.x, b.width];
          // the one further across the flow moves on, past the other
          const [still, mover, by] = bStart + bSize / 2 >= aStart + aSize / 2 ? [frames[i], frames[j], aStart + aSize + gap - bStart] : [frames[j], frames[i], bStart + bSize + gap - aStart];
          if (by <= 0) continue;
          for (const row of placing) {
            const first = row.findIndex((id) => pathOf(id).includes(mover.id));
            if (first < 0) continue;
            // the rest of the row moves with it, unless it belongs to the group staying put
            for (const id of row.slice(first)) {
              if (pathOf(id).includes(still.id)) continue;
              const q = placed.get(id)!;
              placed.set(id, across ? { ...q, y: q.y + by } : { ...q, x: q.x + by });
            }
          }
          moved = true;
        }
      }
      if (!moved) {
        settled = true;
        break;
      }
    }
  }
  if (acrossExtent() > extentBefore * 3 + 600) for (const [id, p] of unpushed) placed.set(id, p);
  // pushing frames clear moves rows by different amounts, which can knock a chain off its line: a
  // chained box goes back under the box before it where that puts nothing in the way
  {
    const start = (p: Placed) => (across ? p.y : p.x);
    const size = (p: Placed) => (across ? p.height : p.width);
    // (how many boxes sit in frames not theirs, and frames overlap: a box moved back mustn't add one)
    const clash = () => {
      let n = 0;
      const frames = groupRects(d, placed);
      for (const { id: g, rect: r } of frames)
        for (const p of placed.values())
          if (!isStandIn(p.id) && !pathOf(p.id).includes(g) && p.x < r.x + r.width && r.x < p.x + p.width && p.y < r.y + r.height && r.y < p.y + p.height) n++;
      for (let i = 0; i < frames.length; i++)
        for (let j = i + 1; j < frames.length; j++) {
          const [a, b] = [frames[i], frames[j]];
          if (groupPath(d, a.id).includes(b.id) || groupPath(d, b.id).includes(a.id)) continue;
          if (a.rect.x < b.rect.x + b.rect.width && b.rect.x < a.rect.x + a.rect.width && a.rect.y < b.rect.y + b.rect.height && b.rect.y < a.rect.y + a.rect.height) n++;
        }
      return n;
    };
    const before = clash();
    if (!swim) for (const row of placing)
      row.forEach((id, i) => {
        const prevId = chainPrev.get(id);
        if (!prevId) return;
        const [p, prev] = [placed.get(id)!, placed.get(prevId)!];
        const want = Math.round(start(prev) + size(prev) / 2 - size(p) / 2);
        if (Math.abs(want - start(p)) < 1) return;
        // (room beside it in its step)
        const lo = i > 0 ? start(placed.get(row[i - 1])!) + size(placed.get(row[i - 1])!) + rowGap(row[i - 1], id) : -Infinity;
        const hi = i + 1 < row.length ? start(placed.get(row[i + 1])!) - rowGap(id, row[i + 1]) : Infinity;
        if (want < lo || want + size(p) > hi) return;
        placed.set(id, across ? { ...p, y: want } : { ...p, x: want });
        if (clash() > before) placed.set(id, p);
      });
  }

  // the stand-ins have kept their places; they go now (where each was, across the flow, is kept:
  // it's where its edge heads first)
  const standInMid = new Map<string, number>();
  for (const [id, p] of placed) if (isStandIn(id)) standInMid.set(id, across ? p.y + p.height / 2 : p.x + p.width / 2);
  for (const id of [...placed.keys()]) if (isStandIn(id)) {
    placed.delete(id);
    made.delete(id);
  }

  // move everything so the top left of the content is at the margin, below the title
  const head = (d.title ? TYPE.title.size * 1.3 : 0) + (d.subtitle ? TYPE.subtitle.size * 1.5 + 8 : 0) + (d.title || d.subtitle ? 40 : 0);
  const boxes = [...placed.values()];
  const groupFrames = groupRects(d, placed);
  // (lanes run the whole length of the flow, side by side)
  if (swim) {
    const lo = Math.min(...groupFrames.map((g) => (across ? g.rect.x : g.rect.y)));
    const hi = Math.max(...groupFrames.map((g) => (across ? g.rect.x + g.rect.width : g.rect.y + g.rect.height)));
    for (const g of groupFrames) g.rect = across ? { ...g.rect, x: lo, width: hi - lo } : { ...g.rect, y: lo, height: hi - lo };
  }
  const all = [...boxes, ...groupFrames.map((g) => g.rect)];
  const minX = Math.min(...all.map((b) => b.x));
  const minY = Math.min(...all.map((b) => b.y));
  const dx = MARGIN - minX;
  const dy = MARGIN + head - minY;
  for (const p of boxes) {
    const n = made.get(p.id)!;
    doc.set({ ...n, x: Math.round(p.x + dx), y: Math.round(p.y + dy) });
  }

  // groups: a soft frame behind their boxes, with a title above
  const groupIds = new Map<string, string>();
  const behind: SceneNode[] = [];
  for (const g of groupFrames) {
    const c = ROLE_COLORS[d.groups.find((o) => o.id === g.id)!.role];
    const rect = createNode(doc, 'RECTANGLE', null, { x: Math.round(g.rect.x + dx), y: Math.round(g.rect.y + dy), width: Math.round(g.rect.width), height: Math.round(g.rect.height) });
    const frame: SceneNode = {
      ...rect,
      name: g.title ?? g.id,
      fills: [solid(c.fill, 0.55)],
      strokes: [solid(c.stroke)],
      strokeWeight: 1.5,
      strokeDash: [6, 4],
      radii: [16, 16, 16, 16],
    };
    behind.push(frame);
    groupIds.set(g.id, frame.id);
    if (g.title) {
      const t = textNode(doc, g.title, TYPE.group.size, TYPE.group.weight, DIAGRAM_TEXT);
      behind.push({ ...t, x: frame.x + 16, y: frame.y + 10 });
    }
  }
  // connectors, bound to their boxes and routed around the other boxes (the frames go in after:
  // edges into a group cross its frame, and as obstacles they'd leave no route at all)
  const edgeIds: string[] = [];
  // forward edges leave the far side and arrive at the near one; loops go round underneath
  // (on the side of the box it leaves from: a loop from a box on the left goes round the left,
  // without crossing the edges beside it)
  const middle = (id: string) => {
    const n = doc.get(nodeIds.get(id)!)!;
    return across ? n.y + n.height / 2 : n.x + n.width / 2;
  };
  // loops between boxes in one line could go round either side: each takes the side where fewer
  // loops it would cross go round
  const loopSide = new Map<number, boolean>(); // edge → round the far side (right, or bottom)
  {
    const flow = (id: string) => {
      const n = doc.get(nodeIds.get(id)!)!;
      return across ? [n.x, n.x + n.width] : [n.y, n.y + n.height];
    };
    const span = (i: number) => {
      const [a, b] = [flow(d.edges[i].from), flow(d.edges[i].to)];
      return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
    };
    const loops = d.edges
      .map((_, i) => i)
      .filter((i) => {
        const e = d.edges[i];
        return (back.has(i) || layer.get(e.from)! > layer.get(e.to)!) && Math.abs(middle(e.from) - middle(e.to)) <= 1;
      });
    // (longest first; one loop inside another's stretch nests round it without crossing, so only
    // loops that overlap in part count against a side)
    loops.sort((p, q) => span(q)[1] - span(q)[0] - (span(p)[1] - span(p)[0]));
    for (const i of loops) {
      const [lo, hi] = span(i);
      const count = (far: boolean) =>
        [...loopSide].filter(([j, f]) => {
          const [l, h] = span(j);
          const nested = (l <= lo && hi <= h) || (lo <= l && h <= hi);
          return f === far && Math.min(hi, h) - Math.max(lo, l) > 0 && !nested;
        }).length;
      loopSide.set(i, count(true) <= count(false));
    }
  }
  const sides = d.edges.map((e, i) => {
    const la = layer.get(e.from)!;
    const lb = layer.get(e.to)!;
    // back to itself: a loop round its far corner, out of one side and back into the other
    // (bottom right: where the flow leaves and loops back go round)
    if (e.from === e.to) return across ? (['bottom', 'right'] as const) : (['right', 'bottom'] as const);
    // side by side in one step: the facing sides (named, so ends sharing a side are spread)
    if (la === lb) {
      const before = middle(e.from) < middle(e.to);
      return across ? (before ? (['bottom', 'top'] as const) : (['top', 'bottom'] as const)) : before ? (['right', 'left'] as const) : (['left', 'right'] as const);
    }
    // (back between lanes: straight across to the lane it goes to, not round the outside of them all)
    if ((back.has(i) || la > lb) && swim && groupOf.get(e.from) && groupOf.get(e.to) && groupOf.get(e.from) !== groupOf.get(e.to)) {
      const up = middle(e.to) < middle(e.from);
      return across ? (up ? (['top', 'bottom'] as const) : (['bottom', 'top'] as const)) : up ? (['left', 'right'] as const) : (['right', 'left'] as const);
    }
    if (back.has(i) || la > lb) {
      let before = loopSide.has(i) ? !loopSide.get(i) : middle(e.from) < middle(e.to) - 1;
      // (not round a side another box in the same step sits on, where it'd squeeze in between)
      const blocked = (id: string, low: boolean) => rows[layer.get(id)!].some((o) => o !== id && (low ? middle(o) < middle(id) : middle(o) > middle(id)));
      const shut = (low: boolean) => blocked(e.from, low) || blocked(e.to, low);
      if (shut(before) && !shut(!before)) before = !before;
      return across ? (before ? (['top', 'top'] as const) : (['bottom', 'bottom'] as const)) : before ? (['left', 'left'] as const) : (['right', 'right'] as const);
    }
    return across ? (['right', 'left'] as const) : (['bottom', 'top'] as const);
  }) as [Anchor, Anchor][];
  const fromPoint = new Set<string>(); // `${node}:${side}` whose ends all meet at its middle
  // a decision's answers leave from its points: the outer ones from the side points facing them,
  // the one straight on (if any) from the far point. That's how a decision reads.
  for (const n of d.nodes) {
    if (n.shape !== 'diamond') continue;
    const out = d.edges.map((_, i) => i).filter((i) => d.edges[i].from === n.id && sides[i][0] === (across ? 'right' : 'bottom'));
    if (out.length < 2) continue;
    // (more than three: the ones between leave the far point together, as one trunk that splits,
    // not from along its slanted sides)
    if (out.length > 3) fromPoint.add(`${n.id}:${across ? 'right' : 'bottom'}`);
    // (where an answer heads: the box it goes to, or for one passing steps on its way, where it
    // passes the next step)
    const shift = across ? dy : dx;
    const heading = (i: number) => {
      const via = standInMid.get(`\u0000${i}:${layer.get(n.id)! + 1}`);
      return via !== undefined ? via + shift : middle(d.edges[i].to);
    };
    const order = [...out].sort((p, q) => heading(p) - heading(q));
    const [first, last] = [order[0], order[order.length - 1]];
    // (of two answers, one off to a side and one under the decision, the one under goes straight
    // on: from a side point it would double back across the decision)
    const box = doc.get(nodeIds.get(n.id)!)!;
    const quarter = (across ? box.height : box.width) / 4;
    const beyond = (i: number, dir: number) => (heading(i) - middle(n.id)) * dir > quarter;
    const [l, r] = [beyond(first, -1), beyond(last, 1)];
    const straight = out.length === 2 && l !== r;
    // (two answers both under it: the one to the next step goes straight on, the other round the
    // side it heads to)
    if (out.length === 2 && !l && !r) {
      const next = out.filter((i) => layer.get(d.edges[i].to) === layer.get(n.id)! + 1);
      if (next.length === 1) {
        const other = out.find((i) => i !== next[0])!;
        let low = heading(other) < middle(n.id) - 1;
        // (not down a side where an edge from further up already runs past this decision: they'd cross)
        const lowSide = across ? 'top' : 'left';
        const highSide = across ? 'bottom' : 'right';
        const passing = (side: string) =>
          d.edges.some((e, j) => {
            if (j === other || sides[j][0] !== side || e.from === n.id) return false;
            const [a, b] = [layer.get(e.from)!, layer.get(e.to)!];
            return a < layer.get(n.id)! && b > layer.get(n.id)! && Math.abs(middle(e.from) - middle(n.id)) < quarter * 4;
          });
        if (passing(low ? lowSide : highSide) && !passing(low ? highSide : lowSide)) low = !low;
        sides[other] = [low ? (across ? 'top' : 'left') : across ? 'bottom' : 'right', sides[other][1]];
        continue;
      }
    }
    // (of two answers to either side, one whose box lies short of the side point it would leave
    // by leaves from the far point instead: from the side point it would go out past its box and
    // come back)
    const half = (across ? box.height : box.width) / 2;
    const short = (i: number, dir: number) => (heading(i) - middle(n.id)) * dir <= half;
    let [keepFirst, keepLast] = [false, false];
    if (out.length === 2 && l && r) {
      if (short(first, -1) && !short(last, 1)) keepFirst = true;
      else if (short(last, 1) && !short(first, -1)) keepLast = true;
    }
    if ((!straight || l) && !keepFirst) sides[first] = [across ? 'top' : 'left', sides[first][1]];
    if ((!straight || r) && !keepLast) sides[last] = [across ? 'bottom' : 'right', sides[last][1]];
    // (a way back into the decision that comes round to a side point an answer leaves from takes
    // that point; the answer leaves from the far point, if no other does: two ends on one point
    // of a diamond push each other out onto its slanted sides)
    const far = across ? 'right' : 'bottom';
    for (const side of across ? ['top', 'bottom'] : ['left', 'right']) {
      const comes = d.edges.some((e, j) => e.to === n.id && e.from !== n.id && back.has(j) && sides[j][1] === side);
      const leaving = out.filter((i) => sides[i][0] === side);
      if (comes && leaving.length === 1 && !out.some((i) => sides[i][0] === far)) sides[leaving[0]] = [far, sides[leaving[0]][1]];
    }
  }
  // arrowheads that land on one side of a box are spread along it, in the order their other ends
  // come, so they don't merge into one (edges leaving without an arrowhead still share a trunk)
  const spread = new Map<string, number>(); // `${edge}:${end}` → where along the side
  const toPoint = new Set<string>(); // boxes whose ways in merge into one trunk
  {
    const ends = new Map<string, { key: string; other: string; otherSide: string; head: boolean }[]>();
    d.edges.forEach((e, i) => {
      const add = (node: string, side: string, end: 'a' | 'b', other: string, otherSide: string, head: boolean) => {
        if (side === 'auto') return;
        const k = `${node}:${side}`;
        ends.set(k, [...(ends.get(k) ?? []), { key: `${i}:${end}`, other, otherSide, head }]);
      };
      add(e.to, sides[i][1], 'b', e.from, sides[i][0], e.arrow === 'end' || e.arrow === 'both');
      add(e.from, sides[i][0], 'a', e.to, sides[i][1], e.arrow === 'start' || e.arrow === 'both');
    });
    // where the other end of each comes from, across the flow: the point it leaves by (a decision's
    // side point, say), not just the middle of its box, so ends from one box don't swap over
    const from = (id: string, side: string) => {
      const n = doc.get(nodeIds.get(id)!)!;
      if (across) return side === 'top' ? n.y : side === 'bottom' ? n.y + n.height : n.y + n.height / 2;
      return side === 'left' ? n.x : side === 'right' ? n.x + n.width : n.x + n.width / 2;
    };
    const flowAt = (id: string) => {
      const n = doc.get(nodeIds.get(id)!)!;
      return across ? n.x + n.width / 2 : n.y + n.height / 2;
    };
    for (const list of ends.values()) {
      // a side where only plain starts meet keeps its shared trunk, unless two of them carry words
      // (on a shared trunk, one's words would sit on the other's line)
      const worded = list.filter((x) => d.edges[Number(x.key.split(':')[0])].label).length;
      const [node, side] = [...ends.entries()].find(([, l]) => l === list)![0].split(':');
      // (nor one where a dashed edge would share a solid one's trunk: it disappears into it)
      const styles = new Set(list.map((x) => !!d.edges[Number(x.key.split(':')[0])].dashed)).size;
      // (nor one where an edge with words goes straight across: the others turn off its line near
      // the far end, so its words would sit on the trunk they share)
      const straightWords = list.some((x) => d.edges[Number(x.key.split(':')[0])].label && Math.abs(middle(x.other) - middle(node)) < 2);
      if (list.length < 2 || (!list.some((x) => x.head) && (worded < 2 && !straightWords) && styles === 1) || fromPoint.has(`${node}:${side}`)) continue;
      // (many edges coming into a box's entry side, from earlier steps, all drawn alike, merge
      // into one trunk with one arrowhead: a row of arrowheads side by side reads as noise, and
      // their ways in cross)
      const entry = across ? 'left' : 'top';
      const merging = list.filter((x) => x.key.endsWith(':b') && x.head);
      const alike = new Set(merging.map((x) => !!d.edges[Number(x.key.split(':')[0])].dashed)).size === 1;
      // (only where they're all in one group, or none: into a frame, the trunk would run down its side)
      const groupOf = (id: string) => d.nodes.find((n) => n.id === id)!.group;
      const oneGroup = merging.every((x) => groupOf(x.other) === groupOf(node));
      if (side === entry && merging.length >= 4 && merging.length === list.length && alike && worded === 0 && oneGroup) {
        toPoint.add(node);
        continue;
      }
      const alongFlow = across ? side === 'top' || side === 'bottom' : side === 'left' || side === 'right';
      if (!alongFlow) list.sort((p, q) => from(p.other, p.otherSide) - from(q.other, q.otherSide));
      else {
        // a side that runs with the flow: ends from before come in nearest the start, in order;
        // ends from further on come round its outside, so the furthest takes the outermost lane
        // and must arrive furthest from where they come from, or it crosses the nearer ones
        const here = flowAt(node);
        const key = (x: (typeof list)[number]) => {
          const at = flowAt(x.other);
          return at <= here ? at - 1e6 : -at;
        };
        list.sort((p, q) => key(p) - key(q));
      }
      // (across the flow, an end whose box is straight across from this one keeps the middle, so
      // its edge runs straight; the others spread out either side of it)
      // (not always better: with an edge passing steps on its way, say. So a diagram where this
      // happened is drawn the plain way too, and the better kept)
      const straight = alongFlow || !keepStraight ? -1 : list.findIndex((x) => Math.abs(middle(x.other) - middle(node)) < 2);
      if (straight >= 0) {
        straightened = true;
        const step = Math.min(0.25, 0.35 / Math.max(1, straight, list.length - 1 - straight));
        list.forEach((x, k) => spread.set(x.key, Math.round((0.5 + (k - straight) * step) * 1000) / 1000));
        continue;
      }
      list.forEach((x, k) => spread.set(x.key, Math.round(((k + 1) / (list.length + 1)) * 1000) / 1000));
    }
    // (a loop back to itself goes round the corner, clear of the side's other ends)
    d.edges.forEach((e, i) => {
      if (e.from !== e.to) return;
      // (out from the middle of the side the flow doesn't use, in near the corner of the one it
      // does: far enough apart for a loop to show, whatever the shape)
      spread.set(`${i}:a`, 0.55);
      spread.set(`${i}:b`, 0.8);
    });
    // an edge between two boxes side by side runs straight across: an end moved along its side
    // takes the other end with it, where that end's side has room and nothing else on it
    d.edges.forEach((e, i) => {
      if (layer.get(e.from) !== layer.get(e.to)) return;
      const [a, b] = [doc.get(nodeIds.get(e.from)!)!, doc.get(nodeIds.get(e.to)!)!];
      const pos = (n: SceneNode, at: number) => (across ? n.x + n.width * at : n.y + n.height * at);
      const len = (n: SceneNode) => (across ? n.width : n.height);
      const alone = (node: string, side: string) => (ends.get(`${node}:${side}`) ?? []).length === 1;
      for (const [moved, other, key, otherKey, otherSide] of [
        [a, b, `${i}:a`, `${i}:b`, sides[i][1]],
        [b, a, `${i}:b`, `${i}:a`, sides[i][0]],
      ] as const) {
        const at = spread.get(key);
        if (at === undefined || spread.has(otherKey) || !alone(other === a ? e.from : e.to, otherSide)) continue;
        const t = (pos(moved, at) - pos(other, 0)) / len(other);
        // (unrounded: the two ends must meet the same line exactly, or a hair's jog stays in)
        if (t > 0.15 && t < 0.85) spread.set(otherKey, t);
      }
    });
    // an edge arriving just where another leaves the box across the gap would run down the same
    // line as it: the arrival moves along its side, toward the middle
    const across1 = (id: string, at: number) => {
      const n = doc.get(nodeIds.get(id)!)!;
      return across ? n.y + n.height * at : n.x + n.width * at;
    };
    const sizeOf = (id: string) => {
      const n = doc.get(nodeIds.get(id)!)!;
      return across ? n.height : n.width;
    };
    const leaving = d.edges.flatMap((e, i) => (sides[i][0] === (across ? 'right' : 'bottom') ? [{ i, layer: layer.get(e.from)!, at: across1(e.from, spread.get(`${i}:a`) ?? 0.5) }] : []));
    d.edges.forEach((e, i) => {
      if (sides[i][1] !== (across ? 'left' : 'top')) return;
      const at = spread.get(`${i}:b`) ?? 0.5;
      const here = across1(e.to, at);
      const clash = leaving.some((l) => l.i !== i && l.layer === layer.get(e.to)! - 1 && Math.abs(l.at - here) < 4);
      if (!clash || Math.abs(at - 0.5) < 1e-6) return;
      const step = 16 / sizeOf(e.to);
      spread.set(`${i}:b`, Math.round((at < 0.5 ? Math.min(0.5, at + step) : Math.max(0.5, at - step)) * 1000) / 1000);
    });
  }
  // edges that jog across the same gap between two steps each get a lane of their own, or their
  // runs lie on one line and read as one edge (edges fanning out of one start share theirs: a trunk)
  const lanes = new Map<number, number>(); // edge → elbowAt
  {
    const pos = (id: string, at: number | undefined) => {
      const n = doc.get(nodeIds.get(id)!)!;
      return across ? n.y + n.height * (at ?? 0.5) : n.x + n.width * (at ?? 0.5);
    };
    // along the flow: where an edge's stubs end (it jogs between), and the part of that clear of
    // the frames of groups only one end is in
    const ELBOW_STUB = 20;
    const frameOf = (id: string) => {
      const g = d.nodes.find((n) => n.id === id)!.group;
      // (the frames go into the scene later: they're looked up where they wait)
      return g ? behind.find((n) => n.id === groupIds.get(g)) : undefined;
    };
    const flowSpan = (i: number) => {
      const e = d.edges[i];
      const a = doc.get(nodeIds.get(e.from)!)!;
      const b = doc.get(nodeIds.get(e.to)!)!;
      const from = across ? a.x + a.width + ELBOW_STUB : a.y + a.height + ELBOW_STUB;
      const to = across ? b.x - ELBOW_STUB : b.y - ELBOW_STUB;
      const fa = frameOf(e.from);
      const fb = frameOf(e.to);
      const safeFrom = fa && fa !== fb ? Math.max(from, (across ? fa.x + fa.width : fa.y + fa.height) + 8) : from;
      const safeTo = fb && fb !== fa ? Math.min(to, (across ? fb.x : fb.y) - 8) : to;
      return { from, to, safeFrom, safeTo };
    };
    type Unit = { edges: number[]; lo: number; hi: number; dir: number; start: number };
    const gaps = new Map<string, Unit[]>();
    d.edges.forEach((e, i) => {
      const la = layer.get(e.from)!;
      const lb = layer.get(e.to)!;
      if (back.has(i) || lb !== la + 1) return;
      // (ways into a merged trunk turn level with each other, just short of the box)
      if (toPoint.has(e.to)) return void lanes.set(i, 1);
      const sx = pos(e.from, spread.get(`${i}:a`));
      const ex = pos(e.to, spread.get(`${i}:b`));
      if (Math.abs(sx - ex) < 1) return;
      const units = gaps.get(`${la}`) ?? [];
      gaps.set(`${la}`, units);
      const key = spread.has(`${i}:a`) ? -1 : units.findIndex((u) => d.edges[u.edges[0]].from === e.from && !spread.has(`${u.edges[0]}:a`));
      if (key >= 0) {
        const u = units[key];
        u.edges.push(i);
        u.lo = Math.min(u.lo, sx, ex);
        u.hi = Math.max(u.hi, sx, ex);
      } else units.push({ edges: [i], lo: Math.min(sx, ex), hi: Math.max(sx, ex), dir: Math.sign(ex - sx), start: sx });
    });
    for (const units of gaps.values()) {
      // runs that overlap, gathered
      const sorted = [...units].sort((p, q) => p.lo - q.lo);
      const clusters: Unit[][] = [];
      for (const u of sorted) {
        const last = clusters[clusters.length - 1];
        if (last && u.lo < Math.max(...last.map((x) => x.hi)) - 1) last.push(u);
        else clusters.push([u]);
      }
      for (const c of clusters) {
        if (c.length < 2) continue;
        // runs going one way turn first from the far end, so they don't cross each other's drops
        c.sort((p, q) => (p.dir !== q.dir ? q.dir - p.dir : p.dir > 0 ? q.start - p.start : p.start - q.start));
          // the lanes share the gap between the two steps, short of any group frame in it (a lane
        // inside a frame's margin reads as running along the frame)
        const edges = c.flatMap((u) => u.edges);
        const span = edges.map((i) => flowSpan(i));
        const lo = Math.max(...span.map((r) => r.safeFrom));
        const hi = Math.min(...span.map((r) => r.safeTo));
        const [from, to] = hi - lo >= 12 * (c.length + 1) ? [lo, hi] : [Math.max(...span.map((r) => r.from)), Math.min(...span.map((r) => r.to))];
        c.forEach((u, k) => {
          const at = from + ((to - from) * (k + 1)) / (c.length + 1);
          for (const i of u.edges) {
            const r = flowSpan(i);
            lanes.set(i, Math.round(Math.min(1, Math.max(0, (at - r.from) / (r.to - r.from))) * 1000) / 1000);
          }
        });
      }
    }
  }

  // the groups' titles aren't in yet, but edges go round them all the same: a stand-in for each
  // while they're routed (words aren't something to route round in the app)
  // (from just outside the frame's side, so a way past runs clear of the frame, not along it)
  const standIns = behind.flatMap((t, k) => {
    if (t.type !== 'TEXT') return [];
    const frame = behind[k - 1];
    const x = frame.x - 8;
    return [createNode(doc, 'RECTANGLE', null, { x, y: t.y - 4, width: t.x + t.width + 4 - x, height: t.height + 8 })];
  });
  for (const r of standIns) doc.set(r);
  // a speech bubble tied to one box speaks toward it: its tail on the side its line leaves by
  for (const n of d.nodes) {
    if (n.shape !== 'bubble') continue;
    const tied = d.edges.flatMap((e, i) => (e.from === n.id ? [{ side: sides[i][0], at: spread.get(`${i}:a`) }] : e.to === n.id ? [{ side: sides[i][1], at: spread.get(`${i}:b`) }] : []));
    if (tied.length !== 1 || tied[0].side === 'auto') continue;
    const node = doc.get(nodeIds.get(n.id)!)!;
    // (its tip where the line meets it, so the line runs into the tail)
    const shape = { ...node.shape!, tail: { side: tied[0].side as 'top' | 'right' | 'bottom' | 'left', at: tied[0].at ?? 0.5 } };
    doc.set({ ...node, shape, vector: shapeVector(shape, node.width, node.height) });
  }
  d.edges.forEach((e, i) => {
    const a = doc.get(nodeIds.get(e.from)!)!;
    const b = doc.get(nodeIds.get(e.to)!)!;
    const [sa, sb] = sides[i];
    const atA = spread.get(`${i}:a`);
    const atB = spread.get(`${i}:b`);
    const base = createNode(doc, 'LINE', null, { x: a.x, y: a.y, width: 1, height: 0 });
    let line: SceneNode = lineFromEnds(base, { x: a.x + a.width / 2, y: a.y + a.height / 2 }, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
    line = {
      ...line,
      name: `${d.nodes.find((n) => n.id === e.from)!.text} → ${d.nodes.find((n) => n.id === e.to)!.text}`,
      strokes: [solid(CONNECTOR_COLOR)],
      strokeWeight: 2,
      strokeDash: e.dashed ? [6, 4] : [],
      arrowStart: e.arrow === 'start' || e.arrow === 'both',
      arrowEnd: e.arrow === 'end' || e.arrow === 'both',
      ...(e.hollow ? { arrowHead: 'hollow' as const } : {}),
      elbow: true,
      ...(lanes.has(i) ? { elbowAt: lanes.get(i) } : {}),
      startBind: { nodeId: a.id, anchor: sa, ...(atA !== undefined ? { at: atA } : {}) },
      endBind: { nodeId: b.id, anchor: sb, ...(atB !== undefined ? { at: atB } : {}) },
      ...(e.label ? { label: textStyle(e.label, TYPE.edge.size, TYPE.edge.weight, { autoResize: 'width' }), labelColor: '#3C4043' } : {}),
    };
    doc.set(line);
    doc.set(settleLine(doc, line));
    edgeIds.push(line.id);
  });
  for (const r of standIns) doc.remove(r.id);
  for (const n of behind) doc.set(n);

  // a run that lies along a frame's side disappears into its dashes: it's moved off, where that
  // hides nothing (the run's neighbours keep their direction, so the route stays square)
  const hugFrames = (only?: Set<string>) => {
    const frames = behind.filter((n) => n.type !== 'TEXT');
    const boxes = [...nodeIds.values()].map((id) => doc.worldBounds(id));
    const NEAR = 12;
    const OFF = 16;
    for (const id of edgeIds) {
      if (only && !only.has(id)) continue;
      const line = doc.get(id)!;
      if (!line.route?.length) continue;
      const m = doc.world(id);
      const pts = linePoints(line).map((p) => apply(m, p));
      let moved = false;
      for (let k = 1; k + 2 < pts.length; k++) {
        const [p, q] = [pts[k], pts[k + 1]];
        const upright = Math.abs(p.x - q.x) < 0.5;
        if (!upright && Math.abs(p.y - q.y) > 0.5) continue;
        const at = upright ? p.x : p.y;
        const [lo, hi] = upright ? [Math.min(p.y, q.y), Math.max(p.y, q.y)] : [Math.min(p.x, q.x), Math.max(p.x, q.x)];
        for (const f of frames) {
          const [fLo, fHi] = upright ? [f.y, f.y + f.height] : [f.x, f.x + f.width];
          if (Math.min(hi, fHi) - Math.max(lo, fLo) < 24) continue;
          const sides = upright ? [f.x, f.x + f.width] : [f.y, f.y + f.height];
          const side = sides.find((v) => Math.abs(at - v) < NEAR);
          if (side === undefined) continue;
          // off the side, on the side the run is already on (outward when on it)
          const out = side === sides[0] ? -1 : 1;
          const dir = Math.abs(at - side) < 0.5 ? out : Math.sign(at - side);
          const alongSide = (v: number) =>
            frames.some((o) => {
              const [oLo, oHi] = upright ? [o.y, o.y + o.height] : [o.x, o.x + o.width];
              const oSides = upright ? [o.x, o.x + o.width] : [o.y, o.y + o.height];
              return Math.min(hi, oHi) - Math.max(lo, oLo) >= 24 && oSides.some((w) => Math.abs(v - w) < NEAR);
            });
          const hits = (v: number) => {
            const run: Rect = upright ? { x: v - 1, y: lo, width: 2, height: hi - lo } : { x: lo, y: v - 1, width: hi - lo, height: 2 };
            return boxes.some((b) => area(run, { x: b.x - 4, y: b.y - 4, width: b.width + 8, height: b.height + 8 }) > 0);
          };
          // (and where there's no room that way, across the side instead)
          const next = [dir, -dir]
            .flatMap((d) => [1, 1.5, 2, 2.5].map((f) => side + d * OFF * f))
            .find((v) => !alongSide(v) && !hits(v));
          if (next === undefined) continue;
          for (const r of [p, q]) {
            if (upright) r.x = next;
            else r.y = next;
          }
          moved = true;
          break;
        }
      }
      // a stretch at an end lies along a frame's side: it can't move off its box, so the bend
      // before it moves past the frame's end instead, and the stretch along the side goes
      for (const [k, j] of [[0, 1], [pts.length - 2, pts.length - 3]]) {
        if (j < 1 || j + 2 > pts.length - 1 || k === j) continue;
        const [p, q] = [pts[k], pts[k + 1]];
        const upright = Math.abs(p.x - q.x) < 0.5;
        if (!upright && Math.abs(p.y - q.y) > 0.5) continue;
        const at = upright ? p.x : p.y;
        const [lo, hi] = upright ? [Math.min(p.y, q.y), Math.max(p.y, q.y)] : [Math.min(p.x, q.x), Math.max(p.x, q.x)];
        const f = frames.find((o) => {
          const [fLo, fHi] = upright ? [o.y, o.y + o.height] : [o.x, o.x + o.width];
          const fs = upright ? [o.x, o.x + o.width] : [o.y, o.y + o.height];
          return Math.min(hi, fHi) - Math.max(lo, fLo) >= 24 && fs.some((v) => Math.abs(at - v) < NEAR);
        });
        if (!f) continue;
        // (where the bend can't go past the frame, the stretch steps off the side and back just
        // short of its box instead)
        const detour = () => {
          const line = k === 0 ? [...pts].reverse() : [...pts];
          const n = line.length;
          const [end, bend, before] = [line[n - 1], line[n - 2], line[n - 3]];
          const along = (w: Point) => (upright ? w.y : w.x);
          const dir = Math.sign(along(end) - along(bend));
          if (Math.abs(along(end) - along(bend)) < 60) return null;
          const fs = upright ? [f.x, f.x + f.width] : [f.y, f.y + f.height];
          const side = fs.reduce((a, b) => (Math.abs(at - a) < Math.abs(at - b) ? a : b));
          const set = (a: number, c: number) => (upright ? { x: c, y: a } : { x: a, y: c });
          for (const off of [side - OFF, side + OFF].sort((a, b) => Math.abs(a - at) - Math.abs(b - at))) {
            const turn = along(end) - dir * 24;
            const trial = [...line.slice(0, n - 2), set(along(bend), off), set(turn, off), set(turn, at), end];
            // (the stretch before still goes the way it went)
            const cross = (w: Point) => (upright ? w.x : w.y);
            const [l0, l1] = [cross(line[n - 2]) - cross(before), off - cross(before)];
            if (Math.sign(l0) !== Math.sign(l1) || Math.abs(l1) < 12) continue;
            const stillHugs = frames.some((o) => {
              const [oLo, oHi] = upright ? [o.y, o.y + o.height] : [o.x, o.x + o.width];
              const os = upright ? [o.x, o.x + o.width] : [o.y, o.y + o.height];
              return Math.min(hi, oHi) - Math.max(lo, oLo) >= 24 && os.some((v) => Math.abs(off - v) < NEAR);
            });
            if (stillHugs) continue;
            const ends = [line[0], end];
            const others = boxes.filter((o) => !ends.some((w) => w.x >= o.x - 1 && w.x <= o.x + o.width + 1 && w.y >= o.y - 1 && w.y <= o.y + o.height + 1));
            if (others.some((o) => crossings(trial.slice(n - 3), { x: o.x - 2, y: o.y - 2, width: o.width + 4, height: o.height + 4 }))) continue;
            return k === 0 ? trial.reverse() : trial;
          }
          return null;
        };
        const stepOff = () => {
          const t = detour();
          if (!t) return;
          pts.splice(0, pts.length, ...t);
          moved = true;
        };
        // the end at the box, and the bend: the bend goes to the frame's end on the box's side of it
        const [end, bend] = k === 0 ? [pts[0], pts[1]] : [pts[pts.length - 1], pts[pts.length - 2]];
        const [fLo, fHi] = upright ? [f.y, f.y + f.height] : [f.x, f.x + f.width];
        const [e, b] = upright ? [end.y, bend.y] : [end.x, bend.x];
        const v = e > b ? fHi + OFF : fLo - OFF;
        if ((v - b) * (e - v) <= 0) {
          stepOff();
          continue;
        }
        const [r0, r1] = [pts[j], pts[j + 1]];
        const run: Rect = upright
          ? { x: Math.min(r0.x, r1.x), y: v - 1, width: Math.abs(r0.x - r1.x), height: 2 }
          : { x: v - 1, y: Math.min(r0.y, r1.y), width: 2, height: Math.abs(r0.y - r1.y) };
        if (boxes.some((o) => area(run, { x: o.x - 4, y: o.y - 4, width: o.width + 8, height: o.height + 8 }) > 0)) {
          stepOff();
          continue;
        }
        const trial = pts.map((w) => ({ ...w }));
        for (const r of [trial[j], trial[j + 1]]) {
          if (upright) r.y = v;
          else r.x = v;
        }
        // (the stretches either side of the bend stretch to meet it: they mustn't cut a box)
        const ends = [pts[0], pts[pts.length - 1]];
        const others = boxes.filter((o) => !ends.some((w) => w.x >= o.x - 1 && w.x <= o.x + o.width + 1 && w.y >= o.y - 1 && w.y <= o.y + o.height + 1));
        if (others.some((o) => crossings(trial.slice(Math.max(0, j - 1), j + 3), { x: o.x + 1, y: o.y + 1, width: o.width - 2, height: o.height - 2 }))) {
          stepOff();
          continue;
        }
        // (nor may the stretch past the bend come to lie along a side it was clear of)
        const hugs = (w: Point[], i: number) => {
          const [a, c] = [w[i], w[i + 1]];
          if (!a || !c) return false;
          const up = Math.abs(a.x - c.x) < 0.5;
          const at = up ? a.x : a.y;
          const [lo, hi] = up ? [Math.min(a.y, c.y), Math.max(a.y, c.y)] : [Math.min(a.x, c.x), Math.max(a.x, c.x)];
          return frames.some((o) => {
            const [oLo, oHi] = up ? [o.y, o.y + o.height] : [o.x, o.x + o.width];
            const os = up ? [o.x, o.x + o.width] : [o.y, o.y + o.height];
            return Math.min(hi, oHi) - Math.max(lo, oLo) >= 24 && os.some((v) => Math.abs(at - v) < NEAR);
          });
        };
        const past = k === 0 ? j + 1 : j - 1;
        if (hugs(trial, past) && !hugs(pts, past)) {
          stepOff();
          continue;
        }
        pts.splice(0, pts.length, ...trial);
        moved = true;
      }
      if (moved) {
        const inv = invert(m);
        doc.set({ ...line, route: pts.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
      }
    }
  };
  // a loop goes round the outside: its run along the flow is taken out past every box (and
  // group frame) beside it, so it doesn't thread between them
  const loopsOutside = (only?: Set<string>) => {
    const frames = behind.filter((n) => n.type !== 'TEXT');
    const frameRects: Rect[] = frames.map((f) => ({ x: f.x, y: f.y, width: f.width, height: f.height }));
    const boxes = [...[...nodeIds.values()].map((id) => doc.worldBounds(id)), ...frameRects];
    const pathOf = (i: number) => linePoints(doc.get(edgeIds[i])!).map((p) => apply(doc.world(edgeIds[i]), p));
    // (loops nearest the boxes go first, so where two go out to one line the outer stays outside)
    const outward = (i: number) => {
      const pts = pathOf(i);
      const sa = sides[i][0];
      const sign = sa === 'bottom' || sa === 'right' ? 1 : -1;
      const run = pts.slice(1, -1).find((p, j) => (across ? Math.abs(p.y - pts[j + 2].y) < 0.5 : Math.abs(p.x - pts[j + 2].x) < 0.5));
      return run ? sign * (across ? run.y : run.x) : 0;
    };
    const isLoop = (i: number) => {
      const e = d.edges[i];
      return sides[i][0] === sides[i][1] && (back.has(i) || layer.get(e.from)! > layer.get(e.to)!) && (!only || only.has(edgeIds[i]));
    };
    const order = d.edges.map((_, i) => i).sort((a, b) => outward(a) - outward(b));
    const done = new Set<number>();
    order.forEach((i) => {
      const e = d.edges[i];
      if (!isLoop(i)) return;
      done.add(i);
      const sa = sides[i][0];
      const id = edgeIds[i];
      const line = doc.get(id)!;
      const m = doc.world(id);
      const pts = linePoints(line).map((p) => apply(m, p));
      // the run along the flow (across the page when going down, the other way going right)
      const alongX = across; // going right, the flow is along x: the outer run is horizontal
      const sign = sa === 'bottom' || sa === 'right' ? 1 : -1;
      // every run along the flow (a loop can jog from one to another) goes out to one line,
      // past the boxes any of them is level with
      const runs: number[] = [];
      for (let j = 1; j + 2 < pts.length; j++) {
        const [p, q] = [pts[j], pts[j + 1]];
        if (alongX ? Math.abs(p.y - q.y) < 0.5 : Math.abs(p.x - q.x) < 0.5) runs.push(j);
      }
      if (!runs.length) return;
      const edge = (b: Rect) => (alongX ? (sign > 0 ? b.y + b.height : b.y) : sign > 0 ? b.x + b.width : b.x);
      let target = -Infinity * sign;
      let blocked = false;
      for (const j of runs) {
        const [p, q] = [pts[j], pts[j + 1]];
        const [lo, hi] = alongX ? [Math.min(p.x, q.x), Math.max(p.x, q.x)] : [Math.min(p.y, q.y), Math.max(p.y, q.y)];
        const at = alongX ? p.y : p.x;
        target = sign > 0 ? Math.max(target, at) : Math.min(target, at);
        for (const b of boxes) {
          const level = (alongX ? Math.min(hi, b.x + b.width) - Math.max(lo, b.x) : Math.min(hi, b.y + b.height) - Math.max(lo, b.y)) > 0;
          // (boxes it's already past don't count, nor ones level with either end: the way out
          // to the run crosses their row, and they'd have it cut through them)
          if (!level || sign * (edge(b) - at) <= 1 - ELBOW_LANE) continue;
          // (a frame can be crossed on the way: it's a box that mustn't be)
          const atEnd = [pts[0], pts[pts.length - 1]].some((w) => (alongX ? w.x >= b.x && w.x <= b.x + b.width : w.y >= b.y && w.y <= b.y + b.height));
          if (atEnd && !frameRects.includes(b)) continue;
          blocked = true;
          const out = edge(b) + sign * ELBOW_LANE;
          target = sign > 0 ? Math.max(target, out) : Math.min(target, out);
        }
      }
      if (!blocked) return;
      // (nor onto another edge's run along the flow: it goes on out, a lane further)
      const [spanLo, spanHi] = runs.reduce(
        ([lo, hi], j) => {
          const [p, q] = [pts[j], pts[j + 1]];
          return alongX ? [Math.min(lo, p.x, q.x), Math.max(hi, p.x, q.x)] : [Math.min(lo, p.y, q.y), Math.max(hi, p.y, q.y)];
        },
        [Infinity, -Infinity],
      );
      const taken = (t: number) =>
        d.edges.some((_, o) => {
          // (a loop still to go out moves round this one when its turn comes)
          if (o === i || (isLoop(o) && !done.has(o))) return false;
          const op = pathOf(o);
          return op.slice(1).some((b, k) => {
            const a = op[k];
            const along = alongX ? Math.abs(a.y - b.y) < 0.5 : Math.abs(a.x - b.x) < 0.5;
            if (!along || Math.abs((alongX ? a.y : a.x) - t) >= 8) return false;
            const [lo, hi] = alongX ? [Math.min(a.x, b.x), Math.max(a.x, b.x)] : [Math.min(a.y, b.y), Math.max(a.y, b.y)];
            return Math.min(hi, spanHi) - Math.max(lo, spanLo) > 0;
          });
        });
      for (let tries = 0; tries < 4 && taken(target); tries++) target += sign * 16;
      const before = pts.map((w) => ({ ...w }));
      for (const j of runs) {
        for (const w of [pts[j], pts[j + 1]]) {
          if (alongX) w.y = target;
          else w.x = target;
        }
      }
      // and only if the new way round cuts through nothing
      const ownEnds = [nodeIds.get(e.from)!, nodeIds.get(e.to)!].map((id) => doc.worldBounds(id));
      const through = pts.slice(1).some((q, j) => {
        const p = pts[j];
        const seg = { x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1, width: Math.abs(p.x - q.x) + 2, height: Math.abs(p.y - q.y) + 2 };
        return boxes.some((b) => !ownEnds.some((o) => o.x === b.x && o.y === b.y && o.width === b.width) && b.width < 2000 && area(seg, { x: b.x + 3, y: b.y + 3, width: b.width - 6, height: b.height - 6 }) > 0 && !frames.some((f) => f.x === b.x && f.y === b.y));
      });
      if (through) {
        pts.splice(0, pts.length, ...before);
        return;
      }
      const inv = invert(m);
      doc.set({ ...line, route: pts.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
    });
  };
  hugFrames();
  loopsOutside();
  // two edges that land on one side of a box and cross on the way swap places there, where that
  // leaves fewer crossings (which comes first along a side can't always be told before routing)
  const swappedIds = new Set<string>();
  {
    const path = (id: string) => {
      const m = doc.world(id);
      return linePoints(doc.get(id)!).map((p) => apply(m, p));
    };
    const total = (ids: string[]) => ids.reduce((sum, id) => sum + edgeIds.filter((o) => o !== id).reduce((t, o) => t + crossCount(path(id), path(o)), 0), 0);
    for (let i = 0; i < edgeIds.length; i++) {
      for (let j = i + 1; j < edgeIds.length; j++) {
        const [a, b] = [doc.get(edgeIds[i])!, doc.get(edgeIds[j])!];
        for (const [ka, kb] of [['endBind', 'endBind'], ['startBind', 'startBind'], ['startBind', 'endBind'], ['endBind', 'startBind']] as const) {
          const [ba, bb] = [a[ka], b[kb]];
          if (!ba || !bb || ba.nodeId !== bb.nodeId || ba.anchor !== bb.anchor || ba.at === undefined || bb.at === undefined) continue;
          if (crossCount(path(a.id), path(b.id)) === 0) continue;
          const before = total([a.id, b.id]);
          const swapped = [
            settleLine(doc, { ...a, [ka]: { ...ba, at: bb.at } }),
            settleLine(doc, { ...b, [kb]: { ...bb, at: ba.at } }),
          ];
          for (const n of swapped) doc.set(n);
          if (total([a.id, b.id]) < before) {
            swappedIds.add(a.id).add(b.id);
            break;
          }
          doc.set(a);
          doc.set(b);
        }
      }
    }
  }
  // (a swap routes the two afresh: they're taken off frames and round the outside again)
  if (swappedIds.size) {
    hugFrames(swappedIds);
    loopsOutside(swappedIds);
  }
  // two edges whose runs lie on one line (or a few pixels apart) read as one: the longer run moves
  // off, away from the other, to the first spot clear of boxes, frame sides and other runs
  // (edges leaving one box may share a trunk on purpose, so those are left alone)
  {
    const frames = behind.filter((n) => n.type !== 'TEXT');
    const boxes = [...nodeIds.values()].map((id) => doc.worldBounds(id));
    type Run = { edge: number; k: number; upright: boolean; at: number; lo: number; hi: number; inner: boolean };
    const pointsOf = (i: number) => {
      const id = edgeIds[i];
      const m = doc.world(id);
      return linePoints(doc.get(id)!).map((p) => apply(m, p));
    };
    const runsOf = (i: number): Run[] => {
      const pts = pointsOf(i);
      const out: Run[] = [];
      // (the first and last, at the boxes, stay put, but others are kept off them too)
      for (let k = 0; k + 1 < pts.length; k++) {
        const [p, q] = [pts[k], pts[k + 1]];
        const upright = Math.abs(p.x - q.x) < 0.5;
        if (!upright && Math.abs(p.y - q.y) > 0.5) continue;
        const [lo, hi] = upright ? [Math.min(p.y, q.y), Math.max(p.y, q.y)] : [Math.min(p.x, q.x), Math.max(p.x, q.x)];
        out.push({ edge: i, k, upright, at: upright ? p.x : p.y, lo, hi, inner: k > 0 && k + 2 < pts.length });
      }
      return out;
    };
    const CLOSE = 8;
    const GAP = 16;
    // (a little under what the lint calls one line, so a run it would call one is set apart)
    const near = (r: Run, o: Run) => r.upright === o.upright && Math.abs(r.at - o.at) < CLOSE && Math.min(r.hi, o.hi) - Math.max(r.lo, o.lo) >= 12;
    // (one pair a pass, as many passes as there are edges: a crowded diagram has many. A run
    // moves twice at most, so two can't push each other back and forth)
    const moves = new Map<number, number>();
    for (let pass = 0; pass < d.edges.length; pass++) {
      const all = d.edges.flatMap((_, i) => runsOf(i));
      let changed = false;
      for (const r of all) {
        if (!r.inner || (moves.get(r.edge) ?? 0) >= 2) continue;
        // (a trunk is shared only by edges drawn alike: a dashed one on a solid one disappears)
        const trunk = (x: Run) =>
          (d.edges[x.edge].from === d.edges[r.edge].from || (d.edges[x.edge].to === d.edges[r.edge].to && toPoint.has(d.edges[r.edge].to))) &&
          d.edges[x.edge].dashed === d.edges[r.edge].dashed;
        const o = all.find((x) => x.edge !== r.edge && !trunk(x) && near(r, x));
        // the longer of the two moves (or the only one that can)
        if (!o || (o.inner && (r.hi - r.lo < o.hi - o.lo || (r.hi - r.lo === o.hi - o.lo && r.edge < o.edge)))) continue;
        const e = d.edges[r.edge];
        const mid = (middle(e.from) + middle(e.to)) / 2;
        const dir = Math.abs(r.at - o.at) > 0.5 ? Math.sign(r.at - o.at) : Math.sign(r.at - mid) || 1;
        const clear = (v: number) => {
          const run: Rect = r.upright ? { x: v - 1, y: r.lo, width: 2, height: r.hi - r.lo } : { x: r.lo, y: v - 1, width: r.hi - r.lo, height: 2 };
          if (boxes.some((b) => area(run, { x: b.x - 4, y: b.y - 4, width: b.width + 8, height: b.height + 8 }) > 0)) return false;
          if (all.some((x) => x.edge !== r.edge && near({ ...r, at: v }, x))) return false;
          return !frames.some((f) => {
            const [fLo, fHi] = r.upright ? [f.y, f.y + f.height] : [f.x, f.x + f.width];
            const fs = r.upright ? [f.x, f.x + f.width] : [f.y, f.y + f.height];
            return Math.min(r.hi, fHi) - Math.max(r.lo, fLo) >= 24 && fs.some((w) => Math.abs(v - w) < 12);
          });
        };
        // (where there's no room that way, past the other run's far side)
        // (and, in a tight gap between two rows, half the distance at least sets them apart)
        const next = [...[dir, -dir].flatMap((d) => [1, 1.5, 2, 2.5, 3].map((f) => o.at + d * GAP * f)), o.at + dir * GAP * 0.5, o.at - dir * GAP * 0.5].find(clear);
        if (next === undefined) continue;
        const id = edgeIds[r.edge];
        const line = doc.get(id)!;
        const m = doc.world(id);
        const pts = pointsOf(r.edge);
        for (const w of [pts[r.k], pts[r.k + 1]]) {
          if (r.upright) w.x = next;
          else w.y = next;
        }
        const inv = invert(m);
        doc.set({ ...line, route: pts.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
        moves.set(r.edge, (moves.get(r.edge) ?? 0) + 1);
        changed = true;
        break;
      }
      if (!changed) break;
    }
  }
  // two edges whose stubs lie on one line, out of boxes facing each other across a narrow gap and
  // each turning where the other runs, read as one: they swap where they turn, and cross once
  {
    const boxes = [...nodeIds.values()].map((id) => doc.worldBounds(id));
    const pointsOf = (i: number) => linePoints(doc.get(edgeIds[i])!).map((p) => apply(doc.world(edgeIds[i]), p));
    const put = (i: number, pts: Point[]) => {
      const line = doc.get(edgeIds[i])!;
      const inv = invert(doc.world(edgeIds[i]));
      doc.set({ ...line, route: pts.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
    };
    // (an edge's stub at one end: the end, the turn, the point after it; and which way it runs.
    // That point moves with the turn, so it mustn't be the other end)
    const stub = (pts: Point[], last: boolean) => {
      if (pts.length < 4) return null;
      const [k0, k1, k2] = last ? [pts.length - 1, pts.length - 2, pts.length - 3] : [0, 1, 2];
      const upright = Math.abs(pts[k0].x - pts[k1].x) < 0.5;
      if (!upright && Math.abs(pts[k0].y - pts[k1].y) > 0.5) return null;
      return { k1, k2, upright, at: upright ? pts[k0].x : pts[k0].y, from: upright ? pts[k0].y : pts[k0].x, turn: upright ? pts[k1].y : pts[k1].x };
    };
    for (let i = 0; i < d.edges.length; i++)
      for (let j = i + 1; j < d.edges.length; j++) {
        const [e, f] = [d.edges[i], d.edges[j]];
        if ([e.from, e.to].some((x) => x === f.from || x === f.to)) continue;
        const [p, q] = [pointsOf(i), pointsOf(j)];
        if (sharedRun(p, q) < 16) continue;
        for (const [la, lb] of [[false, false], [false, true], [true, false], [true, true]] as const) {
          const [a, b] = [stub(p, la), stub(q, lb)];
          if (!a || !b || a.upright !== b.upright || Math.abs(a.at - b.at) > 0.5) continue;
          // (they run opposite ways, each past where the other turns)
          if (Math.sign(a.turn - a.from) === Math.sign(b.turn - b.from)) continue;
          const [np, nq] = [p.map((w) => ({ ...w })), q.map((w) => ({ ...w }))];
          const Y = a.upright ? 'y' : 'x';
          for (const k of [a.k1, a.k2]) np[k][Y] = b.turn;
          for (const k of [b.k1, b.k2]) nq[k][Y] = a.turn;
          // (each still leaves its box the way it did, a stub long enough to see)
          if (Math.sign(b.turn - a.from) !== Math.sign(a.turn - a.from) || Math.abs(b.turn - a.from) < 8) continue;
          if (Math.sign(a.turn - b.from) !== Math.sign(b.turn - b.from) || Math.abs(a.turn - b.from) < 8) continue;
          const cuts = (path: Point[], own: string[]) =>
            path.slice(1).some((w, k) => {
              const v = path[k];
              const seg = { x: Math.min(v.x, w.x) - 1, y: Math.min(v.y, w.y) - 1, width: Math.abs(v.x - w.x) + 2, height: Math.abs(v.y - w.y) + 2 };
              const mine = own.map((id) => doc.worldBounds(nodeIds.get(id)!));
              return boxes.some((o) => !mine.some((m) => m.x === o.x && m.y === o.y) && area(seg, { x: o.x + 3, y: o.y + 3, width: o.width - 6, height: o.height - 6 }) > 0);
            });
          if (sharedRun(np, nq) >= 16 || cuts(np, [e.from, e.to]) || cuts(nq, [f.from, f.to])) continue;
          // (nor onto a third edge's line)
          const meets = (path: Point[], at: number) =>
            d.edges.some((g, o) => o !== i && o !== j && ![g.from, g.to].some((x) => x === d.edges[at].from || x === d.edges[at].to) && sharedRun(path, pointsOf(o)) >= 16);
          if (meets(np, i) || meets(nq, j)) continue;
          put(i, np);
          put(j, nq);
          break;
        }
      }
  }
  // two edges that cross between two columns, each leaving one and reaching the other, overlap in
  // one column whichever turns first: there, the end that arrives moves along its box's side,
  // toward where it comes from, so the two stretches lie side by side
  {
    const GAP = 16;
    const boxes = [...nodeIds.values()].map((id) => doc.worldBounds(id));
    const pointsOf = (i: number) => linePoints(doc.get(edgeIds[i])!).map((p) => apply(doc.world(edgeIds[i]), p));
    const endRun = (i: number, last: boolean) => {
      const pts = pointsOf(i);
      if (pts.length < 3) return null;
      const [p, q] = last ? [pts[pts.length - 1], pts[pts.length - 2]] : [pts[0], pts[1]];
      const upright = Math.abs(p.x - q.x) < 0.5;
      if (!upright && Math.abs(p.y - q.y) > 0.5) return null;
      return { pts, upright, at: upright ? p.x : p.y, lo: upright ? Math.min(p.y, q.y) : Math.min(p.x, q.x), hi: upright ? Math.max(p.y, q.y) : Math.max(p.x, q.x) };
    };
    d.edges.forEach((e, i) => {
      const r = endRun(i, true);
      if (!r) return;
      const o = d.edges.map((_, j) => j).find((j) => {
        if (j === i || d.edges[j].from === e.from || d.edges[j].to === e.to) return false;
        const x = endRun(j, false);
        return !!x && x.upright === r.upright && Math.abs(x.at - r.at) < 8 && Math.min(r.hi, x.hi) - Math.max(r.lo, x.lo) >= 12;
      });
      if (o === undefined) return;
      const id = edgeIds[i];
      const line = doc.get(id)!;
      const box = doc.worldBounds(nodeIds.get(e.to)!);
      const pts = r.pts;
      const n = pts.length;
      const X = r.upright ? 'x' : 'y';
      const dir = Math.sign(pts[n - 3][X] - pts[n - 2][X]) || 1;
      const to = r.at + dir * GAP;
      const [sLo, sHi] = r.upright ? [box.x, box.x + box.width] : [box.y, box.y + box.height];
      const at = (to - sLo) / (sHi - sLo);
      if (at < 0.15 || at > 0.85 || !line.endBind) return;
      const moved = pts.map((w) => ({ ...w }));
      moved[n - 1][X] = to;
      moved[n - 2][X] = to;
      // (nothing cut on the way, and the stretch before it still runs the same way)
      const cut = moved.slice(1).some((q, k) => {
        const p = moved[k];
        const seg = { x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1, width: Math.abs(p.x - q.x) + 2, height: Math.abs(p.y - q.y) + 2 };
        return boxes.some((b) => b !== box && area(seg, { x: b.x + 3, y: b.y + 3, width: b.width - 6, height: b.height - 6 }) > 0);
      });
      if (cut || Math.sign(moved[n - 2][X] - moved[n - 3][X]) !== Math.sign(pts[n - 2][X] - pts[n - 3][X])) return;
      const pw = doc.parentWorld(line);
      const toParent = invert(pw);
      const next = lineFromEnds({ ...line, endBind: { ...line.endBind, at: Math.round(at * 1000) / 1000 } }, apply(toParent, moved[0]), apply(toParent, moved[n - 1]));
      doc.set({ ...next, route: [] });
      const inv = invert(doc.world(id));
      doc.set({ ...next, route: moved.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
    });
  }
  // a run along the flow that still cuts through a box (an edge passing a step it skips, where the
  // router found no way past) steps aside of it: the run moves beside the box, or, at an end, a
  // short jog takes it there and back. Only where the new way cuts through no box at all.
  {
    const SIDE = 20;
    const STUB = 24;
    const rects = new Map([...nodeIds].map(([k, id]) => [k, doc.worldBounds(id)]));
    const titles = behind.filter((n) => n.type === 'TEXT').map((t) => ({ x: t.x - 4, y: t.y - 4, width: t.width + 8, height: t.height + 8 }));
    const frameSides = behind.filter((n) => n.type !== 'TEXT').flatMap((f) => (across ? [f.y, f.y + f.height] : [f.x, f.x + f.width]));
    const cuts = (pts: Point[], skip: Rect[], words = false) =>
      pts.slice(1).some((q, j) => {
        const p = pts[j];
        const seg = { x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1, width: Math.abs(p.x - q.x) + 2, height: Math.abs(p.y - q.y) + 2 };
        return [...rects.values()].some((b) => !skip.includes(b) && area(seg, { x: b.x + 3, y: b.y + 3, width: b.width - 6, height: b.height - 6 }) > 0) || (words && titles.some((t) => area(seg, t) > 0));
      });
    d.edges.forEach((e, i) => {
      const id = edgeIds[i];
      const ends = [rects.get(e.from)!, rects.get(e.to)!];
      let pts = linePoints(doc.get(id)!).map((p) => apply(doc.world(id), p));
      // (each stretch that cuts through is tried, both ways round, till one leaves nothing cut)
      const tries = (j: number): Point[][] => {
        const [p, q] = [pts[j], pts[j + 1]];
        // (X: the coordinate the stretch keeps, and moves by; Y: the one it runs along)
        const X = Math.abs(p.x - q.x) < 0.5 ? 'x' : Math.abs(p.y - q.y) < 0.5 ? 'y' : null;
        if (!X) return [];
        const Y = X === 'x' ? 'y' : 'x';
        const s = Math.sign(q[Y] - p[Y]) || 1;
        const lo = Math.min(p[Y], q[Y]);
        const hi = Math.max(p[Y], q[Y]);
        const seg = { x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1, width: Math.abs(p.x - q.x) + 2, height: Math.abs(p.y - q.y) + 2 };
        const hit = [...rects.values()].find((b) => !ends.includes(b) && area(seg, { x: b.x + 3, y: b.y + 3, width: b.width - 6, height: b.height - 6 }) > 0)!;
        const bLo = hit[X];
        const bHi = hit[X] + (X === 'x' ? hit.width : hit.height);
        // (clear of a frame's side too, or the run reads as part of it: past it, outside)
        const sides = X === (across ? 'y' : 'x') ? frameSides : [];
        const clear = (x: number, out: number) => {
          for (let k = 0; k < 4; k++) {
            const side = sides.find((f) => Math.abs(f - x) < 12);
            if (side === undefined) break;
            x = side + out * 16;
          }
          return x;
        };
        const options = [clear(bLo - SIDE, -1), clear(bHi + SIDE, 1)].sort((a, b) => Math.abs(a - p[X]) - Math.abs(b - p[X]));
        const pt = (x: number, y: number) => (X === 'x' ? { x, y } : { x: y, y: x });
        // (the stubs stay short of the run's own length)
        if ((j === 0 || j + 2 === pts.length) && hi - lo < STUB * 2 + 8) return [];
        return options.map((x) => {
          const head = j === 0 ? [p, pt(p[X], p[Y] + s * STUB), pt(x, p[Y] + s * STUB)] : [...pts.slice(0, j), pt(x, p[Y])];
          const tail = j + 2 === pts.length ? [pt(x, q[Y] - s * STUB), pt(q[X], q[Y] - s * STUB), q] : [pt(x, q[Y]), ...pts.slice(j + 2)];
          return [...head, ...tail];
        });
      };
      for (let guard = 0; guard < 4 && cuts(pts, ends); guard++) {
        const cutting = pts.slice(1).flatMap((q, k) => (cuts([pts[k], q], ends) ? [k] : []));
        // (and no group title it didn't already cross)
        const overTitles = (path: Point[]) => titles.filter((t) => path.slice(1).some((q, k) => area({ x: Math.min(path[k].x, q.x) - 1, y: Math.min(path[k].y, q.y) - 1, width: Math.abs(path[k].x - q.x) + 2, height: Math.abs(path[k].y - q.y) + 2 }, t) > 0)).length;
        const next = cutting.flatMap(tries).find((trial) => !cuts(trial, ends) && overTitles(trial) <= overTitles(pts));
        if (!next) return;
        pts = next;
      }
      // (written back for every edge: a point on a straight line goes, and so does one where the
      // edge doubles back on itself a little, drawing a stretch twice; one where it doubles back past
      // where that stretch began stays, as it shows which side the edge leaves by)
      if (!cuts(pts, ends)) {
        const line = doc.get(id)!;
        const inv = invert(doc.world(id));
        // (each point against the last one kept, so two points nearly on top of each other don't
        // both go and take the corner with them)
        const kept: Point[] = [pts[0]];
        pts.slice(1, -1).forEach((w, k) => {
          const [a, b] = [kept[kept.length - 1], pts[k + 2]];
          if (Math.hypot(w.x - a.x, w.y - a.y) < 0.5) return;
          const axis = Math.abs(a.x - w.x) < 0.5 && Math.abs(b.x - w.x) < 0.5 ? 'y' : Math.abs(a.y - w.y) < 0.5 && Math.abs(b.y - w.y) < 0.5 ? 'x' : null;
          if (!axis || Math.sign(w[axis] - a[axis]) !== Math.sign(b[axis] - a[axis])) kept.push(w);
        });
        const inner = kept.slice(1);
        doc.set({ ...line, route: inner.map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
      }
    });
  }

  // a run that stops just short of a box not its own, heading at it, reads as going there: the
  // turn after it comes back along the run, to the first place clear of boxes and other runs
  {
    const boxes = [...nodeIds].map(([k, id]) => ({ k, r: doc.worldBounds(id) }));
    const pointsOf = (i: number) => linePoints(doc.get(edgeIds[i])!).map((p) => apply(doc.world(edgeIds[i]), p));
    const segRect = (p: Point, q: Point) => ({ x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1, width: Math.abs(p.x - q.x) + 2, height: Math.abs(p.y - q.y) + 2 });
    const heads = (p: Point, q: Point, r: Rect) => {
      const [dx, dy] = [q.x - p.x, q.y - p.y];
      if (Math.hypot(dx, dy) < 40) return false;
      if (Math.abs(dy) < 0.5 && q.y > r.y && q.y < r.y + r.height) {
        const gap = dx > 0 ? r.x - q.x : q.x - (r.x + r.width);
        return gap >= 0 && gap < 16;
      }
      if (Math.abs(dx) < 0.5 && q.x > r.x && q.x < r.x + r.width) {
        const gap = dy > 0 ? r.y - q.y : q.y - (r.y + r.height);
        return gap >= 0 && gap < 16;
      }
      return false;
    };
    d.edges.forEach((e, i) => {
      const own = [e.from, e.to];
      const others = boxes.filter((b) => !own.includes(b.k));
      const pts = pointsOf(i);
      for (let k = 1; k + 2 < pts.length; k++) {
        const [p, q] = [pts[k - 1], pts[k]];
        const box = others.find((b) => heads(p, q, b.r));
        // (a trunk shared with an edge to that box, from the same box, does go there)
        if (!box || d.edges.some((o) => o.from === e.from && o.to === box.k)) continue;
        const X = Math.abs(p.y - q.y) < 0.5 ? 'x' : 'y';
        const dir = Math.sign(q[X] - p[X]);
        const runs = d.edges.flatMap((_, j) => {
          if (j === i) return [];
          const o = pointsOf(j);
          return o.slice(1).map((b, m) => [o[m], b] as const);
        });
        // (of the clear places, the one crossing the fewest other edges, then the nearest)
        const crossing = (path: Point[]) =>
          path.slice(1).reduce((t, b, m) => {
            const a = path[m];
            return t + runs.filter(([c, f]) => {
              const v1 = Math.abs(a.x - b.x) < 0.5, v2 = Math.abs(c.x - f.x) < 0.5;
              if (v1 === v2) return false;
              const [vp, vq, hp, hq] = v1 ? [a, b, c, f] : [c, f, a, b];
              return vp.x > Math.min(hp.x, hq.x) + 0.5 && vp.x < Math.max(hp.x, hq.x) - 0.5 && hp.y > Math.min(vp.y, vq.y) + 0.5 && hp.y < Math.max(vp.y, vq.y) - 0.5;
            }).length;
          }, 0);
        let best: { trial: Point[]; n: number } | null = null;
        for (let back = 24; back < Math.abs(q[X] - p[X]) - 8; back += 16) {
          const v = q[X] - dir * back;
          const trial = pts.map((w) => ({ ...w }));
          trial[k][X] = v;
          trial[k + 1][X] = v;
          const segs = [trial[k - 1], trial[k], trial[k + 1], trial[k + 2]];
          const cut = segs.slice(1).some((b, m) => others.some((o) => area(segRect(segs[m], b), { x: o.r.x + 3, y: o.r.y + 3, width: o.r.width - 6, height: o.r.height - 6 }) > 0));
          const stillHeads = segs.slice(1).some((b, m) => others.some((o) => heads(segs[m], b, o.r)));
          // (the moved turn mustn't lie on another edge's run)
          const [a, b] = [trial[k], trial[k + 1]];
          const onRun = runs.some(([c, f]) => {
            const same = X === 'x' ? Math.abs(c.x - f.x) < 0.5 && Math.abs(c.x - v) < 8 : Math.abs(c.y - f.y) < 0.5 && Math.abs(c.y - v) < 8;
            if (!same) return false;
            const Y = X === 'x' ? 'y' : 'x';
            return Math.min(Math.max(a[Y], b[Y]), Math.max(c[Y], f[Y])) - Math.max(Math.min(a[Y], b[Y]), Math.min(c[Y], f[Y])) > 4;
          });
          // (nor along a group's frame, where it reads as part of it)
          const Y = X === 'x' ? 'y' : 'x';
          const [lo, hi] = [Math.min(a[Y], b[Y]), Math.max(a[Y], b[Y])];
          const onFrame = behind.some((f) => {
            if (f.type === 'TEXT') return false;
            const [fLo, fHi] = X === 'x' ? [f.y, f.y + f.height] : [f.x, f.x + f.width];
            const fs = X === 'x' ? [f.x, f.x + f.width] : [f.y, f.y + f.height];
            return Math.min(hi, fHi) - Math.max(lo, fLo) >= 24 && fs.some((w) => Math.abs(v - w) < 12);
          });
          if (cut || stillHeads || onRun || onFrame) continue;
          const n = crossing(trial);
          if (!best || n < best.n) best = { trial, n };
        }
        if (best) {
          const line = doc.get(edgeIds[i])!;
          const inv = invert(doc.world(edgeIds[i]));
          doc.set({ ...line, route: best.trial.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
        }
        break;
      }
    });
  }

  // a run along a box's side, a few pixels off it, reads as hugging it (or going in): it moves
  // out to a clear distance, where that's clear of boxes, frame sides and other edges' runs
  {
    const CLOSE_TO_BOX = 20;
    const AWAY = 28;
    const frames = behind.filter((n) => n.type !== 'TEXT');
    const boxes = [...nodeIds.values()].map((id) => doc.worldBounds(id));
    const pointsOf = (id: string) => linePoints(doc.get(id)!).map((p) => apply(doc.world(id), p));
    for (const [i, id] of edgeIds.entries()) {
      const pts = pointsOf(id);
      let moved = false;
      for (let k = 1; k + 2 < pts.length; k++) {
        const [p, q] = [pts[k], pts[k + 1]];
        const upright = Math.abs(p.x - q.x) < 0.5;
        if (!upright && Math.abs(p.y - q.y) > 0.5) continue;
        const at = upright ? p.x : p.y;
        const [lo, hi] = upright ? [Math.min(p.y, q.y), Math.max(p.y, q.y)] : [Math.min(p.x, q.x), Math.max(p.x, q.x)];
        const box = boxes.find((b) => {
          const [bLo, bHi] = upright ? [b.y, b.y + b.height] : [b.x, b.x + b.width];
          const sides = upright ? [b.x, b.x + b.width] : [b.y, b.y + b.height];
          return Math.min(hi, bHi) - Math.max(lo, bLo) >= 24 && sides.some((v) => Math.abs(at - v) < CLOSE_TO_BOX && Math.abs(at - v) > 0.5);
        });
        if (!box) continue;
        const sides = upright ? [box.x, box.x + box.width] : [box.y, box.y + box.height];
        const side = sides.reduce((a, b) => (Math.abs(at - a) < Math.abs(at - b) ? a : b));
        const to = side + Math.sign(at - side) * AWAY;
        const trial = pts.map((w) => ({ ...w }));
        for (const w of [trial[k], trial[k + 1]]) (upright ? (w.x = to) : (w.y = to));
        // (the stretches either side still go the way they went, and nothing new is cut or hugged)
        const keeps = [k - 1, k + 1].every((j) => {
          const [a, b, a0, b0] = [trial[j], trial[j + 1], pts[j], pts[j + 1]];
          const [len, len0] = upright ? [b.x - a.x, b0.x - a0.x] : [b.y - a.y, b0.y - a0.y];
          return Math.sign(len) === Math.sign(len0) && Math.abs(len) >= 12;
        });
        if (!keeps) continue;
        const ends = [pts[0], pts[pts.length - 1]];
        const others = boxes.filter((o) => !ends.some((w) => w.x >= o.x - 1 && w.x <= o.x + o.width + 1 && w.y >= o.y - 1 && w.y <= o.y + o.height + 1));
        const seg = trial.slice(k - 1, k + 3);
        if (others.some((o) => crossings(seg, { x: o.x - 8, y: o.y - 8, width: o.width + 16, height: o.height + 16 }))) continue;
        const onFrame = frames.some((f) => {
          const fs = upright ? [f.x, f.x + f.width] : [f.y, f.y + f.height];
          const [fLo, fHi] = upright ? [f.y, f.y + f.height] : [f.x, f.x + f.width];
          return Math.min(hi, fHi) - Math.max(lo, fLo) >= 24 && fs.some((v) => Math.abs(to - v) < 12);
        });
        if (onFrame) continue;
        const onRun = edgeIds.some((o, j) => {
          if (j === i) return false;
          const op = pointsOf(o);
          return op.slice(1).some((b, m) => {
            const a = op[m];
            const up = Math.abs(a.x - b.x) < 0.5;
            if (up !== upright) return false;
            const [oLo, oHi] = up ? [Math.min(a.y, b.y), Math.max(a.y, b.y)] : [Math.min(a.x, b.x), Math.max(a.x, b.x)];
            return Math.abs((up ? a.x : a.y) - to) < 10 && Math.min(hi, oHi) - Math.max(lo, oLo) > 0;
          });
        });
        if (onRun) continue;
        pts.splice(0, pts.length, ...trial);
        moved = true;
      }
      if (moved) {
        const line = doc.get(id)!;
        const inv = invert(doc.world(id));
        doc.set({ ...line, route: pts.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
      }
    }
  }
  // an edge that comes down a run, jogs aside just before its box and goes in, goes straight in
  // instead, where the run already meets the box's side clear of other ends: the jog only shifted
  // it along the side (likewise for one leaving a box)
  {
    const boxes = [...nodeIds.values()].map((id) => doc.worldBounds(id));
    const pointsOf = (i: number) => linePoints(doc.get(edgeIds[i])!).map((p) => apply(doc.world(edgeIds[i]), p));
    const endsOn = (node: string, side: string, skip: number) =>
      d.edges.flatMap((e, j) => {
        if (j === skip) return [];
        const pts = pointsOf(j);
        return [...(e.from === node && sides[j][0] === side ? [pts[0]] : []), ...(e.to === node && sides[j][1] === side ? [pts[pts.length - 1]] : [])];
      });
    d.edges.forEach((e, i) => {
      for (const last of [true, false]) {
        const bind = last ? 'endBind' : 'startBind';
        const line = doc.get(edgeIds[i])!;
        if (!line[bind]) continue;
        const raw = pointsOf(i);
        const pts = last ? raw : [...raw].reverse();
        const n = pts.length;
        if (n < 4) continue;
        const [run, jog, stub, end] = [pts[n - 4], pts[n - 3], pts[n - 2], pts[n - 1]];
        const upright = Math.abs(stub.x - end.x) < 0.5;
        const X = upright ? 'x' : 'y';
        const Y = upright ? 'y' : 'x';
        // (a run along the stub's way, a short jog across, then the stub)
        if (Math.abs(run[X] - jog[X]) > 0.5 || Math.abs(jog[Y] - stub[Y]) > 0.5 || Math.abs(jog[X] - stub[X]) > 60) continue;
        const node = last ? e.to : e.from;
        // (only on a plain box's straight side, and not into a trunk that merges the ways in)
        if (!['box', 'note'].includes(d.nodes.find((x) => x.id === node)!.shape) || (last && toPoint.has(node))) continue;
        const box = doc.worldBounds(nodeIds.get(node)!);
        const [sLo, sHi] = upright ? [box.x, box.x + box.width] : [box.y, box.y + box.height];
        const at = (jog[X] - sLo) / (sHi - sLo);
        if (at < 0.15 || at > 0.85) continue;
        const side = last ? sides[i][1] : sides[i][0];
        if (endsOn(node, side, i).some((p) => Math.abs(p[X] - jog[X]) < 16)) continue;
        const straight = { ...end, [X]: jog[X] } as Point;
        const moved = [...pts.slice(0, n - 3), straight];
        // (nothing cut on the way in, and no other edge's run met along it)
        const seg = { x: Math.min(run.x, straight.x) - 1, y: Math.min(run.y, straight.y) - 1, width: Math.abs(run.x - straight.x) + 2, height: Math.abs(run.y - straight.y) + 2 };
        if (boxes.some((b) => b !== box && area(seg, { x: b.x + 3, y: b.y + 3, width: b.width - 6, height: b.height - 6 }) > 0)) continue;
        const meets = d.edges.some((_, j) => {
          if (j === i) return false;
          const o = pointsOf(j);
          return o.slice(1).some((q, k) => {
            const p = o[k];
            if (Math.abs(p[X] - q[X]) > 0.5 || Math.abs(p[X] - jog[X]) > 6) return false;
            return Math.min(Math.max(p[Y], q[Y]), Math.max(run[Y], straight[Y])) - Math.max(Math.min(p[Y], q[Y]), Math.min(run[Y], straight[Y])) > 0;
          });
        });
        if (meets) continue;
        // (nor crossing more edges than before)
        const cross = (path: Point[]) =>
          d.edges.reduce((c, _, j) => {
            if (j === i) return c;
            const o = pointsOf(j);
            let k = 0;
            for (let a = 0; a + 1 < path.length; a++)
              for (let b = 0; b + 1 < o.length; b++) {
                const [p, q, u, v] = [path[a], path[a + 1], o[b], o[b + 1]];
                const h1 = Math.abs(p.y - q.y) < 0.5, h2 = Math.abs(u.y - v.y) < 0.5;
                if (h1 === h2) continue;
                const [hp, hq, vp, vq] = h1 ? [p, q, u, v] : [u, v, p, q];
                if (vp.x > Math.min(hp.x, hq.x) + 0.5 && vp.x < Math.max(hp.x, hq.x) - 0.5 && hp.y > Math.min(vp.y, vq.y) + 0.5 && hp.y < Math.max(vp.y, vq.y) - 0.5) k++;
              }
            return c + k;
          }, 0);
        if (cross(moved) > cross(pts)) continue;
        const ordered = last ? moved : [...moved].reverse();
        const pw = doc.parentWorld(line);
        const toParent = invert(pw);
        const next = lineFromEnds({ ...line, [bind]: { ...line[bind]!, at: Math.round(at * 1000) / 1000 } }, apply(toParent, ordered[0]), apply(toParent, ordered[ordered.length - 1]));
        doc.set({ ...next, route: [] });
        const inv = invert(doc.world(edgeIds[i]));
        doc.set({ ...next, route: ordered.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
      }
    });
  }
  // a group's title an edge runs over (one coming in over it, say) goes to the frame's other corner
  const lifted: string[] = [];
  {
    const runsOver = (r: Rect) =>
      edgeIds.some((id) => {
        const m = doc.world(id);
        const pts = linePoints(doc.get(id)!).map((p) => apply(m, p));
        return pts.slice(1).some((q, k) => {
          const p = pts[k];
          const seg = { x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1, width: Math.abs(p.x - q.x) + 2, height: Math.abs(p.y - q.y) + 2 };
          return area(seg, { x: r.x - 2, y: r.y - 2, width: r.width + 4, height: r.height + 4 }) > 0;
        });
      });
    behind.forEach((t, k) => {
      if (t.type !== 'TEXT') return;
      const frame = behind[k - 1];
      if (!runsOver(t)) return;
      const there = { ...t, x: frame.x + frame.width - 16 - t.width };
      if (there.x > frame.x + 16 && !runsOver(there)) {
        behind[k] = there;
        doc.set(there);
        return;
      }
      // nowhere clear: it goes over the edges instead, on the frame's colour, as edge words do
      const paint = frame.fills[0];
      const fill = paint && 'color' in paint ? mix(BACKGROUND, paint.color, paint.opacity) : BACKGROUND;
      const chip: SceneNode = { ...createNode(doc, 'RECTANGLE', null, { x: t.x - 6, y: t.y - 3, width: t.width + 12, height: t.height + 6 }), name: 'Title backing', fills: [solid(fill)], strokes: [], radii: [4, 4, 4, 4] };
      doc.set(chip);
      lifted.push(chip.id, t.id);
    });
  }

  // words on edges go where they hide nothing and nothing hides them. Where several edges leave (or
  // reach) one box they share a trunk, so their words first try their own last (or first) stretch;
  // else the middle; else whichever spot along the edge is clearest of boxes, group titles, other
  // words and other edges.
  // (a trunk is shared only by edges on one side of the box: ones coming from all round don't)
  const fan = (key: 'from' | 'to') => {
    const end = key === 'from' ? 0 : 1;
    return d.edges.map((e, i) => d.edges.filter((o, j) => o[key] === e[key] && sides[j][end] === sides[i][end]).length);
  };
  const fanOut = fan('from');
  const fanIn = fan('to');
  const worldPath = (id: string): Point[] => {
    const m = doc.world(id);
    return linePoints(doc.get(id)!).map((p) => apply(m, p));
  };
  const paths = edgeIds.map(worldPath);
  const solids: Rect[] = [...[...nodeIds.values()].map((id) => doc.worldBounds(id)), ...behind.filter((n) => n.type === 'TEXT').map((n) => doc.worldBounds(n.id))];
  const words: Rect[] = [];
  const wordsOf: number[] = []; // the edge each of the words is on
  const frameSides: Rect[] = behind
    .filter((n) => n.type !== 'TEXT' && n.name !== 'Title backing')
    .flatMap((f) => [
      { x: f.x - 1, y: f.y, width: 2, height: f.height },
      { x: f.x + f.width - 1, y: f.y, width: 2, height: f.height },
      { x: f.x, y: f.y - 1, width: f.width, height: 2 },
      { x: f.x, y: f.y + f.height - 1, width: f.width, height: 2 },
    ]);
  // the picture ends where the boxes and frames do: words past that widen it
  // (and the margin around it, 12px of which words may use)
  const content = [...solids, ...behind.map((n) => doc.worldBounds(n.id)), ...paths.flat().map((p) => ({ x: p.x, y: p.y, width: 0, height: 0 }))];
  const inside = {
    x: Math.min(...content.map((r) => r.x)) - 12,
    y: Math.min(...content.map((r) => r.y)) - 12,
    right: Math.max(...content.map((r) => r.x + r.width)) + 12,
    bottom: Math.max(...content.map((r) => r.y + r.height)) + 12,
  };
  const outside = (r: Rect) => r.width * r.height - area(r, { x: inside.x, y: inside.y, width: inside.right - inside.x, height: inside.bottom - inside.y });
  d.edges.forEach((e, i) => {
    const line = doc.get(edgeIds[i])!;
    if (!e.label) return;
    const pts = paths[i];
    const lens = pts.slice(1).map((p, k) => Math.hypot(p.x - pts[k].x, p.y - pts[k].y));
    const total = lens.reduce((sum, l) => sum + l, 0);
    if (total <= 0) return;
    const fanned = fanOut[i] >= 2 || fanIn[i] >= 2;
    const own = lens.length >= 2 && fanned ? (fanOut[i] >= 2 ? (total - lens[lens.length - 1] / 2) / total : lens[0] / 2 / total) : null;
    const tries = [...(own !== null ? [own] : []), 0.5, 0.38, 0.62, 0.26, 0.74, 0.16, 0.84, 0.32, 0.68, 0.44, 0.56, 0.1, 0.9];
    const m = doc.world(line.id);
    const rectAt = (t: number): Rect => {
      // the words stand upright around their point on the line, however the line turns
      const ln = labelNode({ ...line, labelAt: t })!;
      const c = apply(m, { x: ln.x + ln.width / 2, y: ln.y + ln.height / 2 });
      return { x: c.x - ln.width / 2 - 3, y: c.y - ln.height / 2 - 2, width: ln.width + 6, height: ln.height + 4 };
    };
    const cost = (r: Rect) =>
      solids.reduce((c, o) => c + area(r, o), 0) * 4 +
      // past the edge only widens the picture (its bounds take the words in): better than hiding them
      outside(r) * 0.5 +
      words.reduce((c, o) => c + area(r, o), 0) * 4 +
      paths.reduce((c, path, j) => c + (j === i ? 0 : crossings(path, r) * 400), 0) +
      // words on a frame's dashed side read as part of it
      frameSides.reduce((c, side) => c + (area(r, side) > 0 ? 150 : 0), 0);
    let best = { t: tries[0], rect: rectAt(tries[0]), cost: Infinity };
    for (const t of tries) {
      const rect = rectAt(t);
      const c = cost(rect);
      if (c < best.cost - 0.5) best = { t, rect, cost: c };
      // under a pixel of overlap is rounding, not something hidden
      if (c < 1) break;
    }
    // nowhere clear of another edge: that edge's run through the words moves off them, if it can
    // without running into a box or other words (its neighbours stretch or shrink to meet it)
    if (best.cost >= 400) {
      paths.forEach((path, j) => {
        if (j === i || !crossings(path, best.rect)) return;
        const pts = path.map((p) => ({ ...p }));
        for (let k = 1; k < pts.length - 2; k++) {
          const [a, b] = [pts[k], pts[k + 1]];
          const level = Math.abs(a.y - b.y) < 0.5;
          // (a stretch at an end can't move off its box: the run next to it shortens it instead)
          const endNext = (k === 1 && crossings(pts.slice(0, 2), best.rect)) || (k + 1 === pts.length - 2 && crossings(pts.slice(-2), best.rect));
          if (!crossings([a, b], best.rect) && !endNext) continue;
          const r = best.rect;
          const options = level ? [r.y - 8, r.y + r.height + 8] : [r.x - 8, r.x + r.width + 8];
          const here = level ? a.y : a.x;
          options.sort((p, q) => Math.abs(p - here) - Math.abs(q - here));
          for (const to of options) {
            const moved = pts.map((p) => ({ ...p }));
            for (const w of [moved[k], moved[k + 1]]) (level ? (w.y = to) : (w.x = to));
            // (the stretches either side still go the way they went, and aren't too short to see)
            const keeps = [k - 1, k + 1].every((s) => {
              const [p, q] = [moved[s], moved[s + 1]];
              const [p0, q0] = [pts[s], pts[s + 1]];
              const len = level ? q.y - p.y : q.x - p.x;
              const len0 = level ? q0.y - p0.y : q0.x - p0.x;
              return Math.sign(len) === Math.sign(len0) && Math.abs(len) >= 12;
            });
            if (!keeps) continue;
            // (what the run already passed, a group's title say, doesn't count against the move)
            const was = pts.slice(k - 1, k + 3);
            const hits = (path: Point[]) =>
              solids.some((o) => {
                const inner = { x: o.x + 1, y: o.y + 1, width: o.width - 2, height: o.height - 2 };
                return crossings(path, inner) > crossings(was, inner);
              }) ||
              words.some((o, w) => wordsOf[w] !== j && crossings(path, o) > crossings(was, o)) ||
              crossings(path, r) > 0;
            if (hits(moved.slice(k - 1, k + 3))) continue;
            const id = edgeIds[j];
            const ln = doc.get(id)!;
            const inv = invert(doc.world(id));
            doc.set({ ...ln, route: moved.slice(1, -1).map((w) => { const l = apply(inv, w); return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 }; }) });
            paths[j] = worldPath(id);
            break;
          }
        }
      });
    }
    words.push(best.rect);
    wordsOf.push(i);
    if (Math.abs(best.t - 0.5) > 1e-6) doc.set({ ...line, labelAt: Math.round(best.t * 1000) / 1000 });
  });
  // words that stick out past the margin push the whole diagram over, so the title still lines up
  // with the left of everything
  const ox = Math.max(0, Math.ceil(MARGIN - Math.min(MARGIN, ...words.map((r) => r.x))));
  const oy = Math.max(0, Math.ceil(MARGIN + head - Math.min(MARGIN + head, ...words.map((r) => r.y))));
  if (ox || oy) for (const n of [...doc.all()]) if (n.parentId === null) doc.set({ ...n, x: n.x + ox, y: n.y + oy });

  // title and subtitle, top left
  const heading: SceneNode[] = [];
  if (d.title) heading.push({ ...textNode(doc, d.title, TYPE.title.size, TYPE.title.weight, DIAGRAM_TEXT), x: MARGIN, y: MARGIN });
  if (d.subtitle) {
    const y = MARGIN + (d.title ? TYPE.title.size * 1.3 + 8 : 0);
    heading.push({ ...textNode(doc, d.subtitle, TYPE.subtitle.size, TYPE.subtitle.weight, MUTED_TEXT), x: MARGIN, y: Math.round(y) });
  }
  for (const n of heading) doc.set(n);

  // stacking: group frames at the back, then connectors, boxes and the heading
  const stack = [...behind.map((n) => n.id).filter((id) => !lifted.includes(id)), ...edgeIds, ...lifted, ...d.nodes.map((n) => nodeIds.get(n.id)!), ...heading.map((n) => n.id)];
  const keys = generateNKeysBetween(null, null, stack.length);
  stack.forEach((id, i) => doc.set({ ...doc.get(id)!, order: keys[i] }));

  const nodes = stack.map((id) => doc.get(id)!);
  const file: ExportedFile = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    name: d.title ?? 'Diagram',
    background: BACKGROUND,
    pages: [{ id: 'page-1', name: 'Page 1', background: BACKGROUND }],
    nodes,
  };
  return { built: { file, doc, ids: { nodes: nodeIds, edges: edgeIds, groups: groupIds }, diagram: d }, skips, straightened };
}

function resized(n: SceneNode, width: number, height: number): SceneNode {
  const next = { ...n, width, height };
  return next.shape ? { ...next, vector: shapeVector(next.shape, width, height) } : next;
}

/** How wide a box is drawn: as wide as its words on a line, within limits. */
export function boxWidth(n: SpecNode, label: TextStyle): number {
  const use = WIDTH_USE[n.shape] ?? 1;
  const natural = Math.max(...label.characters.split('\n').map((line, i) => layoutText({ ...label, characters: line, ...(i > 0 && n.note ? { fontSize: TYPE.note.size, fontWeight: TYPE.note.weight } : {}), runs: undefined }, null).width));
  // a diamond as wide as its question on one line takes the room of three boxes: past a
  // point its words wrap onto a second line instead
  const most = n.shape === 'diamond' ? 340 : NODE_MAX_WIDTH / use;
  return n.text === '' ? BARE_POINT : Math.round(Math.min(most, Math.max(NODE_MIN.width, natural / use + PAD * 2)));
}

/** One box of the spec as a layer, its height grown to fit its words. */
export function makeNode(doc: SceneDoc, n: SpecNode, label: TextStyle, width: number): SceneNode {
  const c = ROLE_COLORS[n.role];
  const minH = n.text === '' ? BARE_POINT : n.shape === 'diamond' ? 110 : n.shape === 'cylinder' ? 80 : n.shape === 'bubble' ? 84 : NODE_MIN.height;
  const kind = n.shape === 'ellipse' ? 'ELLIPSE' : n.shape === 'box' || n.shape === 'pill' || n.shape === 'note' ? 'RECTANGLE' : 'VECTOR';
  let node: SceneNode = {
    ...createNode(doc, kind, null, { x: 0, y: 0, width, height: minH }),
    name: n.text || n.id,
    fills: [solid(c.fill)],
    strokes: [solid(c.stroke)],
    strokeWeight: n.role === 'default' ? 1.5 : 2,
    strokeAlign: 'inside',
    strokeDash: n.role === 'muted' ? [6, 4] : [],
    ...(label.characters ? { label, labelColor: DIAGRAM_TEXT } : {}),
  };
  if (kind === 'VECTOR') node = { ...node, shape: { kind: n.shape as 'diamond', count: 4, ratio: 0.5 } };
  if (n.shape === 'box') node = { ...node, radii: [12, 12, 12, 12] };
  if (n.shape === 'note') {
    node = { ...node, sticky: true, fills: [solid(color('yellow').sticky)], strokes: [], radii: [6, 6, 6, 6], label: { ...label, align: 'left' } };
  }
  const height = n.text === '' ? minH : Math.max(minH, heightForLabel(node) + 16);
  node = resized(node, width, height);
  // a pill is round at both ends whatever its height
  if (n.shape === 'pill') node = { ...node, radii: [height / 2, height / 2, height / 2, height / 2] };
  doc.set(node);
  return node;
}

export function textNode(doc: SceneDoc, characters: string, size: number, weight: number, fill: string): SceneNode {
  const style = textStyle(characters, size, weight, { align: 'left', autoResize: 'width' });
  const l = layoutText(style, null);
  return { ...createNode(doc, 'TEXT', null, { x: 0, y: 0, width: Math.ceil(l.width) + 2, height: Math.ceil(l.height) }), name: characters, fills: [solid(fill)], text: style };
}

/** Each group's frame around its boxes (before the final move), with room above for its title. */
/** Each group's frame round its boxes and the frames of the groups in it; outer groups first. */
function groupRects(d: Diagram, placed: Map<string, Placed>) {
  const rects = new Map<string, Rect | null>();
  const rectOf = (id: string): Rect | null => {
    if (rects.has(id)) return rects.get(id)!;
    rects.set(id, null); // (guards a loop of groups, which readSpec rejects anyway)
    const g = d.groups.find((o) => o.id === id)!;
    const members: Rect[] = [
      ...d.nodes.filter((n) => n.group === id).map((n) => placed.get(n.id)!),
      ...d.groups.filter((o) => o.in === id).flatMap((o) => rectOf(o.id) ?? []),
    ];
    if (!members.length) return null;
    const x = Math.min(...members.map((m) => m.x)) - GROUP_PAD;
    const y = Math.min(...members.map((m) => m.y)) - GROUP_PAD - (g.title ? GROUP_TITLE : 0);
    const right = Math.max(...members.map((m) => m.x + m.width)) + GROUP_PAD;
    const bottom = Math.max(...members.map((m) => m.y + m.height)) + GROUP_PAD;
    const r = { x, y, width: right - x, height: bottom - y };
    rects.set(id, r);
    return r;
  };
  return [...d.groups]
    .sort((a, b) => groupPath(d, a.id).length - groupPath(d, b.id).length)
    .flatMap((g) => {
      const rect = rectOf(g.id);
      return rect ? [{ id: g.id, title: g.title, rect }] : [];
    });
}

/** One colour seen through another laid over it at an opacity (#rrggbb). */
function mix(under: string, over: string, opacity: number): string {
  const ch = (hex: string, k: number) => parseInt(hex.slice(1 + k * 2, 3 + k * 2), 16);
  return '#' + [0, 1, 2].map((k) => Math.round(ch(under, k) * (1 - opacity) + ch(over, k) * opacity).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** How much of a rectangle another covers. */
function area(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** How many stretches of a path run through a rectangle. */
function crossings(path: Point[], r: Rect): number {
  let n = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    // the paths are elbows: each stretch is level or upright
    if (Math.max(a.x, b.x) >= r.x && Math.min(a.x, b.x) <= r.x + r.width && Math.max(a.y, b.y) >= r.y && Math.min(a.y, b.y) <= r.y + r.height) n++;
  }
  return n;
}
