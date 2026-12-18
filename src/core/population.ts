import { callAgentJson, LLMClient } from './llm.js';
import { openManagedToxiproxySession } from './network-sim.js';
import { assertUrlAllowed } from './safety.js';
import { createResourceTelemetryCollector, runSlowUxProbe } from './telemetry.js';
import type {
  AgentLLMConfig,
  AttackSurfaceMap,
  Finding,
  MonitorEvent,
  NetworkProfileId,
  PersonaMetricsRow,
  ResourceTelemetrySummary,
  SimulationPersonaSpec,
  SimulationPreset,
  SimulationReport,
  SimulationSample,
  SimulationStepSpec,
  SlowUxProbeResult,
} from '../shared/types.js';

export const SIMULATION_PRESETS: Record<
  SimulationPreset,
  { label: string; users: number; spawnRate: number; durationSec: number }
> = {
  smoke_mix: {
    label: 'Smoke Mix (40 VUs · 12s)',
    users: 40,
    spawnRate: 10,
    durationSec: 12,
  },
  launch_spike: {
    label: 'Launch Spike (150 VUs · 20s)',
    users: 150,
    spawnRate: 25,
    durationSec: 20,
  },
  breakpoint_ramp: {
    label: 'Breakpoint Ramp (320 VUs · 28s)',
    users: 320,
    spawnRate: 18,
    durationSec: 28,
  },
};

function materializeSimPath(rawPath: string): string {
  return rawPath
    .replace(/:([a-zA-Z0-9_]+)/g, '1')
    .replace(/\{([^}]+)\}/g, '1')
    .replace(/\/+$/, '') || '/';
}

function buildSampleBodyForRoute(inputFields: string[], pathStr: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of inputFields) {
    const f = field.toLowerCase();
    if (f.includes('email')) body[field] = 'sim.user@aether.local';
    else if (f.includes('pass')) body[field] = 'sim-probe-pass';
    else if (f.includes('qty') || f.includes('quantity')) body[field] = 1;
    else if (f.includes('id') || f.includes('item')) body[field] = 1;
    else if (f.includes('price') || f.includes('amount')) body[field] = 10;
    else body[field] = 'probe';
  }
  if (Object.keys(body).length === 0) {
    if (/login|auth|signin/i.test(pathStr)) {
      return { email: 'sim.user@aether.local', password: 'sim-probe-pass' };
    }
    return { itemId: 1, quantity: 1 };
  }
  return body;
}

export function buildDefaultPopulationPlan(
  surface?: AttackSurfaceMap
): SimulationPersonaSpec[] {
  const routes = surface?.routes ?? [];
  const safeGetPaths = routes
    .filter(
      (r) =>
        r.method.toUpperCase() === 'GET' &&
        !/admin|redirect|debug|logout|delete/i.test(r.path)
    )
    .map((r) => materializeSimPath(r.path));

  const uniqueGets = [...new Set(['/', ...safeGetPaths])].slice(0, 4);
  const browseSteps: SimulationStepSpec[] = uniqueGets.map((p) => ({
    method: 'GET',
    path: p,
  }));

  const postRoute =
    routes.find(
      (r) =>
        r.method.toUpperCase() === 'POST' &&
        /cart|checkout|order|review|support|login|auth/i.test(r.path)
    ) ?? routes.find((r) => r.method.toUpperCase() === 'POST');

  const writeSteps: SimulationStepSpec[] = [
    browseSteps[0] ?? { method: 'GET', path: '/' },
    ...(browseSteps[1] ? [browseSteps[1]] : []),
    ...(postRoute
      ? [
          {
            method: 'POST' as const,
            path: materializeSimPath(postRoute.path),
            body: buildSampleBodyForRoute(postRoute.inputFields, postRoute.path),
          },
        ]
      : []),
  ];

  return [
    {
      id: 'mobile_shoppers',
      name: 'Mobile Shoppers',
      weightPct: 45,
      networkProfile: 'average_mobile',
      thinkTimeMinMs: 650,
      thinkTimeMaxMs: 1800,
      steps: browseSteps.slice(0, 3),
    },
    {
      id: 'fast_buyers',
      name: 'Fast Buyers',
      weightPct: 25,
      networkProfile: 'fiber_wifi',
      thinkTimeMinMs: 250,
      thinkTimeMaxMs: 900,
      steps: writeSteps,
    },
    {
      id: 'slow_3g_visitors',
      name: 'Slow-3G Visitors',
      weightPct: 20,
      networkProfile: 'slow_3g',
      thinkTimeMinMs: 900,
      thinkTimeMaxMs: 2200,
      steps: writeSteps.slice(0, 2),
    },
    {
      id: 'flaky_retryers',
      name: 'Flaky-Net Retryers',
      weightPct: 10,
      networkProfile: 'flaky_drop',
      thinkTimeMinMs: 200,
      thinkTimeMaxMs: 700,
      steps: writeSteps,
    },
  ];
}

