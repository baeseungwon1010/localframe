import type { SceneNode } from '../../shared/schema.ts';
import type { SceneDoc } from '../engine/doc.ts';
import { linePoints } from '../engine/geometry.ts';
import { type Rect, apply } from '../engine/math.ts';
import { ROLE_COLORS } from './roles.ts';
import { BRANCHES, type DiagramSpec, OPENS, ROLES, type Role, SHAPES, type Shape } from './spec.ts';

/**
 * A board read back as a diagram spec: the boxes with words in them, the connectors joining two
 * of them, the frames around them as groups, and the heading. So a diagram (drawn from a spec or
 * by hand, and edited since) can go to an AI to change, and come back to be drawn again.
 * Positions are left behind: the spec says what the diagram says, not where things are.
 */
export function specFromBoard(doc: SceneDoc, ids: string[]): DiagramSpec {
  const all = [...new Set(ids.flatMap((id) => [id, ...doc.descendants(id)]))].map((id) => doc.get(id)!).filter((n) => n && n.visible);
  const rect = (n: SceneNode) => doc.worldBounds(n.id);
  const lines = all.filter((n) => n.type === 'LINE');
  const bound = new Set(lines.flatMap((l) => [l.startBind?.nodeId, l.endBind?.nodeId]).filter((x): x is string => !!x));

  // boxes: shapes with words in them (or anything a connector is tied to)
  const boxes = all.filter((n) => n.type !== 'LINE' && n.type !== 'TEXT' && n.type !== 'FRAME' && n.type !== 'GROUP' && !n.section && (!!words(n) || (bound.has(n.id) && n.type !== 'COMPONENT_SET')));
  // groups: frames, sections and bare rectangles that hold boxes, with no words of their own
  const holders = all.filter((n) => !boxes.includes(n) && (n.type === 'FRAME' || n.section || n.type === 'RECTANGLE') && boxes.some((b) => inside(rect(b), rect(n))));
  const titles = all.filter((n) => n.type === 'TEXT' && !!n.text?.characters.trim());

  // ids readable in the spec: the words, made short
  const taken = new Set<string>();
  const idOf = new Map<string, string>();
  const nameFor = (text: string, fallback: string) => {
    const base =
      text
        .toLowerCase()
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '')
        .split('-')
        .slice(0, 3)
        .join('-')
        .slice(0, 30) || fallback;
    let id = base;
    for (let k = 2; taken.has(id); k++) id = `${base}-${k}`;
    taken.add(id);
    return id;
  };

  // each box in the smallest holder around it
  const holderOf = (b: SceneNode) =>
    holders
      .filter((h) => inside(rect(b), rect(h)))
      .sort((p, q) => rect(p).width * rect(p).height - rect(q).width * rect(q).height)[0];
  const groups = new Map<string, { id: string; title?: string; role?: Role; in?: string }>();
  const groupFor = (h: SceneNode) => {
    let g = groups.get(h.id);
    if (!g) {
      const title = h.type === 'RECTANGLE' ? titleIn(h) : h.name;
      g = { id: nameFor(title ?? h.name ?? 'group', `group-${groups.size + 1}`), ...(title ? { title: clip(title, 80) } : {}) };
      const role = roleOf(h, true);
      if (role && role !== 'muted') g.role = role;
      groups.set(h.id, g);
    }
    return g.id;
  };
  // a frame inside another frame: its group is in that one's (which is a group even with no boxes
  // straight in it), outer groups listed first
  function nestGroups() {
    for (let grew = true; grew; ) {
      grew = false;
      for (const hid of [...groups.keys()]) {
        const h = holders.find((o) => o.id === hid)!;
        const parent = holders
          .filter((o) => o !== h && inside(rect(h), rect(o)))
          .sort((p, q) => rect(p).width * rect(p).height - rect(q).width * rect(q).height)[0];
        if (!parent || groups.get(hid)!.in) continue;
        if (!groups.has(parent.id)) grew = true;
        groups.get(hid)!.in = groupFor(parent);
      }
    }
    const depth = (g: { in?: string }): number => {
      const up = [...groups.values()].find((o) => o.id === g.in);
      return up ? 1 + depth(up) : 0;
    };
    return [...groups.values()].sort((a, b) => depth(a) - depth(b));
  }

  // a group's title: the words along its top, at the left (or moved to the right, clear of an edge)
  const used = new Set<string>();
  function titleIn(h: SceneNode): string | undefined {
    const r = rect(h);
    const t = titles
      .filter((t) => {
        const q = rect(t);
        return q.x >= r.x && q.x + q.width <= r.x + r.width && q.y >= r.y && q.y < r.y + 30;
      })
      .sort((a, b) => rect(a).x - rect(b).x)[0];
    if (!t) return undefined;
    used.add(t.id);
    return t.text!.characters.trim();
  }

  // the heading: the largest words left (outside the groups), and the words under them
  const headingOf = (left: SceneNode[]) => {
    const loose = [...left].sort((p, q) => (q.text!.fontSize ?? 0) - (p.text!.fontSize ?? 0));
    const heading = loose[0] && (loose[0].text!.fontSize ?? 0) >= 24 ? loose[0] : undefined;
    const sub = heading && loose.find((t) => t !== heading && Math.abs(rect(t).x - rect(heading).x) < 8 && rect(t).y > rect(heading).y && rect(t).y - (rect(heading).y + rect(heading).height) < 40);
    return {
      ...(heading ? { title: clip(heading.text!.characters.trim(), 120) } : {}),
      ...(sub ? { subtitle: clip(sub.text!.characters.trim(), 240) } : {}),
    };
  };

  // a box as a node of the spec
  const nodeOf = (b: SceneNode, k: number, group?: string): DiagramSpec['nodes'][number] => {
    const [text, note] = splitWords(b);
    const id = nameFor(text || b.name, `n${k + 1}`);
    idOf.set(b.id, id);
    const shape = shapeOf(b);
    const role = roleOf(b, false);
    return {
      id,
      ...(text && text !== id ? { text: clip(text, 200) } : {}),
      ...(note ? { note: clip(note, 300) } : {}),
      ...(shape !== 'box' ? { shape } : {}),
      ...(role && role !== 'default' ? { role } : {}),
      ...(group ? { group } : {}),
    };
  };

  // a sequence: boxes with lifelines hanging from them, and down the page between the lifelines
  // its messages, notes and the frames of its blocks, read in order from the top
  const sequence = readSequence();
  if (sequence) return sequence;
  function readSequence(): DiagramSpec | null {
    const world = (l: SceneNode) => linePoints(l).map((p) => apply(doc.world(l.id), p));
    const lifelines = lines.filter((l) => {
      if (l.startBind?.anchor !== 'bottom' || l.endBind || !l.strokeDash?.length) return false;
      const [a, b] = [world(l)[0], world(l).at(-1)!];
      return Math.abs(a.x - b.x) < 1 && b.y > a.y;
    });
    if (!lifelines.length) return null;
    const lanes = lifelines.map((l) => ({ box: doc.get(l.startBind!.nodeId)!, x: world(l)[0].x, line: l })).filter((l) => l.box).sort((p, q) => p.x - q.x);
    // (a message may stop at the side of a busy participant's bar, a little off its lifeline)
    const lane = (x: number) => {
      const near = lanes.map((l, k) => [Math.abs(l.x - x), k] as const).sort((p, q) => p[0] - q[0])[0];
      return near && near[0] < 28 ? near[1] : -1;
    };
    const steps: { y: number; order: number; edge: Exclude<NonNullable<DiagramSpec['edges']>[number], string> }[] = [];
    const taken = new Set<string>(lanes.map((l) => l.line.id));
    const nodes = lanes.map((l, k) => nodeOf(l.box, k));
    const id = (k: number) => idOf.get(lanes[k].box.id)!;
    // the frames of blocks: outlines with nothing in them but what's drawn over them, each with a
    // tab at its top left naming its kind (and, beside it, its words), and a dashed line across
    // for each further branch
    const strong = titles.filter((t) => (t.text!.fontWeight ?? 400) >= 700 && (t.text!.fontSize ?? 0) < 24);
    const tabAt = (r: Rect, y: number, kinds: readonly string[]) => {
      const word = strong.find((t) => kinds.includes(t.text!.characters.trim()) && Math.abs(rect(t).x - r.x) < 16 && rect(t).y >= y - 2 && rect(t).y < y + 26);
      if (!word) return null;
      const said = titles.find((t) => t !== word && /^\[.*\]$/s.test(t.text!.characters.trim()) && Math.abs(rect(t).y - rect(word).y) < 6 && rect(t).x > rect(word).x);
      for (const t of [word, said]) if (t) used.add(t.id);
      const label = said?.text!.characters.trim().slice(1, -1).trim();
      return { kind: word.text!.characters.trim(), ...(label ? { label: clip(label, 120) } : {}) };
    };
    for (const f of all) {
      if (f.type !== 'RECTANGLE' || f.sticky || words(f) || f.fills.some((p) => p.visible)) continue;
      const r = rect(f);
      const open = tabAt(r, r.y, OPENS);
      if (!open) continue;
      taken.add(f.id);
      steps.push({ y: r.y, order: 0, edge: { block: open.kind as (typeof OPENS)[number], ...(open.label ? { label: open.label } : {}) } });
      steps.push({ y: r.y + r.height, order: 2, edge: { block: 'end' } });
      for (const l of lines) {
        const p = world(l);
        if (l.startBind || l.endBind || p.length !== 2 || Math.abs(p[0].y - p[1].y) > 1 || Math.abs(Math.min(p[0].x, p[1].x) - r.x) > 2 || p[0].y <= r.y || p[0].y >= r.y + r.height) continue;
        const branch = tabAt(r, p[0].y, BRANCHES);
        if (!branch) continue;
        taken.add(l.id);
        steps.push({ y: p[0].y, order: 0, edge: { block: branch.kind as (typeof BRANCHES)[number], ...(branch.label ? { label: branch.label } : {}) } });
      }
    }
    // busy participants: narrow bars on their lifelines, from where each is set going to where it's done
    for (const n of all) {
      if (n.type !== 'RECTANGLE' || words(n) || n.width > 16 || !n.fills.some((p) => p.visible)) continue;
      const r = rect(n);
      const k = lanes.findIndex((l) => l.x >= r.x - 1 && l.x <= r.x + r.width + 1);
      if (k < 0) continue;
      steps.push({ y: r.y, order: 2, edge: { activate: id(k) } });
      steps.push({ y: r.y + r.height, order: 2, edge: { deactivate: id(k) } });
    }
    // the notes: over the lifelines they cover (the nearest, where they cover none)
    for (const n of all) {
      if (!n.sticky || !words(n)) continue;
      const r = rect(n);
      const over = lanes.flatMap((l, k) => (l.x >= r.x && l.x <= r.x + r.width ? [k] : []));
      const near = lanes.map((l, k) => [Math.abs(l.x - (r.x + r.width / 2)), k] as const).sort((p, q) => p[0] - q[0])[0][1];
      const cols = over.length ? [over[0], over[over.length - 1]].filter((k, i, a) => a.indexOf(k) === i) : [near];
      // (after a bar ending where it starts)
      steps.push({ y: r.y, order: 3, edge: { note: clip(words(n).replace(/\s+/g, ' '), 300), over: cols.length === 1 ? id(cols[0]) : cols.map(id) } });
    }
    // the messages: lines between two lifelines, or out from one and back to it
    for (const l of lines) {
      if (taken.has(l.id) || l.startBind || l.endBind) continue;
      const p = world(l);
      let [a, b] = [lane(p[0].x), lane(p.at(-1)!.x)];
      if (a < 0 || b < 0) continue;
      let label = l.label?.characters.trim();
      const top = Math.min(...p.map((q) => q.y));
      if (a === b) {
        // (its words beside its loop)
        const right = Math.max(...p.map((q) => q.x));
        const bottom = Math.max(...p.map((q) => q.y));
        const said = titles.find((t) => !used.has(t.id) && rect(t).x >= right && rect(t).x - right < 24 && rect(t).y + rect(t).height / 2 > top && rect(t).y + rect(t).height / 2 < bottom);
        if (said) used.add(said.id);
        label ??= said?.text!.characters.trim();
      }
      const both = l.arrowStart && l.arrowEnd;
      if (l.arrowStart && !l.arrowEnd) [a, b] = [b, a];
      steps.push({
        y: top,
        order: 1,
        edge: {
          from: id(a),
          to: id(b),
          ...(label ? { label: clip(label.replace(/\s+/g, ' '), 80) } : {}),
          ...(l.strokeDash?.length ? { style: 'dashed' as const } : {}),
          ...(both ? { arrow: 'both' as const } : !l.arrowStart && !l.arrowEnd ? { arrow: 'none' as const } : {}),
          ...(l.arrowHead === 'hollow' && (l.arrowStart || l.arrowEnd) ? { head: 'hollow' as const } : {}),
        },
      });
    }
    if (!steps.some((s) => 'from' in s.edge)) return null;
    steps.sort((p, q) => p.y - q.y || p.order - q.order);
    // (words that aren't a tab, a loop's or inside a box are the heading)
    return {
      kind: 'sequence',
      ...headingOf(titles.filter((t) => !used.has(t.id))),
      nodes,
      edges: steps.map((s) => s.edge),
    };
  }

  // (a box's group named after it, as before: its id first)
  const nodes: DiagramSpec['nodes'] = boxes.map((b, k) => {
    const node = nodeOf(b, k);
    const h = holderOf(b);
    return h && typeof node !== 'string' ? { ...node, group: groupFor(h) } : node;
  });

  const centre = (id: string) => {
    const r = doc.worldBounds(id);
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  };
  // an arrow with its head at the start pointing up (or left) keeps its way, the head on the box
  // above (a parent class over what extends it); one pointing down was drawn backwards, and reads
  // the other way round
  const headUp = (l: SceneNode) => {
    if (!l.arrowStart || l.arrowEnd || !l.startBind || !l.endBind) return false;
    const [a, b] = [centre(l.startBind.nodeId), centre(l.endBind.nodeId)];
    return b.y - a.y > 20 || (Math.abs(b.y - a.y) <= 20 && b.x - a.x > 20);
  };
  const edges: NonNullable<DiagramSpec['edges']> = lines.flatMap((l) => {
    let from = l.startBind && idOf.get(l.startBind.nodeId);
    let to = l.endBind && idOf.get(l.endBind.nodeId);
    if (!from || !to) return [];
    const up = headUp(l);
    if (l.arrowStart && !l.arrowEnd && !up) [from, to] = [to, from];
    const label = l.label?.characters.trim();
    return [
      {
        from,
        to,
        ...(label ? { label: clip(label.replace(/\s+/g, ' '), 80) } : {}),
        ...(l.strokeDash?.length ? { style: 'dashed' as const } : {}),
        ...(up ? { arrow: 'start' as const } : l.arrowStart && l.arrowEnd ? { arrow: 'both' as const } : !l.arrowStart && !l.arrowEnd ? { arrow: 'none' as const } : {}),
        ...(l.arrowHead === 'hollow' && (l.arrowStart || l.arrowEnd) ? { head: 'hollow' as const } : {}),
      },
    ];
  });

  // which way it runs: whether more arrows point on down the page or on to the right
  let sideways = 0;
  let upright = 0;
  for (const l of lines) {
    if (!l.startBind || !l.endBind || !idOf.has(l.startBind.nodeId) || !idOf.has(l.endBind.nodeId)) continue;
    if (!l.arrowEnd && !l.arrowStart) continue;
    let [a, b] = [centre(l.startBind.nodeId), centre(l.endBind.nodeId)];
    if (l.arrowStart && !l.arrowEnd && !headUp(l)) [a, b] = [b, a];
    if (b.x - a.x > 20) sideways++;
    if (b.y - a.y > 20) upright++;
  }

  // every frame holding a box is a group; the heading is in none of them
  for (const h of holders) if (boxes.some((b) => holderOf(b) === h)) groupFor(h);
  return {
    ...headingOf(titles.filter((t) => !used.has(t.id) && !holders.some((h) => inside(rect(t), rect(h))))),
    direction: sideways > upright ? 'right' : 'down',
    nodes: nodes.length ? nodes : [],
    ...(edges.length ? { edges } : {}),
    ...(groups.size ? { groups: nestGroups() } : {}),
  };
}

