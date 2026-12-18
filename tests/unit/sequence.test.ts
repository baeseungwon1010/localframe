import { describe, expect, it } from 'vitest';
import { buildDiagram } from '../../src/diagram/build.ts';
import { lintDiagram } from '../../src/diagram/lint.ts';
import { readSpec } from '../../src/diagram/spec.ts';
import { linePoints } from '../../src/engine/geometry.ts';
import { apply } from '../../src/engine/math.ts';

const spec = {
  kind: 'sequence',
  title: 'Sign in',
  nodes: ['user: User', 'web: Web app', 'api: Auth API'],
  edges: [
    'user -> web: Sign in',
    'loop: Until it answers',
    'web -> api: POST /login',
    'api -> api: Check the hash',
    'end',
    'note api: Locks after 5 tries',
    'alt: OK',
    'api --> web: Token',
    'else: Wrong password',
    'api --> web: 401',
    'end',
  ],
};

describe('a sequence spec', () => {
  it('reads its messages, notes and blocks in order', () => {
    const d = readSpec(spec);
    expect(d.kind).toBe('sequence');
    expect(d.edges.map((e) => [e.from, e.to, e.dashed])).toEqual([
      ['user', 'web', false],
      ['web', 'api', false],
      ['api', 'api', false],
      ['api', 'web', true],
      ['api', 'web', true],
    ]);
    expect(d.steps).toEqual([
      { message: 0 },
      { open: 'loop', label: 'Until it answers' },
      { message: 1 },
      { message: 2 },
      { end: true },
      { note: 'Locks after 5 tries', over: ['api'] },
      { open: 'alt', label: 'OK' },
      { message: 3 },
      { branch: 'else', label: 'Wrong password' },
      { message: 4 },
      { end: true },
    ]);
  });

  it('says what is wrong with its blocks and notes', () => {
    expect(() => readSpec({ kind: 'sequence', nodes: ['a'], edges: ['end'] })).toThrow(/an "end" with no block open/);
    expect(() => readSpec({ kind: 'sequence', nodes: ['a'], edges: ['else: no'] })).toThrow(/none is open/);
    expect(() => readSpec({ nodes: ['a'], edges: ['note a: hi'] })).toThrow(/a note goes in a sequence/);
    expect(() => readSpec({ kind: 'sequence', nodes: ['a'], edges: ['note b: hi'] })).toThrow(/no node "b"/);
    // (a block left open closes at the end)
    expect(readSpec({ kind: 'sequence', nodes: ['a', 'b'], edges: ['opt', 'a -> b'] }).steps).toEqual([{ open: 'opt' }, { message: 0 }, { end: true }]);
  });

  it('draws the participants along the top and each message below the last', () => {
    const b = buildDiagram(spec);
    const boxes = ['user', 'web', 'api'].map((id) => b.doc.get(b.ids.nodes.get(id)!)!);
    // side by side, in order, their middles in line
    expect(boxes[0].x).toBeLessThan(boxes[1].x);
    expect(boxes[1].x).toBeLessThan(boxes[2].x);
    expect(new Set(boxes.map((n) => n.y + n.height / 2)).size).toBe(1);
    // each message lower than the one before, from one lifeline to the other
    const ends = b.ids.edges.map((id) => linePoints(b.doc.get(id)!).map((p) => apply(b.doc.world(id), p)));
    const tops = ends.map((p) => Math.min(...p.map((q) => q.y)));
    expect([...tops].sort((p, q) => p - q)).toEqual(tops);
    const middle = (n: (typeof boxes)[number]) => n.x + n.width / 2;
    expect(ends[0][0].x).toBeCloseTo(middle(boxes[0]));
    expect(ends[0].at(-1)!.x).toBeCloseTo(middle(boxes[1]));
    // the one to itself goes out to the right and back
    expect(Math.max(...ends[2].map((p) => p.x))).toBeGreaterThan(middle(boxes[2]) + 20);
    expect(ends[2][0].x).toBeCloseTo(ends[2].at(-1)!.x);
    // a frame round each block, holding its messages
    const frames = [...b.doc.all()].filter((n) => n.type === 'RECTANGLE' && /^(loop|alt):/.test(n.name));
    expect(frames.map((f) => f.name).sort()).toEqual(['alt: OK', 'loop: Until it answers']);
    const loop = frames.find((f) => f.name.startsWith('loop'))!;
    for (const k of [1, 2]) for (const p of ends[k]) expect(p.y > loop.y && p.y < loop.y + loop.height).toBe(true);
    expect(lintDiagram(b).issues.filter((i) => i.level === 'warn')).toEqual([]);
  });
});

describe('a busy participant', () => {
  it('has a bar on its lifeline, and messages meet it at its side', () => {
    const b = buildDiagram({ kind: 'sequence', nodes: ['a', 'b'], edges: ['a -> b: ask', 'activate b', 'b -> b: think', 'b --> a: answer', 'deactivate b'] });
    const bars = [...b.doc.all()].filter((n) => n.name === 'b busy');
    expect(bars).toHaveLength(1);
    const r = b.doc.worldBounds(bars[0].id);
    const ends = b.ids.edges.map((id) => linePoints(b.doc.get(id)!).map((p) => apply(b.doc.world(id), p)));
    // from the ask to the answer
    expect(r.y).toBeCloseTo(ends[0][0].y, 0);
    expect(r.y + r.height).toBeCloseTo(ends[2][0].y, 0);
    // the ask stops at the bar's left side, the answer leaves from it
    expect(ends[0].at(-1)!.x).toBeCloseTo(r.x, 0);
    expect(ends[2][0].x).toBeCloseTo(r.x, 0);
  });

  it('is said in a spec as activate and deactivate', () => {
    expect(readSpec({ kind: 'sequence', nodes: ['a'], edges: ['activate a', { deactivate: 'a' }] }).steps).toEqual([{ activate: 'a' }, { deactivate: 'a' }]);
    expect(() => readSpec({ nodes: ['a'], edges: ['activate a'] })).toThrow(/in a sequence/);
  });
});
