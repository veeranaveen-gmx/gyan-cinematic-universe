import type { Provider } from '@gcu/shared';
import { useState, type FormEvent } from 'react';
import { newIdempotencyKey } from '../../api/client';
import { settingsApi } from '../../api/endpoints';
import { ApiError, describeError } from '../../api/problem';
import type { ModelView, ModelsResponse, ProviderView } from '../../api/settings-types';
import { Icon, Typing } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { ErrorState, LoadingState } from '../../components/States';
import { relativeTime } from '../../lib/format';
import { useResource, type Resource } from '../../state/useResource';
import { useSaveAction } from '../../state/useSaveAction';
import { CAP_LABEL, PROVIDER_META, PROVIDER_ORDER } from './providerMeta';

export function Switch({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="switch" title={label}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(e.target.checked)}
      />
      <i />
    </label>
  );
}

export function ProvidersTab() {
  const providers = useResource((signal) => settingsApi.providers({ signal }), []);
  const models = useResource((signal) => settingsApi.models({ signal }), []);

  if (providers.error && !providers.data) return <ErrorState error={providers.error} onRetry={providers.reload} />;
  if (!providers.data) return <LoadingState label="Loading providers…" />;

  const byProvider = new Map(providers.data.providers.map((p) => [p.provider, p]));
  const onProviderChange = (p: ProviderView) => {
    providers.set({ providers: providers.data!.providers.map((x) => (x.provider === p.provider ? p : x)) });
    models.reload();
  };

  return (
    <>
      <div className="prov-grid">
        {PROVIDER_ORDER.map((id) => {
          const view = byProvider.get(id);
          return view ? (
            <ProviderCard
              key={id}
              view={view}
              modelCount={models.data?.models.filter((m) => m.provider === id).length ?? null}
              onChange={onProviderChange}
              onDisconnected={() => {
                providers.reload();
                models.reload();
              }}
            />
          ) : null;
        })}
      </div>
      <ModelsTable models={models} />
    </>
  );
}

