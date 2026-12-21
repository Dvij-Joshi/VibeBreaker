import {
  isGatewayEntryReady,
  isReasoningModel,
  resolveAgentPoolCandidates,
} from './gateway.js';
import {
  AgentRole,
  AppSettings,
  DEFAULT_GROQ_LIMITS,
  MonitorEvent,
  RunRecord,
  SimulationPreset,
} from './types.js';

export interface AuditTokenEstimateInput {
  dryRun: boolean;
  skipLoad: boolean;
  browserTesting: boolean;
  browserInternals: boolean;
  browserDecisionReady: boolean;
  requireApproval: boolean;
  runLighthouse: boolean;
  runSimulation: boolean;
  simulationPreset: SimulationPreset;
  manifestStats?: { routes: number; features: number; workflows: number } | null;
  roleCount?: number;
  serviceKeyCount?: number;
  settings?: Partial<AppSettings> | null;
  projectRuns?: RunRecord[];
}

export interface AuditTokenPhaseEstimate {
  id: 'planning' | 'browser' | 'analyst' | 'simulation_chaos';
  label: string;
  minTokens: number;
  maxTokens: number;
  minRequests: number;
  maxRequests: number;
  note?: string;
}

export interface MeteredRunBaseline {
  runId: string;
  totalTokens: number;
  modelRequests: number;
  startedAt: string;
}

export interface AuditTokenEstimate {
  minTokens: number;
  maxTokens: number;
  midTokens: number;
  minRequests: number;
  maxRequests: number;
  hasReasoningModel: boolean;
  tpmLimit: number | null;
  phases: AuditTokenPhaseEstimate[];
  lastMatchedRun: MeteredRunBaseline | null;
  notes: string[];
}

function extractEventTokens(ev: MonitorEvent): number {
  const data = ev.data;
  if (!data) return 0;
  if (typeof data.totalTokens === 'number' && data.totalTokens > 0) return data.totalTokens;
  if (typeof data.tokens === 'number' && data.tokens > 0) return data.tokens;
  const usage = data.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage.total_tokens === 'number' && usage.total_tokens > 0) {
    return usage.total_tokens;
  }
  return 0;
}

/** Finds the latest completed run in the same execution mode that recorded metered token telemetry. */
export function findLatestMeteredRunBaseline(
  runs: RunRecord[] | undefined,
  dryRun: boolean
): MeteredRunBaseline | null {
  if (!runs || runs.length === 0) return null;
  const sorted = runs
    .filter((r) => r.status === 'completed' && r.dryRun === dryRun && Array.isArray(r.monitorEvents))
    .slice()
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

  for (const run of sorted) {
    let totalTokens = 0;
    let modelRequests = 0;
    for (const ev of run.monitorEvents ?? []) {
      if (ev.kind === 'model_request') modelRequests += 1;
      if (ev.kind === 'model_response') totalTokens += extractEventTokens(ev);
    }
    if (totalTokens > 0) {
      return {
        runId: run.id,
        totalTokens,
        modelRequests,
        startedAt: run.startedAt,
      };
    }
  }
  return null;
}

function resolveRoleModelInfo(
  role: AgentRole,
  settings?: Partial<AppSettings> | null
): { model?: string; provider?: string; tpmLimit?: number } {
  if (!settings) return {};
  const poolCandidate = resolveAgentPoolCandidates(role, settings)[0];
  if (poolCandidate) {
    return {
      model: poolCandidate.model,
      provider: poolCandidate.provider,
      tpmLimit:
        poolCandidate.tpmLimit ??
        (poolCandidate.provider === 'groq'
          ? (settings.groqLimits ?? DEFAULT_GROQ_LIMITS).tokensPerMinute
          : undefined),
    };
  }
  const legacy = settings.agents?.[role];
  if (legacy && isGatewayEntryReady(legacy)) {
    return {
      model: legacy.model,
      provider: legacy.provider,
      tpmLimit:
        legacy.provider === 'groq'
          ? (settings.groqLimits ?? DEFAULT_GROQ_LIMITS).tokensPerMinute
          : undefined,
    };
  }
  return {};
}

