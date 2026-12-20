import {
  AgentLLMConfig,
  AgentRole,
  AppSettings,
  DEFAULT_GROQ_LIMITS,
  GatewayAnalyticsSummary,
  GatewayEndpointBreakdown,
  GatewayPoolEntry,
  GatewayRoleBreakdown,
  GatewayUsageEvent,
  LLMGatewayConfig,
  VirtualAgentRoute,
} from './types.js';

export const AGENT_ROLES: AgentRole[] = [
  'recon',
  'designer',
  'analyst',
  'reporter',
  'chaos',
  'browser_decision',
];

export const VIRTUAL_AGENT_KEYS: Record<AgentRole, string> = {
  recon: 'vb-recon',
  designer: 'vb-designer',
  analyst: 'vb-analyst',
  reporter: 'vb-reporter',
  chaos: 'vb-chaos',
  browser_decision: 'vb-browser',
};

export function createDefaultVirtualRoutes(): Record<AgentRole, VirtualAgentRoute> {
  return Object.fromEntries(
    AGENT_ROLES.map((role) => [
      role,
      {
        virtualKey: VIRTUAL_AGENT_KEYS[role],
        mode: 'pool',
      } satisfies VirtualAgentRoute,
    ])
  ) as Record<AgentRole, VirtualAgentRoute>;
}

export function createDefaultGatewayConfig(): LLMGatewayConfig {
  return {
    enabled: true,
    pool: [],
    virtualRoutes: createDefaultVirtualRoutes(),
  };
}

export function isReasoningModel(model?: string): boolean {
  return /(gpt-oss|\bo[134](?:$|-)|\br1\b|deepseek-r1|\bqwq\b|reasoning|thinking)/i.test(
    String(model ?? '')
  );
}

export function isGatewayEntryReady(
  entry?: Partial<GatewayPoolEntry> | Partial<AgentLLMConfig>
): boolean {
  if (!entry?.provider || !entry.baseUrl?.trim() || !entry.model?.trim()) return false;
  return entry.provider === 'local' || Boolean(entry.apiKey?.trim());
}

/**
 * Migrate legacy per-agent configs into shared LLM Gateway pool entries on upgrade.
 */
export function ensureGatewayConfig(settings: Partial<AppSettings>): LLMGatewayConfig {
  const existing = settings.gateway;
  const defaultRoutes = createDefaultVirtualRoutes();
  if (existing && (existing.pool.length > 0 || existing.enabled === false)) {
    const mergedRoutes = { ...defaultRoutes };
    for (const role of AGENT_ROLES) {
      const saved = existing.virtualRoutes?.[role];
      mergedRoutes[role] = {
        virtualKey: saved?.virtualKey || VIRTUAL_AGENT_KEYS[role],
        mode: saved?.mode ?? 'pool',
        ...(saved?.preferredEntryId ? { preferredEntryId: saved.preferredEntryId } : {}),
        ...(saved?.sameProviderOnly ? { sameProviderOnly: true } : {}),
      };
    }
    return {
      enabled: existing.enabled !== false,
      pool: existing.pool.map((entry, idx) => ({
        ...entry,
        maxTokens: entry.maxTokens || 4096,
        enabled: entry.enabled !== false,
        priority: Number.isFinite(entry.priority) ? entry.priority : idx + 1,
      })),
      virtualRoutes: mergedRoutes,
    };
  }

  const pool: GatewayPoolEntry[] = [];
  const sigToId = new Map<string, string>();
  const roleToId = new Map<AgentRole, string>();
  const groqLimits = settings.groqLimits ?? DEFAULT_GROQ_LIMITS;

  for (const role of AGENT_ROLES) {
    const cfg = settings.agents?.[role];
    if (!isGatewayEntryReady(cfg)) continue;
    const normKey = cfg!.apiKey?.trim() ?? '';
    const sig = `${cfg!.provider}|${cfg!.baseUrl.trim()}|${normKey}|${cfg!.model.trim()}`;
    let entryId = sigToId.get(sig);
    if (!entryId) {
      entryId = `gw_${pool.length + 1}`;
      sigToId.set(sig, entryId);
      const shortModel = cfg!.model.trim().split('/').pop() || cfg!.model.trim();
      pool.push({
        id: entryId,
        label: `${cfg!.provider} · ${shortModel}${pool.length > 0 ? ` #${pool.length + 1}` : ''}`,
        provider: cfg!.provider,
        baseUrl: cfg!.baseUrl.trim(),
        apiKey: normKey,
        model: cfg!.model.trim(),
        temperature: cfg!.temperature ?? 0.2,
        maxTokens: cfg!.maxTokens || 4096,
        ...(cfg!.provider === 'groq'
          ? { rpmLimit: groqLimits.requestsPerMinute, tpmLimit: groqLimits.tokensPerMinute }
          : {}),
        enabled: true,
        priority: pool.length + 1,
      });
    }
    roleToId.set(role, entryId);
  }

  const distinctIds = new Set(roleToId.values());
  const virtualRoutes = { ...defaultRoutes };
  if (distinctIds.size > 1) {
    for (const role of AGENT_ROLES) {
      const id = roleToId.get(role);
      if (id) {
        virtualRoutes[role] = {
          virtualKey: VIRTUAL_AGENT_KEYS[role],
          mode: 'prefer_entry',
          preferredEntryId: id,
        };
      }
    }
  }

  return { enabled: true, pool, virtualRoutes };
}

