import { z } from 'zod';

/**
 * A diagram described by what it says, not where things go: boxes, what leads to what, which
 * boxes belong together and what each one is for. The layout, sizes and colours are worked out
 * from it (build.ts), so whoever writes one (a person or an AI) never places anything by hand.
 * See docs/diagram-spec.md.
 */

export const SHAPES = ['box', 'pill', 'ellipse', 'diamond', 'cylinder', 'document', 'chevron', 'parallelogram', 'bubble', 'note'] as const;
export const ROLES = ['default', 'primary', 'ok', 'warning', 'danger', 'muted', 'external'] as const;
/** A sequence's blocks: what opens one, what starts another branch of the one open, and its end. */
export const OPENS = ['loop', 'alt', 'opt', 'par', 'critical', 'break'] as const;
export const BRANCHES = ['else', 'and', 'option'] as const;
const BLOCKS = [...OPENS, ...BRANCHES, 'end'] as const;

const text = (max: number) => z.string().trim().min(1).max(max);

const NodeSpec = z.union([
  text(200),
  z
    .object({
      id: text(80),
      /** The words in the box; the id if left out. */
      text: z.string().trim().max(200).optional(),
      /** A smaller second line or two under the text. */
      note: z.string().trim().max(300).optional(),
      shape: z.enum(SHAPES).optional(),
      role: z.enum(ROLES).optional(),
      group: text(80).optional(),
    })
    .strict(),
]);

const EdgeSpec = z.union([
  text(300),
  z
    .object({
      from: text(80),
      to: text(80),
      label: z.string().trim().max(80).optional(),
      style: z.enum(['solid', 'dashed']).optional(),
      arrow: z.enum(['end', 'start', 'both', 'none']).optional(),
      head: z.enum(['filled', 'hollow']).optional(),
    })
    .strict(),
  // (in a sequence: a note over one participant, or across two, between messages)
  z
    .object({
      note: text(300),
      over: z.union([text(80), z.array(text(80)).min(1).max(2)]),
    })
    .strict(),
  // (in a sequence: a participant busy from here, and no longer)
  z.object({ activate: text(80) }).strict(),
  z.object({ deactivate: text(80) }).strict(),
  // (in a sequence: a block of messages, a loop or one of two ways, its branches, and its end)
  z
    .object({
      block: z.enum(BLOCKS),
      label: z.string().trim().max(120).optional(),
    })
    .strict(),
]);

const GroupSpec = z
  .object({
    id: text(80),
    title: z.string().trim().max(80).optional(),
    nodes: z.array(text(80)).max(200).optional(),
    role: z.enum(ROLES).optional(),
    /** The group this one is drawn inside (a subnet in a VPC, say). */
    in: text(80).optional(),
  })
  .strict();

export const DiagramSpecSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    subtitle: z.string().trim().max(240).optional(),
    /** A flow (boxes laid out by what leads to what), or a sequence (messages down the page in order). */
    kind: z.enum(['flow', 'sequence']).optional(),
    /** Which way the flow runs. */
    direction: z.enum(['right', 'down']).optional(),
    nodes: z.array(NodeSpec).min(1).max(200),
    edges: z.array(EdgeSpec).max(400).optional(),
    groups: z.array(GroupSpec).max(30).optional(),
  })
  .strict();

export type DiagramSpec = z.infer<typeof DiagramSpecSchema>;
export type Shape = (typeof SHAPES)[number];
export type Role = (typeof ROLES)[number];

export type SpecNode = { id: string; text: string; note?: string; shape: Shape; role: Role; group?: string };
export type SpecEdge = { from: string; to: string; label?: string; dashed: boolean; arrow: 'end' | 'start' | 'both' | 'none'; hollow?: boolean };
export type SpecGroup = { id: string; title?: string; role: Role; in?: string };
/** What a sequence says, in order: a message (by its edge), a note, a block opened, a branch, an end. */
export type SpecStep =
  | { message: number }
  | { note: string; over: string[] }
  | { open: (typeof OPENS)[number]; label?: string }
  | { branch: (typeof BRANCHES)[number]; label?: string }
  | { end: true }
  | { activate: string }
  | { deactivate: string };