function roundToTen(n: number): number {
  return Math.max(0, Math.round(n / 10) * 10);
}

/**
 * Estimates total LLM tokens and model requests for the current Audit Runner configuration.
 * Deterministic tools (autocannon, Lighthouse, Locust/Toxiproxy traffic) contribute 0 LLM tokens.
 */
export function estimateAuditTokenUsage(input: AuditTokenEstimateInput): AuditTokenEstimate {
  const manifestRoutes = input.manifestStats?.routes ?? 0;
  const manifestFeatures = input.manifestStats?.features ?? 0;
  const manifestWorkflows = input.manifestStats?.workflows ?? 0;
  const roleCount = Math.max(0, input.roleCount ?? 0);
  const serviceKeyCount = Math.max(0, input.serviceKeyCount ?? 0);
  const chaosTargetsCount = input.settings?.safety?.permittedChaosTargets?.length ?? 0;

  const activeRoles: AgentRole[] = ['recon', 'designer'];
  if (!input.dryRun) {
    activeRoles.push('analyst');
    if (input.browserTesting && input.browserDecisionReady) {
      activeRoles.push('browser_decision');
    }
    if (chaosTargetsCount > 0) {
      activeRoles.push('chaos', 'reporter');
    }
  }

  let hasReasoningModel = false;
  let minTpmLimit: number | null = null;
  for (const role of activeRoles) {
    const info = resolveRoleModelInfo(role, input.settings);
    if (info.model && isReasoningModel(info.model)) {
      hasReasoningModel = true;
    }
    if (typeof info.tpmLimit === 'number' && info.tpmLimit > 0) {
      minTpmLimit = minTpmLimit === null ? info.tpmLimit : Math.min(minTpmLimit, info.tpmLimit);
    }
  }

  const reasoningFactor = hasReasoningModel ? 1.2 : 1;

  // 1. Recon + Test Case Designer (runs in both live and dry-run modes)
  const manifestPayloadTokens =
    manifestRoutes * 45 +
    manifestFeatures * 85 +
    manifestWorkflows * 105 +
    roleCount * 280 +
    serviceKeyCount * 160;
  const chunkExtraBatches = manifestPayloadTokens > 2200 ? Math.ceil(manifestPayloadTokens / 2400) - 1 : 0;

  let planMin = 3800 + Math.round(manifestPayloadTokens * 0.7);
  let planMax = 7000 + Math.round(manifestPayloadTokens * 1.15 + chunkExtraBatches * 750);
  if (!input.browserTesting && !input.browserInternals) {
    planMin -= 250;
    planMax -= 400;
  }
  const planMinReq = 2 + chunkExtraBatches;
  const planMaxReq = 4 + chunkExtraBatches + (manifestRoutes > 12 ? 1 : 0);

  // 2. Browser Decision Agent (CDP plan + verdict calls; skipped in dry-run or without LLM key)
  let browserMin = 0;
  let browserMax = 0;
  let browserMinReq = 0;
  let browserMaxReq = 0;
  let browserNote: string | undefined;

  if (input.dryRun) {
    browserNote = 'Skipped in dry-run';
  } else if (!input.browserTesting) {
    browserNote = 'Browser probes off';
  } else if (!input.browserDecisionReady) {
    browserNote = '0 tok (no browser LLM key)';
  } else {
    const flowBonus = manifestWorkflows > 0 ? Math.min(3200, manifestWorkflows * 600) : 0;
    browserMin = 4000;
    browserMax = 11500 + flowBonus;
    browserMinReq = 4;
    browserMaxReq = 8 + (manifestWorkflows > 0 ? 2 : 0);
    if (input.browserInternals) {
      browserMin += 4000;
      browserMax += 10500;
      browserMinReq += 4;
      browserMaxReq += 8;
    }
  }

  // 3. Analyst & adaptive follow-ups (early-returns at 0 LLM calls when all cases are skipped in dry-run)
  let analystMin = 0;
  let analystMax = 0;
  let analystMinReq = 0;
  let analystMaxReq = 0;
  if (!input.dryRun) {
    const scaleBonus = Math.min(1800, manifestRoutes * 25 + roleCount * 220 + manifestFeatures * 45);
    const loadBonus = input.skipLoad ? 0 : 280;
    analystMin = 2500 + Math.round(scaleBonus * 0.45) + Math.round(loadBonus * 0.6);
    analystMax = 5600 + scaleBonus + loadBonus;
    analystMinReq = 1;
    analystMaxReq = 2;
  }

  // 4. Optional Simulation Persona Planner + Chaos / Reporter narrative
  let extraMin = 0;
  let extraMax = 0;
  let extraMinReq = 0;
  let extraMaxReq = 0;
  if (!input.dryRun) {
    if (input.runSimulation) {
      extraMin += 1100;
      extraMax += 2100;
      extraMinReq += 1;
      extraMaxReq += 1;
    }
    if (chaosTargetsCount > 0) {
      const activeChaos = Math.min(2, chaosTargetsCount);
      extraMin += activeChaos * 700 + 1100;
      extraMax += activeChaos * 1400 + 2300;
      extraMinReq += activeChaos + 1;
      extraMaxReq += activeChaos + 1;
    }
  }

  const phases: AuditTokenPhaseEstimate[] = [
    {
      id: 'planning',
      label: 'Recon & plan',
      minTokens: roundToTen(planMin * reasoningFactor),
      maxTokens: roundToTen(planMax * reasoningFactor),
      minRequests: planMinReq,
      maxRequests: planMaxReq,
      ...(input.requireApproval ? { note: '+~3k/rev if edited' } : {}),
    },
    {
      id: 'browser',
      label: 'Browser agent',
      minTokens: roundToTen(browserMin * reasoningFactor),
      maxTokens: roundToTen(browserMax * reasoningFactor),
      minRequests: browserMinReq,
      maxRequests: browserMaxReq,
      ...(browserNote ? { note: browserNote } : {}),
    },
    {
      id: 'analyst',
      label: 'Analyst & triage',
      minTokens: roundToTen(analystMin * reasoningFactor),
      maxTokens: roundToTen(analystMax * reasoningFactor),
      minRequests: analystMinReq,
      maxRequests: analystMaxReq,
      ...(input.dryRun ? { note: 'Skipped in dry-run' } : {}),
    },
    {
      id: 'simulation_chaos',
      label: 'Sim & chaos',
      minTokens: roundToTen(extraMin * reasoningFactor),
      maxTokens: roundToTen(extraMax * reasoningFactor),
      minRequests: extraMinReq,
      maxRequests: extraMaxReq,
      ...(input.dryRun && (input.runSimulation || chaosTargetsCount > 0)
        ? { note: 'Skipped in dry-run' }
        : extraMax === 0
          ? { note: input.runSimulation ? 'Off' : '0 tok (Lighthouse/Locust local)' }
          : undefined),
    },
  ];

  const minTokens = phases.reduce((sum, p) => sum + p.minTokens, 0);
  const maxTokens = phases.reduce((sum, p) => sum + p.maxTokens, 0);
  const minRequests = phases.reduce((sum, p) => sum + p.minRequests, 0);
  const maxRequests = phases.reduce((sum, p) => sum + p.maxRequests, 0);

  const notes: string[] = [];
  if (input.runLighthouse && !input.dryRun) {
    notes.push('Lighthouse: 0 LLM tok');
  }
  if (!input.skipLoad && !input.dryRun) {
    notes.push('Load burst: 0 direct LLM tok');
  }
  if (hasReasoningModel) {
    notes.push('Reasoning model overhead included');
  }
  if (minTpmLimit !== null && maxTokens > minTpmLimit) {
    notes.push(`${minTpmLimit.toLocaleString()} TPM cap · Gateway auto-paces multi-call stages`);
  }

  return {
    minTokens,
    maxTokens,
    midTokens: roundToTen((minTokens + maxTokens) / 2),
    minRequests,
    maxRequests,
    hasReasoningModel,
    tpmLimit: minTpmLimit,
    phases,
    lastMatchedRun: findLatestMeteredRunBaseline(input.projectRuns, input.dryRun),
    notes,
  };
}
