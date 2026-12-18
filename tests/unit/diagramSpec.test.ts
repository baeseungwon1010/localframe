import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ExportedFileSchema, validateTree } from '../../shared/schema.ts';
import { buildDiagram, buildWith } from '../../src/diagram/build.ts';
import { settleLine } from '../../src/engine/connectors.ts';
import { linePoints } from '../../src/engine/geometry.ts';
import { apply } from '../../src/engine/math.ts';
import { lintDiagram } from '../../src/diagram/lint.ts';
import { readSpec } from '../../src/diagram/spec.ts';
import { specFromMermaid } from '../../src/diagram/mermaid.ts';

const flow = {
  title: 'Checkout',
  groups: [{ id: 'pay', title: 'Payment', nodes: ['card', 'charge'] }],
  nodes: ['cart: Cart', { id: 'card', text: 'Card details', note: 'Number, expiry, CVC' }, 'charge: Charge', { id: 'ok', text: 'Paid', role: 'ok' }, { id: 'fail', text: 'Declined', role: 'danger' }],
  edges: ['cart -> card: Pay', 'card -> charge', 'charge -> ok: approved', 'charge -> fail: declined', 'fail --> card: try again'],
};

describe('diagram specs', () => {
  it('spell out their shorthands', () => {
    const d = readSpec(flow);
    expect(d.direction).toBe('right');
    expect(d.nodes[0]).toEqual({ id: 'cart', text: 'Cart', shape: 'box', role: 'default' });
    expect(d.nodes[1].group).toBe('pay');
    expect(d.edges[4]).toEqual({ from: 'fail', to: 'card', label: 'try again', dashed: true, arrow: 'end' });
    expect(readSpec({ nodes: ['a', 'b'], edges: ['a <-> b', 'a -- b'] }).edges.map((e) => e.arrow)).toEqual(['both', 'none']);
  });

  it('say everything that is wrong at once', () => {
    expect(() => readSpec({ nodes: ['a', 'a'], edges: ['a -> nowhere', 'what'] })).toThrow(/listed twice[\s\S]*no node "nowhere"[\s\S]*can't read "what"/);
    expect(() => readSpec({ nodes: [] })).toThrow(/nodes/);
  });

  it('build a file that imports, laid out along the flow with nothing overlapping', () => {
    const b = buildDiagram(flow);
    const file = ExportedFileSchema.parse(b.file);
    expect(validateTree(file.nodes, file.pages)).toBeNull();
    const box = (id: string) => b.doc.get(b.ids.nodes.get(id)!)!;
    // left to right, the loop back doesn't push the card after the failure
    expect(box('cart').x).toBeLessThan(box('card').x);
    expect(box('card').x).toBeLessThan(box('charge').x);
    expect(box('charge').x).toBeLessThan(box('ok').x);
    // every edge is bound to its boxes, and the fan of outcomes has its words on its own stretch
    const lines = b.ids.edges.map((id) => b.doc.get(id)!);
    expect(lines.every((l) => l.startBind && l.endBind && l.elbow)).toBe(true);
    expect(lines[2].labelAt).toBeGreaterThan(0.5);
    // the group frame holds its boxes
    const frame = b.doc.get(b.ids.groups.get('pay')!)!;
    for (const id of ['card', 'charge']) {
      const n = box(id);
      expect(n.x).toBeGreaterThan(frame.x);
      expect(n.x + n.width).toBeLessThan(frame.x + frame.width);
    }
    const lint = lintDiagram(b);
    expect(lint.issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('flag what a reader would trip over', () => {
    const chain = Array.from({ length: 14 }, (_, i) => `n${i}: Step number ${i + 1}`);
    const long = lintDiagram(buildDiagram({ nodes: chain, edges: chain.slice(1).map((_, i) => `n${i} -> n${i + 1}`) }));
    expect(long.issues.map((i) => i.code)).toContain('tiny-text');
    const busy = lintDiagram(
      buildDiagram({
        nodes: [
          { id: 'a', text: 'A box that tries to say far too much in its one line of text', role: 'primary' },
          { id: 'b', role: 'danger' },
          { id: 'c', role: 'ok' },
          { id: 'd', role: 'warning' },
          { id: 'e', role: 'external' },
        ],
      }),
    );
    expect(busy.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['long-text', 'too-much-colour']));
  });
});

describe('diagram specs in the app', () => {
  it('are told apart from localframe files', async () => {
    const { isDiagramSpec } = await import('../../src/ui/diagramFile.ts');
    expect(isDiagramSpec(flow)).toBe(true);
    expect(isDiagramSpec(buildDiagram(flow).file)).toBe(false);
    expect(isDiagramSpec({ nodes: [{ id: 'a', type: 'RECTANGLE' }] })).toBe(false);
    expect(isDiagramSpec([flow])).toBe(false);
  });

  it('come in links, plain or packed', async () => {
    const { readDiagramLink } = await import('../../src/ui/shareLink.ts');
    expect(await readDiagramLink(encodeURIComponent(JSON.stringify(flow)))).toEqual(flow);
    const { deflateRawSync } = await import('node:zlib');
    const packed = `v1.${deflateRawSync(JSON.stringify(flow)).toString('base64url')}`;
    expect(await readDiagramLink(packed)).toEqual(flow);
    await expect(readDiagramLink('%7Bnope')).rejects.toThrow(/diagram link/);
  });
});

describe('diagram layout, from what agents ran into', () => {
  const box = (b: ReturnType<typeof buildDiagram>, id: string) => b.doc.get(b.ids.nodes.get(id)!)!;

  it('keeps boxes out of groups they are not in', () => {
    const b = buildDiagram({
      groups: [{ id: 'core', nodes: ['auth', 'orders', 'catalog'] }, { id: 'data', nodes: ['users', 'db'] }],
      nodes: ['client', 'gw', 'auth', 'orders', 'catalog', 'users', 'db', 'pay'],
      edges: ['client <-> gw', 'gw <-> auth', 'gw <-> orders', 'gw <-> catalog', 'auth <-> users', 'orders <-> db', 'catalog <-> db', 'orders <-> pay', 'users <-> db'],
    });
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('box-in-group');
    const frame = b.doc.get(b.ids.groups.get('data')!)!;
    const pay = box(b, 'pay');
    const inside = pay.x < frame.x + frame.width && frame.x < pay.x + pay.width && pay.y < frame.y + frame.height && frame.y < pay.y + pay.height;
    expect(inside).toBe(false);
  });

  it("doesn't let a plain line push a box down a step", () => {
    const b = buildDiagram({ direction: 'down', nodes: ['lead', 'a', 'b', 'c'], edges: ['lead -> a', 'lead -> b', 'lead -> c', 'a -- b: pairs', 'b -- c'] });
    expect(new Set(['a', 'b', 'c'].map((id) => box(b, id).y)).size).toBe(1);
  });

  it('puts words on edges where no box or other words hide them', async () => {
    const { labelNode } = await import('../../src/engine/labels.ts');
    const { apply } = await import('../../src/engine/math.ts');
    const b = buildDiagram({
      direction: 'down',
      nodes: ['created', 'paid', 'shipped', 'cancelled', 'delivered'],
      edges: ['created -> paid: payment ok', 'paid --> created: payment failed', 'paid -> shipped: ship', 'paid -> cancelled: cancel before ship', 'shipped --> paid: returned to sender', 'shipped -> delivered: delivered'],
    });
    const words = b.ids.edges.map((id) => {
      const line = b.doc.get(id)!;
      const ln = labelNode(line)!;
      const c = apply(b.doc.world(id), { x: ln.x + ln.width / 2, y: ln.y + ln.height / 2 });
      return { x: c.x - ln.width / 2, y: c.y - ln.height / 2, width: ln.width, height: ln.height };
    });
    const boxes = [...b.ids.nodes.values()].map((id) => b.doc.get(id)!);
    const hits = (a: { x: number; y: number; width: number; height: number }, o: typeof a) => a.x < o.x + o.width && o.x < a.x + a.width && a.y < o.y + o.height && o.y < a.y + a.height;
    for (const w of words) expect(boxes.some((o) => hits(w, o))).toBe(false);
    words.forEach((w, i) => words.slice(i + 1).forEach((o) => expect(hits(w, o)).toBe(false)));
  });

  it('flags two edges drawn on the same path', () => {
    // (two with words are drawn apart now, each from its own point: without words they still share one)
    const lint = lintDiagram(buildDiagram({ nodes: ['a', 'b'], edges: ['a -- b', 'a -- b'] }));
    expect(lint.issues.map((i) => i.code)).toContain('same-path');
    expect(lintDiagram(buildDiagram({ nodes: ['a', 'b'], edges: ['a -> b: send', 'b --> a: retry'] })).issues.map((i) => i.code)).not.toContain('same-path');
  });
});

describe('arrowheads on one side of a box', () => {
  it('are spread along it, not merged', () => {
    const b = buildDiagram({ nodes: ['a', 'b', 'c', 'db'], edges: ['a -> db', 'b -> db', 'c -> db'] });
    const ats = b.ids.edges.map((id) => b.doc.get(id)!.endBind!.at);
    expect(new Set(ats).size).toBe(3);
    // a fan out without arrowheads at its start keeps its shared trunk
    const fan = buildDiagram({ nodes: ['lead', 'x', 'y'], edges: ['lead -> x', 'lead -> y'] });
    expect(fan.ids.edges.map((id) => fan.doc.get(id)!.startBind!.at)).toEqual([undefined, undefined]);
    // but a start with an arrowhead doesn't share its point with another edge
    const mixed = buildDiagram({ nodes: ['browser', 'app', 'auth'], edges: ['browser -> app: code', 'browser <-> auth: login / redirect'] });
    expect(new Set(mixed.ids.edges.map((id) => mixed.doc.get(id)!.startBind!.at)).size).toBe(2);
  });

  it('flags words on an edge that wrap', () => {
    const lint = lintDiagram(buildDiagram({ nodes: ['a', 'b'], edges: ['a -> b: request with a token and the user data'] }));
    expect(lint.issues.map((i) => i.code)).toContain('long-edge-label');
    expect(lintDiagram(buildDiagram({ nodes: ['a', 'b'], edges: ['a -> b: token'] })).issues.map((i) => i.code)).not.toContain('long-edge-label');
  });
});

describe('parallel groups', () => {
  it('get frames of their own', () => {
    const b = buildDiagram({
      groups: [{ id: 'ingest', title: 'Ingest', nodes: ['docs', 'chunk', 'embed', 'store'] }, { id: 'retrieve', title: 'Retrieve', nodes: ['ask', 'embedq', 'search'] }],
      nodes: ['docs', 'chunk', 'embed', 'store', 'ask', 'embedq', 'search', 'answer'],
      edges: ['docs -> chunk', 'chunk -> embed', 'embed -> store', 'ask -> embedq', 'embedq -> search', 'store -> search', 'search -> answer'],
    });
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('group-overlap');
  });
});

describe('a diagram going down', () => {
  it('is one straight column of even boxes, with no room kept for words it has none of', () => {
    const steps = ['push: Push', { id: 'install', text: 'Checkout & install', note: 'npm ci' }, 'lint: Lint', 'test: Unit tests'];
    const b = buildDiagram({ direction: 'down', nodes: steps, edges: ['push -> install', 'install -> lint', 'lint -> test'] });
    const boxes = ['push', 'install', 'lint', 'test'].map((id) => b.doc.get(b.ids.nodes.get(id)!)!);
    expect(new Set(boxes.map((n) => n.width)).size).toBe(1);
    expect(new Set(boxes.map((n) => n.x + n.width / 2)).size).toBe(1);
    const gaps = boxes.slice(1).map((n, i) => n.y - (boxes[i].y + boxes[i].height));
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1);
  });
});

describe('edges in a grouped diagram', () => {
  it('go round boxes in their way instead of through them', () => {
    const b = buildDiagram({
      direction: 'down',
      groups: [{ id: 'core', nodes: ['auth', 'orders', 'catalog'] }, { id: 'data', nodes: ['users', 'db'] }],
      nodes: ['client', 'gw', 'auth', 'orders', 'catalog', 'users', 'db', 'pay'],
      edges: ['client <-> gw', 'gw <-> auth', 'gw <-> orders', 'gw <-> catalog', 'auth <-> users', 'orders <-> db', 'catalog <-> db', 'orders <-> pay', 'users <-> db'],
    });
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('edge-through-box');
    // and still when routed again in the app, with the frames there (a box moved, say)
    for (const id of b.ids.edges) b.doc.set(settleLine(b.doc, b.doc.get(id)!));
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('edge-through-box');
  });
});

describe('a decision', () => {
  it('wraps a long question instead of growing very wide', () => {
    const b = buildDiagram({ nodes: [{ id: 'q', text: 'Is the deadline for this change this week?', shape: 'diamond' }] });
    const q = b.doc.get(b.ids.nodes.get('q')!)!;
    expect(q.width).toBeLessThanOrEqual(340);
    expect(lintDiagram(b).issues.filter((i) => i.level === 'error')).toEqual([]);
  });
});

describe('a loop back', () => {
  it('goes round the side its box is on, not across the branch beside it', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['see', { id: 'need', shape: 'diamond' }, 'test', 'rx'],
      edges: ['see -> need', 'need -> test: yes', 'need -> rx: no', 'test --> see: results'],
    });
    const loop = b.doc.get(b.ids.edges[3])!;
    expect([loop.startBind!.anchor, loop.endBind!.anchor]).toEqual(['left', 'left']);
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('crossings');
  });
});

