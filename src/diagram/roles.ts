import { DIAGRAM_COLORS } from '../engine/diagramColors.ts';
import type { Role } from './spec.ts';

const color = (id: string) => DIAGRAM_COLORS.find((c) => c.id === id)!;

/** Colours mean something: plain boxes are white, and a role colours a box only when it says something. */
export const ROLE_COLORS: Record<Role, { fill: string; stroke: string }> = {
  default: { fill: '#FFFFFF', stroke: '#9D9D98' },
  primary: color('blue'),
  ok: color('green'),
  warning: color('yellow'),
  danger: color('red'),
  muted: color('grey'),
  external: color('violet'),
};
