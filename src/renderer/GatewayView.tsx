import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AGENT_ROLES,
  createDefaultGatewayConfig,
  ensureGatewayConfig,
  isGatewayEntryReady,
  isReasoningModel,
  resolveAgentPoolCandidates,
  VIRTUAL_AGENT_KEYS,
} from '../shared/gateway';
import {
  AgentRole,
  AppSettings,
  GatewayEntryHealth,
  GatewayPoolEntry,
  GatewayRoutingMode,
  GatewayTestResult,
  GatewayUsageEvent,
  ProviderType,
  VirtualAgentRoute,
} from '../shared/types';
import { GatewayAnalyticsPanel } from './GatewayAnalyticsPanel';
import {
  ActivityIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  TrashIcon,
  ZapIcon,
} from './Icons';
import { SPRING_SNAPPY } from './MotionPrimitives';

const ROLE_LABELS: Record<AgentRole, string> = {
  recon: 'Recon Agent',
  designer: 'Test Case Designer',
  analyst: 'Analyst Agent',
  reporter: 'Reporter Agent',
  chaos: 'Chaos Agent',
  browser_decision: 'Browser Decision Agent',
};

interface ProviderPreset {
  id: string;
  label: string;
  provider: ProviderType;
  baseUrl: string;
  defaultModel: string;
  rpmLimit?: number;
  tpmLimit?: number;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'groq',
    label: 'Groq',
    provider: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    rpmLimit: 30,
    tpmLimit: 8000,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct',
  },
  {
    id: 'gemini',
    label: 'Gemini (OpenAI)',
    provider: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
  },
  {
    id: 'local',
    label: 'Ollama / Local',
    provider: 'local',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:14b',
  },
];

const PROVIDER_URL_HINTS: Record<ProviderType, string> = {
  'openai-compatible': 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  anthropic: 'https://api.anthropic.com/v1',
  local: 'http://localhost:11434/v1',
};

interface Props {
  settings: AppSettings;
  onSave: (next: AppSettings) => Promise<void>;
  onTestEntry: (entry: GatewayPoolEntry) => Promise<GatewayTestResult>;
  onFetchStatus: () => Promise<GatewayEntryHealth[]>;
  onFetchUsage: () => Promise<GatewayUsageEvent[]>;
  onClearUsage: () => Promise<boolean>;
}

function formatHealthPill(entry: GatewayPoolEntry, health?: GatewayEntryHealth) {
  if (entry.enabled === false) return { cls: 'pill', label: 'Disabled' };
  if (!isGatewayEntryReady(entry)) return { cls: 'pill pill-warn', label: 'Needs Key' };
  if (health?.status === 'auth_failed') return { cls: 'pill pill-crit', label: 'Auth Error' };
  if (health?.status === 'cooldown' && health.cooldownUntil && health.cooldownUntil > Date.now()) {
    const secs = Math.max(1, Math.ceil((health.cooldownUntil - Date.now()) / 1000));
    return { cls: 'pill pill-warn', label: `Cooldown ${secs}s` };
  }
  if (health?.status === 'error') return { cls: 'pill pill-crit', label: 'Error' };
  return { cls: 'pill pill-ok', label: 'Ready' };
}

