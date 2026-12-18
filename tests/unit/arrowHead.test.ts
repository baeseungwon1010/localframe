import { describe, expect, it } from 'vitest';
import { arrowSize, lineShape } from '../../src/engine/render.ts';
import { buildDiagram } from '../../src/diagram/build.ts';
import { exportTargetFor, svgMarkup } from '../../src/engine/export.ts';

const line = (head?: 'hollow') =>
  ({
    id: 'l',
    type: 'LINE',
    name: 'Line',
    x: 0,
    y: 0,
    width: 100,
    height: 0,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fills: [],
    strokes: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }],
    strokeWeight: 2,
    strokeAlign: 'CENTER',
    strokeDash: [],
    arrowEnd: true,
    ...(head ? { arrowHead: head } : {}),
  }) as unknown as Parameters<typeof lineShape>[0];

describe('a hollow arrowhead', () => {
  it('is drawn back from the tip, and the line stops at its base', () => {
    const { length: al } = arrowSize(2);
    const filled = lineShape(line());
    const hollow = lineShape(line('hollow'));
    expect(filled.hollow).toBe(false);
    expect(hollow.hollow).toBe(true);
    // the filled head's point is the tip; the hollow one's is set back by half its stroke and more
    expect(filled.heads[0][0].x).toBeCloseTo(100);
    expect(hollow.heads[0][0].x).toBeLessThan(100);
    expect(hollow.heads[0][0].x).toBeGreaterThan(97);
    // the stroke ends at the base of the hollow head
    expect(hollow.points.at(-1)!.x).toBeCloseTo(hollow.heads[0][1].x);
    expect(hollow.points.at(-1)!.x).toBeLessThan(100 - al);
  });

  it('is set by a spec edge', () => {
    const b = buildDiagram({ nodes: ['a', 'b'], edges: [{ from: 'a', to: 'b', head: 'hollow' }, { from: 'b', to: 'a' }] });
    const lines = [...b.doc.all()].filter((n) => n.type === 'LINE');
    expect(lines.map((l) => l.arrowHead ?? 'filled').sort()).toEqual(['filled', 'hollow']);
    // and exported as an outline
    const frame = b.doc.get(b.doc.children(null)[0])!;
    const { svg } = svgMarkup(b.doc, exportTargetFor(b.doc, frame, null, '#ffffff'));
    expect(svg).toMatch(/fill="none" stroke-linejoin="miter"/);
  });
});
