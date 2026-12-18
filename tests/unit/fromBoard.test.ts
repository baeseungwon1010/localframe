import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDiagram } from '../../src/diagram/build.ts';
import { specFromBoard } from '../../src/diagram/fromBoard.ts';
import { specFromMermaid } from '../../src/diagram/mermaid.ts';
import { readSpec } from '../../src/diagram/spec.ts';

/** What a spec says, without the names it gives things (they're made up again on the way back). */
function meaning(spec: unknown) {
  const d = readSpec(spec);
  const text = new Map(d.nodes.map((n) => [n.id, n.text]));
  const group = new Map(d.groups.map((g) => [g.id, g.title ?? g.id]));
  return {
    direction: d.direction,
    nodes: d.nodes.map((n) => [n.text, n.note ?? '', n.shape, n.role, n.group ? group.get(n.group) : '']).sort(),
    edges: d.edges.map((e) => [text.get(e.from), text.get(e.to), e.label ?? '', e.dashed, e.arrow, !!e.hollow]).sort(),
  };
}

const top = (b: ReturnType<typeof buildDiagram>) => b.doc.children(null);

describe('a board read back as a spec', () => {
  it('says what the spec it was drawn from said', () => {
    const spec = {
      title: 'Checkout',
      subtitle: 'From cart to receipt',
      direction: 'right' as const,
      groups: [{ id: 'pay', title: 'Payment', nodes: ['charge', 'ok'] }],
      nodes: [
        { id: 'cart', text: 'Cart', note: 'Up to 50 items', shape: 'pill' as const },
        { id: 'charge', text: 'Charge card', role: 'primary' as const },
        { id: 'ok', text: 'Paid?', shape: 'diamond' as const },
        { id: 'db', text: 'Orders', shape: 'cylinder' as const },
        { id: 'fail', text: 'Show error', role: 'danger' as const },
        { id: 'memo', text: 'Retries go through the queue', shape: 'note' as const },
      ],
      edges: ['cart -> charge: pay', 'charge -> ok', 'ok -> db: yes', 'ok --> fail: no', 'db <-> cart', 'memo -- charge'],
    };
    const b = buildDiagram(spec);
    const back = specFromBoard(b.doc, top(b));
    expect(back.title).toBe('Checkout');
    expect(back.subtitle).toBe('From cart to receipt');
    expect(meaning(back)).toEqual(meaning(spec));
    // and it draws again
    expect(() => buildDiagram(back)).not.toThrow();
  });

  it.each(readdirSync(join(import.meta.dirname, '../fixtures/diagrams')).filter((f) => f.endsWith('.json')))('round-trips %s', (f) => {
    const spec = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/diagrams', f), 'utf8'));
    const b = buildDiagram(spec);
    expect(meaning(specFromBoard(b.doc, top(b)))).toEqual(meaning(spec));
  });
});

describe('an arrowhead at the start', () => {
  it('stays there where it points up the page (a parent class), and turns round where it points down', () => {
    const spec = { direction: 'down' as const, nodes: ['Shape', 'Circle'], edges: [{ from: 'Shape', to: 'Circle', arrow: 'start' as const }] };
    const b = buildDiagram(spec);
    expect(meaning(specFromBoard(b.doc, top(b)))).toEqual(meaning(spec));
    // (the same line, the boxes swapped over: its head now points down, the way the flow goes)
    const [shape, circle] = ['Shape', 'Circle'].map((id) => b.doc.get(b.ids.nodes.get(id)!)!);
    b.doc.set({ ...shape, y: circle.y });
    b.doc.set({ ...circle, y: shape.y });
    expect(meaning(specFromBoard(b.doc, top(b))).edges).toEqual([['Circle', 'Shape', '', false, 'end', false]]);
  });
});

describe('a group inside another', () => {
  it('comes back inside it', () => {
    const spec = {
      direction: 'down' as const,
      nodes: ['main', 'cut', 'rc', 'test', 'tag'],
      edges: ['main -> cut', 'cut -> rc', 'rc -> test', 'test -> tag'],
      groups: [
        { id: 'release', title: 'Release', nodes: ['cut', 'tag'] },
        { id: 'qa', title: 'QA', nodes: ['rc', 'test'], in: 'release' },
      ],
    };
    const b = buildDiagram(spec);
    const back = specFromBoard(b.doc, [...b.doc.all()].filter((n) => n.parentId === null).map((n) => n.id));
    expect(back.groups).toEqual([
      { id: 'release', title: 'Release' },
      { id: 'qa', title: 'QA', in: 'release' },
    ]);
  });
});

describe('a note of several lines', () => {
  it('comes back with its lines', () => {
    const spec = { nodes: [{ id: 'user', text: 'USER', note: 'id (PK)\nemail (UK)\nname' }], edges: [] };
    const b = buildDiagram(spec);
    expect(meaning(specFromBoard(b.doc, top(b))).nodes[0][1]).toBe('id (PK)\nemail (UK)\nname');
  });
});

describe('a hollow arrowhead', () => {
  it('comes back as a hollow head', () => {
    const spec = { direction: 'down', nodes: ['Shape', 'Circle'], edges: [{ from: 'Shape', to: 'Circle', arrow: 'start', head: 'hollow', label: 'extends' }] };
    const b = buildDiagram(spec);
    expect(meaning(specFromBoard(b.doc, top(b)))).toEqual(meaning(spec));
  });
});

describe('a sequence', () => {
  it.each(['k-seq.json', 'j-seq.mmd'])('comes back as one, its steps in order: %s', (f) => {
    const body = readFileSync(join(import.meta.dirname, '../fixtures/diagrams', f), 'utf8');
    const spec = f.endsWith('.mmd') ? specFromMermaid(body) : JSON.parse(body);
    const b = buildDiagram(spec);
    const back = specFromBoard(b.doc, top(b));
    const [d, e] = [readSpec(spec), readSpec(back)];
    expect(e.kind).toBe('sequence');
    expect(e.title).toBe(d.title);
    const text = (x: typeof d) => new Map(x.nodes.map((n) => [n.id, n.text]));
    const say = (x: typeof d) =>
      x.steps.map((s) =>
        'message' in s
          ? [text(x).get(x.edges[s.message].from), text(x).get(x.edges[s.message].to), x.edges[s.message].label ?? '', x.edges[s.message].dashed, x.edges[s.message].arrow]
          : 'note' in s
            ? ['note', s.note, s.over.map((id) => text(x).get(id))]
            : 'activate' in s
              ? ['activate', text(x).get(s.activate)]
              : 'deactivate' in s
                ? ['deactivate', text(x).get(s.deactivate)]
                : s,
      );
    expect(say(e)).toEqual(say(d));
    expect(e.nodes.map((n) => [n.text, n.shape])).toEqual(d.nodes.map((n) => [n.text, n.shape]));
  });
});
