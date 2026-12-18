import type { DiagramSpec, Shape } from './spec.ts';

type Role = NonNullable<Extract<DiagramSpec['nodes'][number], object>['role']>;

/**
 * Mermaid charts (flowcharts, sequence, state, ER and class diagrams, mind maps) read as diagram specs, so a chart
 * someone already has (or an AI wrote in Mermaid) is drawn by our builder. Only what a spec can say
 * is kept: nodes and their shapes, edges with their words, dashes and arrowheads, subgraphs as
 * groups (one inside another too), the direction, and a role read from a class or fill. Other
 * styling (linkStyle, click) is dropped.
 */

const HEADER = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|LR|RL))?\s*;?\s*$/i;
// (Mermaid charts of other kinds: known, so they get a clear answer rather than a parse error)
const OTHER_HEADER = /^(gantt|pie|journey|gitGraph|timeline|quadrantChart|requirementDiagram|C4\w+|sankey(?:-beta)?|xychart(?:-beta)?|block(?:-beta)?|packet(?:-beta)?|kanban|architecture(?:-beta)?|radar(?:-beta)?|treemap(?:-beta)?)\b/;

/** Whether text looks like a Mermaid chart we read (its first real line is the header). */
export function isMermaid(text: string): boolean {
  const first = meaningfulLines(text)[0];
  return !!first && [HEADER, STATE_HEADER, ER_HEADER, CLASS_HEADER, MINDMAP_HEADER, SEQUENCE_HEADER, OTHER_HEADER].some((h) => h.test(first));
}

/** The spec a Mermaid chart says. Throws an Error naming the line it can't read. */
export function specFromMermaid(text: string): DiagramSpec {
  const lines = meaningfulLines(text);
  // front matter's title, if there is one, is the diagram's
  const title = /^\s*---\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$[\s\S]*?\n---\n/m.exec(text.replace(/\r/g, ''))?.[1];
  if (STATE_HEADER.test(lines[0] ?? '')) return specFromMermaidState(lines, title);
  if (ER_HEADER.test(lines[0] ?? '')) return specFromMermaidER(lines, title);
  if (CLASS_HEADER.test(lines[0] ?? '')) return specFromMermaidClass(lines, title);
  if (MINDMAP_HEADER.test(lines[0] ?? '')) return specFromMermaidMindmap(text, title);
  if (SEQUENCE_HEADER.test(lines[0] ?? '')) return specFromMermaidSequence(lines, title);
  const other = OTHER_HEADER.exec(lines[0] ?? '');
  if (other) throw new Error(`A Mermaid ${other[1]} isn't drawn here: flowcharts, sequence, state, ER and class diagrams and mind maps are. Write it as a flowchart, or as a diagram spec.`);
  const head = HEADER.exec(lines[0] ?? '');
  if (!head) throw new Error('Not a Mermaid flowchart: it should start with "flowchart TD" or "flowchart LR" (or "sequenceDiagram", "stateDiagram-v2", "erDiagram", "classDiagram", "mindmap").');
  const dir = (head[1] ?? 'TD').toUpperCase();

  const nodes = new Map<string, MNode>();
  const edges: Link[] = [];
  const groups: MGroup[] = [];
  const open: string[] = []; // subgraphs we're inside, innermost last
  const styles = new Styles();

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
      if (styles.read(stmt)) continue;
      if (/^(linkStyle|click|direction|accTitle|accDescr)\b/i.test(stmt)) continue;
      readChain(stmt, touch, edges, (id, c) => styles.tag(id, c));
    }
  }
  joinGroupEdges(nodes, edges, groups);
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
    nodes: [...nodes.values()].map((n) => {
      const role = styles.role(n.id);
      return { id: clip(n.id, 80), ...(n.text && n.text !== n.id ? { text: n.text } : {}), ...(n.shape ? { shape: n.shape } : {}), ...(role ? { role } : {}), ...(n.group ? { group: n.group } : {}) };
    }),
    edges,
    ...(used.size ? { groups: groups.filter((g) => used.has(g.id)) } : {}),
  };
}

type MNode = { id: string; text?: string; note?: string; shape?: Shape; group?: string };
type MGroup = { id: string; title?: string; in?: string };
/** An edge of a spec in the long form. */
type Link = Extract<NonNullable<DiagramSpec['edges']>[number], { from: string }>;

/**
 * An edge to or from a group (by its id) goes into its first node, or out of its last: a spec's
 * edges join boxes, not groups. A node of the group's name made only by such an edge goes.
 */
function joinGroupEdges(nodes: Map<string, MNode>, edges: Link[], groups: MGroup[]) {
  const inGroup = (g: string) => {
    const within = (id: string | undefined): boolean => !!id && (id === g || within(groups.find((o) => o.id === id)?.in));
    return [...nodes.values()].filter((n) => within(n.group) && !groups.some((o) => o.id === n.id));
  };
  for (const g of groups) {
    const stray = nodes.get(g.id);
    if (stray && (stray.text !== undefined || stray.shape)) continue;
    const members = inGroup(g.id);
    if (!members.length) continue;
    // (its first node is one nothing in it leads to; its last, one that leads nowhere in it)
    const ids = new Set(members.map((n) => n.id));
    const inner = edges.filter((e) => ids.has(e.from) && ids.has(e.to));
    const first = members.find((n) => !inner.some((e) => e.to === n.id)) ?? members[0];
    // (where every member leads on inside it, round and round, it's left from where it's entered)
    const last = [...members].reverse().find((n) => !inner.some((e) => e.from === n.id)) ?? first;
    let used = false;
    for (const e of edges) {
      if (e.to === g.id) (e.to = first.id), (used = true);
      if (e.from === g.id) (e.from = last.id), (used = true);
    }
    if (used) nodes.delete(g.id);
  }
}

