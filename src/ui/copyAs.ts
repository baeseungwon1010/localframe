import type { Editor } from '../engine/editor.ts';
import { specFromBoard } from '../diagram/fromBoard.ts';
import { exportImage, exportSvg } from '../engine/export.ts';

export type CopyFormat = 'png' | 'svg' | 'spec';

/**
 * Copies the selection as a picture (PNG, transparent, at 2x) or as SVG text, to paste into chats,
 * documents and other design tools. The clipboard is handed a promise, so the work can take a
 * moment without losing the click that allowed it (Safari insists on that).
 */
export async function copyAs(editor: Editor, format: CopyFormat): Promise<'copied' | 'empty' | 'unsupported' | 'no-boxes'> {
  if (format === 'spec') return copySpec(editor);
  const ids = editor.selection.filter((id) => editor.doc.get(id)?.visible);
  if (!ids.length) return 'empty';
  const target = { ids, background: null };
  const clipboard = navigator.clipboard as Clipboard | undefined;
  const canWrite = typeof ClipboardItem !== 'undefined' && !!clipboard?.write;
  if (format === 'png') {
    if (!canWrite) return 'unsupported';
    await clipboard!.write([new ClipboardItem({ 'image/png': exportImage(editor.doc, target, 2, 'png') })]);
    return 'copied';
  }
  const svg = exportSvg(editor.doc, target, { embedFonts: false });
  if (canWrite) await clipboard!.write([new ClipboardItem({ 'text/plain': svg.then((s) => new Blob([s], { type: 'text/plain' })) })]);
  else if (clipboard?.writeText) await clipboard.writeText(await svg);
  else return 'unsupported';
  return 'copied';
}

/**
 * The selection (or, with nothing selected, the page) as a diagram spec: JSON an AI can change and
 * that pastes back as a freshly drawn diagram (docs/diagram-spec.md).
 */
async function copySpec(editor: Editor): Promise<'copied' | 'unsupported' | 'no-boxes'> {
  // (read straight away, without loading anything first: the click that allows copying doesn't last)
  const picked = editor.selection.filter((id) => editor.doc.get(id)?.visible);
  const ids = picked.length ? picked : editor.doc.children(null);
  const spec = specFromBoard(editor.doc, ids);
  if (!spec.nodes.length) return 'no-boxes';
  const text = JSON.stringify(spec, null, 2);
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (!clipboard?.writeText) return 'unsupported';
  await clipboard.writeText(text);
  return 'copied';
}