describe('a decision', () => {
  it('sends its two answers out of its side points', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: [{ id: 'q', shape: 'diamond' }, 'a', 'b'],
      edges: ['q -> a: yes', 'q -> b: no'],
    });
    const anchors = b.ids.edges.map((id) => b.doc.get(id)!.startBind!.anchor).sort();
    expect(anchors).toEqual(['left', 'right']);
    expect(lintDiagram(b).issues.filter((i) => i.level !== 'info')).toEqual([]);
  });
});

describe('group titles', () => {
  it('are not drawn over by an edge passing the group', () => {
    const b = buildDiagram({
      direction: 'right',
      groups: [
        { id: 'app', title: 'Your app', nodes: ['server'] },
        { id: 'prov', title: 'Provider', nodes: ['auth', 'api'] },
      ],
      nodes: ['browser', 'server', 'auth', 'api'],
      edges: ['browser <-> auth: login / redirect', 'browser -> server: code', 'server <-> auth: secret / token', 'server <-> api: token / data'],
    });
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('edge-over-title');
  });
});

describe('edges across one gap', () => {
  const spec = {
    direction: 'down' as const,
    groups: [{ id: 'data', title: 'Data', nodes: ['cache', 'db'] }],
    nodes: ['svc', 'pod1', 'pod2', 'side', 'cache', 'db'],
    edges: ['svc -> pod1', 'svc -> pod2', 'pod1 -- side', 'pod2 <-> cache', 'pod1 <-> cache: get / hit', 'pod1 -> db: on miss', 'pod2 -> db'],
  };
  it('each get a lane, clear of the frames, so none read as one', () => {
    const b = buildDiagram(spec);
    const codes = lintDiagram(b).issues.map((i) => i.code);
    expect(codes).not.toContain('shared-run');
    expect(codes).not.toContain('edge-over-title');
  });
  it('and a box tied on by a plain line sits beside its partner', () => {
    const b = buildDiagram(spec);
    const [side, pod1] = ['side', 'pod1'].map((id) => b.doc.get(b.ids.nodes.get(id)!)!);
    expect(side.y).toBe(pod1.y);
  });
});

