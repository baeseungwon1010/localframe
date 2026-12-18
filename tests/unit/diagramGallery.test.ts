import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDiagram } from '../../src/diagram/build.ts';
import { lintDiagram } from '../../src/diagram/lint.ts';
import { specFromMermaid } from '../../src/diagram/mermaid.ts';

// Diagrams agents wrote while trying the builder out, each as they left it. A change to the
// builder must keep every one of them free of the problems a reader trips over.
const dir = join(import.meta.dirname, '../fixtures/diagrams');
const files = readdirSync(dir).filter((f) => /\.(json|mmd)$/.test(f));

// what hides or misleads; the rest (crossings, tiny text, long words) is advice to the writer
const BROKEN = ['overlap', 'overflow', 'edge-through-box', 'edge-along-box', 'edge-over-title', 'edge-over-words', 'same-path', 'shared-run', 'box-in-group', 'group-overlap'];

describe('the gallery of diagrams agents drew', () => {
  it.each(files)('%s draws without anything hidden or misleading', (f) => {
    const body = readFileSync(join(dir, f), 'utf8');
    const b = buildDiagram(f.endsWith('.mmd') ? specFromMermaid(body) : JSON.parse(body));
    const broken = lintDiagram(b).issues.filter((i) => BROKEN.includes(i.code));
    expect(broken.map((i) => `${i.code}: ${i.message}`)).toEqual([]);
  });
});

// edges crossing, over the whole gallery: may go down, not up (lower the number when it does)
const CROSSINGS = 3;

it('the gallery has no more edges crossing than before', () => {
  let total = 0;
  for (const f of files) {
    const body = readFileSync(join(dir, f), 'utf8');
    const b = buildDiagram(f.endsWith('.mmd') ? specFromMermaid(body) : JSON.parse(body));
    const c = lintDiagram(b).issues.find((i) => i.code === 'crossings');
    total += c ? Number(/^(\d+)/.exec(c.message)![1]) : 0;
  }
  expect(total).toBeLessThanOrEqual(CROSSINGS);
});