export function GatewayView({
  settings,
  onSave,
  onTestEntry,
  onFetchStatus,
  onFetchUsage,
  onClearUsage,
}: Props) {
  const [subTab, setSubTab] = useState<'pool' | 'analytics'>('pool');
  const [draft, setDraft] = useState<AppSettings>(() => {
    const cloned = structuredClone(settings);
    cloned.gateway = ensureGatewayConfig(cloned);
    return cloned;
  });
  const [selectedId, setSelectedId] = useState<string>(() => draft.gateway?.pool[0]?.id ?? '');
  const [healthMap, setHealthMap] = useState<Record<string, GatewayEntryHealth>>({});
  const [usageEvents, setUsageEvents] = useState<GatewayUsageEvent[]>([]);
  const [testResults, setTestResults] = useState<Record<string, GatewayTestResult>>({});
  const [testingId, setTestingId] = useState<string | null>(null);
  const [loadingModelsId, setLoadingModelsId] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<Record<string, string[]>>({});
  const [manualModelIds, setManualModelIds] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const gw = draft.gateway ?? createDefaultGatewayConfig();
  const sortedPool = gw.pool.slice().sort((a, b) => a.priority - b.priority);
  const selectedEntry = sortedPool.find((e) => e.id === selectedId) ?? sortedPool[0];

  const refreshTelemetry = useCallback(async () => {
    const [statusList, usageList] = await Promise.all([
      onFetchStatus().catch(() => []),
      onFetchUsage().catch(() => []),
    ]);
    const map: Record<string, GatewayEntryHealth> = {};
    for (const h of statusList) map[h.entryId] = h;
    setHealthMap(map);
    setUsageEvents(usageList);
  }, [onFetchStatus, onFetchUsage]);

  useEffect(() => {
    const cloned = structuredClone(settings);
    cloned.gateway = ensureGatewayConfig(cloned);
    setDraft(cloned);
    setSelectedId((prev) =>
      cloned.gateway!.pool.some((e) => e.id === prev) ? prev : (cloned.gateway!.pool[0]?.id ?? '')
    );
  }, [settings]);

  useEffect(() => {
    void refreshTelemetry();
    const timer = setInterval(() => {
      void refreshTelemetry();
    }, 5000);
    return () => clearInterval(timer);
  }, [refreshTelemetry]);

  const updateGateway = (updater: (cur: NonNullable<AppSettings['gateway']>) => NonNullable<AppSettings['gateway']>) => {
    setDraft((prev) => ({
      ...prev,
      gateway: updater(prev.gateway ?? createDefaultGatewayConfig()),
    }));
  };

  const addPresetEntry = (preset: ProviderPreset) => {
    const countSame = sortedPool.filter((e) => e.provider === preset.provider).length + 1;
    const id = `gw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const nextEntry: GatewayPoolEntry = {
      id,
      label: `${preset.label} #${countSame}`,
      provider: preset.provider,
      baseUrl: preset.baseUrl,
      apiKey: '',
      model: preset.defaultModel,
      temperature: 0.2,
      maxTokens: 4096,
      ...(preset.rpmLimit ? { rpmLimit: preset.rpmLimit } : {}),
      ...(preset.tpmLimit ? { tpmLimit: preset.tpmLimit } : {}),
      enabled: true,
      priority: sortedPool.length + 1,
    };
    updateGateway((cur) => ({ ...cur, enabled: true, pool: [...cur.pool, nextEntry] }));
    setSelectedId(id);
    setStatusMsg(`Added "${nextEntry.label}" — enter your key/model and click Save Gateway.`);
  };

  const updatePoolEntry = (id: string, patch: Partial<GatewayPoolEntry>) => {
    setTestResults((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    updateGateway((cur) => ({
      ...cur,
      pool: cur.pool.map((e) => (e.id === id ? { ...e, ...patch } : e)),
    }));
  };

  const moveEntry = (id: string, dir: -1 | 1) => {
    const idx = sortedPool.findIndex((e) => e.id === id);
    const swapIdx = idx + dir;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sortedPool.length) return;
    const reordered = sortedPool.slice();
    [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
    const normalized = reordered.map((e, i) => ({ ...e, priority: i + 1 }));
    updateGateway((cur) => ({ ...cur, pool: normalized }));
  };

  const removeEntry = (id: string) => {
    const remaining = sortedPool.filter((e) => e.id !== id).map((e, i) => ({ ...e, priority: i + 1 }));
    updateGateway((cur) => {
      const nextRoutes = { ...cur.virtualRoutes };
      for (const role of AGENT_ROLES) {
        if (nextRoutes[role]?.preferredEntryId === id) {
          nextRoutes[role] = { ...nextRoutes[role], mode: 'pool', preferredEntryId: undefined };
        }
      }
      return { ...cur, pool: remaining, virtualRoutes: nextRoutes };
    });
    if (selectedId === id) setSelectedId(remaining[0]?.id ?? '');
  };

  const updateVirtualRoute = (role: AgentRole, patch: Partial<VirtualAgentRoute>) => {
    updateGateway((cur) => ({
      ...cur,
      virtualRoutes: {
        ...cur.virtualRoutes,
        [role]: {
          ...(cur.virtualRoutes[role] ?? { virtualKey: VIRTUAL_AGENT_KEYS[role], mode: 'pool' }),
          ...patch,
        },
      },
    }));
  };

  const handleLoadModels = async (entry: GatewayPoolEntry) => {
    setLoadingModelsId(entry.id);
    try {
      const res = await window.aetherBreaker?.listModels({
        provider: entry.provider,
        baseUrl: entry.baseUrl,
        apiKey: entry.apiKey,
        model: entry.model,
        temperature: entry.temperature,
        maxTokens: entry.maxTokens,
      });
      if (res?.models.length) {
        setModelOptions((prev) => ({ ...prev, [entry.id]: res.models }));
        setManualModelIds((prev) => ({ ...prev, [entry.id]: false }));
        if (!entry.model || !res.models.includes(entry.model)) {
          updatePoolEntry(entry.id, { model: res.models[0] });
        }
        setStatusMsg(`Loaded ${res.models.length} models for ${entry.label}.`);
      } else if (res?.message) {
        setStatusMsg(res.message);
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to load models.');
    } finally {
      setLoadingModelsId(null);
    }
  };

  const handleTest = async (entry: GatewayPoolEntry) => {
    setTestingId(entry.id);
    try {
      const res = await onTestEntry(entry);
      setTestResults((prev) => ({ ...prev, [entry.id]: res }));
      await refreshTelemetry();
    } finally {
      setTestingId(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setStatusMsg(null);
    try {
      const normalizedPool = sortedPool.map((e, i) => ({
        ...e,
        label: e.label.trim() || `${e.provider} #${i + 1}`,
        baseUrl: e.baseUrl.trim(),
        apiKey: e.apiKey.trim(),
        model: e.model.trim(),
        priority: i + 1,
      }));
      const nextSettings: AppSettings = {
        ...draft,
        gateway: {
          ...gw,
          enabled: true,
          pool: normalizedPool,
        },
      };
      await onSave(nextSettings);
      await refreshTelemetry();
      setStatusMsg('LLM Gateway saved. All agent virtual keys now route through this pool.');
    } finally {
      setSaving(false);
    }
  };

  const readyCount = sortedPool.filter((e) => e.enabled !== false && isGatewayEntryReady(e)).length;

  return (
    <div className="page-stage">
      <div className="page-header">
        <div>
          <span className="hero-eyebrow">Virtual Keys &amp; Multi-Provider Failover</span>
          <h1 className="page-title">LLM Gateway</h1>
          <p className="page-subtitle">
            Add multiple API keys once. Agents use auto-assigned virtual keys (<code>vb-*</code>) that rotate around rate limits and token caps with zero context loss.
          </p>
        </div>
        <div className="row wrap gap-xs">
          <div className="segmented-pills" role="tablist" aria-label="Gateway workspace section">
            {(
              [
                { id: 'pool', label: 'Pool & Virtual Keys', icon: <ServerIcon size={13} /> },
                { id: 'analytics', label: `Usage & Analytics (${usageEvents.length})`, icon: <ActivityIcon size={13} /> },
              ] as const
            ).map((tabOpt) => {
              const active = subTab === tabOpt.id;
              return (
                <button
                  key={tabOpt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`seg-btn ${active ? 'is-selected' : ''}`}
                  onClick={() => setSubTab(tabOpt.id)}
                >
                  {active && (
                    <motion.span
                      layoutId="gatewaySubTabPill"
                      className="seg-indicator seg-dark"
                      transition={SPRING_SNAPPY}
                    />
                  )}
                  <span className="seg-text">
                    {tabOpt.icon}
                    {tabOpt.label}
                  </span>
                </button>
              );
            })}
          </div>
          {subTab === 'pool' && (
            <button type="button" className="primary-btn hero-cta" onClick={handleSave} disabled={saving}>
              <CheckIcon size={15} />
              <span>{saving ? 'Saving...' : 'Save Gateway'}</span>
            </button>
          )}
        </div>
      </div>

      {statusMsg && <div className="alert-ok">{statusMsg}</div>}

      {subTab === 'analytics' ? (
        <GatewayAnalyticsPanel
          usage={usageEvents}
          pool={sortedPool}
          healthMap={healthMap}
          onRefresh={() => void refreshTelemetry()}
          onClearUsage={async () => {
            await onClearUsage();
            setUsageEvents([]);
            await refreshTelemetry();
          }}
        />
      ) : (
        <>

      <div className="panel">
        <div className="panel-head wrap">
          <span className="row gap-xs">
            <ServerIcon size={16} />
            <span>
              Provider API Pool ({readyCount} ready / {sortedPool.length} total)
            </span>
          </span>
          <div className="row wrap gap-xs">
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="ghost-btn small"
                onClick={() => addPresetEntry(preset)}
              >
                <PlusIcon size={12} />
                <span>{preset.label}</span>
              </button>
            ))}
          </div>
        </div>

        {sortedPool.length === 0 ? (
          <div className="alert-warn">
            No API entries added yet. Pick a provider preset above (e.g. Groq, OpenRouter, Gemini, OpenAI, or Ollama) to power all 6 agents automatically.
          </div>
        ) : (
          <>
            <div className="agent-role-matrix" role="tablist" aria-label="Configured API pool entries">
              {sortedPool.map((entry, idx) => {
                const active = selectedEntry?.id === entry.id;
                const health = healthMap[entry.id];
                const test = testResults[entry.id];
                const pill = test
                  ? { cls: test.ok ? 'pill pill-ok' : 'pill pill-crit', label: test.ok ? `PASS ${test.latencyMs}ms` : 'FAIL' }
                  : formatHealthPill(entry, health);
                return (
                  <button
                    key={entry.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`agent-role-tile ${active ? 'is-selected' : ''}`}
                    onClick={() => setSelectedId(entry.id)}
                  >
                    {active && (
                      <motion.span
                        layoutId="gatewayEntryActiveRing"
                        className="agent-role-indicator"
                        transition={SPRING_SNAPPY}
                      />
                    )}
                    <div className="agent-role-tile-inner">
                      <div className="row between gap-xs">
                        <strong className="agent-role-name">
                          #{idx + 1} · {entry.label || entry.provider}
                        </strong>
                        <span className={pill.cls}>{pill.label}</span>
                      </div>
                      <div className="agent-role-sub mono">
                        {entry.provider} · {entry.model || 'no model'}
                      </div>
                      {health && health.requestsServed > 0 && (
                        <div className="muted tiny">
                          {health.requestsServed} req · {health.tokensServed.toLocaleString()} tok
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {selectedEntry && (
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={selectedEntry.id}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0, transition: { duration: 0.14 } }}
                  exit={{ opacity: 0, y: -3, transition: { duration: 0.08 } }}
                  className="agent-editor-panel"
                >
                  <div className="row between wrap gap-xs mb-sm">
                    <div className="row wrap gap-xs">
                      <strong style={{ fontSize: 15 }}>{selectedEntry.label || 'Pool Entry'}</strong>
                      <label className="checkbox-row tiny" style={{ marginLeft: 8 }}>
                        <input
                          type="checkbox"
                          checked={selectedEntry.enabled !== false}
                          onChange={(e) => updatePoolEntry(selectedEntry.id, { enabled: e.target.checked })}
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="row wrap gap-xs">
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => moveEntry(selectedEntry.id, -1)}
                        disabled={sortedPool[0]?.id === selectedEntry.id}
                        title="Higher priority"
                      >
                        <ArrowUpIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => moveEntry(selectedEntry.id, 1)}
                        disabled={sortedPool[sortedPool.length - 1]?.id === selectedEntry.id}
                        title="Lower priority"
                      >
                        <ArrowDownIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="primary-btn small"
                        onClick={() => void handleTest(selectedEntry)}
                        disabled={testingId === selectedEntry.id}
                      >
                        <ZapIcon size={13} />
                        <span>{testingId === selectedEntry.id ? 'Testing...' : 'Test API'}</span>
                      </button>
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => removeEntry(selectedEntry.id)}
                      >
                        <TrashIcon size={13} />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>

                  {testResults[selectedEntry.id] && (
                    <div
                      className={testResults[selectedEntry.id].ok ? 'alert-ok' : 'alert-error'}
                      style={{ marginBottom: 12 }}
                    >
                      {testResults[selectedEntry.id].ok ? 'PASS' : 'FAIL'} ({testResults[selectedEntry.id].latencyMs}ms):{' '}
                      {testResults[selectedEntry.id].message}
                    </div>
                  )}

                  {healthMap[selectedEntry.id]?.lastError && !testResults[selectedEntry.id] && (
                    <div className="alert-warn" style={{ marginBottom: 12 }}>
                      Last gateway note: {healthMap[selectedEntry.id].lastError}
                    </div>
                  )}

                  {isReasoningModel(selectedEntry.model) && selectedEntry.maxTokens < 4096 && (
                    <div className="alert-warn row between wrap gap-xs" style={{ marginBottom: 12 }}>
                      <span>
                        Reasoning model detected (<code>{selectedEntry.model}</code>). Under 4096 tokens it can spend the whole budget thinking before writing JSON.
                      </span>
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => updatePoolEntry(selectedEntry.id, { maxTokens: 4096 })}
                      >
                        Set 4096 tokens
                      </button>
                    </div>
                  )}

                  <div className="grid-2" style={{ marginBottom: 12 }}>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>Display Label</label>
                      <input
                        type="text"
                        value={selectedEntry.label}
                        placeholder="e.g. Groq Key 1"
                        onChange={(e) => updatePoolEntry(selectedEntry.id, { label: e.target.value })}
                      />
                    </div>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>Provider Driver</label>
                      <select
                        value={selectedEntry.provider}
                        onChange={(e) => {
                          const provider = e.target.value as ProviderType;
                          updatePoolEntry(selectedEntry.id, {
                            provider,
                            baseUrl: PROVIDER_URL_HINTS[provider],
                          });
                        }}
                      >
                        <option value="groq">Groq</option>
                        <option value="openai-compatible">OpenAI-Compatible (OpenAI / OpenRouter / Gemini)</option>
                        <option value="anthropic">Anthropic</option>
                        <option value="local">Local (Ollama / vLLM)</option>
                      </select>
                    </div>
                  </div>

                  <div className="settings-agent-row-top">
                    <div className="field">
                      <label>Max Tokens</label>
                      <input
                        type="number"
                        min={256}
                        step={256}
                        value={selectedEntry.maxTokens}
                        onChange={(e) =>
                          updatePoolEntry(selectedEntry.id, { maxTokens: Number(e.target.value) || 4096 })
                        }
                      />
                    </div>

                    <div className="field">
                      <label>
                        Model Identifier{' '}
                        {modelOptions[selectedEntry.id]?.length ? `(${modelOptions[selectedEntry.id].length})` : ''}
                      </label>
                      <div className="row gap-xs">
                        {modelOptions[selectedEntry.id]?.length && !manualModelIds[selectedEntry.id] ? (
                          <select
                            style={{ flex: 1, minWidth: 0 }}
                            value={selectedEntry.model}
                            onChange={(e) => {
                              if (e.target.value === '__manual__') {
                                setManualModelIds((prev) => ({ ...prev, [selectedEntry.id]: true }));
                              } else {
                                updatePoolEntry(selectedEntry.id, { model: e.target.value });
                              }
                            }}
                          >
                            {modelOptions[selectedEntry.id].map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                            <option value="__manual__">Enter manually…</option>
                          </select>
                        ) : (
                          <input
                            style={{ flex: 1, minWidth: 0 }}
                            type="text"
                            value={selectedEntry.model}
                            placeholder="Load models or enter ID"
                            onChange={(e) => updatePoolEntry(selectedEntry.id, { model: e.target.value })}
                          />
                        )}
                        <button
                          type="button"
                          className="ghost-btn"
                          onClick={() => void handleLoadModels(selectedEntry)}
                          disabled={loadingModelsId === selectedEntry.id || selectedEntry.provider === 'anthropic'}
                        >
                          <RefreshIcon size={13} />
                          <span>{loadingModelsId === selectedEntry.id ? 'Loading...' : 'Load'}</span>
                        </button>
                      </div>
                    </div>

                    <div className="field">
                      <label>RPM Cap</label>
                      <input
                        type="number"
                        min={1}
                        placeholder="Auto"
                        value={selectedEntry.rpmLimit ?? ''}
                        onChange={(e) =>
                          updatePoolEntry(selectedEntry.id, {
                            rpmLimit: e.target.value ? Math.max(1, Number(e.target.value)) : undefined,
                          })
                        }
                      />
                    </div>

                    <div className="field">
                      <label>TPM Cap</label>
                      <input
                        type="number"
                        min={500}
                        step={500}
                        placeholder="Auto"
                        value={selectedEntry.tpmLimit ?? ''}
                        onChange={(e) =>
                          updatePoolEntry(selectedEntry.id, {
                            tpmLimit: e.target.value ? Math.max(500, Number(e.target.value)) : undefined,
                          })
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
                          value={selectedEntry.baseUrl}
                          placeholder={PROVIDER_URL_HINTS[selectedEntry.provider]}
                          onChange={(e) => updatePoolEntry(selectedEntry.id, { baseUrl: e.target.value })}
                        />
                        <button
                          type="button"
                          className="ghost-btn"
                          onClick={() =>
                            updatePoolEntry(selectedEntry.id, { baseUrl: PROVIDER_URL_HINTS[selectedEntry.provider] })
                          }
                        >
                          Hint
                        </button>
                      </div>
                    </div>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>API Key {selectedEntry.provider === 'local' ? '(optional for local)' : ''}</label>
                      <input
                        type="password"
                        value={selectedEntry.apiKey}
                        placeholder="Enter API key..."
                        onChange={(e) => updatePoolEntry(selectedEntry.id, { apiKey: e.target.value })}
                      />
                    </div>
                  </div>
                </motion.div>
              </AnimatePresence>
            )}
          </>
        )}
      </div>

      <div className="panel">
        <div className="panel-head wrap">
          <span>Virtual Agent Keys (Auto-Assigned &amp; Failover Policy)</span>
          <span className="muted tiny">
            Agents never touch raw credentials directly — failures rotate transparently down the chain.
          </span>
        </div>

        <div className="grid-2">
          {AGENT_ROLES.map((role) => {
            const route = gw.virtualRoutes[role] ?? { virtualKey: VIRTUAL_AGENT_KEYS[role], mode: 'pool' as const };
            const resolved = resolveAgentPoolCandidates(role, draft);
            return (
              <div key={role} className="agent-editor-panel" style={{ padding: '12px 14px' }}>
                <div className="row between gap-xs mb-sm">
                  <strong>{ROLE_LABELS[role]}</strong>
                  <span className="pill mono">{route.virtualKey}</span>
                </div>

                <div className="field" style={{ marginBottom: 8 }}>
                  <label>Routing Policy</label>
                  <select
                    value={route.mode}
                    onChange={(e) => {
                      const mode = e.target.value as GatewayRoutingMode;
                      updateVirtualRoute(role, {
                        mode,
                        preferredEntryId:
                          mode === 'pool'
                            ? undefined
                            : (route.preferredEntryId ?? sortedPool[0]?.id),
                      });
                    }}
                  >
                    <option value="pool">Auto Failover Pool (priority order)</option>
                    <option value="prefer_entry">Prefer Specific API + Pool Failover</option>
                    <option value="pin_entry">Pin Specific API (strict)</option>
                  </select>
                </div>

                {route.mode !== 'pool' && (
                  <div className="field" style={{ marginBottom: 8 }}>
                    <label>Preferred API Entry</label>
                    <select
                      value={route.preferredEntryId ?? ''}
                      onChange={(e) => updateVirtualRoute(role, { preferredEntryId: e.target.value || undefined })}
                    >
                      <option value="">Select pool entry…</option>
                      {sortedPool.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.label} ({e.provider}/{e.model})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {route.mode === 'prefer_entry' && (
                  <label className="checkbox-row tiny" style={{ marginBottom: 8 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(route.sameProviderOnly)}
                      onChange={(e) => updateVirtualRoute(role, { sameProviderOnly: e.target.checked })}
                    />
                    <span>Restrict failover to same provider only</span>
                  </label>
                )}

                <div className="muted tiny mono">
                  Route:{' '}
                  {resolved.length > 0
                    ? resolved.map((e) => e.label).join(' → ')
                    : 'No active API entry matched'}
                </div>
              </div>
            );
          })}
        </div>
      </div>
        </>
      )}
    </div>
  );
}