describe('runs along a frame', () => {
  const spec = {"title": "수강신청 흐름", "subtitle": "학생이 과목을 담고 확정하기까지", "direction": "down", "groups": [{"id": "pre", "title": "사전 준비", "nodes": ["login", "basket"]}, {"id": "reg", "title": "수강신청 기간", "nodes": ["queue", "pick", "seat", "credit", "confirm", "wait"]}, {"id": "after", "title": "정정 기간", "nodes": ["drop"]}], "nodes": [{"id": "student", "text": "학생", "shape": "ellipse"}, "login: 포털 로그인", {"id": "basket", "text": "장바구니 담기", "note": "최대 24학점"}, {"id": "queue", "text": "접속 대기열", "role": "warning"}, "pick: 과목 선택", {"id": "seat", "text": "여석 있음?", "shape": "diamond"}, {"id": "credit", "text": "학점 초과?", "shape": "diamond"}, {"id": "confirm", "text": "신청 확정", "role": "ok"}, {"id": "sis", "text": "학사 DB", "shape": "cylinder"}, {"id": "wait", "text": "대기 신청", "role": "muted"}, {"id": "drop", "text": "과목 취소/변경"}], "edges": ["student -> login", "login -> basket", "basket -> queue: 신청 시작", "queue -> pick", "pick -> seat", "seat -> credit: 예", "seat -> wait: 아니오", "credit -> confirm: 아니오", "credit --> pick: 예, 다른 과목", "confirm <-> sis: 저장 / 결과", "confirm -> drop", "drop --> pick: 다시 선택"]};
  it('are moved off its dashed side, so the edge stays visible', () => {
    const b = buildDiagram(spec);
    const frames = [...b.ids.groups.values()].map((id) => b.doc.get(id)!);
    for (const id of b.ids.edges) {
      const line = b.doc.get(id)!;
      const m = b.doc.world(id);
      const pts = linePoints(line).map((p) => apply(m, p));
      for (let k = 0; k + 1 < pts.length; k++) {
        const [p, q] = [pts[k], pts[k + 1]];
        if (Math.abs(p.x - q.x) > 0.5 || Math.abs(p.y - q.y) < 24) continue;
        for (const f of frames) {
          const overlap = Math.min(Math.max(p.y, q.y), f.y + f.height) - Math.max(Math.min(p.y, q.y), f.y);
          if (overlap < 24) continue;
          for (const side of [f.x, f.x + f.width]) expect(Math.abs(p.x - side), line.name).toBeGreaterThanOrEqual(10);
        }
      }
    }
  });
});

describe('box sizes', () => {
  it('are even, so a straight edge between two middles has no half-pixel kink', () => {
    const b = buildDiagram({ direction: 'down', nodes: ['a: Try it again', { id: 'q', text: 'Is it a bug?', shape: 'diamond' }, { id: 'e', text: 'Start here', shape: 'ellipse' }], edges: ['e -> a', 'a -> q'] });
    for (const id of b.ids.nodes.values()) {
      const n = b.doc.get(id)!;
      expect(n.width % 2, n.name).toBe(0);
      expect(n.height % 2, n.name).toBe(0);
    }
  });
});