const STATE_HEADER = /^stateDiagram(?:-v2)?\s*;?\s*$/i;

/**
 * A Mermaid state diagram: states and the transitions between them, with their words; [*] where
 * it starts and ends (in each composite state too); a composite state as a group, one inside
 * another; a <<choice>> as a decision; a state's description and notes as its note.
 */
function specFromMermaidState(lines: string[], title: string | undefined): DiagramSpec {
  const nodes = new Map<string, MNode>();
  const edges: Link[] = [];
  const groups: MGroup[] = [];
  const open: string[] = [];
  let direction: 'right' | 'down' = 'down';
  const fail = (stmt: string) => new Error(`Can't read this line of the state diagram: ${stmt}`);
  const ID = String.raw`[\p{L}\p{N}_][\p{L}\p{N}_.-]*`;
  const touch = (id: string) => {
    const n = nodes.get(id) ?? { id };
    if (!n.group && open.length && !groups.some((g) => g.id === id)) n.group = open[open.length - 1];
    nodes.set(id, n);
    return n;
  };
  // [*]: where the scope it's in starts (as a source) or ends (as a target)
  const terminal = (end: boolean) => {
    const scope = open[open.length - 1];
    const id = `${end ? 'end' : 'start'}${scope ? `.${scope}` : ''}`;
    const n = touch(`[*]${id}`);
    n.text = end ? 'End' : 'Start';
    n.shape = 'pill';
    return n.id;
  };
  const addNote = (id: string, words: string) => {
    const n = touch(id);
    n.note = clip([n.note, cleanText(words)].filter(Boolean).join(' '), 300);
  };
  let note: { id: string; words: string[] } | null = null;
  const bars = new Set<string>(); // <<fork>> and <<join>>: points where the flow splits or meets
  const styles = new Styles();
  for (const line of lines.slice(1)) {
    if (note) {
      if (/^end\s+note$/i.test(line)) addNote(note.id, note.words.join(' ')), (note = null);
      else note.words.push(line);
      continue;
    }
    for (const m of line.matchAll(/([\p{L}\p{N}_][\p{L}\p{N}_.-]*):::([\w-]+)/gu)) styles.tag(m[1], m[2]);
    const stmt = line.replace(/:::[\w-]+/g, '').trim();
    if (styles.read(stmt)) continue;
    if (/^(linkStyle|click|accTitle|accDescr|hide|scale)\b/i.test(stmt) || stmt === '--') continue;
    const dir = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(stmt);
    if (dir) {
      if (!open.length) direction = /LR|RL/i.test(dir[1]) ? 'right' : 'down';
      continue;
    }
    if (stmt === '}') {
      open.pop();
      continue;
    }
    const nt = new RegExp(`^note\\s+(?:left|right|top|bottom)\\s+of\\s+(${ID})\\s*(?::\\s*(.*))?$`, 'iu').exec(stmt);
    if (nt) {
      if (nt[2] !== undefined) addNote(nt[1], nt[2]);
      else note = { id: nt[1], words: [] };
      continue;
    }
    // state Id : description
    const sd = new RegExp(`^state\\s+(${ID})\\s*:\\s*(.+)$`, 'u').exec(stmt);
    if (sd) {
      addNote(sd[1], sd[2]);
      continue;
    }
    // state "Long name" as Id, state Id, either opening a composite with {, or marked <<choice>>
    const st = new RegExp(`^state\\s+(?:"([^"]*)"\\s+as\\s+(${ID})|(${ID}))\\s*(<<\\w+>>)?\\s*(\\{)?$`, 'iu').exec(stmt);
    if (st) {
      const id = st[2] ?? st[3];
      if (st[5]) {
        const parent = open[open.length - 1];
        groups.push({ id, title: clip(cleanText(st[1] ?? id), 80), ...(parent ? { in: parent } : {}) });
        open.push(id);
        continue;
      }
      const n = touch(id);
      if (st[1] !== undefined) n.text = clip(cleanText(st[1]), 200);
      // (a choice is a bare point where the flow branches, unless it's given a name to show)
      if (/choice/i.test(st[4] ?? '')) (n.shape = 'diamond'), (n.text = st[1] !== undefined ? n.text : '');
      if (/fork|join/i.test(st[4] ?? '')) bars.add(id);
      continue;
    }
    const tr = new RegExp(`^(\\[\\*\\]|${ID})\\s*-->\\s*(\\[\\*\\]|${ID})\\s*(?::\\s*(.*))?$`, 'u').exec(stmt);
    if (tr) {
      const from = tr[1] === '[*]' ? terminal(false) : touch(tr[1]).id;
      const to = tr[2] === '[*]' ? terminal(true) : touch(tr[2]).id;
      const label = tr[3] ? clip(cleanText(tr[3]), 80) : '';
      edges.push({ from, to, ...(label ? { label } : {}) });
      continue;
    }
    // Id : description (a second line under its name)
    const desc = new RegExp(`^(${ID})\\s*:\\s*(.+)$`, 'u').exec(stmt);
    if (desc) {
      addNote(desc[1], desc[2]);
      continue;
    }
    const bare = new RegExp(`^${ID}$`, 'u').exec(stmt);
    if (bare) {
      touch(stmt);
      continue;
    }
    throw fail(stmt);
  }
  // a transition into a composite state goes to where it starts: its [*], else each state in it
  // nothing in it leads to (one per region, when it runs regions side by side); out of it, likewise
  // from where it ends
  for (const g of groups) {
    const within = (id: string | undefined): boolean => !!id && (id === g.id || within(groups.find((o) => o.id === id)?.in));
    const members = [...nodes.values()].filter((n) => within(n.group) && n.id !== g.id).map((n) => n.id);
    if (!members.length) continue;
    const inner = edges.filter((e): e is Exclude<typeof e, string> => typeof e !== 'string' && members.includes(e.from) && members.includes(e.to));
    const pick = (end: boolean) => {
      const mark = members.find((m) => m.startsWith(end ? '[*]end' : '[*]start') && nodes.get(m)!.group === g.id);
      if (mark) return [mark];
      const free = members.filter((m) => !inner.some((e) => (end ? e.from === m : e.to === m)));
      if (free.length) return free;
      if (!end) return [members[0]];
      // (where every state in it leads on, round and round, it's left from where it's entered)
      const start = members.find((m) => m.startsWith('[*]start') && nodes.get(m)!.group === g.id);
      const entered = start && inner.find((e) => e.from === start)?.to;
      return [entered ?? members.find((m) => !m.startsWith('[*]')) ?? members[0]];
    };
    const kept: typeof edges = [];
    for (const e of edges) {
      if (typeof e === 'string' || (e.to !== g.id && e.from !== g.id)) {
        kept.push(e);
        continue;
      }
      for (const from of e.from === g.id ? pick(true) : [e.from]) for (const to of e.to === g.id ? pick(false) : [e.to]) kept.push({ ...e, from, to });
    }
    edges.splice(0, edges.length, ...kept);
    const stray = nodes.get(g.id);
    if (stray && stray.text === undefined && !stray.shape) nodes.delete(g.id);
  }
  // a composite state's own [*] marks go: a transition into it goes on to the state its start leads
  // to, and one out of it leaves from the states that lead to its end (its frame shows the rest)
  const objs = edges.filter((e): e is Exclude<typeof e, string> => typeof e !== 'string');
  // (a fork or a join goes the same way: what leads to it leads on to each state it leads to)
  for (const id of bars) {
    const into = objs.filter((e) => e.to === id);
    const out = objs.filter((e) => e.from === id);
    if (!into.length || !out.length) continue;
    const kept = objs.filter((e) => e.from !== id && e.to !== id);
    for (const a of into) for (const b of out) kept.push({ from: a.from, to: b.to, ...(a.label || b.label ? { label: clip([a.label, b.label].filter(Boolean).join(' / '), 80) } : {}) });
    objs.splice(0, objs.length, ...kept);
    nodes.delete(id);
  }
  for (const n of [...nodes.values()]) {
    if (!n.group || !n.id.startsWith('[*]')) continue;
    const start = n.id.startsWith('[*]start');
    const ends = objs.filter((e) => (start ? e.from === n.id : e.to === n.id)).map((e) => (start ? e.to : e.from));
    if (!ends.length) continue;
    const through = objs.filter((e) => (start ? e.to === n.id : e.from === n.id));
    const kept = objs.filter((e) => e.from !== n.id && e.to !== n.id);
    for (const e of through) for (const x of ends) kept.push({ ...e, ...(start ? { to: x } : { from: x }) });
    objs.splice(0, objs.length, ...kept);
    nodes.delete(n.id);
  }
  edges.splice(0, edges.length, ...objs);
  if (!nodes.size) throw new Error('The state diagram has no states.');
  const used = new Set([...nodes.values()].map((n) => n.group).filter(Boolean));
  for (let grew = true; grew; ) {
    grew = false;
    for (const g of groups) if (g.in && used.has(g.id) && !used.has(g.in)) used.add(g.in), (grew = true);
  }
  return {
    ...(title ? { title: clip(title, 120) } : {}),
    direction,
    nodes: [...nodes.values()].map((n) => ({
      id: clip(n.id, 80),
      ...(n.text === '' || (n.text && n.text !== n.id) ? { text: n.text } : {}),
      ...(n.note ? { note: n.note } : {}),
      ...(n.shape ? { shape: n.shape } : {}),
      ...(styles.role(n.id) ? { role: styles.role(n.id) } : {}),
      ...(n.group ? { group: n.group } : {}),
    })),
    edges,
    ...(used.size ? { groups: groups.filter((g) => used.has(g.id)) } : {}),
  };
}

