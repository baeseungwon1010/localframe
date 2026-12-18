import type { DiagramSpec, Shape } from './spec.ts';

/**
 * Mermaid flowcharts read as diagram specs, so a chart someone already has (or an AI wrote in
 * Mermaid) is drawn by our builder. Only what a spec can say is kept: nodes and their shapes,
 * edges with their words, dashes and arrowheads, subgraphs as groups (one inside another too), the
 * direction. Styling (classDef, style, linkStyle, click) is dropped.
 */

const HEADER = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|LR|RL))?\s*;?\s*$/i;

/** Whether text looks like a Mermaid flowchart (its first real line is the header). */
export function isMermaid(text: string): boolean {
  const first = meaningfulLines(text)[0];
  return !!first && HEADER.test(first);
}

/** The spec a Mermaid flowchart says. Throws an Error naming the line it can't read. */
export function specFromMermaid(text: string): DiagramSpec {
  const lines = meaningfulLines(text);
  // front matter's title, if there is one, is the diagram's
  const title = /^\s*---\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$[\s\S]*?\n---\n/m.exec(text.replace(/\r/g, ''))?.[1];
  const head = HEADER.exec(lines[0] ?? '');
  if (!head) throw new Error('Not a Mermaid flowchart: it should start with "flowchart TD" or "flowchart LR".');
  const dir = (head[1] ?? 'TD').toUpperCase();

  const nodes = new Map<string, { id: string; text?: string; shape?: Shape; group?: string }>();
  const edges: NonNullable<DiagramSpec['edges']> = [];
  const groups: { id: string; title?: string; in?: string }[] = [];
  const open: string[] = []; // subgraphs we're inside, innermost last

  const touch = (id: string, text?: string, shape?: Shape) => {
    const n = nodes.get(id) ?? { id };
    if (text !== undefined) n.text = clip(text, 200);
    if (shape) n.shape = shape;
    // a node belongs to the first subgraph it's mentioned in, wherever else it was mentioned first
    // (listing ids inside a subgraph, after the edges, is a common way to group them)
    if (!n.group && open.length) n.group = open[open.length - 1];
    nodes.set(id, n);
  };

  for (const line of lines.slice(1)) {
    for (const stmt of splitStatements(line)) {
      const sub = /^subgraph\s+(.+)$/i.exec(stmt);
      if (sub) {
        const m = /^([\p{L}\p{N}_-]+)\s*\[\s*(?:"([^"]*)"|([^\]]*))\s*\]$/u.exec(sub[1].trim());
        const id = clip(m ? m[1] : sub[1].trim().replace(/^"|"$/g, ''), 80);
        const title = m ? (m[2] ?? m[3]).trim() : id;
        // (one inside another is drawn inside it)
        const parent = open[open.length - 1];
        groups.push({ id, ...(title ? { title: clip(cleanText(title), 80) } : {}), ...(parent ? { in: parent } : {}) });
        open.push(id);
        continue;
      }
      if (/^end$/i.test(stmt)) {
        open.pop();
        continue;
      }
      if (/^(classDef|class|style|linkStyle|click|direction|accTitle|accDescr)\b/i.test(stmt)) continue;
      readChain(stmt, touch, edges);
    }
  }
  // an edge to or from a subgraph (by its id) goes into its first node, or out of its last: a
  // spec's edges join boxes, not groups
  const inGroup = (g: string) => {
    const within = (id: string | undefined): boolean => !!id && (id === g || within(groups.find((o) => o.id === id)?.in));
    return [...nodes.values()].filter((n) => within(n.group) && !groups.some((o) => o.id === n.id));
  };
  for (const g of groups) {
    const stray = nodes.get(g.id);
    if (stray && (stray.text !== undefined || stray.shape)) continue;
    const members = inGroup(g.id);
    if (!members.length) continue;
    let used = false;
    for (const e of edges) {
      if (typeof e === 'string') continue;
      if (e.to === g.id) (e.to = members[0].id), (used = true);
      if (e.from === g.id) (e.from = members[members.length - 1].id), (used = true);
    }
    if (used) nodes.delete(g.id);
  }
  if (!nodes.size) throw new Error('The flowchart has no nodes.');

  // empty subgraphs are dropped (one holding only subgraphs isn't empty)
  const used = new Set([...nodes.values()].map((n) => n.group).filter(Boolean));
  for (let grew = true; grew; ) {
    grew = false;
    for (const g of groups) if (g.in && used.has(g.id) && !used.has(g.in)) used.add(g.in), (grew = true);
  }
  return {
    ...(title ? { title: clip(title, 120) } : {}),
    direction: dir === 'LR' || dir === 'RL' ? 'right' : 'down',
    nodes: [...nodes.values()].map((n) => ({ id: clip(n.id, 80), ...(n.text && n.text !== n.id ? { text: n.text } : {}), ...(n.shape ? { shape: n.shape } : {}), ...(n.group ? { group: n.group } : {}) })),
    edges,
    ...(used.size ? { groups: groups.filter((g) => used.has(g.id)) } : {}),
  };
}