describe('ends on a diamond', () => {
  it('touch its outline, not the box around it', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['a', { id: 'q', text: 'Result?', shape: 'diamond' }, 'x', 'y', 'z', 'w'],
      edges: ['a -> q', 'q -> x: one', 'q -> y: two', 'q -> z: three', 'q -> w: four'],
    });
    const q = b.doc.get(b.ids.nodes.get('q')!)!;
    const [cx, cy] = [q.x + q.width / 2, q.y + q.height / 2];
    for (const id of b.ids.edges.slice(1)) {
      const m = b.doc.world(id);
      const start = apply(m, linePoints(b.doc.get(id)!)[0]);
      expect(Math.abs(start.x - cx) / (q.width / 2) + Math.abs(start.y - cy) / (q.height / 2)).toBeCloseTo(1, 1);
    }
  });
});

describe('a store only one box uses', () => {
  it('sits beside that box, not a step further on', () => {
    const b = buildDiagram({ direction: 'down', nodes: ['see', 'tests', { id: 'lab', shape: 'cylinder' }, 'result'], edges: ['see -> tests', 'tests <-> lab: order / results', 'tests -> result'] });
    const [tests, lab] = ['tests', 'lab'].map((id) => b.doc.get(b.ids.nodes.get(id)!)!);
    expect(lab.y + lab.height / 2).toBeCloseTo(tests.y + tests.height / 2, 0);
  });
});

describe('a box beside another in one step', () => {
  it('is joined straight across, and a loop back to the box goes round its other side', () => {
    const b = buildDiagram({ direction: 'down', nodes: ['agent', { id: 'crm', shape: 'cylinder' }, 'q', 'bug'], edges: ['agent <-> crm', 'agent -> q', 'q -> bug', 'bug --> agent: fixed'] });
    const [toCrm, , , loop] = b.ids.edges.map((id) => b.doc.get(id)!);
    expect(toCrm.startBind!.anchor).toBe('right');
    // (round the side the store sits on, it would squeeze in between the two)
    expect(loop.endBind!.anchor).toBe('left');
    // straight across: both ends of the edge to the store at one height
    const m = b.doc.world(toCrm.id);
    const pts = linePoints(toCrm).map((p) => apply(m, p));
    expect(pts.length).toBe(2);
  });
});

describe('a chain of steps', () => {
  it('runs straight even when its boxes are different shapes', () => {
    const b = buildDiagram({
      direction: 'right',
      nodes: ['a', { id: 'q', shape: 'diamond' }, 'fix', { id: 'merge', shape: 'cylinder' }, { id: 'tag', shape: 'chevron' }, { id: 'deploy', shape: 'parallelogram' }],
      edges: ['a -> q', 'q -> fix: no', 'q -> merge: yes', 'merge -> tag', 'tag -> deploy'],
    });
    const mid = (id: string) => {
      const n = b.doc.get(b.ids.nodes.get(id)!)!;
      return n.y + n.height / 2;
    };
    expect(mid('tag')).toBe(mid('merge'));
    expect(mid('deploy')).toBe(mid('merge'));
  });
});

describe('two boxes joined in one step', () => {
  it('sit side by side, so the edge between them is short', () => {
    const b = buildDiagram({ direction: 'right', nodes: ['gw', 'pay', 'users', 'orders', 'db'], edges: ['gw -> pay', 'gw -> users', 'gw -> orders', 'pay -> db', 'users -> db', 'orders -> db', 'orders -- pay'] });
    const pts = (id: string) => {
      const l = b.doc.get(id)!;
      return linePoints(l).map((p) => apply(b.doc.world(id), p));
    };
    const joined = pts(b.ids.edges[6]);
    expect(joined.length).toBe(2);
  });
});

describe('a chain with a loop back along it', () => {
  it('still runs straight', () => {
    const b = buildDiagram({ direction: 'down', nodes: ['send', 'enter', { id: 'valid', shape: 'diamond' }, 'done'], edges: ['send -> enter', 'enter -> valid', 'valid --> enter: no, retry', 'valid -> done: yes'] });
    const mid = (id: string) => {
      const n = b.doc.get(b.ids.nodes.get(id)!)!;
      return n.x + n.width / 2;
    };
    expect(mid('valid')).toBe(mid('enter'));
    expect(mid('done')).toBe(mid('enter'));
  });
});

describe('a group inside another', () => {
  it('is drawn inside it, round its own boxes', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['main', 'cut', 'rc', 'test', 'tag'],
      edges: ['main -> cut', 'cut -> rc', 'rc -> test', 'test -> tag'],
      groups: [
        { id: 'release', title: 'Release', nodes: ['cut', 'tag'] },
        { id: 'qa', title: 'QA', nodes: ['rc', 'test'], in: 'release' },
      ],
    });
    const frame = (g: string) => b.doc.get(b.ids.groups.get(g)!)!;
    const [outer, inner] = [frame('release'), frame('qa')];
    expect(inner.x).toBeGreaterThan(outer.x);
    expect(inner.y).toBeGreaterThan(outer.y);
    expect(inner.x + inner.width).toBeLessThan(outer.x + outer.width);
    expect(inner.y + inner.height).toBeLessThan(outer.y + outer.height);
    // drawn behind the inner one
    expect((outer.order ?? '') < (inner.order ?? '')).toBe(true);
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('group-overlap');
  });

  it('must be in a group there is', () => {
    expect(() => buildDiagram({ nodes: ['a'], groups: [{ id: 'g', nodes: ['a'], in: 'nope' }] })).toThrow(/no group "nope"/);
    expect(() => buildDiagram({ nodes: ['a'], groups: [{ id: 'g', nodes: ['a'], in: 'h' }, { id: 'h', in: 'g' }] })).toThrow(/inside itself/);
  });
});

describe('words no edge leaves room for', () => {
  it('get room: the other edge moves off them', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['draft', 'review', 'rejected', 'approved', 'published', 'archived'],
      edges: [
        'draft <-> review: submit / request changes',
        'review -> rejected: reject',
        'rejected --> draft: rework',
        'review -> approved: approve',
        'approved <-> published: publish / unpublish',
        'approved --> draft: edit',
        'published <-> archived: archive / restore',
        'rejected -> archived: archive',
        'draft -> archived: discard',
      ],
    });
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('edge-over-words');
  });
});