export type Diagram = {
  title?: string;
  subtitle?: string;
  kind: 'flow' | 'sequence';
  direction: 'right' | 'down';
  nodes: SpecNode[];
  edges: SpecEdge[];
  groups: SpecGroup[];
  /** A sequence's messages, notes and blocks in order (none in a flow). */
  steps: SpecStep[];
};

/**
 * "a -> b: label", with -> (arrow), --> (dashed arrow), <-> (both ways), -- (no arrow), or <- and
 * <-- (the head on a, which still comes first).
 */
const EDGE = /^(.+?)\s*(<->|<--|<-|-->|->|--)\s*(.+?)(?:\s*:\s*(.*))?$/;
/** "note a: words", or "note a, b: words" across two (in a sequence). */
const NOTE = /^note\s+([^:]+?)\s*:\s*(.+)$/i;
/** "loop: every minute", "alt: paid", "else: declined", "end" (in a sequence). */
const BLOCK = new RegExp(`^(${BLOCKS.join('|')})\\b\\s*(?::\\s*(.*))?$`, 'i');

/** The keys each part of a spec takes, and words people (and AIs) reach for in their place. */
const KEYS: Record<string, { keys: string[]; like: Record<string, string> }> = {
  spec: { keys: ['title', 'subtitle', 'kind', 'direction', 'nodes', 'edges', 'groups'], like: { type: 'kind', diagram: 'kind', messages: 'edges', participants: 'nodes', name: 'title', layout: 'direction', rankdir: 'direction', links: 'edges', connections: 'edges', boxes: 'nodes', clusters: 'groups', subgraphs: 'groups' } },
  node: { keys: ['id', 'text', 'note', 'shape', 'role', 'group'], like: { label: 'text', name: 'text', title: 'text', description: 'note', subtitle: 'note', type: 'shape', kind: 'shape', color: 'role', style: 'role', parent: 'group', cluster: 'group' } },
  edge: { keys: ['from', 'to', 'label', 'style', 'arrow', 'head'], like: { source: 'from', target: 'to', text: 'label', name: 'label', dashed: 'style', type: 'style' } },
  group: { keys: ['id', 'title', 'nodes', 'role', 'in'], like: { text: 'title', label: 'title', name: 'title', children: 'nodes', members: 'nodes', parent: 'in', color: 'role' } },
};

type Issue = { code: string; path: PropertyKey[]; message: string; keys?: string[]; values?: unknown[]; errors?: Issue[][]; expected?: string };

/** One line per problem, saying what to write instead where it can. */
function explain(issues: Issue[], input: unknown, base: PropertyKey[] = []): string[] {
  const at = (path: PropertyKey[]) => path.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<PropertyKey, unknown>)[k] : undefined), input);
  const part = (path: PropertyKey[]) => {
    const top = path[0];
    if (path.length <= 1 && top === undefined) return 'spec';
    return top === 'nodes' ? 'node' : top === 'edges' ? 'edge' : top === 'groups' ? 'group' : 'spec';
  };
  const out: string[] = [];
  for (const i of issues) {
    const path = [...base, ...i.path];
    const where = path.join('.') || 'spec';
    if (i.code === 'invalid_union' && i.errors?.length) {
      // (a node or an edge is a string or an object: report the problems of the one that was written)
      const written = typeof at(path) === 'string' ? 'string' : 'object';
      const branch = i.errors.find((e) => !e.some((x) => x.code === 'invalid_type' && x.path.length === 0 && x.expected !== written)) ?? i.errors[i.errors.length - 1];
      out.push(...explain(branch, input, path));
      continue;
    }
    if (i.code === 'unrecognized_keys' && i.keys) {
      const k = KEYS[part(path)];
      for (const key of i.keys) {
        const instead = k?.like[key.toLowerCase()];
        out.push(`${where}: unknown key "${key}"${instead ? ` (did you mean "${instead}"?)` : ''}${k ? `; a ${part(path)} takes ${k.keys.join(', ')}` : ''}`);
      }
      continue;
    }
    if (i.code === 'invalid_value' && i.values) {
      out.push(`${where}: "${String(at(path))}" isn't one of ${i.values.map((v) => `"${String(v)}"`).join(', ')}`);
      continue;
    }
    out.push(`${where}: ${i.message}`);
  }
  return out;
}