/**
 * Mermaid's styling, read only for what it says about a node's part: a class or a fill colour
 * becomes a role (a class named "error", say, or a red fill, is a danger). The colours themselves
 * aren't kept: roles have their own.
 */
class Styles {
  private defs = new Map<string, string>(); // class → its fill ('' for none)
  private classOf = new Map<string, string>();
  private fillOf = new Map<string, string>();

  /** Whether the statement was styling (classDef, class, style), read into this. */
  read(stmt: string): boolean {
    const def = /^classDef\s+([\w,-]+)\s*(.*)$/i.exec(stmt);
    if (def) {
      for (const name of def[1].split(',')) this.defs.set(name, fillIn(def[2]));
      return true;
    }
    const cls = /^class\s+([^\s]+)\s+([\w-]+)\s*;?$/i.exec(stmt);
    if (cls) {
      for (const id of cls[1].split(',')) this.tag(id.trim(), cls[2]);
      return true;
    }
    const st = /^style\s+([^\s]+)\s+(.*)$/i.exec(stmt);
    if (st) {
      this.fillOf.set(st[1], fillIn(st[2]));
      return true;
    }
    return /^(classDef|class|style)\b/i.test(stmt);
  }

  tag(id: string, cls: string) {
    this.classOf.set(id, cls);
  }

  role(id: string): Role | undefined {
    const cls = this.classOf.get(id);
    return roleFromFill(this.fillOf.get(id) ?? '') ?? (cls ? roleFromName(cls) ?? roleFromFill(this.defs.get(cls) ?? '') : undefined);
  }
}

/** The fill a style list (fill:#f96,stroke:#333) gives, or ''. */
function fillIn(style: string): string {
  return /(?:^|[,;\s])fill\s*:\s*([^,;\s]+)/i.exec(style)?.[1] ?? '';
}