describe("a decision's answer under it", () => {
  it('goes straight on from the far point when the other answer is off to a side', () => {
    const spec = JSON.parse(`{
      "direction": "down",
      "nodes": ["cart", "address", {"id": "stock", "text": "In stock?", "shape": "diamond"}, "backorder", "pay",
        {"id": "payok", "text": "Payment ok?", "shape": "diamond"}, {"id": "fraud", "text": "Fraud check passed?", "shape": "diamond"},
        "review", "confirm", "email", "cancel"],
      "edges": ["cart -> address", "address -> stock", "stock -> pay: yes", "stock -> backorder: no", "backorder --> cart: edit cart",
        "pay -> payok", "payok -> fraud: yes", "payok --> pay: declined, retry", "fraud -> confirm: yes", "fraud -> review: unsure",
        "review -> confirm: approved", "review -> cancel: rejected", "backorder -> confirm: accepted", "confirm -> email"]
    }`);
    const b = buildDiagram(spec);
    const line = [...b.doc.all()].find((n) => n.type === 'LINE' && n.startBind?.nodeId === b.ids.nodes.get('fraud') && n.endBind?.nodeId === b.ids.nodes.get('review'))!;
    expect(line.startBind!.anchor).toBe('bottom');
  });
});

describe('a decision with four answers', () => {
  it('sends the two between from its far point, together', () => {
    const b = buildDiagram({
      direction: 'right',
      nodes: ['triage', { id: 'sev', text: 'Severity?', shape: 'diamond' }, 'war', 'team', 'ticket', 'tune'],
      edges: ['triage -> sev', 'sev -> war: SEV1', 'sev -> team: SEV2', 'sev -> ticket: SEV3', 'sev -> tune: false alarm'],
    });
    const sev = b.ids.nodes.get('sev');
    const outs = [...b.doc.all()].filter((n) => n.type === 'LINE' && n.startBind?.nodeId === sev).map((n) => n.startBind!);
    expect(outs.map((s) => s.anchor).sort()).toEqual(['bottom', 'right', 'right', 'top']);
    for (const s of outs.filter((s) => s.anchor === 'right')) expect(s.at ?? 0.5).toBe(0.5);
  });
});

describe('a loop with a dashed edge in it', () => {
  it('turns the dashed edge round, not a solid one', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['hotfix', 'main', 'cut', 'test', 'tag'],
      edges: ['hotfix --> tag', 'main -> cut', 'cut -> test', 'test -> tag: yes', 'tag --> main: backport'],
    });
    const y = (id: string) => b.doc.get(b.ids.nodes.get(id)!)!.y;
    expect(y('main')).toBeLessThan(y('cut'));
    expect(y('test')).toBeLessThan(y('tag'));
  });
});

describe('a box in a chain with a box beside it', () => {
  it('stays under the box before it: the one beside moves over', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['cut', 'rc', 'hotfix', { id: 'test', text: 'Tests pass?', shape: 'diamond' }, 'tag', 'fix'],
      edges: ['cut -> rc', 'rc -> test', 'test -> tag: yes', 'test -> fix: no', 'fix -> rc', 'hotfix --> tag'],
      groups: [
        { id: 'release', nodes: ['cut', 'tag'] },
        { id: 'qa', nodes: ['rc', 'test', 'fix'], in: 'release' },
      ],
    });
    const mid = (id: string) => {
      const n = b.doc.get(b.ids.nodes.get(id)!)!;
      return n.x + n.width / 2;
    };
    expect(Math.abs(mid('test') - mid('rc'))).toBeLessThan(1);
  });
});

describe('a loop between two groups', () => {
  it('stays off their frames', () => {
    const spec = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/diagrams/d-sugang.json'), 'utf8'));
    expect(lintDiagram(buildDiagram(spec)).issues.map((i) => i.code)).not.toContain('edge-along-frame');
  });
});

describe("a decision's middle answer", () => {
  it('runs straight down to its box, and on from it, past the frames pushed clear', () => {
    const spec = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/diagrams/d-payment.json'), 'utf8'));
    const b = buildDiagram(spec);
    const mid = (id: string) => {
      const n = b.doc.get(b.ids.nodes.get(id)!)!;
      return n.x + n.width / 2;
    };
    expect(Math.abs(mid('ledger') - mid('result'))).toBeLessThan(1);
    expect(Math.abs(mid('receipt') - mid('ledger'))).toBeLessThan(1);
  });
});

describe('an edge whose last stretch lies along a frame', () => {
  it('steps off the frame and back just short of its box', () => {
    const spec = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/diagrams/e-orders.json'), 'utf8'));
    expect(lintDiagram(buildDiagram(spec)).issues.map((i) => i.code)).not.toContain('edge-along-frame');
  });
});

describe('an edge to the box straight under, sharing its side', () => {
  it('keeps the middle and runs straight', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['new', 'paid', 'packed', 'shipped', 'cancelled', 'refunded'],
      edges: ['new -> paid: pay', 'paid -> packed', 'packed -> shipped', 'new -> cancelled: cancel', 'paid -> cancelled', 'shipped -> refunded', 'cancelled -> refunded'],
    });
    const line = [...b.doc.all()].find((n) => n.type === 'LINE' && n.startBind?.nodeId === b.ids.nodes.get('new') && n.endBind?.nodeId === b.ids.nodes.get('paid'))!;
    expect(linePoints(line).length).toBe(2);
  });
});

describe('an edge back to the same box', () => {
  it('is drawn as a loop round its corner, outside it', () => {
    const b = buildDiagram({ direction: 'right', nodes: ['a', 'tests', 'c'], edges: ['a -> tests', 'tests -> tests: flaky', 'tests -> c'] });
    const id = b.ids.nodes.get('tests')!;
    const box = b.doc.worldBounds(id);
    const line = [...b.doc.all()].find((n) => n.type === 'LINE' && n.startBind?.nodeId === id && n.endBind?.nodeId === id)!;
    const pts = linePoints(line).map((p) => apply(b.doc.world(line.id), p));
    // every bend lies outside the box
    for (const p of pts.slice(1, -1)) expect(p.x > box.x + box.width || p.y > box.y + box.height).toBe(true);
  });
});

describe("a decision's answers that pass steps on their way", () => {
  it('leave on the side they head to, the one to the next step straight on', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['start', { id: 'bot', text: 'Bot can answer?', shape: 'diamond' }, 'botans', { id: 'helped', text: 'Helped?', shape: 'diamond' }, 'queue', 'triage'],
      edges: ['start -> bot', 'bot -> botans: yes', 'botans -> helped', 'helped -> queue: no', 'bot -> queue: no', 'queue -> triage'],
    });
    const from = (id: string, to: string) =>
      [...b.doc.all()].find((n) => n.type === 'LINE' && n.startBind?.nodeId === b.ids.nodes.get(id) && n.endBind?.nodeId === b.ids.nodes.get(to))!.startBind!.anchor;
    expect(from('bot', 'botans')).toBe('bottom');
    expect(from('bot', 'queue')).not.toBe('bottom');
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('crossings');
  });
});