function ProviderCard({
  view,
  modelCount,
  onChange,
  onDisconnected,
}: {
  view: ProviderView;
  modelCount: number | null;
  onChange: (p: ProviderView) => void;
  onDisconnected: () => void;
}) {
  const meta = PROVIDER_META[view.provider];
  const { toast, confirm } = useOverlays();
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState<'testing' | 'pausing' | 'disconnecting' | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const connect = useSaveAction();
  const [secret, setSecret] = useState('');
  const [url, setUrl] = useState(view.baseUrl ?? '');
  const connected = view.status !== 'not_connected';
  const showForm = !connected || replacing;
  const testing = connect.saving || busy === 'testing';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const key = secret.trim();
    const address = url.trim();
    if (meta.kind !== 'url' && !key) {
      connect.setError(
        new ApiError({
          status: 422,
          code: 'api_key_required',
          title:
            meta.kind === 'json' ? 'Paste or choose the service account key file first' : 'Paste the API key first',
        }),
      );
      return;
    }
    if (meta.kind === 'url' && !/^https?:\/\/\S+$/.test(address)) {
      connect.setError(
        new ApiError({ status: 422, code: 'invalid_url', title: 'That doesn’t look like a server address (http://…)' }),
      );
      return;
    }
    const body = meta.kind !== 'url' ? { apiKey: key } : { baseUrl: address, ...(key ? { apiKey: key } : {}) };
    const res = await connect.run((idempotencyKey) => settingsApi.connect(view.provider, body, { idempotencyKey }));
    if (!res) return;
    // The key leaves the page as soon as it is stored; only its last 4 characters ever come back.
    setSecret('');
    setReplacing(false);
    onChange(res.provider);
    toast(
      res.provider.status === 'error'
        ? `${meta.name} saved, but the test failed: ${res.provider.lastError ?? 'unknown error'}`
        : `${meta.name} connected · ${res.modelsFound} model${res.modelsFound === 1 ? '' : 's'} found`,
    );
  };

  const act = async <T,>(
    kind: 'testing' | 'pausing' | 'disconnecting',
    fn: () => Promise<T>,
  ): Promise<T | undefined> => {
    setBusy(kind);
    setActionError(null);
    try {
      return await fn();
    } catch (e) {
      setActionError(e);
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    const res = await act('testing', () => settingsApi.test(view.provider, { idempotencyKey: newIdempotencyKey() }));
    if (!res) return;
    onChange(res.provider);
    toast(
      res.ok
        ? `${meta.name}: connection OK, structured output OK`
        : `${meta.name}: ${res.error?.message ?? 'test failed'}`,
    );
  };

  const pause = async (paused: boolean) => {
    const res = await act('pausing', () =>
      settingsApi.pause(view.provider, paused, { idempotencyKey: newIdempotencyKey() }),
    );
    if (res) onChange(res.provider);
  };

  const disconnect = async () => {
    const ok = await confirm({
      title: `Disconnect ${meta.name}?`,
      text: 'Its key is deleted from secure storage. Jobs that use its models need a different model before new projects can start.',
      ok: 'Disconnect',
      icon: 'alert',
    });
    if (!ok) return;
    const res = await act('disconnecting', () =>
      settingsApi.disconnect(view.provider, { idempotencyKey: newIdempotencyKey() }).then(() => true),
    );
    if (res) {
      toast(`${meta.name} disconnected`);
      onDisconnected();
    }
  };

  const chip = testing ? (
    <span className="chip info">Testing</span>
  ) : view.status === 'connected' ? (
    <span className="chip ok">Connected</span>
  ) : view.status === 'paused' ? (
    <span className="chip">Paused</span>
  ) : view.status === 'error' ? (
    <span className="chip bad">Needs attention</span>
  ) : (
    <span className="chip">Not connected</span>
  );

  let body;
  if (testing) {
    body = (
      <div className="prov-meta" role="status">
        <Typing /> Testing the connection and finding models…
      </div>
    );
  } else if (showForm) {
    body = (
      <>
        <form className="prov-form" onSubmit={(e) => void submit(e)}>
          {meta.kind === 'url' ? (
            <input
              className="input"
              type="url"
              value={url}
              placeholder={`Server address, e.g. ${meta.hint}`}
              aria-label={`${meta.name} server address`}
              onChange={(e) => {
                connect.forget();
                setUrl(e.target.value);
              }}
            />
          ) : meta.kind === 'json' ? (
            <div className="grow" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea
                className="textarea mono"
                rows={4}
                autoComplete="off"
                spellCheck={false}
                value={secret}
                placeholder={`Paste ${meta.hint}`}
                aria-label={`${meta.name} service account key`}
                onChange={(e) => {
                  connect.forget();
                  setSecret(e.target.value);
                }}
              />
              <div className="row wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    connect.forget();
                    setSecret('{"type":"vm_service_account"}');
                  }}
                >
                  Use this server’s Google identity (no key, recommended)
                </button>
              </div>
              <label className="btn btn-sm btn-ghost" style={{ alignSelf: 'flex-start' }}>
                Or choose a key file (.json)
                <input
                  type="file"
                  accept="application/json,.json"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    connect.forget();
                    void file.text().then(setSecret);
                  }}
                />
              </label>
            </div>
          ) : (
            <input
              className="input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={secret}
              placeholder={`Paste API key, ${meta.hint}`}
              aria-label={`${meta.name} API key`}
              onChange={(e) => {
                connect.forget();
                setSecret(e.target.value);
              }}
            />
          )}
          <button className="btn btn-primary" type="submit">
            Connect
          </button>
        </form>
        {meta.kind === 'url' && (
          <details>
            <summary className="hint" style={{ cursor: 'pointer' }}>
              Behind a protected proxy? Add a key
            </summary>
            <input
              className="input mt-8"
              type="password"
              autoComplete="off"
              value={secret}
              placeholder="Proxy key (optional)"
              aria-label={`${meta.name} proxy key`}
              onChange={(e) => setSecret(e.target.value)}
            />
          </details>
        )}
        {connect.error ? <span className="hint bad">{describeError(connect.error)}</span> : null}
        <p className="hint">
          {meta.kind === 'url'
            ? 'No key needed. The server must be reachable from our workers.'
            : meta.kind === 'json'
              ? 'With the server’s own identity there is no secret at all: the VM’s service account (Vertex AI User) signs in. A key file is stored encrypted and never shown again. Billing goes to that Google Cloud project.'
              : 'Stored encrypted. We only ever show the last 4 characters.'}
        </p>
        {replacing && (
          <div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReplacing(false)}>
              Cancel
            </button>
          </div>
        )}
      </>
    );
  } else {
    const where = meta.kind === 'url' ? `Server ${view.baseUrl ?? ''}` : `Key ••••${view.keyLast4 ?? '????'}`;
    body = (
      <>
        <div className="prov-meta">
          {where} · tested {relativeTime(view.lastTestedAt)}
          {modelCount != null ? ` · ${modelCount} model${modelCount === 1 ? '' : 's'} found` : ''}
        </div>
        {view.lastError && (
          <span className="role-bad">
            <Icon name="alert" size={13} />
            {view.lastError}
          </span>
        )}
        <div className="row wrap">
          <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void test()}>
            <Icon name="check-circle" size={14} />
            Test
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!!busy}
            onClick={() => {
              connect.forget();
              setSecret('');
              setReplacing(true);
            }}
          >
            <Icon name="edit" size={14} />
            {meta.kind === 'url' ? 'Change server' : 'Replace key'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => void disconnect()}>
            {busy === 'disconnecting' ? 'Disconnecting…' : 'Disconnect'}
          </button>
        </div>
      </>
    );
  }

  return (
    <div className={`card prov${view.status === 'paused' ? ' off' : ''}`}>
      <div className="prov-top">
        <div className="prov-mono" aria-hidden="true">
          {meta.mono}
        </div>
        <div className="grow">
          <b>{meta.name}</b>
          <span className="hint">{meta.kind === 'url' ? 'Your own server' : 'API key'}</span>
        </div>
        {chip}
        {connected && (
          <Switch
            checked={view.status !== 'paused'}
            label={`Use ${meta.name}`}
            disabled={!!busy || testing}
            onChange={(on) => void pause(!on)}
          />
        )}
      </div>
      {body}
      {actionError ? <span className="hint bad">{describeError(actionError)}</span> : null}
    </div>
  );
}