const NAMED_ROLES: [RegExp, Role][] = [
  [/err|fail|danger|crit|alert|reject|fatal/i, 'danger'],
  [/warn|caution|pending|retry/i, 'warning'],
  [/^ok|success|pass|done|complete|approv|healthy/i, 'ok'],
  [/^ext|external|actor|user|client|partner|person/i, 'external'],
  [/mute|disabled|inactive|optional|deprecated|legacy/i, 'muted'],
  [/primary|^main|highlight|focus|important|^core|accent/i, 'primary'],
];

function roleFromName(name: string): Role | undefined {
  return NAMED_ROLES.find(([re]) => re.test(name))?.[1];
}

/** A colour's role by its hue: red danger, orange and yellow warning, green ok, blue primary, purple external, grey muted. */
function roleFromFill(fill: string): Role | undefined {
  const named: Record<string, string> = { red: '#f00', green: '#0a0', blue: '#00f', yellow: '#ff0', orange: '#f80', purple: '#808', violet: '#8000ff', grey: '#888', gray: '#888', pink: '#f9c', lightblue: '#add8e6', lightgreen: '#90ee90', gold: '#ffd700' };
  const hex = (named[fill.toLowerCase()] ?? fill).replace(/^#/, '');
  if (!/^([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.test(hex)) return undefined;
  const full = hex.length === 3 ? hex.replace(/./g, (c) => c + c) : hex.slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((k) => parseInt(full.slice(k, k + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const light = (max + min) / 2;
  const sat = max === min ? 0 : (max - min) / (1 - Math.abs(2 * light - 1));
  // (white and near-white say nothing; a grey is muted)
  if (light > 0.94) return undefined;
  if (sat < 0.15) return light < 0.9 ? 'muted' : undefined;
  const d = max - min;
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue < 18 || hue >= 330) return 'danger';
  if (hue < 65) return 'warning';
  if (hue < 170) return 'ok';
  if (hue < 255) return 'primary';
  return 'external';
}

const ER_HEADER = /^erDiagram\s*;?\s*$/i;

// how many, at one end of a relationship: Mermaid's crow's feet, read from either side
const ER_ENDS: Record<string, string> = { '||': '1', '|o': '0..1', 'o|': '0..1', '}|': '1..*', '|{': '1..*', '}o': '0..*', 'o{': '0..*' };
// (the same, in words: "zero or more", "only one", "1+")
const ER_WORDS = String.raw`only one|one or zero|zero or one|one or more|one or many|zero or more|zero or many|many\([01]\)|[01]\+|1`;
const ER_WORD_ENDS = (w: string) =>
  /^(only one|1)$/i.test(w) ? '||' : /^(one or zero|zero or one)$/i.test(w) ? '|o' : /^(one or more|one or many|many\(1\)|1\+)$/i.test(w) ? '|{' : 'o{';

/**
 * A Mermaid ER diagram: each entity a box, its attributes (keys marked) as its note; each
 * relationship an edge with its name and how many on each side ("places (1 to 0..*)"), dashed
 * where it isn't identifying.
 */
function specFromMermaidER(lines: string[], title: string | undefined): DiagramSpec {
  const ID = String.raw`[\p{L}\p{N}_][\p{L}\p{N}_-]*`;
  const nodes = new Map<string, MNode & { attrs: string[] }>();
  const edges: Link[] = [];
  let direction: 'right' | 'down' = 'down';
  const styles = new Styles();
  const touch = (raw: string) => {
    const m = new RegExp(`^(${ID})(?:\\s*\\[\\s*"?([^"\\]]*)"?\\s*\\])?$`, 'u').exec(raw.trim());
    const id = m ? m[1] : raw.trim().replace(/^"|"$/g, '');
    const n = nodes.get(id) ?? { id, attrs: [] };
    if (m?.[2]) n.text = clip(cleanText(m[2]), 200);
    nodes.set(id, n);
    return n;
  };
  let inside: (MNode & { attrs: string[] }) | null = null;
  for (const line of lines.slice(1)) {
    for (const m of line.matchAll(/([\p{L}\p{N}_][\p{L}\p{N}_-]*):::([\w-]+)/gu)) styles.tag(m[1], m[2]);
    const stmt = line.replace(/:::[\w-]+/g, '').trim();
    if (inside) {
      if (stmt === '}') {
        inside = null;
        continue;
      }
      // type name [PK, FK] ["comment"]
      const a = /^(\S+)\s+(\S+)(?:\s+((?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*))?/i.exec(stmt);
      if (a) inside.attrs.push(a[3] ? `${a[2]} (${a[3].replace(/\s+/g, '')})` : a[2]);
      continue;
    }
    if (styles.read(stmt)) continue;
    const dir = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(stmt);
    if (dir) {
      direction = /LR|RL/i.test(dir[1]) ? 'right' : 'down';
      continue;
    }
    const open = new RegExp(`^(${ID}(?:\\s*\\[[^\\]]*\\])?)\\s*\\{\\s*$`, 'u').exec(stmt);
    if (open) {
      inside = touch(open[1]);
      continue;
    }
    // A ||--o{ B : "label", or in words: A only one to zero or more B : label
    const words = new RegExp(`^(${ID}(?:\\s*\\[[^\\]]*\\])?)\\s+(${ER_WORDS})\\s+(optionally to|to)\\s+(${ER_WORDS})\\s+(${ID}(?:\\s*\\[[^\\]]*\\])?)\\s*(?::\\s*(.*))?$`, 'iu').exec(stmt);
    const rel =
      new RegExp(`^(${ID}(?:\\s*\\[[^\\]]*\\])?)\\s*([|}o]{2})(--|\\.\\.)([|{o]{2})\\s*(${ID}(?:\\s*\\[[^\\]]*\\])?)\\s*(?::\\s*(.*))?$`, 'u').exec(stmt) ??
      (words && [words[0], words[1], ER_WORD_ENDS(words[2]), /^optionally/i.test(words[3]) ? '..' : '--', ER_WORD_ENDS(words[4]), words[5], words[6]]);
    if (rel) {
      const [a, b] = [touch(rel[1]), touch(rel[5])];
      const [ma, mb] = [ER_ENDS[rel[2]], ER_ENDS[rel[4]]];
      const name = rel[6] ? cleanText(rel[6]) : '';
      const many = ma && mb ? `${ma} to ${mb}` : '';
      const label = clip(name && many ? `${name} (${many})` : name || many, 80);
      edges.push({ from: a.id, to: b.id, ...(label ? { label } : {}), ...(rel[3] === '..' ? { style: 'dashed' as const } : {}), arrow: 'none' });
      continue;
    }
    if (new RegExp(`^${ID}(?:\\s*\\[[^\\]]*\\])?$`, 'u').test(stmt)) {
      touch(stmt);
      continue;
    }
    throw new Error(`Can't read this line of the ER diagram: ${stmt}`);
  }
  if (!nodes.size) throw new Error('The ER diagram has no entities.');
  return {
    ...(title ? { title: clip(title, 120) } : {}),
    direction,
    nodes: [...nodes.values()].map((n) => {
      const role = styles.role(n.id);
      // (one attribute a line, as a table reads)
      const note = n.attrs.length ? clip(n.attrs.join('\n'), 300) : '';
      return { id: clip(n.id, 80), ...(n.text && n.text !== n.id ? { text: n.text } : {}), ...(note ? { note } : {}), ...(role ? { role } : {}) };
    }),
    edges,
  };
}

const CLASS_HEADER = /^classDiagram(?:-v2)?\s*;?\s*$/i;

// a relationship's mark, either way round: what it says, and whether the line is dashed
const CLASS_LINKS: { re: RegExp; word: string; toLeft: boolean; dashed?: boolean; arrow?: 'none' }[] = [
  { re: /^<\|--$/, word: 'extends', toLeft: true },
  { re: /^--\|>$/, word: 'extends', toLeft: false },
  { re: /^<\|\.\.$/, word: 'implements', toLeft: true, dashed: true },
  { re: /^\.\.\|>$/, word: 'implements', toLeft: false, dashed: true },
  { re: /^\*--$/, word: 'has', toLeft: false },
  { re: /^--\*$/, word: 'has', toLeft: true },
  { re: /^o--$/, word: 'has', toLeft: false },
  { re: /^--o$/, word: 'has', toLeft: true },
  { re: /^<--$/, word: '', toLeft: true },
  { re: /^-->$/, word: '', toLeft: false },
  { re: /^<\.\.$/, word: 'uses', toLeft: true, dashed: true },
  { re: /^\.\.>$/, word: 'uses', toLeft: false, dashed: true },
  { re: /^--$/, word: '', toLeft: false, arrow: 'none' },
  { re: /^\.\.$/, word: '', toLeft: false, dashed: true, arrow: 'none' },
];

/**
 * A Mermaid class diagram: each class a box, its stereotype and members as its note; each
 * relationship an edge with what it means in words ("extends", "implements", "has", "uses"), its
 * own label and how many on each end; a namespace as a group.
 */
function specFromMermaidClass(lines: string[], title: string | undefined): DiagramSpec {
  // (a name in backticks may hold anything but a backtick)
  const ID = String.raw`(?:\x60[^\x60]+\x60|[\p{L}\p{N}_][\p{L}\p{N}_.-]*(?:~[^~]*~)?)`;
  const nodes = new Map<string, MNode & { members: string[]; kind?: string }>();
  const edges: Link[] = [];
  const groups: MGroup[] = [];
  let space: string | undefined;
  let direction: 'right' | 'down' = 'down';
  const styles = new Styles();
  // (generics, Box~T~, read as Box<T>; the id is the name without them)
  const touch = (raw: string) => {
    const name = raw.trim().replace(/^`|`$/g, '');
    const id = name.replace(/~[^~]*~$/, '');
    const n = nodes.get(id) ?? { id, members: [] };
    if (name !== id) n.text = name.replace(/~([^~]*)~$/, '<$1>');
    if (!n.group && space) n.group = space;
    nodes.set(id, n);
    return n;
  };
  const member = (n: { members: string[]; kind?: string }, raw: string) => {
    const kind = /^<<\s*(.+?)\s*>>$/.exec(raw.trim());
    // (static $ and abstract * marks dropped; List~int~ is List<int>)
    const m = cleanText(raw.trim().replace(/[$*]$/, '')).replace(/~([^~]*)~/g, '<$1>');
    if (kind) n.kind = kind[1];
    else if (m) n.members.push(m);
  };
  let inside: (MNode & { members: string[]; kind?: string }) | null = null;
  for (const line of lines.slice(1)) {
    for (const m of line.matchAll(/([\p{L}\p{N}_][\p{L}\p{N}_-]*):::([\w-]+)/gu)) styles.tag(m[1], m[2]);
    const stmt = line.replace(/:::[\w-]+/g, '').trim();
    if (inside) {
      if (stmt === '}') inside = null;
      else member(inside, stmt);
      continue;
    }
    if (stmt === '}') {
      space = undefined;
      continue;
    }
    const dir = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(stmt);
    if (dir) {
      direction = /LR|RL/i.test(dir[1]) ? 'right' : 'down';
      continue;
    }
    // class A["Label"] { ... } / class A~T~ / class A, its members on the line too: class A { +x }
    const cls = new RegExp(`^class\\s+(${ID})(?:\\s*\\[\\s*"([^"]*)"\\s*\\])?\\s*(\\{)?\\s*(.*?)\\s*(\\})?$`, 'u').exec(stmt);
    if (cls && (cls[3] || !cls[4])) {
      const n = touch(cls[1]);
      if (cls[2]) n.text = clip(cleanText(cls[2]), 200);
      if (cls[4]) for (const part of cls[4].split(/;|,(?![^(]*\))/)) if (part.trim()) member(n, part);
      if (cls[3] && !cls[5]) inside = n;
      continue;
    }
    const ns = /^namespace\s+(\S+)\s*\{$/.exec(stmt);
    if (ns) {
      space = clip(ns[1], 80);
      if (!groups.some((g) => g.id === space)) groups.push({ id: space, title: space });
      continue;
    }
    // (classDef, style; cssClass "A,B" name tags classes with a style)
    const css = /^cssClass\s+"([^"]*)"\s+([\w-]+)$/.exec(stmt);
    if (css) {
      for (const id of css[1].split(',')) styles.tag(id.trim(), css[2]);
      continue;
    }
    if (styles.read(stmt)) continue;
    if (/^(click|callback|link|accTitle|accDescr)\b/i.test(stmt)) continue;
    // <<interface>> A
    const ann = new RegExp(`^<<\\s*(.+?)\\s*>>\\s*(${ID})$`, 'u').exec(stmt);
    if (ann) {
      touch(ann[2]).kind = ann[1];
      continue;
    }
    // note for A "text" / note "text"
    const note = new RegExp(`^note(?:\\s+for\\s+(${ID}))?\\s+"(.*)"$`, 'u').exec(stmt);
    if (note) {
      if (note[1]) touch(note[1]).note = clip(cleanText(note[2]), 300);
      continue;
    }
    // A "1" <|-- "*" B : label
    const rel = new RegExp(`^(${ID})\\s*(?:"([^"]*)"\\s*)?([<*o.|-]*(?:--|\\.\\.)[>*o|.-]*)\\s*(?:"([^"]*)"\\s*)?(${ID})\\s*(?::\\s*(.*))?$`, 'u').exec(stmt);
    if (rel) {
      const link = CLASS_LINKS.find((l) => l.re.test(rel[3]));
      if (!link) throw new Error(`Can't read this relationship of the class diagram: ${stmt}`);
      const [a, b] = [touch(rel[1]), touch(rel[5])];
      const [from, to, many] = link.toLeft ? [b, a, [rel[4], rel[2]]] : [a, b, [rel[2], rel[4]]];
      const own = rel[6] ? cleanText(rel[6]) : '';
      const words = own || link.word;
      const counts = many[0] && many[1] ? `${many[0]} to ${many[1]}` : '';
      const label = clip(words && counts ? `${words} (${counts})` : words || counts, 80);
      // (a parent class stands above what extends it: the line runs from it, the arrowhead on it)
      const up = link.word === 'extends' || link.word === 'implements';
      edges.push({
        // (its head drawn hollow, as UML marks a parent)
        ...(up ? { from: to.id, to: from.id, arrow: 'start' as const, head: 'hollow' as const } : { from: from.id, to: to.id, ...(link.arrow ? { arrow: link.arrow } : {}) }),
        ...(label ? { label } : {}),
        ...(link.dashed ? { style: 'dashed' as const } : {}),
      });
      continue;
    }
    // A : +member()
    const mem = new RegExp(`^(${ID})\\s*:\\s*(.+)$`, 'u').exec(stmt);
    if (mem) {
      member(touch(mem[1]), mem[2]);
      continue;
    }
    if (new RegExp(`^${ID}$`, 'u').test(stmt)) {
      touch(stmt);
      continue;
    }
    throw new Error(`Can't read this line of the class diagram: ${stmt}`);
  }
  if (!nodes.size) throw new Error('The class diagram has no classes.');
  const used = new Set([...nodes.values()].map((n) => n.group).filter(Boolean));
  return {
    ...(title ? { title: clip(title, 120) } : {}),
    direction,
    nodes: [...nodes.values()].map((n) => {
      const role = styles.role(n.id);
      // (its stereotype, then a member a line, then its note)
      const note = clip([...(n.kind ? [`«${n.kind}»`] : []), ...n.members, ...(n.note ? [n.note] : [])].join('\n'), 300);
      return { id: clip(n.id, 80), ...(n.text && n.text !== n.id ? { text: n.text } : {}), ...(note ? { note } : {}), ...(role ? { role } : {}), ...(n.group ? { group: n.group } : {}) };
    }),
    edges,
    ...(used.size ? { groups: groups.filter((g) => used.has(g.id)) } : {}),
  };
}

const MINDMAP_HEADER = /^mindmap\s*;?\s*$/i;
const SEQUENCE_HEADER = /^sequenceDiagram\s*;?\s*$/;

// a message's arrow: dashed or not, and where its heads are (x and ) ends drawn as arrowheads)
const SEQ_ARROWS: { mark: string; dashed: boolean; arrow?: 'none' | 'both' }[] = [
  { mark: '<<-->>', dashed: true, arrow: 'both' },
  { mark: '<<->>', dashed: false, arrow: 'both' },
  { mark: '-->>', dashed: true },
  { mark: '->>', dashed: false },
  { mark: '--x', dashed: true },
  { mark: '-x', dashed: false },
  { mark: '--)', dashed: true },
  { mark: '-)', dashed: false },
  { mark: '-->', dashed: true, arrow: 'none' },
  { mark: '->', dashed: false, arrow: 'none' },
];
const SEQ_ID = String.raw`[^\s:;,+<>()-][^\s:;,+<>()]*?`;

/**
 * A sequence diagram: its participants in the order they're named or first speak, each message in
 * turn, its notes, its blocks (loop, alt, opt, par...) with their branches, and when each
 * participant is busy (activations). Boxes round participants are dropped.
 */
function specFromMermaidSequence(lines: string[], title: string | undefined): DiagramSpec {
  const nodes = new Map<string, { id: string; text?: string; shape?: Shape }>();
  const edges: NonNullable<DiagramSpec['edges']> = [];
  let depth = 0;
  const skipped: number[] = [];
  let heading = title;
  let numbered = 0;
  const touch = (raw: string) => {
    const id = clip(raw.trim(), 80);
    if (!nodes.has(id)) nodes.set(id, { id });
    return nodes.get(id)!;
  };
  const arrows = SEQ_ARROWS.map((a) => a.mark.replace(/[()+.]/g, '\\$&')).join('|');
  const message = new RegExp(`^(${SEQ_ID})\\s*(${arrows})\\s*([+-]?)\\s*(${SEQ_ID})\\s*(?::\\s*(.*))?$`, 'u');
  for (const stmt of lines.slice(1)) {
    const t = /^title\s*:?\s*(.+)$/i.exec(stmt);
    if (t) {
      heading ??= clip(cleanText(t[1]), 120);
      continue;
    }
    if (/^autonumber\b/i.test(stmt)) {
      numbered = 1;
      continue;
    }
    // participant A, actor B as Bob (a person drawn as a pill), create participant C
    const who = /^(?:create\s+)?(participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(stmt);
    if (who) {
      const kind = /"type"\s*:\s*"(\w+)"/.exec(who[2])?.[1];
      const n = touch(who[2].replace(/@\{.*\}$/, ''));
      if (who[3]) n.text = clip(cleanText(who[3]), 200);
      if (who[1].toLowerCase() === 'actor' || kind === 'actor') n.shape = 'pill';
      else if (kind === 'database') n.shape = 'cylinder';
      continue;
    }
    const note = /^note\s+(?:(?:left|right)\s+of|over)\s+([^:]+?)\s*:\s*(.+)$/i.exec(stmt);
    if (note) {
      const over = note[1].split(',').map((s) => touch(s).id).slice(0, 2);
      edges.push({ note: clip(cleanText(note[2]), 300), over: over.length === 1 ? over[0] : over });
      continue;
    }
    // a block, a branch of it, and its end
    const block = /^(loop|alt|else|opt|par|and|critical|option|break)\b\s*(.*)$/i.exec(stmt);
    if (block) {
      const words = cleanText(block[2]);
      edges.push({ block: block[1].toLowerCase() as 'loop', ...(words ? { label: clip(words, 120) } : {}) });
      depth += /^(else|and|option)$/i.test(block[1]) ? 0 : 1;
      continue;
    }
    // (rect and box open blocks of their own, which aren't drawn: their ends are dropped too)
    if (/^(rect|box)\b/i.test(stmt)) {
      skipped.push(depth);
      continue;
    }
    if (/^end$/i.test(stmt)) {
      if (skipped.length && skipped[skipped.length - 1] === depth) skipped.pop();
      else if (depth > 0) {
        depth--;
        edges.push({ block: 'end' });
      }
      continue;
    }
    const busy = /^(activate|deactivate)\s+(.+)$/i.exec(stmt);
    if (busy) {
      const id = touch(busy[2]).id;
      edges.push(busy[1].toLowerCase() === 'activate' ? { activate: id } : { deactivate: id });
      continue;
    }
    if (/^(destroy|links?|properties|details)\b/i.test(stmt)) continue;
    const m = message.exec(stmt);
    if (m) {
      const way = SEQ_ARROWS.find((a) => a.mark === m[2])!;
      const [from, to] = [touch(m[1]), touch(m[4])];
      const words = m[5] ? cleanText(m[5]) : '';
      const label = clip(numbered ? `${numbered++}. ${words}`.trim() : words, 80);
      edges.push({ from: from.id, to: to.id, ...(label ? { label } : {}), ...(way.dashed ? { style: 'dashed' as const } : {}), ...(way.arrow ? { arrow: way.arrow } : {}) });
      // (+ sets the one it's sent to going; - is the sender answering, done)
      if (m[3] === '+') edges.push({ activate: to.id });
      if (m[3] === '-') edges.push({ deactivate: from.id });
      continue;
    }
    throw new Error(`Can't read this line of the sequence diagram: ${stmt}`);
  }
  if (!nodes.size) throw new Error('The sequence diagram has no participants.');
  return {
    kind: 'sequence',
    ...(heading ? { title: heading } : {}),
    nodes: [...nodes.values()].map((n) => (n.text === undefined && !n.shape ? n.id : { id: n.id, ...(n.text !== undefined ? { text: n.text } : {}), ...(n.shape ? { shape: n.shape } : {}) })),
    edges: edges.slice(0, 400),
  };
}

/**
 * A Mermaid mind map: each line a topic, under the one above it that's indented less, joined to it
 * by a plain line; the root drawn as a pill, a ((circle)) as an ellipse, a {{hexagon}} or a
 * )cloud( as a box. Read left to right.
 */
function specFromMermaidMindmap(text: string, title: string | undefined): DiagramSpec {
  let body = text.replace(/\r/g, '');
  const fm = /^\s*---\n[\s\S]*?\n---\n/.exec(body);
  if (fm) body = body.slice(fm[0].length);
  const raw = body.split('\n').map((l) => l.replace(/%%.*$/, '')).filter((l) => l.trim());
  const nodes: { id: string; text: string; shape?: Shape }[] = [];
  const edges: Link[] = [];
  const stack: { indent: number; id: string }[] = [];
  const used = new Set<string>();
  for (const line of raw.slice(1)) {
    const indent = line.length - line.trimStart().length;
    let t = line.trim();
    if (/^::icon\(/.test(t) || /^:::/.test(t)) continue;
    t = t.replace(/:::[\w-]+(\s+[\w-]+)*$/, '').trim();
    // id(shape text), or just the text
    const m = /^([\p{L}\p{N}_-]*)\s*(\(\(|\)\)|\(|\[|\{\{|\))(.*?)(\)\)|\(\(|\)|\]|\}\}|\()$/u.exec(t);
    const [id0, open, words] = m ? [m[1], m[2], m[3]] : ['', '', t];
    const shape: Shape | undefined = open === '((' ? 'ellipse' : open === '(' ? 'pill' : undefined;
    let id = clip(id0 || cleanText(words).replace(/\s+/g, '_').slice(0, 40) || `topic${nodes.length + 1}`, 80);
    for (let k = 2; used.has(id); k++) id = `${id0 || 'topic'}_${k}`;
    used.add(id);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1];
    nodes.push({ id, text: clip(cleanText(words.replace(/^["`]|["`]$/g, '')), 200), ...(shape ? { shape } : !parent ? { shape: 'pill' as const } : {}) });
    if (parent) edges.push({ from: parent.id, to: id, arrow: 'none' });
    stack.push({ indent, id });
  }
  if (!nodes.length) throw new Error('The mind map has no topics.');
  return {
    ...(title ? { title: clip(title, 120) } : {}),
    direction: 'right',
    nodes: nodes.map((n) => ({ id: n.id, ...(n.text && n.text !== n.id ? { text: n.text } : {}), ...(n.shape ? { shape: n.shape } : {}) })),
    edges,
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

// the shapes named in A@{ shape: ... } (some have several names); the rest are drawn as boxes
const NAMED_SHAPES: Record<string, Shape> = Object.fromEntries(
  (
    [
      ['pill', 'stadium terminal pill'],
      ['ellipse', 'circle circ sm-circ small-circle dbl-circ double-circle fr-circ framed-circle f-circ filled-circle cross-circ stop start'],
      ['diamond', 'diam diamond decision question'],
      ['cylinder', 'cyl cylinder db database h-cyl das horizontal-cylinder lin-cyl disk lined-cylinder'],
      ['document', 'doc document lin-doc lined-document docs documents st-doc stacked-document tag-doc tagged-document'],
      ['parallelogram', 'lean-r lean-right in-out lean-l lean-left out-in'],
      ['chevron', 'odd'],
      ['note', 'brace comment brace-l brace-r braces'],
    ] as [Shape, string][]
  ).flatMap(([shape, names]) => names.split(' ').map((n) => [n, shape])),
);

// an edge, with its words in either of Mermaid's two places: A -- words --> B, or A -->|words| B
// (an end may be an arrowhead, a circle or a cross: o--o and x--x mark both ends)
const LINK_WORDS = /^(<|o|x)?(--|==|-\.)\s+(.+?)\s+(-{2,}|={2,}|\.-)(>|o|x)?/;
const LINK = /^(<|o|x)?(-\.+-|-{2,}|={2,}|~{3,})(>|o|x)?(?:\s*\|([^|]*)\|)?/;

type Touch = (id: string, text?: string, shape?: Shape) => void;

/** A statement like `A[Start] --> B{Ok?} -->|yes| C & D`. */
function readChain(stmt: string, touch: Touch, edges: Link[], tag: (id: string, cls: string) => void) {
  let rest = stmt;
  const fail = () => new Error(`Can't read this line of the flowchart: ${stmt}`);
  const readNodes = (): string[] => {
    const ids: string[] = [];
    for (;;) {
      rest = rest.trimStart();
      const id = /^[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)*/u.exec(rest);
      if (!id) throw fail();
      rest = rest.slice(id[0].length);
      // ":::class" styles it: its colour may say a role
      const takeClass = () => {
        const c = /^:::([\w-]+)/.exec(rest);
        if (c) tag(id[0], c[1]), (rest = rest.slice(c[0].length));
      };
      takeClass();
      let text: string | undefined;
      let shape: Shape | undefined;
      // A@{ shape: diam, label: "Ok?" }: the newer way to say a node's shape
      const at = /^@\{((?:[^}"]|"[^"]*")*)\}/.exec(rest);
      if (at) {
        rest = rest.slice(at[0].length);
        for (const m of at[1].matchAll(/([\w-]+)\s*:\s*("[^"]*"|[^,]*)/g)) {
          const v = m[2].trim().replace(/^"|"$/g, '');
          if (m[1] === 'label') text = cleanText(v);
          if (m[1] === 'shape') shape = NAMED_SHAPES[v.toLowerCase()];
        }
      }
      for (const [open, close, s] of at ? [] : SHAPE_OPENERS) {
        if (!rest.startsWith(open)) continue;
        const inner = rest.slice(open.length);
        const quoted = /^\s*"([^"]*)"\s*/.exec(inner);
        const end = quoted ? (inner.slice(quoted[0].length).startsWith(close) ? quoted[0].length : -1) : inner.indexOf(close);
        if (end < 0) continue;
        text = cleanText(quoted ? quoted[1] : inner.slice(0, end));
        shape = s;
        rest = inner.slice(end + close.length);
        takeClass();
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
    // (A e1@--> B names the edge, for styling: dropped)
    rest = rest.trimStart().replace(/^[\w-]+@(?=[-=<~])/, '');
    const w = LINK_WORDS.exec(rest);
    const m = w ?? LINK.exec(rest);
    if (!m) throw fail();
    const words = w ? w[3] : m[4];
    const back = !!m[1];
    const tip = w ? w[5] : m[3];
    const dashed = m[0].includes('.');
    rest = rest.slice(m[0].length);
    const to = readNodes();
    // (A ~~~ B only places them: no edge is drawn)
    if (m[0].includes('~')) {
      from = to;
      continue;
    }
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
    // (a markdown string's emphasis, and Font Awesome icons, which have no place in plain words)
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a?: string, b?: string) => a ?? b ?? '')
    .replace(/(^|\s)[*_]([^*_\s][^*_]*?)[*_](?=\s|$)/g, '$1$2')
    .replace(/\bfa[bklrs]?:fa-[\w-]+\s*/g, '')
    .replace(/\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const clip = (s: string, max: number) => ([...s].length > max ? [...s].slice(0, max - 1).join('') + '…' : s);