describe('a spec with mistakes', () => {
  const problems = (spec: unknown) => {
    try {
      readSpec(spec);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };
  it('names the key meant for a word that is close to it', () => {
    const msg = problems({ nodes: ['a'], groups: [{ id: 'g', text: 'G' }] });
    expect(msg).toContain('groups.0: unknown key "text" (did you mean "title"?)');
  });
  it('lists the values a field takes, inside a node written as an object', () => {
    const msg = problems({ nodes: [{ id: 'a', role: 'accent' }] });
    expect(msg).toContain('nodes.0.role: "accent" isn\'t one of');
    expect(msg).toContain('"primary"');
  });
  it('reports an edge object by its own keys', () => {
    expect(problems({ nodes: ['a', 'b'], edges: [{ source: 'a', to: 'b' }] })).toContain('did you mean "from"?');
  });
});

describe('groups that follow one another', () => {
  it("take steps of their own, a dashed edge back to an earlier group drawn as a way back", () => {
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/diagrams/i-events.json'), 'utf8'));
    const b = buildDiagram(spec);
    const codes = lintDiagram(b).issues.map((i) => i.code);
    expect(codes).not.toContain('group-overlap');
    expect(codes).not.toContain('box-in-group');
    // (one row of stages, not a staircase of frames)
    const box = (id: string) => b.doc.worldBounds(b.ids.nodes.get(id)!);
    expect(box('dlq').x).toBeLessThan(box('clean').x);
    expect(box('lake').x).toBeGreaterThan(box('agg').x);
  });
});

describe('groups that take turns along the flow', () => {
  for (const direction of ['right', 'down'] as const) {
    it(`are drawn as lanes, side by side and the flow's whole length (${direction})`, () => {
      const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/diagrams/i-lanes.json'), 'utf8'));
      const b = buildDiagram({ ...spec, direction });
      const codes = lintDiagram(b).issues.map((i) => i.code);
      expect(codes).not.toContain('group-overlap');
      expect(codes).not.toContain('box-in-group');
      const frames = ['Customer', 'Shop', 'Warehouse'].map((t) => b.doc.worldBounds([...b.doc.all()].find((n) => n.type === 'RECTANGLE' && n.name === t)!.id));
      const [len, at] = direction === 'right' ? (['width', 'x'] as const) : (['height', 'y'] as const);
      for (const f of frames) expect([f[len], f[at]]).toEqual([frames[0][len], frames[0][at]]);
    });
  }
});

describe('an edge back to an earlier lane', () => {
  it('goes straight across to it, not round the outside of every lane', () => {
    const b = buildDiagram({
      direction: 'right',
      groups: [{ id: 'web', title: 'Browser' }, { id: 'idp', title: 'Provider' }, { id: 'api', title: 'Backend' }],
      nodes: [
        { id: 'a', group: 'web' }, { id: 'b', group: 'web' },
        { id: 'c', shape: 'diamond', group: 'idp' }, { id: 'd', group: 'idp' },
        { id: 'e', group: 'api' }, { id: 'f', group: 'web' },
      ],
      edges: ['a -> b', 'b -> c', 'c -> d: yes', 'c -> a: no', 'd -> e', 'e -> f'],
    });
    const id = (n: string) => b.ids.nodes.get(n)!;
    const line = [...b.doc.all()].find((n) => n.type === 'LINE' && n.startBind?.nodeId === id('c') && n.endBind?.nodeId === id('a'))!;
    expect([line.startBind!.anchor, line.endBind!.anchor]).toEqual(['top', 'bottom']);
  });
});

describe('frames that no pushing clears', () => {
  it("don't carry a box off: the groups are drawn as lanes instead", () => {
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-runaway.json'), 'utf8'));
    const b = buildDiagram(spec);
    const boxes = [...b.ids.nodes.values()].map((id) => b.doc.worldBounds(id));
    expect(Math.max(...boxes.map((r) => r.y + r.height))).toBeLessThan(2500);
    const codes = lintDiagram(b).issues.map((i) => i.code);
    expect(codes).not.toContain('group-overlap');
    expect(codes).not.toContain('box-in-group');
  });
});

describe('an edge the router leaves cutting through a step it skips', () => {
  it('steps aside of the box', () => {
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-through.json'), 'utf8'));
    const codes = lintDiagram(buildDiagram(spec)).issues.map((i) => i.code);
    expect(codes).not.toContain('edge-through-box');
  });
});

describe('a box caught between two frames', () => {
  it('gets room made for it, not pushed back and forth', () => {
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-trapped.json'), 'utf8'));
    const codes = lintDiagram(buildDiagram(spec)).issues.map((i) => i.code);
    expect(codes).not.toContain('box-in-group');
    expect(codes).not.toContain('group-overlap');
  });
});

describe('edges after the clean-up passes', () => {
  const load = (f: string) => buildDiagram(JSON.parse(readFileSync(join(__dirname, `../fixtures/${f}`), 'utf8')));
  it('keep their corners: every stretch runs straight across or straight down', () => {
    const b = load('fuzz-slant.json');
    for (const l of b.doc.all()) {
      if (l.type !== 'LINE') continue;
      const pts = linePoints(l).map((p) => apply(b.doc.world(l.id), p));
      for (let k = 1; k < pts.length; k++) expect(Math.min(Math.abs(pts[k].x - pts[k - 1].x), Math.abs(pts[k].y - pts[k - 1].y))).toBeLessThan(0.5);
    }
  });
  it('step aside of a decision a bend would cut through', () => {
    expect(lintDiagram(load('fuzz-through2.json')).issues.map((i) => i.code)).not.toContain('edge-through-box');
  });
});

describe('two edges crossing between two columns', () => {
  it('lie side by side where one leaves a column the other reaches', () => {
    const b = buildDiagram({
      direction: 'down',
      nodes: ['a', 'b', 'c', 'd'],
      groups: [{ id: 'l', title: 'Left', nodes: ['a', 'c'] }, { id: 'r', title: 'Right', nodes: ['b', 'd'] }],
      edges: ['a -> d', 'b -> c'],
    });
    expect(lintDiagram(b).issues.map((i) => i.code)).not.toContain('shared-run');
  });
});

describe('a run that stops just short of a box not its own', () => {
  it('turns earlier, so it does not read as going there', () => {
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-heads.json'), 'utf8'));
    expect(lintDiagram(buildDiagram(spec)).issues.map((i) => i.code)).not.toContain('edge-along-box');
  });
});

describe('many steps leading to one', () => {
  it('merge into one trunk, turning level with each other, with one arrowhead', () => {
    const text = readFileSync(join(__dirname, '../fixtures/diagrams/j-trouble.mmd'), 'utf8');
    const b = buildDiagram(specFromMermaid(text));
    const ways = [...b.doc.all()].filter((n) => n.type === 'LINE' && n.name?.endsWith('→ Verify the site'));
    expect(ways.length).toBe(7);
    const pts = ways.map((n) => linePoints(n).map((p) => apply(b.doc.world(n.id), p)));
    const ends = new Set(pts.map((p) => `${Math.round(p[p.length - 1].x)},${Math.round(p[p.length - 1].y)}`));
    expect(ends.size).toBe(1);
    const turns = new Set(pts.map((p) => Math.round(p[p.length - 2].y)));
    expect(turns.size).toBe(1);
    expect(lintDiagram(b).issues.filter((f) => f.code === 'crossings').length).toBeLessThanOrEqual(1);
  });
});

describe("a decision's answer to a box just off its middle", () => {
  it('leaves from the far point, not out past the box from a side point and back', () => {
    const text = readFileSync(join(__dirname, '../fixtures/diagrams/j-release.mmd'), 'utf8');
    const b = buildDiagram(specFromMermaid(text));
    const yes = [...b.doc.all()].find((n) => n.type === 'LINE' && n.name === 'Approved? → Production')!;
    const pts = linePoints(yes).map((p) => apply(b.doc.world(yes.id), p));
    // (always onward and one way down: no stretch going back)
    expect(pts.every((p, k) => k === 0 || p.x >= pts[k - 1].x - 0.5)).toBe(true);
    expect(pts.every((p, k) => k === 0 || p.y >= pts[k - 1].y - 0.5)).toBe(true);
  });
});

describe('a way back into a decision', () => {
  it("takes the side point it comes round to, and the answer there leaves from the far point", () => {
    const text = readFileSync(join(__dirname, '../fixtures/diagrams/j-trouble.mmd'), 'utf8');
    const b = buildDiagram(specFromMermaid(text));
    const line = (name: string) => [...b.doc.all()].find((n) => n.type === 'LINE' && n.name === name)!;
    expect(line('Verify the site → Can you ping the server?').endBind).toMatchObject({ anchor: 'right' });
    expect(line('Can you ping the server? → Does port 443 answer?').startBind).toMatchObject({ anchor: 'bottom' });
  });
});

describe('a dashed edge and a solid one leaving one side', () => {
  it("leave from points of their own, so the dashed one isn't lost in the solid one", () => {
    const b = buildDiagram({ direction: 'down', nodes: ['a', 'b', 'c', 'fix'], edges: ['a -> b', 'b -> c', 'c -> fix', 'fix -> b', 'fix --> a'] });
    const starts = [...b.doc.all()].filter((n) => n.type === 'LINE' && n.name?.startsWith('fix →')).map((n) => {
      const p = apply(b.doc.world(n.id), linePoints(n)[0]);
      return `${Math.round(p.x)},${Math.round(p.y)}`;
    });
    expect(new Set(starts).size).toBe(2);
  });
});

describe('an edge with words going straight across, beside one turning off from the same side', () => {
  it("leaves from a point of its own, so its words aren't on the other's line", () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-words.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'edge-over-words')).toEqual([]);
  });
});