function words(n: SceneNode): string {
  return (n.label?.characters ?? '').trim();
}

/** A box's text, and its note: the lines after the first when they're set smaller. */
function splitWords(n: SceneNode): [string, string | undefined] {
  const all = words(n);
  const at = all.indexOf('\n');
  if (at < 0) return [all, undefined];
  const smaller = n.label?.runs?.some((r) => r.start <= at + 1 && r.end > at + 1 && (r.fontSize ?? n.label!.fontSize) < n.label!.fontSize);
  // (its lines kept: an entity's attributes, one a line)
  const note = all
    .slice(at + 1)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  if (smaller) return [all.slice(0, at).trim(), note || undefined];
  return [all.replace(/\s+/g, ' '), undefined];
}

function shapeOf(n: SceneNode): Shape {
  if (n.type === 'ELLIPSE') return 'ellipse';
  if (n.sticky) return 'note';
  if (n.type === 'VECTOR' && n.shape && (SHAPES as readonly string[]).includes(n.shape.kind)) return n.shape.kind as Shape;
  const r = n.radii?.[0] ?? 0;
  if (n.type === 'RECTANGLE' && r > 0 && r >= Math.min(n.width, n.height) / 2 - 1) return 'pill';
  return 'box';
}

/** The role a box's colours say, if they're one of the roles' colours. */
function roleOf(n: SceneNode, frame: boolean): Role | undefined {
  // (a solid paint is the one with a colour of its own)
  const fill = n.fills?.find((p) => 'color' in p && p.visible);
  const stroke = n.strokes?.find((p) => 'color' in p && p.visible);
  const colour = (p: typeof fill | typeof stroke) => (p && 'color' in p ? p.color.toUpperCase() : undefined);
  for (const role of ROLES) {
    // (a group is never plain white: its grey outline, shared with a plain box's, means muted)
    if (frame && role === 'default') continue;
    const c = ROLE_COLORS[role];
    // a box is told by its fill; a group's frame (see-through) by its outline
    if (frame ? colour(stroke) === c.stroke.toUpperCase() : colour(fill) === c.fill.toUpperCase()) return role;
  }
  return undefined;
}

function inside(a: Rect, b: Rect): boolean {
  const cx = a.x + a.width / 2;
  const cy = a.y + a.height / 2;
  return (a.width < b.width || a.height < b.height) && cx > b.x && cx < b.x + b.width && cy > b.y && cy < b.y + b.height;
}

const clip = (s: string, max: number) => ([...s].length > max ? [...s].slice(0, max - 1).join('') + '…' : s);