/** Lines with comments, front matter and blanks taken out. */
function meaningfulLines(text: string): string[] {
  let body = text.replace(/\r/g, '');
  // --- front matter --- (a title, a config)
  const fm = /^\s*---\n[\s\S]*?\n---\n/.exec(body);
  if (fm) body = body.slice(fm[0].length);
  return body
    .split('\n')
    .map((l) => l.replace(/%%.*$/, '').trim())
    .filter(Boolean);
}

/** A line's statements: split at semicolons that aren't inside brackets or quotes. */
function splitStatements(line: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && '[({'.includes(c)) depth++;
    else if (!quoted && '])}'.includes(c)) depth = Math.max(0, depth - 1);
    else if (c === ';' && !quoted && depth === 0) {
      out.push(line.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(line.slice(start).trim());
  return out.filter(Boolean);
}

// node shapes, longest opener first so "([" isn't read as "("
const SHAPE_OPENERS: [open: string, close: string, shape: Shape | undefined][] = [
  ['(((', ')))', 'ellipse'],
  ['([', '])', 'pill'],
  ['[(', ')]', 'cylinder'],
  ['[[', ']]', undefined],
  ['((', '))', 'ellipse'],
  ['{{', '}}', undefined],
  ['[/', '/]', 'parallelogram'],
  ['[\\', '\\]', 'parallelogram'],
  ['[/', '\\]', undefined],
  ['[\\', '/]', undefined],
  ['(', ')', undefined],
  ['[', ']', undefined],
  ['{', '}', 'diamond'],
  ['>', ']', 'chevron'],
];

// an edge, with its words in either of Mermaid's two places: A -- words --> B, or A -->|words| B
const LINK_WORDS = /^(<)?(--|==|-\.)\s+(.+?)\s+(-{2,}|={2,}|\.-)(>|o|x)?/;
const LINK = /^(<)?(-\.+-|-{2,}|={2,})(>|o|x)?(?:\s*\|([^|]*)\|)?/;

type Touch = (id: string, text?: string, shape?: Shape) => void;

/** A statement like `A[Start] --> B{Ok?} -->|yes| C & D`. */
function readChain(stmt: string, touch: Touch, edges: NonNullable<DiagramSpec['edges']>) {
  let rest = stmt;
  const fail = () => new Error(`Can't read this line of the flowchart: ${stmt}`);
  const readNodes = (): string[] => {
    const ids: string[] = [];
    for (;;) {
      rest = rest.trimStart();
      const id = /^[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)*/u.exec(rest);
      if (!id) throw fail();
      rest = rest.slice(id[0].length);
      // ":::class" styles it: dropped
      rest = rest.replace(/^:::[\w-]+/, '');
      let text: string | undefined;
      let shape: Shape | undefined;
      for (const [open, close, s] of SHAPE_OPENERS) {
        if (!rest.startsWith(open)) continue;
        const inner = rest.slice(open.length);
        const quoted = /^\s*"([^"]*)"\s*/.exec(inner);
        const end = quoted ? (inner.slice(quoted[0].length).startsWith(close) ? quoted[0].length : -1) : inner.indexOf(close);
        if (end < 0) continue;
        text = cleanText(quoted ? quoted[1] : inner.slice(0, end));
        shape = s;
        rest = inner.slice(end + close.length).replace(/^:::[\w-]+/, '');
        break;
      }
      touch(id[0], text, shape);
      ids.push(id[0]);
      rest = rest.trimStart();
      if (!rest.startsWith('&')) return ids;
      rest = rest.slice(1);
    }
  };

  let from = readNodes();
  while (rest.trim()) {
    rest = rest.trimStart();
    const w = LINK_WORDS.exec(rest);
    const m = w ?? LINK.exec(rest);
    if (!m) throw fail();
    const words = w ? w[3] : m[4];
    const back = !!m[1];
    const tip = w ? w[5] : m[3];
    const dashed = m[0].includes('.');
    rest = rest.slice(m[0].length);
    const to = readNodes();
    const label = words ? clip(cleanText(words.replace(/^"|"$/g, '')), 80) : '';
    for (const a of from) {
      for (const b of to) {
        edges.push({
          from: a,
          to: b,
          ...(label ? { label } : {}),
          ...(dashed ? { style: 'dashed' as const } : {}),
          ...(back && tip ? { arrow: 'both' as const } : !tip ? { arrow: 'none' as const } : {}),
        });
      }
    }
    from = to;
  }
}

/** Mermaid's markup in words, as plain text. */
function cleanText(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/#quot;/g, '"')
    .replace(/#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const clip = (s: string, max: number) => ([...s].length > max ? [...s].slice(0, max - 1).join('') + '…' : s);
