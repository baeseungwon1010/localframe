import { describe, expect, it } from 'vitest';
import { elbowRoute, settleLine } from '../../src/engine/connectors.ts';
import { SceneDoc } from '../../src/engine/doc.ts';
import { linePoints } from '../../src/engine/geometry.ts';
import { apply } from '../../src/engine/math.ts';
import { createNode } from '../../src/engine/nodes.ts';
import { pathBlocked, routeAround } from '../../src/engine/route.ts';
import type { SceneNode } from '../../shared/schema.ts';

function board(withBlocker: boolean) {
  const doc = new SceneDoc();
  doc.load([], 'page-1');
  const add = (n: SceneNode) => {
    doc.set(n);
    return n;
  };
  const a = add(createNode(doc, 'RECTANGLE', null, { x: 0, y: 0, width: 100, height: 60 }));
  const c = add(createNode(doc, 'RECTANGLE', null, { x: 400, y: 0, width: 100, height: 60 }));
  const b = withBlocker ? add(createNode(doc, 'RECTANGLE', null, { x: 200, y: -20, width: 100, height: 100 })) : null;
  const line = createNode(doc, 'LINE', null, { x: 0, y: 0, width: 1, height: 0 });
  const settled = settleLine(doc, { ...line, elbow: true, arrowEnd: true, startBind: { nodeId: a.id, anchor: 'right' }, endBind: { nodeId: c.id, anchor: 'left' } });
  doc.set(settled);
  const world = linePoints(settled).map((p) => apply(doc.world(settled.id), p));
  return { doc, world, b: b && doc.worldBounds(b.id) };
}

describe('connectors around shapes', () => {
  it('a clear path stays the simple straight elbow', () => {
    const { world } = board(false);
    expect(world).toHaveLength(2);
    expect(world[0]).toMatchObject({ x: 100, y: 30 });
    expect(world[1].x).toBeCloseTo(400, 5);
  });

  it('goes around a shape in the way, keeping clear of it, and still meets both sides', () => {
    const { world, b } = board(true);
    expect(world.length).toBeGreaterThan(2);
    expect(pathBlocked(world, [b!])).toBe(false);
    expect(world[0].x).toBeCloseTo(100, 5);
    expect(world[world.length - 1].x).toBeCloseTo(400, 5);
    // every piece is horizontal or vertical
    for (let i = 1; i < world.length; i++) expect(Math.abs(world[i].x - world[i - 1].x) < 0.01 || Math.abs(world[i].y - world[i - 1].y) < 0.01).toBe(true);
  });

  it('goes the long way round a tall wall, and gives up (null) when an end is boxed in', () => {
    const wall = { x: 200, y: -1000, width: 50, height: 2000 };
    const around = routeAround([wall], { x: 100, y: 30 }, { x: 1, y: 0 }, 20, { x: 400, y: 30 }, { x: -1, y: 0 }, 20)!;
    expect(pathBlocked([{ x: 100, y: 30 }, ...around, { x: 400, y: 30 }], [wall])).toBe(false);
    const box = { x: 350, y: -100, width: 200, height: 300 };
    expect(routeAround([box], { x: 100, y: 30 }, { x: 1, y: 0 }, 20, { x: 400, y: 30 }, { x: -1, y: 0 }, 20)).toBeNull();
  });
});

describe('an elbow that has to turn back', () => {
  it('keeps the stub out of its shape before it turns', () => {
    // leaving to the right, for a point down and to the left
    const pts = elbowRoute({ x: 100, y: 0 }, { x: 1, y: 0 }, 20, { x: 60, y: 200 }, { x: 0, y: -1 }, 20);
    expect(pts[0]).toEqual({ x: 120, y: 0 });
  });
});

describe('an elbow whose stub meets a run just past its end', () => {
  it('goes straight along that run instead of up and back', () => {
    // leaving upward, for a point to the right two pixels lower
    const pts = elbowRoute({ x: 0, y: 100 }, { x: 0, y: -1 }, 20, { x: 300, y: 102 }, { x: -1, y: 0 }, 20);
    expect(pts.every((p) => p.y >= 100)).toBe(true);
  });
});

describe('an elbow whose ends both leave the same way', () => {
  it('turns past the further stub instead of running out and back', () => {
    // both to the right, one stub longer (an end set in on a diamond), at a lane of its own
    const pts = elbowRoute({ x: 600, y: 600 }, { x: 1, y: 0 }, 20, { x: 610, y: 480 }, { x: 1, y: 0 }, 48, 0.8);
    expect(pts.map((p) => p.x)).toEqual([658, 658]);
  });
});

describe('an end on a slanted outline', () => {
  it('touches a parallelogram where its side leans in', async () => {
    const { sidePoint } = await import('../../src/engine/connectors.ts');
    const doc = new SceneDoc();
    doc.load([], 'page-1');
    const n: SceneNode = { ...createNode(doc, 'VECTOR', null, { x: 0, y: 0, width: 200, height: 80 }), shape: { kind: 'parallelogram', count: 4, ratio: 0.5 } };
    doc.set(n);
    // the right side runs from (200, 0) down to (160, 80)
    expect(sidePoint(doc, n, 'right', 0.5).x).toBeCloseTo(180);
    expect(sidePoint(doc, n, 'left', 0.5).x).toBeCloseTo(20);
  });
});