export function resolveAgentPoolCandidates(
  role: AgentRole,
  settings?: Partial<AppSettings>
): GatewayPoolEntry[] {
  const gw = settings?.gateway;
  if (!gw || gw.enabled === false) return [];
  const enabled = gw.pool
    .filter((entry) => entry.enabled !== false && isGatewayEntryReady(entry))
    .slice()
    .sort((a, b) => a.priority - b.priority);
  if (enabled.length === 0) return [];

  const route = gw.virtualRoutes?.[role];
  if (!route || route.mode === 'pool') return enabled;

  const preferred = route.preferredEntryId
    ? enabled.find((e) => e.id === route.preferredEntryId)
    : undefined;
  if (route.mode === 'pin_entry') {
    return preferred ? [preferred] : [];
  }

  if (!preferred) return enabled;
  const fallbacks = enabled.filter((e) => {
    if (e.id === preferred.id) return false;
    return route.sameProviderOnly ? e.provider === preferred.provider : true;
  });
  return [preferred, ...fallbacks];
}

export function isAgentReadyWithGateway(
  role: AgentRole,
  settings?: Partial<AppSettings>
): boolean {
  if (resolveAgentPoolCandidates(role, settings).length > 0) return true;
  if (settings?.gateway?.enabled !== false && (settings?.gateway?.pool?.length ?? 0) > 0) {
    // User explicitly configured gateway pool, so an agent with zero valid enabled candidates is unready
    return false;
  }
  return isGatewayEntryReady(settings?.agents?.[role]);
}

export function resolveEffectiveAgentConfig(
  role: AgentRole,
  settings: AppSettings
): AgentLLMConfig {
  const first = resolveAgentPoolCandidates(role, settings)[0];
  if (first) {
    return {
      provider: first.provider,
      baseUrl: first.baseUrl,
      apiKey: first.apiKey,
      model: first.model,
      temperature: first.temperature,
      maxTokens: first.maxTokens,
    };
  }
  return settings.agents[role];
}

