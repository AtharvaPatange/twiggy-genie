import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from './Icons';
import { useToast } from './Toasts';

/** Copies text to the clipboard; falls back to a hidden selection where the Clipboard API is unavailable. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the selection-based copy */
  }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  previous?.focus({ preventScroll: true });
  return ok;
}

export function CopyButton({ text, label, compact }: { text: string; label: string; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const toast = useToast();
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error('Could not copy. Select the text and copy it by hand.');
    }
  };

  return (
    <button type="button" className={`button button-ghost button-sm copy${copied ? ' copy-done' : ''}`} onClick={() => void copy()} aria-label={copied ? `${label}: copied` : label}>
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      {compact ? null : <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>}
    </button>
  );
}