function ModelsTable({ models }: { models: Resource<ModelsResponse> }) {
  if (models.error && !models.data) return <ErrorState error={models.error} onRetry={models.reload} />;
  const list = (models.data?.models ?? []).filter((m) => m.providerStatus !== 'not_connected');
  const selfHosted = (m: ModelView) => m.provider === 'ollama';
  const missingPrice = list.filter((m) => m.enabled && !selfHosted(m) && m.unpriced).length;

  return (
    <>
      <div className="section-title">
        <h2>Models found</h2>
        <span className="count">{list.length} from connected providers</span>
        {list.length > 0 &&
          (missingPrice ? (
            <span className="chip warn" style={{ marginLeft: 'auto' }}>
              <Icon name="alert" size={11} />
              {missingPrice} need{missingPrice === 1 ? 's' : ''} prices for exact cost per shot
            </span>
          ) : (
            <span className="chip ok" style={{ marginLeft: 'auto' }}>
              <Icon name="check" size={11} />
              All priced
            </span>
          ))}
      </div>
      <div className="card" style={{ overflow: 'hidden' }}>
        <div className="table-wrap">
          <table className="set-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Provider</th>
                <th>Can do</th>
                <th>Input $ / 1M tokens</th>
                <th>Output $ / 1M tokens</th>
                <th>Use</th>
              </tr>
            </thead>
            <tbody>
              {!models.data ? (
                <tr>
                  <td colSpan={6} className="muted">
                    Loading models…
                  </td>
                </tr>
              ) : list.length === 0 ? (
                <tr>
                  <td colSpan={6} className="muted">
                    Connect a provider to see its models.
                  </td>
                </tr>
              ) : (
                list.map((m) => <ModelRow key={m.id} model={m} onSaved={models.reload} />)
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

function ModelRow({ model: m, onSaved }: { model: ModelView; onSaved: () => void }) {
  const [enabled, setEnabled] = useState(m.enabled);
  const toggle = useSaveAction();
  const flip = async (on: boolean) => {
    setEnabled(on);
    const res = await toggle.run((key) => settingsApi.updateModel(m.id, { enabled: on }, { idempotencyKey: key }));
    if (res) onSaved();
    else setEnabled(!on);
  };
  return (
    <tr>
      <td data-label="Model">
        <span className="mono">{m.modelId}</span>
        {m.unpriced && m.enabled && m.provider !== 'ollama' && (
          <span className="hint" style={{ display: 'block', color: 'var(--warn)' }}>
            No price yet
          </span>
        )}
      </td>
      <td data-label="Provider">{PROVIDER_META[m.provider as Provider]?.name ?? m.provider}</td>
      <td data-label="Can do">
        {m.capabilities.map((c) => (
          <span className="cap" key={c}>
            {CAP_LABEL[c]}
          </span>
        ))}
      </td>
      {m.provider === 'ollama' ? (
        <td data-label="Price" colSpan={2} className="muted">
          Self-hosted: no token price; the usage log records GPU seconds
        </td>
      ) : (
        <>
          <td data-label="Input $ / 1M tokens">
            <PriceInput
              model={m}
              field="priceInPerMTok"
              label={`${m.modelId} input price per million tokens`}
              onSaved={onSaved}
            />
          </td>
          <td data-label="Output $ / 1M tokens">
            <PriceInput
              model={m}
              field="priceOutPerMTok"
              label={`${m.modelId} output price per million tokens`}
              onSaved={onSaved}
            />
            {m.capabilities.includes('image') && (
              <>
                <span className="hint" style={{ display: 'block', marginTop: 6 }}>
                  Image output $ / 1M tokens
                </span>
                <PriceInput
                  model={m}
                  field="priceImageOutPerMTok"
                  label={`${m.modelId} image output price per million tokens`}
                  onSaved={onSaved}
                />
              </>
            )}
          </td>
        </>
      )}
      <td data-label="Use">
        <Switch
          checked={enabled}
          label={`Use ${m.modelId}`}
          disabled={toggle.saving}
          onChange={(on) => void flip(on)}
        />
        {toggle.error ? <span className="hint bad">{describeError(toggle.error)}</span> : null}
      </td>
    </tr>
  );
}

/** Saves on blur or Enter; an empty field clears the price. */
function PriceInput({
  model,
  field,
  label,
  onSaved,
}: {
  model: ModelView;
  field: 'priceInPerMTok' | 'priceOutPerMTok' | 'priceImageOutPerMTok';
  label: string;
  onSaved: () => void;
}) {
  const current = model[field];
  const [value, setValue] = useState(current == null ? '' : String(current));
  const save = useSaveAction();
  const [localError, setLocalError] = useState<string | null>(null);

  const commit = async () => {
    const trimmed = value.trim();
    const next = trimmed === '' ? null : Number(trimmed);
    if (next !== null && (!Number.isFinite(next) || next < 0 || next > 100_000)) {
      setLocalError('Enter a price from 0 to 100,000.');
      return;
    }
    setLocalError(null);
    if (next === current) return;
    const res = await save.run((key) => settingsApi.updateModel(model.id, { [field]: next }, { idempotencyKey: key }));
    if (res) onSaved();
  };

  const error = localError ?? (save.error ? describeError(save.error) : null);
  return (
    <>
      <input
        className={`input price${error ? ' invalid' : ''}`}
        inputMode="decimal"
        value={value}
        placeholder="0.00"
        aria-label={label}
        aria-invalid={!!error}
        disabled={save.saving}
        onChange={(e) => {
          save.forget();
          setValue(e.target.value.replace(/[^0-9.]/g, ''));
        }}
        onBlur={() => void commit()}
        onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
      />
      {error && (
        <span className="hint bad" style={{ display: 'block' }}>
          {error}
        </span>
      )}
    </>
  );
}
