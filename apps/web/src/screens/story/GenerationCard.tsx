import { Icon } from '../../components/Icon';

export interface GenStep {
  label: string;
  state: 'done' | 'active' | 'pending';
}

/** The mock's generation card (".card.gen"), showing real background progress from the project's activity. */
export function GenerationCard({
  title,
  hint,
  steps,
  live,
}: {
  title: string;
  hint: string;
  steps: GenStep[];
  live: boolean;
}) {
  return (
    <div className="card gen" role="status" aria-live="polite">
      <div className="row gap-12">
        <div
          className="ill"
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'var(--accent-soft)',
            color: 'var(--accent-strong)',
            display: 'grid',
            placeItems: 'center',
            flex: 'none',
          }}
        >
          <Icon name="sparkle" />
        </div>
        <div>
          <h2>{title}</h2>
          <p className="hint">{hint}</p>
        </div>
      </div>
      <div className="gen-steps">
        {steps.map((s) => (
          <div key={s.label} className={`gen-step ${s.state === 'pending' ? '' : s.state}`}>
            <span className="ind">{s.state === 'done' && <Icon name="check" size={13} />}</span>
            {s.label}
          </div>
        ))}
      </div>
      {!live && <p className="hint mt-16">Reconnecting to live updates… we’ll keep checking in the meantime.</p>}
    </div>
  );
}
