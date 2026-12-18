import { generateNKeysBetween } from 'fractional-indexing';
import { EXPORT_FORMAT, EXPORT_VERSION, type ExportedFile, type SceneNode } from '../../shared/schema.ts';
import { CONNECTOR_COLOR, DIAGRAM_TEXT } from '../engine/diagramColors.ts';
import { SceneDoc } from '../engine/doc.ts';
import { lineFromEnds } from '../engine/geometry.ts';
import { heightForLabel } from '../engine/labels.ts';
import { type Point, apply, invert } from '../engine/math.ts';
import { createNode, solid } from '../engine/nodes.ts';
import { layoutText } from '../engine/text.ts';
import { BACKGROUND, type Built, MARGIN, MUTED_TEXT, TYPE, boxWidth, makeNode, nodeLabel, textNode, textStyle } from './build.ts';
import type { Diagram, SpecNode } from './spec.ts';

/**
 * A sequence: its participants (the spec's nodes) side by side along the top, each with a dashed
 * lifeline down the page, and its steps in order below: messages (the edges) as arrows from one
 * lifeline to another, notes over the lifelines, and blocks (a loop, one of two ways) as frames
 * round the messages in them. Nothing is searched for here: the order is the spec's, and the
 * columns are as far apart as the words between them need.
 */

const LIFELINE = '#9AA0A6';
const FRAME = '#80868B';
const TAB = '#E8EAED';
const WORDS = '#3C4043';
const GAP = 40; // between two participants' boxes, at the least
const LABEL_ROOM = 48; // past a message's words, between the lifelines it joins
const LOOP_OUT = 32; // a message to itself: out to the right of its lifeline by this much
const LOOP_HEIGHT = 28; // and back this much lower
const NOTE_MAX_WIDTH = 260;
const TAB_HEIGHT = 26; // a block's tab, top left, with what kind of block it is
const FRAME_PAD = 24;
const BAR = 12; // a busy participant's bar, this wide on its lifeline // a block's frame, past what's in it (more round a block with blocks in it)

type Block = { kind: string; label?: string; top: number; bottom: number; branches: { label?: string; kind: string; y: number }[]; lo: number; hi: number; depth: number; inner: number };

