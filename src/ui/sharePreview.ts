import type { ExportedFile } from '../../shared/schema.ts';
import { SceneDoc } from '../engine/doc.ts';
import { renderCanvas } from '../engine/export.ts';
import './canvasFonts.ts';
import { loadFonts } from './hooks.ts';

/** A picture of a shared file's first page (images show as their placeholders: links carry none). */
export async function previewImage(file: ExportedFile): Promise<string | null> {
  const page = file.pages?.[0];
  const doc = new SceneDoc();
  doc.load(file.nodes, page?.id ?? 'page-1');
  if (page) doc.setCurrentPage(page.id);
  const ids = doc.children(null).filter((id) => doc.get(id)!.visible && !doc.get(id)!.slice);
  if (!ids.length) return null;
  await loadFonts();
  const scale = 1;
  const background = page?.background ?? file.background;
  const { canvas } = await renderCanvas(doc, { ids, background }, scale);
  // a margin of the page around the content, and a sensible size
  const pad = Math.round(Math.max(canvas.width, canvas.height) * 0.03) + 16;
  const max = 1600;
  const k = Math.min(1, max / (Math.max(canvas.width, canvas.height) + pad * 2));
  const out = document.createElement('canvas');
  out.width = Math.round((canvas.width + pad * 2) * k);
  out.height = Math.round((canvas.height + pad * 2) * k);
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, pad * k, pad * k, canvas.width * k, canvas.height * k);
  return out.toDataURL('image/png');
}