describe('two edges sharing a short stretch', () => {
  it('are set apart even where they share only 16px', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-short-run.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'shared-run')).toEqual([]);
  });
});

describe('a run sharing a line with another in a tight gap between rows', () => {
  it('moves off by half the usual distance where that is all the room there is', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-tight-gap.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'shared-run')).toEqual([]);
  });
});

describe('a diamond with no words', () => {
  it('is drawn as a small bare point where the flow branches', () => {
    const b = buildDiagram({ nodes: ['a', { id: 'c', text: '', shape: 'diamond' }, 'x', 'y'], edges: ['a -> c', 'c -> x: yes', 'c -> y: no'] });
    const c = b.doc.get(b.ids.nodes.get('c')!)!;
    expect([c.width, c.height]).toEqual([44, 44]);
    expect(c.label).toBeUndefined();
  });
});

describe('groups with edges mostly one way between them', () => {
  it('follow one another in that order, the few edges back drawn as ways back', () => {
    const b = buildDiagram(specFromMermaid(readFileSync(join(__dirname, '../fixtures/diagrams/j-arch.mmd'), 'utf8')));
    const frame = (title: string) => {
      const t = [...b.doc.all()].find((n) => n.type === 'TEXT' && n.text?.characters === title)!;
      return b.doc.worldBounds(t.id).y;
    };
    expect(frame('Clients')).toBeLessThan(frame('Edge'));
    expect(frame('Edge')).toBeLessThan(frame('Services'));
    expect(frame('Services')).toBeLessThan(frame('Data'));
  });
});

describe('a speech bubble tied to one box', () => {
  it('has its tail on the side its line meets, the tip where the line lands', () => {
    const b = buildDiagram({ direction: 'right', nodes: ['a', 'b', { id: 'say', text: 'Where do I start?', shape: 'bubble' }], edges: ['a -> b', 'say -- a'] });
    const say = b.doc.get(b.ids.nodes.get('say')!)!;
    const line = [...b.doc.all()].find((n) => n.type === 'LINE' && n.name?.includes('Where do I start?'))!;
    const side = line.startBind?.nodeId === say.id ? line.startBind.anchor : line.endBind!.anchor;
    expect(say.shape?.tail?.side).toBe(side);
  });
});

describe('groups that follow one another leaving a layer empty', () => {
  it('draw every variant with real positions, not NaN', async () => {
    const { buildWith } = await import('../../src/diagram/build.ts');
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-empty-layer.json'), 'utf8'));
    const variants: [boolean, boolean, boolean][] = [[false, true, false], [true, true, false], [true, false, false], [true, true, true]];
    for (const [round, straight, lanes] of variants) {
      const { built } = buildWith(spec, round, straight, lanes);
      for (const n of built.doc.all()) expect([n.x, n.y, n.width, n.height].every(Number.isFinite)).toBe(true);
    }
  });
});

