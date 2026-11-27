import type { BriefRow, BriefView, KnownFactSourceKind } from '@gcu/shared';
import { Icon, type IconName } from '../../components/Icon';

const SOURCE_ICON: Record<KnownFactSourceKind, IconName> = {
  voice_note: 'mic',
  story: 'book',
  idea: 'bulb',
  note: 'chat',
};

const SOURCE_NAME: Record<KnownFactSourceKind, string> = {
  voice_note: 'voice note',
  story: 'story',
  idea: 'idea',
  note: 'notes',
};

export const briefRowId = (slotKey: string) => `brief-row-${slotKey}`;

/** "From your voice note and story", worded from the sources actually present. */
export function knownFactsHeading(sources: readonly KnownFactSourceKind[]): string {
  const order: KnownFactSourceKind[] = ['voice_note', 'story', 'idea', 'note'];
  const names = order.filter((s) => sources.includes(s)).map((s) => SOURCE_NAME[s]);
  if (names.length === 0) return 'What we already know';
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `From your ${list}`;
}

/** Rows the brief shows; `open` slots are not expected to be asked, so they stay hidden. */
export function visibleRows<T extends BriefRow>(rows: readonly T[]): T[] {
  return rows.filter((r) => r.status !== 'open');
}

function Row({ row, fresh }: { row: BriefRow; fresh: boolean }) {
  const soon = row.status === 'coming_up' || row.status === 'skipped';
  const value =
    row.status === 'coming_up'
      ? 'Coming up in the chat'
      : row.status === 'skipped'
        ? 'Not needed'
        : row.status === 'covered_by_edit'
          ? (row.value ?? 'Covered by your story edit')
          : (row.value ?? '');
  return (
    <div className={`brow${soon ? ' soon' : ''}${fresh ? ' fresh' : ''}`} id={briefRowId(row.slotKey)}>
      <span className="k">{row.label}</span>
      <span className="v">{value}</span>
    </div>
  );
}

/** The live film brief: the front page of the PDF (the mock's `#brief-body`). */
export function BriefDoc({ brief }: { brief: BriefView }) {
  const fromChat = visibleRows(brief.fromChat);
  const decisions = visibleRows(brief.decisions);
  const fresh = brief.lastChangedSlotKey;
  return (
    <div className="brief-body" id="brief-body">
      <div className="brief-intent">
        {brief.intentParagraphs.length > 0 ? (
          brief.intentParagraphs.map((p, i) => <p key={i}>{p}</p>)
        ) : (
          <p className="muted">Your brief fills in as you answer the questions in the chat.</p>
        )}
      </div>
      {brief.knownFacts.length > 0 && (
        <>
          <div className="brief-sec">{knownFactsHeading(brief.knownFacts.map((f) => f.source))}</div>
          <div className="brief-grid">
            {brief.knownFacts.map((f) => (
              <div className="brow" key={`${f.source}-${f.label}`}>
                <span className="k">
                  <Icon name={SOURCE_ICON[f.source]} size={13} />
                  {f.label}
                </span>
                <span className="v">{f.value}</span>
              </div>
            ))}
          </div>
        </>
      )}
      {fromChat.length > 0 && (
        <>
          <div className="brief-sec">From our chat</div>
          <div className="brief-grid">
            {fromChat.map((r) => (
              <Row key={r.slotKey} row={r} fresh={r.slotKey === fresh} />
            ))}
          </div>
        </>
      )}
      {decisions.length > 0 && (
        <>
          <div className="brief-sec">Decisions</div>
          <div className="brief-grid">
            {decisions.map((r) => (
              <Row key={r.slotKey} row={r} fresh={r.slotKey === fresh} />
            ))}
          </div>
        </>
      )}
      {brief.notes.length > 0 && (
        <>
          <div className="brief-sec">Your notes</div>
          <div className="brief-intent">
            {brief.notes.map((n, i) => (
              <p key={i}>{n}</p>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** The mock's "What I already know" list, shown inside the intent chat's opening turn. */
export function KnownList({ facts }: { facts: BriefView['knownFacts'] }) {
  if (facts.length === 0) return null;
  return (
    <div className="known-list">
      {facts.map((f) => (
        <div key={`${f.source}-${f.label}`}>
          <span>{f.label}</span>
          {f.value}
        </div>
      ))}
    </div>
  );
}
