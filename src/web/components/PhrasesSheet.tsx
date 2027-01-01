import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../locale';
import { MAX_PHRASES, PHRASE_CHARS, phrases, setPhrases } from '../phrases';
import { moved, useDragOrder } from './DragOrder';

interface Row { id: number; text: string }

/** 编辑常用语：改文字、增加、删除、拖动排序，改了就存。 */
export function PhrasesSheet(props: { onClose(): void }) {
  const nextId = useRef(0);
  const row = (text: string): Row => ({ id: nextId.current++, text });
  const [rows, setRows] = useState<Row[]>(() => phrases().map(row));
  const [adding, setAdding] = useState('');
  const scroller = useRef<HTMLDivElement>(null);

  function update(next: Row[]) {
    setRows(next);
    setPhrases(next.map((r) => r.text.trim()).filter(Boolean));
  }

  const { dragging, handle, place } = useDragOrder<null>(scroller, (_, from, to) => update(moved(rows, from, to)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  function add() {
    const text = adding.trim();
    if (!text) return;
    if (!rows.some((r) => r.text.trim() === text)) update([...rows, row(text)]);
    setAdding('');
  }

  const full = rows.length >= MAX_PHRASES;
  return (
    <div class="changes" role="dialog" aria-label={t('phrases')}>
      <div class="changes-h">
        <b>{t('phrases')}</b>
        <span class="sum" />
        <button type="button" class="x" aria-label={t('close')} onClick={props.onClose}>×</button>
      </div>
      <div class="changes-body" ref={scroller}>
        <div class="changes-note">{t('phrasesHint')}</div>
        {rows.length > 0 && (
          <div class={`order-machine${dragging ? ' sorting' : ''}`}>
            {rows.map((r, i) => (
              <div key={r.id} class="order-row phrase-row" data-order {...place(null, i)}>
                <input
                  type="text"
                  value={r.text}
                  maxLength={PHRASE_CHARS}
                  aria-label={t('phraseText', { n: i + 1 })}
                  onInput={(e) => update(rows.map((o) => (o.id === r.id ? { ...o, text: e.currentTarget.value } : o)))}
                  onBlur={() => { if (!r.text.trim()) update(rows.filter((o) => o.id !== r.id)); }}
                />
                <button type="button" class="phrase-del" aria-label={t('deleteItem', { name: r.text })} onClick={() => update(rows.filter((o) => o.id !== r.id))}>×</button>
                {rows.length > 1 && handle(null, i, rows.length, r.text)}
              </div>
            ))}
          </div>
        )}
        <form class="phrase-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <input
            type="text"
            class="field-in"
            value={adding}
            maxLength={PHRASE_CHARS}
            placeholder={t(full ? 'phrasesFull' : 'phraseNew')}
            disabled={full}
            onInput={(e) => setAdding(e.currentTarget.value)}
          />
          <button type="submit" class="btn sec" disabled={full || !adding.trim()}>{t('phraseAdd')}</button>
        </form>
      </div>
    </div>
  );
}