export function aggregateGatewayAnalytics(events: GatewayUsageEvent[]): GatewayAnalyticsSummary {
  if (events.length === 0) {
    return {
      totalCalls: 0,
      okCalls: 0,
      failedCalls: 0,
      failoverRescues: 0,
      rateLimitHits: 0,
      lengthCutoffs: 0,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
      byRole: [],
      byEndpoint: [],
      insights: ['Run an audit or test an API entry to start collecting token and routing analytics.'],
    };
  }

  let okCalls = 0;
  let failedCalls = 0;
  let failoverRescues = 0;
  let rateLimitHits = 0;
  let lengthCutoffs = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  const latencies: number[] = [];

  const roleAcc = new Map<AgentRole, GatewayRoleBreakdown & { latSum: number }>();
  const endpointAcc = new Map<string, GatewayEndpointBreakdown & { latSum: number }>();

  for (const ev of events) {
    const isOk = ev.status === 'ok';
    if (isOk) okCalls += 1;
    else failedCalls += 1;
    if (isOk && ev.failoverAttempt > 0) failoverRescues += 1;
    if (ev.status === 'rate_limited') rateLimitHits += 1;
    if (ev.status === 'length_cutoff') lengthCutoffs += 1;

    promptTokens += ev.promptTokens;
    completionTokens += ev.completionTokens;
    reasoningTokens += ev.reasoningTokens;
    totalTokens += ev.totalTokens;
    latencies.push(ev.latencyMs);

    const r = roleAcc.get(ev.role) ?? {
      role: ev.role,
      virtualKey: ev.virtualKey || VIRTUAL_AGENT_KEYS[ev.role],
      calls: 0,
      okCalls: 0,
      failoverCalls: 0,
      errorCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      avgLatencyMs: 0,
      tokenSharePct: 0,
      latSum: 0,
    };
    r.calls += 1;
    if (isOk) r.okCalls += 1;
    else r.errorCalls += 1;
    if (ev.failoverAttempt > 0) r.failoverCalls += 1;
    r.promptTokens += ev.promptTokens;
    r.completionTokens += ev.completionTokens;
    r.reasoningTokens += ev.reasoningTokens;
    r.totalTokens += ev.totalTokens;
    r.latSum += ev.latencyMs;
    roleAcc.set(ev.role, r);

    const epKey = ev.entryId || `${ev.provider}:${ev.model}:${ev.entryLabel}`;
    const ep = endpointAcc.get(epKey) ?? {
      key: epKey,
      entryId: ev.entryId,
      label: ev.entryLabel || `${ev.provider}/${ev.model}`,
      provider: ev.provider,
      model: ev.model,
      calls: 0,
      okCalls: 0,
      rateLimitedCount: 0,
      lengthCutoffCount: 0,
      errorCount: 0,
      failoverRescues: 0,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      avgLatencyMs: 0,
      tokenSharePct: 0,
      latSum: 0,
    };
    ep.calls += 1;
    if (isOk) ep.okCalls += 1;
    else ep.errorCount += 1;
    if (isOk && ev.failoverAttempt > 0) ep.failoverRescues += 1;
    if (ev.status === 'rate_limited') ep.rateLimitedCount += 1;
    if (ev.status === 'length_cutoff') ep.lengthCutoffCount += 1;
    ep.promptTokens += ev.promptTokens;
    ep.completionTokens += ev.completionTokens;
    ep.reasoningTokens += ev.reasoningTokens;
    ep.totalTokens += ev.totalTokens;
    ep.latSum += ev.latencyMs;
    endpointAcc.set(epKey, ep);
  }

  const safeTotalTokens = Math.max(1, totalTokens);
  const byRole: GatewayRoleBreakdown[] = [...roleAcc.values()]
    .map(({ latSum, ...rest }) => ({
      ...rest,
      avgLatencyMs: Math.round(latSum / Math.max(1, rest.calls)),
      tokenSharePct: Math.round((rest.totalTokens / safeTotalTokens) * 1000) / 10,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);

  const byEndpoint: GatewayEndpointBreakdown[] = [...endpointAcc.values()]
    .map(({ latSum, ...rest }) => ({
      ...rest,
      avgLatencyMs: Math.round(latSum / Math.max(1, rest.calls)),
      tokenSharePct: Math.round((rest.totalTokens / safeTotalTokens) * 1000) / 10,
    }))
    .sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens);

  const sortedLat = [...latencies].sort((a, b) => a - b);
  const avgLatencyMs = Math.round(latencies.reduce((s, n) => s + n, 0) / latencies.length);
  const p95Idx = Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95));
  const p95LatencyMs = Math.round(sortedLat[p95Idx] ?? avgLatencyMs);

  const insights: string[] = [];
  const topRole = byRole[0];
  if (topRole && totalTokens > 0) {
    insights.push(
      `Top token consumer: ${topRole.virtualKey} (${topRole.role}) accounts for ${topRole.tokenSharePct}% (${topRole.totalTokens.toLocaleString()} tok across ${topRole.calls} calls).`
    );
  }
  if (reasoningTokens > 0 && completionTokens > 0) {
    const reasonPct = Math.round((reasoningTokens / completionTokens) * 100);
    if (reasonPct >= 35) {
      insights.push(
        `${reasonPct}% of completion tokens (${reasoningTokens.toLocaleString()} tok) were internal reasoning — keep Max Tokens >= 4096 or pair a fast non-reasoning backup.`
      );
    }
  }
  if (failoverRescues > 0) {
    insights.push(
      `Gateway rescued ${failoverRescues} request(s) automatically via backup pool keys without losing audit context.`
    );
  }
  if (lengthCutoffs > 0) {
    insights.push(
      `${lengthCutoffs} request(s) hit completion token cutoff — consider increasing Max Tokens or routing large steps to a non-reasoning model.`
    );
  }
  if (rateLimitHits > 0 && byEndpoint.length <= 1) {
    insights.push(
      `${rateLimitHits} rate-limit hit(s) observed with only ${byEndpoint.length} endpoint active — add a second key or provider in the Pool for instant failover.`
    );
  }
  if (insights.length === 0) {
    insights.push(`Healthy gateway throughput: ${okCalls}/${events.length} calls succeeded (${avgLatencyMs}ms avg latency).`);
  }

  return {
    totalCalls: events.length,
    okCalls,
    failedCalls,
    failoverRescues,
    rateLimitHits,
    lengthCutoffs,
    promptTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
    avgLatencyMs,
    p95LatencyMs,
    byRole,
    byEndpoint,
    insights,
  };
}

export function formatGatewayUsageCsv(events: GatewayUsageEvent[]): string {
  const esc = (val: unknown) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const headers = [
    'timestamp',
    'runId',
    'role',
    'virtualKey',
    'entryLabel',
    'provider',
    'model',
    'status',
    'httpStatus',
    'failoverAttempt',
    'promptTokens',
    'completionTokens',
    'reasoningTokens',
    'totalTokens',
    'latencyMs',
    'error',
  ];
  const rows = events.map((ev) =>
    [
      ev.timestamp,
      ev.runId ?? '',
      ev.role,
      ev.virtualKey,
      ev.entryLabel,
      ev.provider,
      ev.model,
      ev.status,
      ev.httpStatus ?? '',
      ev.failoverAttempt,
      ev.promptTokens,
      ev.completionTokens,
      ev.reasoningTokens,
      ev.totalTokens,
      ev.latencyMs,
      ev.error ?? '',
    ]
      .map(esc)
      .join(',')
  );
  return [headers.join(','), ...rows].join('\n');
}