export async function planPopulationSimulation(
  surface: AttackSurfaceMap | undefined,
  llm?: LLMClient,
  designerConfig?: AgentLLMConfig,
  signal?: AbortSignal
): Promise<SimulationPersonaSpec[]> {
  const baseline = buildDefaultPopulationPlan(surface);
  const observedPaths = new Set((surface?.routes ?? []).map((r) => materializeSimPath(r.path)));
  for (const feat of surface?.features ?? []) {
    for (const entry of feat.entryRoutes) {
      const cleaned = entry.trim().split('(')[0].replace(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/i, '').trim();
      if (cleaned) observedPaths.add(materializeSimPath(cleaned));
    }
  }
  observedPaths.add('/');

  if (
    !llm ||
    !designerConfig ||
    !designerConfig.model?.trim() ||
    !(designerConfig.provider === 'local' || designerConfig.apiKey?.trim()) ||
    (surface?.routes.length ?? 0) === 0
  ) {
    return baseline;
  }

  try {
    const allowedNetworks: NetworkProfileId[] = [
      'fiber_wifi',
      'average_mobile',
      'slow_3g',
      'flaky_drop',
    ];
    const response = await callAgentJson<{ personas?: SimulationPersonaSpec[] }>(
      llm,
      'designer',
      designerConfig,
      [
        'You design realistic synthetic traffic personas for application stress testing.',
        'Generate 4 distinct user personas summing roughly to 100 weightPct across network profiles: fiber_wifi, average_mobile, slow_3g, flaky_drop.',
        'Use ONLY exact paths from the provided routes list. Only GET or POST methods.',
        'Return strict JSON: {"personas":[{"id":"...","name":"...","weightPct":45,"networkProfile":"average_mobile","thinkTimeMinMs":600,"thinkTimeMaxMs":1600,"steps":[{"method":"GET","path":"/"}]}]}',
      ].join('\n'),
      JSON.stringify({
        routes: (surface?.routes ?? []).slice(0, 12).map((r) => ({
          method: r.method,
          path: materializeSimPath(r.path),
          inputFields: r.inputFields,
        })),
        features: (surface?.features ?? []).slice(0, 8).map((f) => ({
          name: f.name,
          entryRoutes: f.entryRoutes,
          rolesAllowed: f.rolesAllowed,
        })),
        workflows: (surface?.workflows ?? []).slice(0, 6),
      }),
      signal
    );

    const parsed = Array.isArray(response?.personas) ? response.personas : [];
    const validated: SimulationPersonaSpec[] = [];
    for (const p of parsed.slice(0, 5)) {
      if (!p?.name || !Array.isArray(p.steps) || p.steps.length === 0) continue;
      const safeSteps: SimulationStepSpec[] = [];
      for (const s of p.steps.slice(0, 5)) {
        const cleanPath = materializeSimPath(String(s.path || '/'));
        if (!observedPaths.has(cleanPath)) continue;
        const method = String(s.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
        safeSteps.push({
          method,
          path: cleanPath,
          ...(method === 'POST' && s.body && typeof s.body === 'object' ? { body: s.body } : {}),
        });
      }
      if (safeSteps.length === 0) continue;
      const networkProfile = allowedNetworks.includes(p.networkProfile)
        ? p.networkProfile
        : 'average_mobile';
      validated.push({
        id: String(p.id || `persona_${validated.length + 1}`).replace(/[^a-zA-Z0-9_]/g, '_'),
        name: String(p.name).slice(0, 40),
        weightPct: Math.min(80, Math.max(5, Number(p.weightPct) || 25)),
        networkProfile,
        thinkTimeMinMs: Math.max(100, Number(p.thinkTimeMinMs) || 400),
        thinkTimeMaxMs: Math.max(200, Number(p.thinkTimeMaxMs) || 1200),
        steps: safeSteps,
      });
    }
    return validated.length >= 2 ? validated : baseline;
  } catch {
    return baseline;
  }
}

export function detectSimulationBreakpoint(timeline: SimulationSample[]): number | undefined {
  let consecutiveLatencyHigh = 0;
  for (const pt of timeline) {
    if (pt.users <= 0) continue;
    if (pt.failRatioPct >= 15) return pt.users;
    if (pt.failRatioPct >= 5) return pt.users;
    if (pt.p95Ms >= 1800) {
      consecutiveLatencyHigh += 1;
      if (consecutiveLatencyHigh >= 2) return pt.users;
    } else {
      consecutiveLatencyHigh = 0;
    }
  }
  return undefined;
}

export interface RunLocustParams {
  targetUrl: string;
  preset: SimulationPreset;
  allowlist: string[];
  locustBaseUrl: string;
  personas: SimulationPersonaSpec[];
  proxyHosts: Partial<Record<NetworkProfileId, string>>;
  toxiproxyUsed: boolean;
  signal?: AbortSignal;
  sampleResourceTick?: () => { cpuPct?: number; memMb?: number; memPct?: number } | undefined;
  finalizeResources?: () => Promise<ResourceTelemetrySummary | undefined> | ResourceTelemetrySummary | undefined;
  onMidpointCheck?: () => void;
  awaitSlowUxProbe?: () => Promise<SlowUxProbeResult | undefined>;
  saveArtifact?: (nameHint: string, content: string | Buffer, ext?: string) => Promise<string>;
  emit?: (event: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void;
}

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Simulation aborted.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Simulation aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runLocustSimulation(params: RunLocustParams): Promise<SimulationReport> {
  assertUrlAllowed(params.targetUrl, params.allowlist);
  const spec = SIMULATION_PRESETS[params.preset];
  const startedAt = new Date().toISOString();
  const base = params.locustBaseUrl.replace(/\/+$/, '');

  params.emit?.({
    plane: 'muscle',
    actor: 'API Executor',
    kind: 'executor_start',
    testCaseId: 'population_sim',
    message: `Starting Locust population simulation (${spec.label}) across ${params.personas.length} personas${params.toxiproxyUsed ? ' via Toxiproxy network tiers' : ''}`,
  });

  const startRes = await fetch(`${base}/simulate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-aether-check': 'simulation',
    },
    body: JSON.stringify({
      targetUrl: params.targetUrl,
      preset: params.preset,
      users: spec.users,
      spawnRate: spec.spawnRate,
      durationSec: spec.durationSec,
      personas: params.personas,
      proxyHosts: params.proxyHosts,
    }),
    signal: params.signal,
  });

  if (!startRes.ok) {
    const msg = await startRes.text().catch(() => '');
    throw new Error(`Locust runner failed to start (${startRes.status}): ${msg.slice(0, 200)}`);
  }

  const { jobId } = (await startRes.json()) as { jobId?: string };
  if (!jobId) throw new Error('Locust runner returned no jobId.');

  let lastEmittedSec = -1;
  let midpointTriggered = false;
  const resourceTimelineByElapsed = new Map<
    number,
    { cpuPct?: number; memMb?: number; memPct?: number }
  >();
  const deadline = Date.now() + (spec.durationSec + 60) * 1000;

  while (Date.now() < deadline) {
    if (params.signal?.aborted) {
      await fetch(`${base}/simulate/${encodeURIComponent(jobId)}/abort`, {
        method: 'POST',
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
      throw new Error('Simulation aborted by Kill Switch.');
    }

    const tickRes = await fetch(`${base}/simulate/${encodeURIComponent(jobId)}`, {
      cache: 'no-store',
      signal: params.signal,
    });
    if (!tickRes.ok) {
      throw new Error(`Locust status poll failed (${tickRes.status}).`);
    }

    const job = (await tickRes.json()) as {
      phase: 'running' | 'passed' | 'failed';
      step?: string;
      error?: string;
      timeline?: SimulationSample[];
      summary?: {
        totalRequests: number;
        totalFailures: number;
        avgRps: number;
        p50Ms: number;
        p95Ms: number;
        p99Ms: number;
      };
      personas?: PersonaMetricsRow[];
      locustScript?: string;
      rawStatsCsv?: string;
    };

    const resTick = params.sampleResourceTick?.();
    const rawTimeline = Array.isArray(job.timeline) ? job.timeline : [];
    if (rawTimeline.length > 0) {
      const latest = rawTimeline[rawTimeline.length - 1];
      if (resTick && !resourceTimelineByElapsed.has(latest.elapsedSec)) {
        resourceTimelineByElapsed.set(latest.elapsedSec, resTick);
      }
      if (!midpointTriggered && latest.elapsedSec >= Math.max(2, Math.floor(spec.durationSec * 0.35))) {
        midpointTriggered = true;
        params.onMidpointCheck?.();
      }
      if (latest.elapsedSec > lastEmittedSec) {
        lastEmittedSec = latest.elapsedSec;
        const cpuStr = resTick?.cpuPct !== undefined ? ` · CPU ${resTick.cpuPct}%` : '';
        params.emit?.({
          plane: 'muscle',
          actor: 'API Executor',
          kind: 'executor_start',
          testCaseId: 'population_sim',
          message: `Population (${latest.users}/${spec.users} VUs · ${latest.elapsedSec}/${spec.durationSec}s): ${latest.rps} req/s · fail ${latest.failRatioPct}% · p95 ${latest.p95Ms}ms${cpuStr}`,
          data: {
            simulationSample: { ...latest, ...resTick },
          },
        });
      }
    }

    if (job.phase === 'failed') {
      throw new Error(job.error || job.step || 'Locust simulation failed.');
    }

    if (job.phase === 'passed') {
      if (!midpointTriggered) {
        midpointTriggered = true;
        params.onMidpointCheck?.();
      }
      const slowUxProbe = params.awaitSlowUxProbe ? await params.awaitSlowUxProbe() : undefined;
      const resources = params.finalizeResources ? await params.finalizeResources() : undefined;

      const mergedTimeline: SimulationSample[] = rawTimeline.map((pt) => {
        const resMatch = resourceTimelineByElapsed.get(pt.elapsedSec);
        return resMatch ? { ...pt, ...resMatch } : pt;
      });

      const summary = job.summary ?? {
        totalRequests: 0,
        totalFailures: 0,
        avgRps: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
      };
      const peakRps = mergedTimeline.reduce((m, s) => Math.max(m, s.rps), summary.avgRps);
      const failRatePct =
        summary.totalRequests > 0
          ? Number(((summary.totalFailures / summary.totalRequests) * 100).toFixed(1))
          : 0;
      const breakpointUsers = detectSimulationBreakpoint(mergedTimeline);

      let locustScriptArtifactKey: string | undefined;
      let rawStatsArtifactKey: string | undefined;
      if (params.saveArtifact) {
        if (job.locustScript) {
          locustScriptArtifactKey = await params.saveArtifact(
            `sim-${params.preset}-locustfile`,
            job.locustScript,
            'py'
          );
        }
        if (job.rawStatsCsv) {
          rawStatsArtifactKey = await params.saveArtifact(
            `sim-${params.preset}-stats`,
            job.rawStatsCsv,
            'csv'
          );
        }
      }

      const personaRows = job.personas ?? [];
      const verdictParts = [
        `${spec.users} simulated users generated ${summary.totalRequests} requests (${summary.avgRps} avg RPS, peak ${peakRps} RPS).`,
        `${summary.totalFailures} failures (${failRatePct}%), median ${summary.p50Ms}ms, p95 ${summary.p95Ms}ms, p99 ${summary.p99Ms}ms.`,
        breakpointUsers
          ? `Degradation breakpoint observed around ${breakpointUsers} concurrent VUs.`
          : failRatePct < 2 && summary.p95Ms < 1500
            ? 'No throughput collapse or error breakpoint observed within this concurrency ceiling.'
            : 'Elevated tail latency or error rate observed under combined load and network shaping.',
      ];

      const report: SimulationReport = {
        preset: params.preset,
        targetUrl: params.targetUrl,
        startedAt,
        endedAt: new Date().toISOString(),
        durationSec: spec.durationSec,
        targetUsers: spec.users,
        spawnRatePerSec: spec.spawnRate,
        totalRequests: summary.totalRequests,
        totalFailures: summary.totalFailures,
        failRatePct,
        peakRps,
        avgRps: summary.avgRps,
        p50Ms: summary.p50Ms,
        p95Ms: summary.p95Ms,
        p99Ms: summary.p99Ms,
        toxiproxyUsed: params.toxiproxyUsed,
        ...(breakpointUsers ? { breakpointUsers } : {}),
        verdict: verdictParts.join(' '),
        personas: personaRows,
        timeline: mergedTimeline,
        ...(resources ? { resources } : {}),
        ...(slowUxProbe ? { slowUxProbe } : {}),
        ...(locustScriptArtifactKey ? { locustScriptArtifactKey } : {}),
        ...(rawStatsArtifactKey ? { rawStatsArtifactKey } : {}),
      };

      params.emit?.({
        plane: 'muscle',
        actor: 'API Executor',
        kind: 'executor_result',
        testCaseId: 'population_sim',
        message: report.verdict,
      });

      return report;
    }

    await delayAbortable(950, params.signal);
  }

  await fetch(`${base}/simulate/${encodeURIComponent(jobId)}/abort`, {
    method: 'POST',
    signal: AbortSignal.timeout(1500),
  }).catch(() => {});
  throw new Error('Locust simulation timed out.');
}

export function simulationReportToFindings(
  runId: string,
  report: SimulationReport
): Finding[] {
  if (report.error) return [];
  const findings: Finding[] = [];
  const evidenceKeys = [report.locustScriptArtifactKey, report.rawStatsArtifactKey].filter(
    (k): k is string => Boolean(k)
  );
  const now = report.endedAt || new Date().toISOString();

  if (report.failRatePct >= 5 || report.breakpointUsers !== undefined) {
    const worstPersona = [...report.personas].sort((a, b) => b.failRatePct - a.failRatePct)[0];
    findings.push({
      id: `${runId}_sim_breakpoint`,
      runId,
      testCaseId: 'population_sim',
      title: report.breakpointUsers
        ? `Concurrency breakpoint at ${report.breakpointUsers} VUs (${report.failRatePct}% failures)`
        : `High error rate (${report.failRatePct}%) under ${report.targetUsers}-VU population stress`,
      severity: report.failRatePct >= 25 ? 'high' : 'medium',
      category: 'resilience',
      domain: 'resilience',
      target: report.targetUrl,
      dedupeKey: 'simulation:concurrency-breakpoint',
      description: report.verdict,
      expectedBehavior:
        'Application sustains simulated mixed traffic without >5% request failures or tail-latency collapse.',
      observedBehavior: `Recorded ${report.totalFailures}/${report.totalRequests} failures (${report.failRatePct}%), p95=${report.p95Ms}ms.${worstPersona ? ` Worst segment: ${worstPersona.personaName} (${worstPersona.networkProfile}, ${worstPersona.failRatePct}% fail, p95=${worstPersona.p95Ms}ms).` : ''}`,
      rootCauseHypothesis:
        'Event-loop blocking, database/connection pool exhaustion, or missing backpressure under concurrent write flows.',
      remediation:
        'Add connection pooling, request timeouts, circuit breaking, and idempotency keys on checkout/mutation endpoints.',
      evidenceKeys,
      timestamp: now,
    });
  }

  const fiberRow = report.personas.find((p) => p.networkProfile === 'fiber_wifi');
  const flakyOrSlow = report.personas.find(
    (p) =>
      (p.networkProfile === 'flaky_drop' || p.networkProfile === 'slow_3g') &&
      (p.failRatePct >= 10 || p.p95Ms >= 3000) &&
      (fiberRow ? fiberRow.failRatePct < 2 : true)
  );
  if (flakyOrSlow) {
    findings.push({
      id: `${runId}_sim_net_fragile`,
      runId,
      testCaseId: 'population_sim',
      title: `Poor-network fragility on ${flakyOrSlow.personaName} (${flakyOrSlow.networkProfile})`,
      severity: 'medium',
      category: 'resilience',
      domain: 'backend',
      target: report.targetUrl,
      dedupeKey: `simulation:network-fragility:${flakyOrSlow.networkProfile}`,
      description:
        'Requests from simulated slow-3G or packet-sliced users degraded sharply compared to broadband Fiber Wi-Fi traffic.',
      expectedBehavior:
        'Server handles slow/fragmented TCP reads cleanly without socket timeouts, partial writes, or 5xx crashes.',
      observedBehavior: `${flakyOrSlow.personaName} hit ${flakyOrSlow.failRatePct}% errors and p95=${flakyOrSlow.p95Ms}ms vs Fiber fail ${fiberRow?.failRatePct ?? 0}% (${fiberRow?.p95Ms ?? 0}ms).`,
      rootCauseHypothesis:
        'Aggressive server read timeouts, unbuffered slow-client handling, or retry amplification on disconnected sessions.',
      remediation:
        'Enforce idempotency keys for retried POST requests and tune keep-alive / reverse-proxy request buffering.',
      evidenceKeys,
      timestamp: now,
    });
  }

  if (
    report.resources &&
    ((report.resources.peakCpuPct ?? 0) >= 85 || (report.resources.peakMemPct ?? 0) >= 85)
  ) {
    findings.push({
      id: `${runId}_sim_resources`,
      runId,
      testCaseId: 'population_sim',
      title: `Target resource saturation during stress (CPU ${report.resources.peakCpuPct ?? 0}%, Mem ${report.resources.peakMemPct ?? 0}%)`,
      severity: 'high',
      category: 'resilience',
      domain: 'resilience',
      target: report.resources.containerName || report.targetUrl,
      dedupeKey: 'simulation:resource-saturation',
      description: `Monitored resource telemetry reached peak CPU ${report.resources.peakCpuPct ?? 'n/a'}% and peak memory ${report.resources.peakMemMb ?? 'n/a'} MB (${report.resources.peakMemPct ?? 'n/a'}%).`,
      expectedBehavior: 'Target compute and memory remain bounded below saturation thresholds.',
      observedBehavior: `Resource saturation coincided with peak ${report.peakRps} RPS and p95 ${report.p95Ms}ms latency.`,
      rootCauseHypothesis:
        'Unbounded in-memory caches, synchronous CPU work per request, or leaking database connections under spike load.',
      remediation:
        'Profile hot handlers, enforce memory/concurrency limits, and add horizontal scaling or caching for hot GET paths.',
      evidenceKeys,
      timestamp: now,
    });
  }

  const ux = report.slowUxProbe;
  if (ux && (!ux.ok || ux.http5xxCount > 0 || ux.pageErrorCount > 0 || ux.duplicatePostCount > 0 || !ux.offlineRecoveryOk)) {
    findings.push({
      id: `${runId}_sim_slow_ux`,
      runId,
      testCaseId: 'population_sim',
      title:
        ux.duplicatePostCount > 0
          ? `Duplicate form submission under Slow-3G + load (${ux.duplicatePostCount} extra POSTs)`
          : `Frontend UX failure under Slow-3G & offline reconnect (${ux.pageUrl})`,
      severity: ux.duplicatePostCount > 0 || ux.http5xxCount > 0 ? 'high' : 'medium',
      category: ux.duplicatePostCount > 0 ? 'validation' : 'resilience',
      domain: 'frontend',
      target: ux.pageUrl,
      dedupeKey: 'simulation:slow-3g-ux',
      description: ux.summary,
      expectedBehavior:
        'UI disables duplicate submissions while pending, handles Slow-3G latency without unhandled exceptions, and recovers when connectivity returns.',
      observedBehavior: `DCL=${ux.domContentLoadedMs}ms, pageErrors=${ux.pageErrorCount}, consoleErrors=${ux.consoleErrorCount}, 5xx=${ux.http5xxCount}, duplicatePosts=${ux.duplicatePostCount}, offlineRecovery=${ux.offlineRecoveryOk}.`,
      rootCauseHypothesis:
        'Buttons remain clickable while requests are in flight under high latency, or fetch calls lack error/offline catch blocks.',
      remediation:
        'Disable submit buttons during pending mutations, render loading states, and handle offline/timeout fetch rejections gracefully.',
      evidenceKeys,
      timestamp: now,
    });
  }

  return findings;
}

export interface ExecuteFullSimulationParams {
  targetUrl: string;
  preset: SimulationPreset;
  allowlist: string[];
  containerName?: string;
  surface?: AttackSurfaceMap;
  llm?: LLMClient;
  designerConfig?: AgentLLMConfig;
  ensureSimulationReady?: (signal: AbortSignal) => Promise<{
    browserUrl: string;
    locustUrl: string;
    toxiproxyUrl: string;
  }>;
  signal?: AbortSignal;
  saveArtifact?: (nameHint: string, content: string | Buffer, ext?: string) => Promise<string>;
  emit?: (event: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void;
}

export async function executeFullSimulation(
  params: ExecuteFullSimulationParams
): Promise<SimulationReport> {
  assertUrlAllowed(params.targetUrl, params.allowlist);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) {
      throw new Error('Simulation aborted.');
    }
    params.signal.addEventListener('abort', onAbort, { once: true });
  }

  let cleanupToxi: () => Promise<void> = async () => {};

  try {
    const endpoints = params.ensureSimulationReady
      ? await params.ensureSimulationReady(controller.signal)
      : {
          browserUrl: 'http://127.0.0.1:4179',
          locustUrl: 'http://127.0.0.1:4181',
          toxiproxyUrl: 'http://127.0.0.1:8474',
        };

    const collector = createResourceTelemetryCollector({
      targetUrl: params.targetUrl,
      allowlist: params.allowlist,
      containerName: params.containerName,
      signal: controller.signal,
    });

    const [personas, , toxiSession] = await Promise.all([
      planPopulationSimulation(
        params.surface,
        params.llm,
        params.designerConfig,
        controller.signal
      ),
      collector.init(),
      openManagedToxiproxySession({
        targetUrl: params.targetUrl,
        allowlist: params.allowlist,
        toxiproxyAdminUrl: endpoints.toxiproxyUrl,
        signal: controller.signal,
      }),
    ]);

    cleanupToxi = toxiSession.cleanup;
    if (toxiSession.reason && !toxiSession.active) {
      params.emit?.({
        plane: 'muscle',
        actor: 'Chaos Executor',
        kind: 'chaos_fault',
        testCaseId: 'population_sim',
        message: toxiSession.reason,
      });
    } else if (toxiSession.active) {
      params.emit?.({
        plane: 'muscle',
        actor: 'Chaos Executor',
        kind: 'chaos_fault',
        testCaseId: 'population_sim',
        message: `Activated ${toxiSession.createdProxies.length} Toxiproxy network tiers (Fiber, 4G, Slow-3G, Flaky Drop)`,
      });
    }

    let slowUxPromise: Promise<SlowUxProbeResult | undefined> | null = null;
    const triggerUx = () => {
      if (slowUxPromise) return;
      slowUxPromise = runSlowUxProbe({
        targetUrl: params.targetUrl,
        allowlist: params.allowlist,
        browserRunnerUrl: endpoints.browserUrl,
        signal: controller.signal,
        emit: params.emit,
      }).catch((err) => ({
        ok: false,
        profile: 'slow_3g_disconnect' as const,
        pageUrl: params.targetUrl,
        domContentLoadedMs: 0,
        consoleErrorCount: 0,
        pageErrorCount: 0,
        http5xxCount: 0,
        duplicatePostCount: 0,
        offlineRecoveryOk: false,
        summary: `Slow-3G UX probe failed: ${err instanceof Error ? err.message : String(err)}`,
        error: err instanceof Error ? err.message : String(err),
      }));
    };

    return await runLocustSimulation({
      targetUrl: params.targetUrl,
      preset: params.preset,
      allowlist: params.allowlist,
      locustBaseUrl: endpoints.locustUrl,
      personas,
      proxyHosts: toxiSession.proxyHosts,
      toxiproxyUsed: toxiSession.active,
      signal: controller.signal,
      sampleResourceTick: collector.sampleTick,
      finalizeResources: collector.finalize,
      onMidpointCheck: triggerUx,
      awaitSlowUxProbe: () => slowUxPromise ?? Promise.resolve(undefined),
      saveArtifact: params.saveArtifact,
      emit: params.emit,
    });
  } finally {
    params.signal?.removeEventListener('abort', onAbort);
    await cleanupToxi().catch(() => {});
  }
}
