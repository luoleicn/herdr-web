import { useEffect, useState } from 'preact/hooks';
import { t } from '../locale';

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<'detailCopied' | 'copyFailed' | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2400);
    return () => clearTimeout(timer);
  }, [result]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult('detailCopied');
    } catch {
      setResult('copyFailed');
    }
  }
  return (
    <span class="copy-control">
      <button type="button" aria-label={label} onClick={copy}>
        <svg width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" aria-hidden="true">
          {result === 'detailCopied' ? <path d="m4 12 5 5 11-11" /> : <>
            <rect x="8" y="8" width="13" height="13" rx="3" /><path d="M16 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2" />
          </>}
        </svg>
      </button>
      {result && <span class="copy-feedback" role="status">{t(result)}</span>}
    </span>
  );
}