describe('a stub that would run a pixel past its turn', () => {
  it('turns at once, so no later step can pull that pixel out into a slant', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-overshoot.json'), 'utf8')));
    for (const l of b.doc.all()) {
      if (l.type !== 'LINE') continue;
      const pts = linePoints(l).map((p) => apply(b.doc.world(l.id), p));
      expect(pts.slice(1).every((q, k) => Math.abs(q.x - pts[k].x) < 1 || Math.abs(q.y - pts[k].y) < 1)).toBe(true);
    }
  });
});

describe('an edge that would jog aside just before its box', () => {
  it('goes straight in where its run already meets the box clear of other ends', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/diagrams/c-refactor2.json'), 'utf8')));
    const line = [...b.doc.all()].find((n) => n.type === 'LINE' && n.name === 'Is the deadline this week? → Refactor now')!;
    // (out of the decision's side point, one turn, straight down in)
    expect(linePoints(line).length).toBe(3);
  });
});

describe('an edge through words that already passes a group title', () => {
  it('still moves off the words: the title it passed anyway does not count against the move', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-words-title.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'edge-over-words')).toEqual([]);
  });
});

describe('plain lines', () => {
  it('leave room for their words between boxes side by side', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/diagrams/b-org2.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'edge-over-words' || i.code === 'words-hidden')).toEqual([]);
    for (const l of [...b.doc.all()].filter((n) => n.type === 'LINE' && n.label)) {
      const [p, q] = linePoints(l).map((w) => apply(b.doc.world(l.id), w));
      const run = Math.hypot(q.x - p.x, q.y - p.y);
      // (a straight line between two boxes in one row is longer than its words)
      if (Math.abs(p.y - q.y) < 1) expect(run).toBeGreaterThan(100);
    }
  });
  it('are followed, as written, where every edge is one: no single long row', () => {
    const b = buildDiagram(specFromMermaid(readFileSync(join(__dirname, '../fixtures/diagrams/j-er.mmd'), 'utf8')));
    const boxes = [...b.ids.nodes.values()].map((id) => b.doc.worldBounds(id));
    expect(new Set(boxes.map((r) => Math.round(r.y))).size).toBeGreaterThan(1);
  });
});

describe('boxes in a layer swapped about', () => {
  it('are tried where edges still cross, and kept where fewer do', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-transpose.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'crossings')).toEqual([]);
  });
});

describe('two stubs on one line across a narrow gap', () => {
  it('swap where they turn, so they cross once instead of reading as one', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-stub-swap.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'shared-run')).toEqual([]);
  });
});

describe('a stub whose turn is its last bend', () => {
  it('keeps every stretch level or upright: the turn only moves with the point after it', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-short-stub.json'), 'utf8')));
    for (const l of b.doc.all()) {
      if (l.type !== 'LINE') continue;
      const pts = linePoints(l).map((p) => apply(b.doc.world(l.id), p));
      expect(pts.slice(1).every((q, k) => Math.abs(q.x - pts[k].x) < 1 || Math.abs(q.y - pts[k].y) < 1)).toBe(true);
    }
  });
});

describe('runs on one line in a crowded gap', () => {
  it('are set apart however many other pairs come first', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-crowded-gap.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'shared-run')).toEqual([]);
  });
});

describe('a loop back across several layers', () => {
  it('draws its two boxes toward one side when boxes are swapped about, so it crosses less', () => {
    const spec = specFromMermaid(readFileSync(join(__dirname, '../fixtures/diagrams/j-arch.mmd'), 'utf8'));
    const crossings = (b: ReturnType<typeof buildDiagram>) => Number(/^(\d+)/.exec(lintDiagram(b).issues.find((i) => i.code === 'crossings')?.message ?? '0')![1]);
    expect(crossings(buildWith(spec, true, true, false, true).built)).toBeLessThan(crossings(buildWith(spec, true).built));
  });
});

describe('an edge squeezed along a box', () => {
  it('gets room: the boxes and layers are drawn further apart where that clears it', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-roomy.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'edge-along-box')).toEqual([]);
  });
});

describe('an arrowhead at the start', () => {
  it('lays the boxes out from `from` to `to`, the head on `from`', () => {
    const b = buildDiagram({ direction: 'down', nodes: ['Animal', 'Duck'], edges: [{ from: 'Animal', to: 'Duck', arrow: 'start' }] });
    const [animal, duck] = ['Animal', 'Duck'].map((id) => b.doc.worldBounds(b.ids.nodes.get(id)!));
    expect(animal.y).toBeLessThan(duck.y);
    const line = [...b.doc.all()].find((n) => n.type === 'LINE')!;
    expect([line.arrowStart, line.arrowEnd]).toEqual([true, false]);
  });
});

describe('"a <- b" in a spec', () => {
  it('puts the head on a and keeps a first; "<--" is dashed', () => {
    const d = readSpec({ nodes: ['a', 'b', 'c'], edges: ['a <- b: extends', 'a <-- c', 'b -> c'] });
    expect(d.edges.map((e) => [e.from, e.to, e.arrow, e.dashed])).toEqual([
      ['a', 'b', 'start', false],
      ['a', 'c', 'start', true],
      ['b', 'c', 'end', false],
    ]);
  });
});

describe('two runs on one line for a short stretch', () => {
  it('are set apart from as short a stretch as the lint calls one line', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-short-overlap.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'shared-run')).toEqual([]);
  });
});

describe('boxes swapped about without stand-ins', () => {
  it('are tried too, and kept where fewer edges cross', () => {
    const spec = JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-flat-swapped.json'), 'utf8'));
    const crossings = (b: ReturnType<typeof buildDiagram>) => Number(/^(\d+)/.exec(lintDiagram(b).issues.find((i) => i.code === 'crossings')?.message ?? '0')![1]);
    expect(crossings(buildDiagram(spec))).toBeLessThanOrEqual(crossings(buildWith(spec, false, true, false, true).built));
    expect(crossings(buildDiagram(spec))).toBeLessThan(crossings(buildWith(spec, true, true, false, true).built));
  });
});

describe('an end stretch moved off a frame side', () => {
  it('does not leave the stretch past its bend along another side', () => {
    const b = buildDiagram(JSON.parse(readFileSync(join(__dirname, '../fixtures/fuzz-hug-past-bend.json'), 'utf8')));
    expect(lintDiagram(b).issues.filter((i) => i.code === 'edge-along-frame')).toEqual([]);
  });
});
