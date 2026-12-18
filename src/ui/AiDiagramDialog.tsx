import { useEffect, useRef, useState } from 'react';
import { BROWSER_STORAGE } from '../api.ts';
import { t } from './i18n.ts';

/** The public web app, for when this copy isn't one an AI can reach (localhost, the dev server). */
const PUBLIC_SITE = 'https://baeseungwon1010.github.io/localframe/';

/** Where an AI reads the guide and where links open: this site if it's public, else the public one. */
export function siteUrl(): string {
  return BROWSER_STORAGE && location.protocol === 'https:' ? `${location.origin}${import.meta.env.BASE_URL}` : PUBLIC_SITE;
}

/**
 * How to have an AI make a diagram: a message to send in any AI chat (it reads llms.txt and answers
 * with a #/diagram/ link), or the Claude Desktop extension, which also lets Claude see the picture.
 */
export function AiDiagramDialog({ onClose }: { onClose: () => void }) {
  const site = siteUrl();
  const [prompt, setPrompt] = useState(() => t('Read {url} and follow it. Draw the following as a localframe diagram and give me the link that opens it:\n\n', { url: `${site}llms.txt` }));
  const [copied, setCopied] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = area.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      // no clipboard access: leave it selected to copy by hand
      area.current?.select();
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog ai-dialog" role="dialog" aria-modal="true" aria-labelledby="ai-title">
        <div>
          <h2 id="ai-title">{t('Make a diagram with AI')}</h2>
          <p className="ai-lead">{t('Tell an AI what the diagram should show. It writes a short description, and localframe lays it out and draws it.')}</p>
        </div>

        <section className="ai-way" aria-labelledby="ai-chat">
          <h3 id="ai-chat">{t('In any AI chat')}</h3>
          <p>{t('Add what the diagram is about, then send this to ChatGPT, Claude or another AI that can read web pages. It answers with a link that opens the diagram here.')}</p>
          <textarea ref={area} className="ai-prompt" rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label={t('Message for the AI')} spellCheck={false} />
          <div className="ai-row">
            <button type="button" className="btn primary" onClick={() => void copy()}>
              {copied ? t('Copied') : t('Copy message')}
            </button>
            <span className="field-caption" role="status">
              {copied ? t('Paste it in the AI chat.') : ''}
            </span>
          </div>
        </section>

        <section className="ai-way" aria-labelledby="ai-desktop">
          <h3 id="ai-desktop">{t('In Claude Desktop')}</h3>
          <p>{t('With the localframe extension, Claude also sees the picture and fixes what reads badly before handing it over. It runs on your computer.')}</p>
          <div className="ai-row">
            <a className="btn secondary" href={`${site}localframe.mcpb`} download="localframe.mcpb">
              {t('Download the extension')}
            </a>
            <span className="field-caption">{t('Open the file, or drop it on Settings → Extensions.')}</span>
          </div>
        </section>

        <p className="field-caption">{t('Got a diagram description, or a Mermaid flowchart, state, ER or class diagram, already? Paste it on the file list (Ctrl+V) or import the file.')}</p>
        <div className="dialog-actions">
          <button type="button" className="btn secondary" onClick={onClose}>
            {t('Close')}
          </button>
        </div>
      </div>
    </div>
  );
}