export function buildSequence(d: Diagram): Built {
  const doc = new SceneDoc();
  const head = (d.title ? TYPE.title.size * 1.3 : 0) + (d.subtitle ? TYPE.subtitle.size * 1.5 + 8 : 0) + (d.title || d.subtitle ? 40 : 0);
  const column = new Map(d.nodes.map((n, i) => [n.id, i]));

  // the participants' boxes, sized to their words
  const boxes = d.nodes.map((n) => {
    const label = nodeLabel(n);
    return makeNode(doc, n, label, boxWidth(n, label));
  });
  const edgeWords = (s: string) => textStyle(s, TYPE.edge.size, TYPE.edge.weight, { autoResize: 'width' });
  const wordsWidth = (s: string) => layoutText(edgeWords(s), null).width + 16;
  const wordsHeight = (s: string) => layoutText(edgeWords(s), null).height + 8;
  const noteOf = (text: string) => {
    const spec: SpecNode = { id: '', text, shape: 'note', role: 'default' };
    const label = { ...nodeLabel(spec), fontSize: TYPE.note.size, fontWeight: TYPE.note.weight };
    const natural = layoutText({ ...label, autoResize: 'width' }, null).width + 32;
    return { width: Math.round(Math.min(NOTE_MAX_WIDTH, Math.max(120, natural))), label, spec };
  };
  const notes = new Map(d.steps.flatMap((s, i) => ('note' in s ? [[i, noteOf(s.note)] as const] : [])));

  // how far apart the lifelines are: room for the boxes, then for the words of each message
  // between them (spread over the gaps it spans), a loop's words, and a note's half
  const gaps = boxes.slice(1).map((b, i) => (boxes[i].width + b.width) / 2 + GAP);
  const need = (from: number, to: number, width: number) => {
    const [lo, hi] = from < to ? [from, to] : [to, from];
    if (hi === lo || lo < 0 || hi > gaps.length) return;
    const have = gaps.slice(lo, hi).reduce((s, g) => s + g, 0);
    if (have < width) for (let k = lo; k < hi; k++) gaps[k] += (width - have) / (hi - lo);
  };
  const columnsOf = (over: string[]) => over.map((id) => column.get(id)!).sort((p, q) => p - q);
  for (const e of d.edges) {
    const [a, b] = [column.get(e.from)!, column.get(e.to)!];
    const words = e.label ? wordsWidth(e.label) : 0;
    if (a !== b) need(a, b, words + LABEL_ROOM);
    else need(a, a + 1, LOOP_OUT + 8 + words + 24);
  }
  d.steps.forEach((s, i) => {
    if (!('note' in s)) return;
    const n = notes.get(i)!;
    const cols = columnsOf(s.over);
    if (cols.length === 1) {
      need(cols[0] - 1, cols[0], n.width / 2 + 16);
      need(cols[0], cols[0] + 1, n.width / 2 + 16);
    } else need(cols[0], cols[1], Math.max(0, n.width - 80));
  });
  const centres: number[] = [];
  boxes.forEach((b, i) => centres.push(i === 0 ? MARGIN + b.width / 2 : centres[i - 1] + gaps[i - 1]));

  // the boxes along the top, their middles in line
  const top = MARGIN + head;
  const tallest = Math.max(...boxes.map((b) => b.height));
  boxes.forEach((b, i) => doc.set({ ...b, x: Math.round(centres[i] - b.width / 2), y: Math.round(top + (tallest - b.height) / 2) }));

  // then down the page, step by step
  const line = (a: Point, b: Point, extra: Partial<SceneNode>): SceneNode => ({
    ...lineFromEnds(createNode(doc, 'LINE', null, { x: a.x, y: a.y, width: 1, height: 0 }), a, b),
    strokes: [solid(CONNECTOR_COLOR)],
    strokeWeight: 2,
    strokeDash: [],
    ...extra,
  });
  const messageIds: string[] = [];
  const noteIds: string[] = [];
  const wordIds: string[] = [];
  const open: Block[] = [];
  const blocks: Block[] = [];
  // (what's in a block widens it: every block open round it)
  const reach = (lo: number, hi: number) => {
    for (const b of open) [b.lo, b.hi] = [Math.min(b.lo, lo), Math.max(b.hi, hi)];
  };
  // a participant busy: a bar down its lifeline, from the message that sets it going (or here) to
  // the one it answers with (or here); one inside another set a little to the right
  const busy: number[][] = d.nodes.map(() => []);
  const barIds: string[] = [];
  let last: { a: number; b: number; at: number; end: number } | null = null;
  const bar = (c: number, from: number, to: number) => {
    const depth = busy[c].length;
    const r: SceneNode = {
      ...createNode(doc, 'RECTANGLE', null, { x: Math.round(centres[c] - BAR / 2 + 5 * depth), y: Math.round(from), width: BAR, height: Math.round(Math.max(12, to - from)) }),
      name: `${d.nodes[c].text} busy`,
      fills: [solid('#FFFFFF')],
      strokes: [solid(FRAME)],
      strokeWeight: 1.5,
      strokeAlign: 'inside',
    };
    doc.set(r);
    barIds.push(r.id);
  };
  // (a message meets a busy lifeline at its bar's side, the side it comes from)
  const side = (c: number, toward: number, coming: boolean) => {
    const n = busy[c].length + (coming ? 1 : 0);
    if (!n) return centres[c];
    const x0 = centres[c] - BAR / 2 + 5 * (n - 1);
    return toward > centres[c] ? x0 + BAR : toward < centres[c] ? x0 : x0 + BAR;
  };
  const steps = d.steps;
  let y = top + tallest + 32;
  steps.forEach((s, i) => {
    const prev = last;
    last = null;
    if ('activate' in s) {
      const c = column.get(s.activate)!;
      busy[c].push(prev && prev.b === c ? prev.end : y);
      return;
    }
    if ('deactivate' in s) {
      const c = column.get(s.deactivate)!;
      const from = busy[c].pop();
      if (from !== undefined) bar(c, from, prev && prev.a === c ? prev.at : y);
      return;
    }
    if ('open' in s) {
      const b: Block = { kind: s.open, ...(s.label ? { label: s.label } : {}), top: y + 8, bottom: 0, branches: [], lo: Infinity, hi: -Infinity, depth: open.length, inner: 0 };
      for (const o of open) o.inner = Math.max(o.inner, open.length - o.depth);
      open.push(b);
      y += 8 + TAB_HEIGHT + 8;
      return;
    }
    if ('branch' in s) {
      const b = open[open.length - 1];
      y += 8;
      b.branches.push({ kind: s.branch, ...(s.label ? { label: s.label } : {}), y });
      y += TAB_HEIGHT + 4;
      return;
    }
    if ('end' in s) {
      const b = open.pop()!;
      y += 8;
      b.bottom = y;
      blocks.push(b);
      y += 16;
      return;
    }
    if ('note' in s) {
      const n = notes.get(i)!;
      const cols = columnsOf(s.over);
      const [left, right] = cols.length === 1 ? [centres[cols[0]] - n.width / 2, centres[cols[0]] + n.width / 2] : [centres[cols[0]] - 40, centres[cols[cols.length - 1]] + 40];
      const width = Math.round(Math.max(n.width, right - left));
      const made = makeNode(doc, n.spec, n.label, width);
      // (as tall as its words: a note is a line or two, not a box)
      const height = Math.max(36, Math.ceil(heightForLabel({ ...made, height: 1 })));
      const x = Math.round((left + right) / 2 - width / 2);
      doc.set({ ...made, name: 'Note', x, y: Math.round(y), height });
      noteIds.push(made.id);
      reach(x, x + width);
      y += height + 16;
      return;
    }
    const e = d.edges[s.message];
    const [a, b] = [column.get(e.from)!, column.get(e.to)!];
    const next = steps[i + 1];
    const coming = !!next && 'activate' in next && column.get(next.activate) === b;
    const tall = e.label ? wordsHeight(e.label) : 0;
    // (a message to itself has its words beside its loop, not on it)
    const words = e.label && a !== b ? edgeWords(e.label) : null;
    const look: Partial<SceneNode> = {
      name: `${d.nodes[a].text} → ${d.nodes[b].text}`,
      strokeDash: e.dashed ? [6, 4] : [],
      arrowStart: e.arrow === 'start' || e.arrow === 'both',
      arrowEnd: e.arrow === 'end' || e.arrow === 'both',
      ...(e.hollow ? { arrowHead: 'hollow' as const } : {}),
      ...(words ? { label: words, labelColor: WORDS } : {}),
    };
    if (a !== b) {
      // (its words sit on it, halfway: the row is as tall as they are)
      const row = Math.max(44, tall + 20);
      const at = Math.round(y + row / 2);
      const made = line({ x: side(a, centres[b], false), y: at }, { x: side(b, centres[a], coming), y: at }, look);
      doc.set(made);
      messageIds.push(made.id);
      last = { a, b, at, end: at };
      reach(Math.min(centres[a], centres[b]), Math.max(centres[a], centres[b]));
      y += row;
      return;
    }
    // to itself: out to the right of its lifeline and back a little lower, its words beside it
    const height = Math.max(LOOP_HEIGHT, tall + 8);
    const from = { x: side(a, Infinity, false), y: Math.round(y + 12) };
    const to = { x: side(a, Infinity, coming), y: from.y + height };
    const made = line(from, to, { ...look, elbow: true });
    doc.set(made);
    const inv = invert(doc.world(made.id));
    const route = [
      { x: centres[a] + LOOP_OUT, y: from.y },
      { x: centres[a] + LOOP_OUT, y: to.y },
    ].map((w) => {
      const l = apply(inv, w);
      return { x: Math.round(l.x * 100) / 100, y: Math.round(l.y * 100) / 100 };
    });
    doc.set({ ...doc.get(made.id)!, route });
    messageIds.push(made.id);
    last = { a, b, at: from.y, end: to.y };
    let right = centres[a] + LOOP_OUT;
    if (e.label) {
      const text = textNode(doc, e.label, TYPE.edge.size, TYPE.edge.weight, WORDS);
      doc.set({ ...text, x: Math.round(right + 8), y: Math.round((from.y + to.y) / 2 - text.height / 2) });
      wordIds.push(text.id);
      right += 8 + text.width;
    }
    reach(from.x, right);
    y = to.y + 20;
  });

  // (bars still open close at the end)
  busy.forEach((open, c) => {
    while (open.length) bar(c, open.pop()!, y);
  });

  // the blocks' frames, round what's in them, a tab top left saying what kind each is, and a
  // dashed line across where each further branch starts
  const frameIds: string[] = [];
  const tabIds: string[] = [];
  for (const b of blocks) {
    // (an empty block spans every lifeline)
    if (b.lo > b.hi) [b.lo, b.hi] = [centres[0], centres[centres.length - 1]];
    const pad = FRAME_PAD + 12 * b.inner;
    const x = Math.round(b.lo - pad);
    const width = Math.round(b.hi + pad - x);
    const frame: SceneNode = {
      ...createNode(doc, 'RECTANGLE', null, { x, y: Math.round(b.top), width, height: Math.round(b.bottom - b.top) }),
      name: b.label ? `${b.kind}: ${b.label}` : b.kind,
      fills: [],
      strokes: [solid(FRAME)],
      strokeWeight: 1.5,
      strokeAlign: 'center',
      radii: [8, 8, 8, 8],
    };
    doc.set(frame);
    frameIds.push(frame.id);
    const tab = (kind: string, label: string | undefined, at: number, first: boolean) => {
      const word = textNode(doc, kind, TYPE.edge.size, 700, DIAGRAM_TEXT);
      const box: SceneNode = {
        ...createNode(doc, 'RECTANGLE', null, { x, y: Math.round(at), width: Math.round(word.width + 20), height: TAB_HEIGHT }),
        name: `${kind} tab`,
        fills: [solid(TAB)],
        strokes: [],
        radii: first ? [8, 0, 6, 0] : [0, 0, 6, 0],
      };
      doc.set(box);
      doc.set({ ...word, x: x + 10, y: Math.round(at + (TAB_HEIGHT - word.height) / 2) });
      tabIds.push(box.id, word.id);
      if (!label) return;
      const words = textNode(doc, `[${label}]`, TYPE.edge.size, TYPE.edge.weight, MUTED_TEXT);
      doc.set({ ...words, x: Math.round(x + box.width + 10), y: Math.round(at + (TAB_HEIGHT - words.height) / 2) });
      tabIds.push(words.id);
    };
    tab(b.kind, b.label, b.top, true);
    for (const br of b.branches) {
      const divider = line({ x, y: br.y }, { x: x + width, y: br.y }, { name: `${br.kind} line`, strokes: [solid(FRAME)], strokeWeight: 1.5, strokeDash: [6, 4] });
      doc.set(divider);
      frameIds.push(divider.id);
      tab(br.kind, br.label, br.y, false);
    }
  }

  // the lifelines, from under each box to past the last step
  const end = y + 24;
  const placed = boxes.map((b) => doc.get(b.id)!);
  const lifelines = placed.map((b) => {
    const made = line({ x: b.x + b.width / 2, y: b.y + b.height }, { x: b.x + b.width / 2, y: end }, {
      name: `${b.name} lifeline`,
      strokes: [solid(LIFELINE)],
      strokeWeight: 1.5,
      strokeDash: [6, 6],
      startBind: { nodeId: b.id, anchor: 'bottom' },
    });
    doc.set(made);
    return made;
  });

  // a frame, a note or words reaching past the left margin move everything over
  const body = [...frameIds, ...tabIds, ...lifelines.map((n) => n.id), ...barIds, ...messageIds, ...wordIds, ...noteIds, ...placed.map((n) => n.id)];
  const left = Math.min(...body.map((id) => doc.worldBounds(id).x));
  if (left < MARGIN) for (const id of body) doc.set({ ...doc.get(id)!, x: doc.get(id)!.x + Math.ceil(MARGIN - left) });

  // title and subtitle, top left
  const heading: SceneNode[] = [];
  if (d.title) heading.push({ ...textNode(doc, d.title, TYPE.title.size, TYPE.title.weight, DIAGRAM_TEXT), x: MARGIN, y: MARGIN });
  if (d.subtitle) {
    const at = MARGIN + (d.title ? TYPE.title.size * 1.3 + 8 : 0);
    heading.push({ ...textNode(doc, d.subtitle, TYPE.subtitle.size, TYPE.subtitle.weight, MUTED_TEXT), x: MARGIN, y: Math.round(at) });
  }
  for (const n of heading) doc.set(n);

  // stacking: block frames at the back, the lifelines, then messages, notes, tabs, boxes and the heading
  const stack = [...frameIds, ...lifelines.map((n) => n.id), ...barIds, ...messageIds, ...wordIds, ...noteIds, ...tabIds, ...placed.map((n) => n.id), ...heading.map((n) => n.id)];
  const keys = generateNKeysBetween(null, null, stack.length);
  stack.forEach((id, i) => doc.set({ ...doc.get(id)!, order: keys[i] }));
  const file: ExportedFile = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    name: d.title ?? 'Diagram',
    background: BACKGROUND,
    pages: [{ id: 'page-1', name: 'Page 1', background: BACKGROUND }],
    nodes: stack.map((id) => doc.get(id)!),
  };
  return { file, doc, ids: { nodes: new Map(d.nodes.map((n, i) => [n.id, placed[i].id])), edges: messageIds, groups: new Map() }, diagram: d };
}
