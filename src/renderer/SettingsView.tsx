import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AgentLLMConfig,
  DEFAULT_GROQ_LIMITS,
  AgentRole,
  AppSettings,
  ChaosTargetSpec,
  ConnectivityResult,
  ProviderType,
} from '../shared/types';
import { CheckIcon, CopyIcon, PlusIcon, RefreshIcon, SettingsIcon, TrashIcon, ZapIcon } from './Icons';
import { SPRING_SNAPPY } from './MotionPrimitives';

const ROLE_LABELS: Record<AgentRole, string> = {
  recon: 'Recon Agent (Brain)',
  designer: 'Test Case Designer (Brain)',
  analyst: 'Analyst Agent (Brain)',
  reporter: 'Reporter Agent (Brain)',
  chaos: 'Chaos Agent (Brain)',
  browser_decision: 'Browser Decision Agent (CDP DevTools)',
};

const PROVIDER_URL_HINTS: Record<ProviderType, string> = {
  'openai-compatible': 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  anthropic: 'https://api.anthropic.com/v1',
  local: 'http://localhost:11434/v1',
};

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
  onTest: (role: AgentRole, config: AgentLLMConfig) => Promise<ConnectivityResult>;
}

export function SettingsView({ settings, onSave, onTest }: Props) {
  const [draft, setDraft] = useState<AppSettings>(() => structuredClone(settings));
  const [allowlistText, setAllowlistText] = useState(() => settings.safety.allowlist.join('\n'));
  const [connResults, setConnResults] = useState<Partial<Record<AgentRole, ConnectivityResult>>>({});
  const [testingRole, setTestingRole] = useState<AgentRole | null>(null);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<Partial<Record<AgentRole, string[]>>>({});
  const [manualModelRoles, setManualModelRoles] = useState<Partial<Record<AgentRole, boolean>>>({});
  const [loadingModels, setLoadingModels] = useState<AgentRole | null>(null);
  const [selectedRole, setSelectedRole] = useState<AgentRole>('recon');

  useEffect(() => {
    setDraft(structuredClone(settings));
    setAllowlistText(settings.safety.allowlist.join('\n'));
  }, [settings]);

  const updateAgent = (role: AgentRole, patch: Partial<AgentLLMConfig>) => {
    setConnResults((prev) => {
      if (!prev[role]) return prev;
      const next = { ...prev };
      delete next[role];
      return next;
    });
    setDraft((prev) => ({
      ...prev,
      agents: {
        ...prev.agents,
        [role]: { ...prev.agents[role], ...patch },
      },
    }));
  };

  const copyReconToAll = () => {
    const src = draft.agents.recon;
    setDraft((prev) => {
      const nextAgents = { ...prev.agents };
      for (const role of Object.keys(nextAgents) as AgentRole[]) {
        nextAgents[role] = { ...src };
      }
      return { ...prev, agents: nextAgents };
    });
    setStatusMsg('Copied Recon config to all agents (click Save Settings to persist).');
  };

  const handleTest = async (role: AgentRole) => {
    setTestingRole(role);
    try {
      const res = await onTest(role, draft.agents[role]);
      setConnResults((prev) => ({ ...prev, [role]: res }));
    } finally {
      setTestingRole(null);
    }
  };

  const handleLoadModels = async (role: AgentRole) => {
    setLoadingModels(role);
    try {
      const result = await window.aetherBreaker?.listModels(draft.agents[role]);
      if (result?.models.length) {
        setModelOptions((prev) => ({ ...prev, [role]: result.models }));
        setManualModelRoles((prev) => ({ ...prev, [role]: false }));
        if (!result.models.includes(draft.agents[role].model)) updateAgent(role, { model: result.models[0] });
      } else {
        setConnResults((prev) => ({ ...prev, [role]: { role, ok: false, latencyMs: 0, message: result?.message ?? 'No models returned.' } }));
      }
    } catch (err) {
      setConnResults((prev) => ({ ...prev, [role]: { role, ok: false, latencyMs: 0, message: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setLoadingModels(null);
    }
  };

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
          <span className="hero-eyebrow">Providers &amp; Safety</span>
          <h1 className="page-title">Settings &amp; Guardrails</h1>
          <p className="page-subtitle">
            Configure standalone per-agent LLM providers, host allowlists, Groq rate limits, and opt-in execution gates.
          </p>
        </div>
        <button className="btn btn-primary hero-cta" onClick={handleSave} disabled={saving}>
          <CheckIcon size={15} />
          {saving ? 'Saving...' : 'Save All Settings'}
        </button>
      </div>

      {statusMsg && <div className="alert-ok">{statusMsg}</div>}
      <section className="card">
        <div className="card-title">Groq usage limits</div>
        <p>Each model shares one rolling minute of capacity across all agents in this app. Calls stop when either limit is reached.</p>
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
          <span>Safety Guardrails & Execution Limits (Mandatory)</span>
        </div>

        <div className="grid-2">
          <div className="field">
            <label>Target Host Allowlist (comma or newline separated, NFR-1)</label>
            <textarea
              rows={3}
              value={allowlistText}
              onChange={(e) => setAllowlistText(e.target.value)}
              placeholder="localhost:4010&#10;127.0.0.1:4010"
            />
          </div>

          <div>
            <div className="field">
              <label>Global Max Requests / Minute (NFR-3)</label>
              <input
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

            <div className="row" style={{ marginTop: 10 }}>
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
                Default Dry-Run Mode (NFR-6)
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
                Browser Testing Opt-In (NFR-5)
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
                Browser-Internals Opt-In (NFR-5)
              </label>
            </div>
          </div>
        </div>

        <div className="grid-2" style={{ marginTop: 8 }}>
          <div className="field">
            <label>Toxiproxy Control URL</label>
            <input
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
            <label>OWASP ZAP Instance URL (for Browser Agent integration)</label>
            <input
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
            <strong>Permitted Chaos Targets (FR-23)</strong>
            <button className="btn" onClick={addChaosTarget}>
              <PlusIcon size={13} />
              Add Chaos Target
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
                        value={t.name}
                        onChange={(e) => updateChaosTarget(idx, { name: e.target.value })}
                      />
                    </td>
                    <td>
                      <div className="row">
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
                      <button className="btn" onClick={() => removeChaosTarget(idx)}>
                        <TrashIcon size={13} />
                        Remove
                      </button>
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
            <SettingsIcon size={16} />
            <span>Per-Agent LLM Configuration (Standalone — Zero Gateway Dependency)</span>
          </span>
          <button type="button" className="ghost-btn small" onClick={copyReconToAll}>
            <CopyIcon size={13} />
            <span>Copy Recon Config to All Agents</span>
          </button>
        </div>

        {/* Clean 3x2 Agent Matrix */}
        <div className="agent-role-matrix" role="tablist" aria-label="Select agent to configure">
          {(Object.keys(ROLE_LABELS) as AgentRole[]).map((role) => {
            const cfg = draft.agents[role];
            const res = connResults[role];
            const active = selectedRole === role;
            const configured = Boolean(cfg.model && (cfg.apiKey || cfg.provider === 'local'));
            return (
              <button
                key={role}
                type="button"
                role="tab"
                aria-selected={active}
                className={`agent-role-tile ${active ? 'is-selected' : ''}`}
                onClick={() => setSelectedRole(role)}
              >
                {active && (
                  <motion.span
                    layoutId="settingsAgentActiveRing"
                    className="agent-role-indicator"
                    transition={SPRING_SNAPPY}
                  />
                )}
                <div className="agent-role-tile-inner">
                  <div className="row between gap-xs">
                    <strong className="agent-role-name">{ROLE_LABELS[role]}</strong>
                    {res ? (
                      <span className={`pill ${res.ok ? 'pill-ok' : 'pill-crit'}`}>
                        {res.ok ? `PASS ${res.latencyMs}ms` : 'FAIL'}
                      </span>
                    ) : (
                      <span className={`pill ${configured ? 'pill-ok' : 'pill-warn'}`}>
                        {configured ? 'Ready' : 'Needs Key'}
                      </span>
                    )}
                  </div>
                  <div className="agent-role-sub mono">
                    {cfg.provider} · {cfg.model || 'unassigned'}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Single Spacious Focused Agent Credential Editor */}
        <AnimatePresence mode="wait" initial={false}>
          {(() => {
            const role = selectedRole;
            const cfg = draft.agents[role];
            const res = connResults[role];
            return (
              <motion.div
                key={role}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0, transition: { duration: 0.14 } }}
                exit={{ opacity: 0, y: -3, transition: { duration: 0.08 } }}
                className="agent-editor-panel"
              >
                <div className="row between wrap gap-xs mb-sm">
                  <div>
                    <strong style={{ fontSize: 15 }}>{ROLE_LABELS[role]}</strong>
                    <div className="muted tiny">
                      Changes here only affect this agent role until you click Copy Recon Config or Save All Settings.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() => handleTest(role)}
                    disabled={testingRole === role}
                  >
                    <ZapIcon size={13} />
                    <span>{testingRole === role ? 'Testing...' : 'Test Connection'}</span>
                  </button>
                </div>

                {res && (
                  <div className={res.ok ? 'alert-ok' : 'alert-error'} style={{ marginBottom: 12 }}>
                    {res.ok ? 'PASS' : 'FAIL'} ({res.latencyMs}ms): {res.message}
                  </div>
                )}

                <div className="settings-agent-row-top">
                  <div className="field">
                    <label>Provider</label>
                    <select
                      value={cfg.provider}
                      onChange={(e) => {
                        const provider = e.target.value as ProviderType;
                        updateAgent(role, {
                          provider,
                          baseUrl: PROVIDER_URL_HINTS[provider],
                        });
                        setModelOptions((prev) => ({ ...prev, [role]: [] }));
                        setManualModelRoles((prev) => ({ ...prev, [role]: false }));
                      }}
                    >
                      <option value="openai-compatible">OpenAI-Compatible</option>
                      <option value="groq">Groq</option>
                      <option value="anthropic">Anthropic</option>
                      <option value="local">Local (Ollama / vLLM)</option>
                    </select>
                  </div>

                  <div className="field">
                    <label>
                      Model Identifier{' '}
                      {modelOptions[role]?.length ? `(${modelOptions[role]!.length} loaded)` : ''}
                    </label>
                    <div className="row gap-xs">
                      {modelOptions[role]?.length && !manualModelRoles[role] ? (
                        <select
                          style={{ flex: 1, minWidth: 0 }}
                          value={cfg.model}
                          onChange={(e) => {
                            if (e.target.value === '__manual__') {
                              setManualModelRoles((prev) => ({ ...prev, [role]: true }));
                            } else {
                              updateAgent(role, { model: e.target.value });
                            }
                          }}
                        >
                          {modelOptions[role].map((model) => (
                            <option key={model} value={model}>
                              {model}
                            </option>
                          ))}
                          <option value="__manual__">Enter a model ID manually…</option>
                        </select>
                      ) : (
                        <input
                          style={{ flex: 1, minWidth: 0 }}
                          type="text"
                          value={cfg.model}
                          placeholder="Load models or enter an ID"
                          onChange={(e) => updateAgent(role, { model: e.target.value })}
                        />
                      )}
                      <button
                        className="ghost-btn"
                        type="button"
                        onClick={() => handleLoadModels(role)}
                        disabled={loadingModels === role || cfg.provider === 'anthropic'}
                      >
                        <RefreshIcon size={13} />
                        <span>{loadingModels === role ? 'Loading...' : 'Load models'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="field">
                    <label>Temperature</label>
                    <input
                      type="number"
                      step="0.1"
                      min={0}
                      max={2}
                      value={cfg.temperature}
                      onChange={(e) =>
                        updateAgent(role, { temperature: Number(e.target.value) || 0 })
                      }
                    />
                  </div>

                  <div className="field">
                    <label>Max Tokens</label>
                    <input
                      type="number"
                      min={128}
                      step={128}
                      value={cfg.maxTokens}
                      onChange={(e) =>
                        updateAgent(role, { maxTokens: Number(e.target.value) || 1024 })
                      }
                    />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field" style={{ marginBottom: 0 }}>
                    <label>Base URL</label>
                    <div className="row gap-xs">
                      <input
                        style={{ flex: 1 }}
                        type="text"
                        value={cfg.baseUrl}
                        placeholder={PROVIDER_URL_HINTS[cfg.provider]}
                        onChange={(e) => updateAgent(role, { baseUrl: e.target.value })}
                      />
                      <button
                        className="ghost-btn"
                        type="button"
                        onClick={() =>
                          updateAgent(role, { baseUrl: PROVIDER_URL_HINTS[cfg.provider] })
                        }
                      >
                        Hint
                      </button>
                    </div>
                  </div>

                  <div className="field" style={{ marginBottom: 0 }}>
                    <label>API Key {cfg.provider === 'local' ? '(optional for local)' : ''}</label>
                    <input
                      type="password"
                      value={cfg.apiKey}
                      placeholder="Enter credential..."
                      onChange={(e) => updateAgent(role, { apiKey: e.target.value })}
                    />
                  </div>
                </div>
              </motion.div>
            );
          })()}
        </AnimatePresence>
      </div>
    </div>
  );
}
