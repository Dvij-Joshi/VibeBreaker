import { useEffect, useState } from 'react';
import { isGatewayEntryReady } from '../shared/gateway';
import {
  DEFAULT_GROQ_LIMITS,
  AppSettings,
  ChaosTargetSpec,
} from '../shared/types';
import { ArrowUpRightIcon, CheckIcon, PlusIcon, ServerIcon, TrashIcon } from './Icons';
import {
  CollapsibleSection,
  HoldConfirmButton,
  SwapButtonLabel,
  Tooltip,
} from './MotionPrimitives';

const ALL_FAULTS: ChaosTargetSpec['allowedFaults'] = [
  'latency',
  'reset_peer',
  'timeout',
  'bandwidth',
  'container_pause',
  'container_stop',
];

interface Props {
  settings: AppSettings;
  onSave: (next: AppSettings) => Promise<void>;
  onOpenGateway?: () => void;
}

export function SettingsView({ settings, onSave, onOpenGateway }: Props) {
  const [draft, setDraft] = useState<AppSettings>(() => structuredClone(settings));
  const [allowlistText, setAllowlistText] = useState(() => settings.safety.allowlist.join('\n'));
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    setDraft(structuredClone(settings));
    setAllowlistText(settings.safety.allowlist.join('\n'));
  }, [settings]);

  const activePool = (draft.gateway?.pool ?? []).filter(
    (e) => e.enabled !== false && isGatewayEntryReady(e)
  );

  const handleSave = async () => {
    setSaving(true);
    setStatusMsg(null);
    try {
      const allowlist = [...new Set(allowlistText.split(/[\n,]+/).map(s => s.trim()).filter(Boolean))];
      await onSave({ ...draft, safety: { ...draft.safety, allowlist } });
      setStatusMsg('Settings saved.');
    } finally {
      setSaving(false);
    }
  };

  const addChaosTarget = () => {
    const next: ChaosTargetSpec = {
      id: `chaos_${draft.safety.permittedChaosTargets.length + 1}`,
      kind: 'toxiproxy',
      name: 'target_api',
      allowedFaults: ['latency', 'reset_peer'],
    };
    setDraft((prev) => ({
      ...prev,
      safety: {
        ...prev.safety,
        permittedChaosTargets: [...prev.safety.permittedChaosTargets, next],
      },
    }));
  };

  const updateChaosTarget = (idx: number, patch: Partial<ChaosTargetSpec>) => {
    setDraft((prev) => {
      const list = [...prev.safety.permittedChaosTargets];
      list[idx] = { ...list[idx], ...patch };
      return { ...prev, safety: { ...prev.safety, permittedChaosTargets: list } };
    });
  };

  const removeChaosTarget = (idx: number) => {
    setDraft((prev) => ({
      ...prev,
      safety: {
        ...prev.safety,
        permittedChaosTargets: prev.safety.permittedChaosTargets.filter((_, i) => i !== idx),
      },
    }));
  };

  return (
    <div className="page-stage">
      <div className="page-header">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Manage allowed hosts, request limits and browser permissions.</p>
        </div>
        <button type="button" className="btn btn-primary hero-cta" onClick={handleSave} disabled={saving}>
          <CheckIcon size={15} />
          <SwapButtonLabel active={saving} idleLabel="Save settings" activeLabel="Saving..." />
        </button>
      </div>

      <CollapsibleSection open={Boolean(statusMsg)}>
        <div className="alert-ok" role="status">{statusMsg}</div>
      </CollapsibleSection>
      <section className="card">
        <div className="card-title">Groq usage limits</div>
        <p>All agents share each model’s limits. Calls pause when either limit is reached.</p>
        <div className="grid-2">
          {(['requestsPerMinute', 'tokensPerMinute'] as const).map(key => (
            <label key={key} className="field">
              {key === 'requestsPerMinute' ? 'Requests per minute' : 'Tokens per minute'}
              <input type="number" min={1} step={1}
                value={(draft.groqLimits ?? DEFAULT_GROQ_LIMITS)[key]}
                onChange={e => {
                  const value = Math.max(1, Math.floor(Number(e.target.value) || 1));
                  setDraft(prev => ({ ...prev, groqLimits: { ...(prev.groqLimits ?? DEFAULT_GROQ_LIMITS), [key]: value } }));
                }} />
            </label>
          ))}
        </div>
      </section>

      <div className="card">
        <div className="card-title">
          <span>Permissions and limits</span>
        </div>

        <div className="grid-2">
          <div className="field">
            <label htmlFor="allowed-hosts">Allowed hosts (one per line or comma-separated)</label>
            <textarea id="allowed-hosts"
              rows={3}
              value={allowlistText}
              onChange={(e) => setAllowlistText(e.target.value)}
              placeholder="localhost:4010&#10;127.0.0.1:4010"
            />
          </div>

          <div>
            <div className="field">
              <label htmlFor="request-limit">Maximum requests per minute</label>
              <input id="request-limit"
                type="number"
                min={1}
                value={draft.safety.maxRequestsPerMinute}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    safety: {
                      ...prev.safety,
                      maxRequestsPerMinute: Math.max(1, Number(e.target.value) || 60),
                    },
                  }))
                }
              />
            </div>

            <div className="settings-options">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.safety.dryRun}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      safety: { ...prev.safety, dryRun: e.target.checked },
                    }))
                  }
                />
                Dry run by default
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.safety.browserTestingOptIn}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      safety: { ...prev.safety, browserTestingOptIn: e.target.checked },
                    }))
                  }
                />
                Allow browser testing
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.safety.browserInternalsOptIn}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      safety: { ...prev.safety, browserInternalsOptIn: e.target.checked },
                    }))
                  }
                />
                Allow storage and DOM changes
              </label>
            </div>
          </div>
        </div>

        <div className="grid-2" style={{ marginTop: 8 }}>
          <div className="field">
            <label htmlFor="toxiproxy-url">Toxiproxy control URL</label>
            <input id="toxiproxy-url"
              type="text"
              value={draft.safety.toxiproxyUrl}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  safety: { ...prev.safety, toxiproxyUrl: e.target.value },
                }))
              }
            />
          </div>
          <div className="field">
            <label htmlFor="zap-url">OWASP ZAP URL</label>
            <input id="zap-url"
              type="text"
              value={draft.safety.zapUrl}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  safety: { ...prev.safety, zapUrl: e.target.value },
                }))
              }
            />
          </div>
        </div>

        <div style={{ marginTop: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <strong>Allowed chaos targets</strong>
            <button className="btn" onClick={addChaosTarget}>
              <PlusIcon size={13} />
              Add target
            </button>
          </div>
          {draft.safety.permittedChaosTargets.length === 0 ? (
            <div className="muted">No chaos targets configured. Chaos faults will not run unless permitted here.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>Proxy / Container Name</th>
                  <th>Allowed Faults</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {draft.safety.permittedChaosTargets.map((t, idx) => (
                  <tr key={t.id}>
                    <td>
                      <select
                        aria-label="Target type"
                        value={t.kind}
                        onChange={(e) =>
                          updateChaosTarget(idx, { kind: e.target.value as 'toxiproxy' | 'docker' })
                        }
                      >
                        <option value="toxiproxy">toxiproxy</option>
                        <option value="docker">docker</option>
                      </select>
                    </td>
                    <td>
                      <input
                        type="text"
                        aria-label="Target name"
                        value={t.name}
                        onChange={(e) => updateChaosTarget(idx, { name: e.target.value })}
                      />
                    </td>
                    <td>
                      <div className="row wrap">
                        {ALL_FAULTS.map((fault) => {
                          const active = t.allowedFaults.includes(fault);
                          return (
                            <label key={fault} className="checkbox-row">
                              <input
                                type="checkbox"
                                checked={active}
                                onChange={(e) => {
                                  const next = e.target.checked
                                    ? [...t.allowedFaults, fault]
                                    : t.allowedFaults.filter((f) => f !== fault);
                                  updateChaosTarget(idx, { allowedFaults: next });
                                }}
                              />
                              {fault}
                            </label>
                          );
                        })}
                      </div>
                    </td>
                    <td>
                      <Tooltip label="Hold to remove chaos target">
                        <HoldConfirmButton
                          className="btn danger-text"
                          onConfirm={() => removeChaosTarget(idx)}
                          label="Remove"
                          holdingLabel="Hold…"
                          icon={<TrashIcon size={13} />}
                        />
                      </Tooltip>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head wrap">
          <span className="row gap-xs">
            <ServerIcon size={16} />
            <span>LLM gateway</span>
          </span>
          {onOpenGateway && (
            <button type="button" className="ghost-btn small" onClick={onOpenGateway}>
              <span>Manage providers</span>
              <ArrowUpRightIcon size={13} />
            </button>
          )}
        </div>
        <div className="row between wrap gap-xs">
          <span className="muted">
            {activePool.length > 0
              ? `${activePool.length} ready API endpoint(s) active across virtual agent keys (${activePool.map((e) => e.label).join(', ')}).`
              : 'Add a provider to configure agent routing.'}
          </span>
          <span className={`pill ${activePool.length > 0 ? 'pill-ok' : 'pill-warn'}`}>
            {activePool.length > 0 ? `${activePool.length} Ready` : 'Needs Setup'}
          </span>
        </div>
      </div>
    </div>
  );
}