/** Checks a spec and spells out its shorthands. Throws an Error naming every problem found. */
export function readSpec(input: unknown): Diagram {
  const parsed = DiagramSpecSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(explain(parsed.error.issues as unknown as Issue[], input).slice(0, 8).join('\n'));
  }
  const spec = parsed.data;
  const problems: string[] = [];
  const nodes: SpecNode[] = [];
  const byId = new Map<string, SpecNode>();
  for (const raw of spec.nodes) {
    // "id: Text" names a node and gives its words
    const n =
      typeof raw === 'string'
        ? (() => {
            const at = raw.indexOf(':');
            return at > 0 ? { id: raw.slice(0, at).trim(), text: raw.slice(at + 1).trim() } : { id: raw };
          })()
        : raw;
    if (byId.has(n.id)) problems.push(`nodes: "${n.id}" is listed twice`);
    const node: SpecNode = {
      id: n.id,
      // (a diamond given no words, "", is a bare branch point: drawn small and empty)
      text: ('text' in n && n.text) || ('text' in n && n.text === '' && 'shape' in n && n.shape === 'diamond' ? '' : n.id),
      ...('note' in n && n.note ? { note: n.note } : {}),
      shape: ('shape' in n && n.shape) || 'box',
      role: ('role' in n && n.role) || 'default',
      ...('group' in n && n.group ? { group: n.group } : {}),
    };
    byId.set(node.id, node);
    nodes.push(node);
  }

  const groups: SpecGroup[] = [];
  for (const g of spec.groups ?? []) {
    if (groups.some((o) => o.id === g.id)) problems.push(`groups: "${g.id}" is listed twice`);
    groups.push({ id: g.id, ...(g.title ? { title: g.title } : {}), role: g.role ?? 'muted', ...(g.in ? { in: g.in } : {}) });
    for (const id of g.nodes ?? []) {
      const n = byId.get(id);
      if (!n) problems.push(`groups.${g.id}: no node "${id}"`);
      else if (n.group && n.group !== g.id) problems.push(`node "${id}" is in two groups ("${n.group}" and "${g.id}")`);
      else n.group = g.id;
    }
  }
  for (const n of nodes) {
    if (n.group && !groups.some((g) => g.id === n.group)) groups.push({ id: n.group, title: n.group, role: 'muted' });
  }
  for (const g of groups) {
    if (!g.in) continue;
    if (!groups.some((o) => o.id === g.in)) problems.push(`groups.${g.id}: no group "${g.in}" to be in`);
    // (a group can't end up inside itself)
    const seen = new Set([g.id]);
    for (let at = groups.find((o) => o.id === g.in); at; at = at.in ? groups.find((o) => o.id === at!.in) : undefined) {
      if (seen.has(at.id)) {
        problems.push(`groups.${g.id}: is inside itself`);
        break;
      }
      seen.add(at.id);
    }
  }

  const kind = spec.kind ?? 'flow';
  const edges: SpecEdge[] = [];
  const steps: SpecStep[] = [];
  const note = (text: string, over: string[]) => {
    if (kind !== 'sequence') problems.push(`edges: a note goes in a sequence ("kind": "sequence"); in a flow, give the box a "note"`);
    for (const id of over) if (!byId.has(id)) problems.push(`edges: no node "${id}" for a note over`);
    steps.push({ note: text, over });
  };
  // (a participant busy, a bar on its lifeline, from one step to another)
  const mark = (on: boolean, who: string) => {
    const word = on ? 'activate' : 'deactivate';
    if (kind !== 'sequence') problems.push(`edges: "${word}" marks a participant busy, in a sequence ("kind": "sequence")`);
    if (!byId.has(who)) problems.push(`edges: no node "${who}" to ${word}`);
    steps.push(on ? { activate: who } : { deactivate: who });
  };
  let open = 0;
  const block = (word: string, label: string | undefined) => {
    const w = word.toLowerCase() as (typeof BLOCKS)[number];
    if (kind !== 'sequence') return problems.push(`edges: "${w}" opens a block of messages, in a sequence ("kind": "sequence")`);
    const words = label?.trim() ? { label: label.trim() } : {};
    if (w === 'end') {
      if (!open) return problems.push('edges: an "end" with no block open');
      open--;
      steps.push({ end: true });
    } else if ((BRANCHES as readonly string[]).includes(w)) {
      if (!open) return problems.push(`edges: "${w}" starts another branch of a block, but none is open`);
      steps.push({ branch: w as (typeof BRANCHES)[number], ...words });
    } else {
      open++;
      steps.push({ open: w as (typeof OPENS)[number], ...words });
    }
  };
  if (kind === 'sequence' && groups.length) problems.push('groups: a sequence has no groups (its participants are the nodes, left to right)');
  for (const raw of spec.edges ?? []) {
    let e: SpecEdge;
    // (a note, where the words before the colon aren't an edge)
    const n = typeof raw === 'string' ? NOTE.exec(raw) : null;
    if (n && !/<->|<--|<-|-->|->|--/.test(n[1])) {
      note(n[2].trim(), n[1].split(',').map((s) => s.trim()).filter(Boolean).slice(0, 2));
      continue;
    }
    if (typeof raw === 'object' && 'note' in raw) {
      note(raw.note, typeof raw.over === 'string' ? [raw.over] : raw.over);
      continue;
    }
    if (typeof raw === 'object' && 'block' in raw) {
      block(raw.block, raw.label);
      continue;
    }
    const busy = typeof raw === 'string' ? /^(activate|deactivate)\s+(\S.*)$/i.exec(raw) : null;
    if (busy) {
      mark(busy[1].toLowerCase() === 'activate', busy[2].trim());
      continue;
    }
    if (typeof raw === 'object' && 'activate' in raw) {
      mark(true, raw.activate);
      continue;
    }
    if (typeof raw === 'object' && 'deactivate' in raw) {
      mark(false, raw.deactivate);
      continue;
    }
    const b = typeof raw === 'string' && !/<->|<--|<-|-->|->|--/.test(raw) ? BLOCK.exec(raw) : null;
    if (b) {
      block(b[1], b[2]);
      continue;
    }
    if (typeof raw === 'string') {
      const m = EDGE.exec(raw);
      if (!m) {
        problems.push(`edges: can't read "${raw}" (write "a -> b" or "a -> b: label")`);
        continue;
      }
      const [, from, op, to, label] = m;
      e = { from, to, ...(label ? { label } : {}), dashed: op === '-->' || op === '<--', arrow: op === '<->' ? 'both' : op === '--' ? 'none' : op.startsWith('<-') ? 'start' : 'end' };
    } else {
      e = { from: raw.from, to: raw.to, ...(raw.label ? { label: raw.label } : {}), dashed: raw.style === 'dashed', arrow: raw.arrow ?? 'end', ...(raw.head === 'hollow' ? { hollow: true } : {}) };
    }
    for (const end of [e.from, e.to]) if (!byId.has(end)) problems.push(`edges: no node "${end}"`);
    if (kind === 'sequence') steps.push({ message: edges.length });
    edges.push(e);
  }
  // (blocks left open close at the end)
  for (; open > 0; open--) steps.push({ end: true });
  if (problems.length) throw new Error(problems.join('\n'));
  return {
    ...(spec.title ? { title: spec.title } : {}),
    ...(spec.subtitle ? { subtitle: spec.subtitle } : {}),
    kind,
    direction: spec.direction ?? 'right',
    nodes,
    edges,
    groups,
    steps,
  };
}

/** The groups a group is drawn inside, outermost first, ending with the group itself. */
export function groupPath(d: Pick<Diagram, 'groups'>, id: string | undefined): string[] {
  const out: string[] = [];
  for (let g = d.groups.find((o) => o.id === id); g && !out.includes(g.id); g = g.in ? d.groups.find((o) => o.id === g!.in) : undefined) out.unshift(g.id);
  return out;
}
