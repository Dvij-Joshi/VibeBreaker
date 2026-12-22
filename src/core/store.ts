import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AgentLLMConfig,
  AgentRole,
  DEFAULT_GROQ_LIMITS,
  AppSettings,
  FinalReport,
  Finding,
  FindingDomain,
  GatewayUsageEvent,
  RunRecord,
  TargetProject,
} from '../shared/types.js';
import { classifyFindingDomain } from './agents.js';
import { splitCaseOutcomes } from '../shared/caseOutcomes.js';
import { AGENT_ROLES, aggregateGatewayAnalytics, createDefaultGatewayConfig, ensureGatewayConfig } from '../shared/gateway.js';
import { redactString, redactValue } from './safety.js';

function emptyAgentConfig(): AgentLLMConfig {
  return {
    provider: 'openai-compatible',
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.2,
    maxTokens: 4096,
  };
}

export function createDefaultSettings(): AppSettings {
  const agents = Object.fromEntries(
    AGENT_ROLES.map((role) => [role, emptyAgentConfig()])
  ) as Record<AgentRole, AgentLLMConfig>;

  return {
    gateway: createDefaultGatewayConfig(),
    agents,
    safety: {
      allowlist: [],
      maxRequestsPerMinute: 3000,
      dryRun: false,
      browserTestingOptIn: true,
      browserInternalsOptIn: true,
      toxiproxyUrl: 'http://localhost:8474',
      zapUrl: 'http://localhost:8080',
      permittedChaosTargets: [],
    },
  };
}

export class DataStore {
  private readonly baseDir: string;
  private readonly runsDir: string;
  private readonly artifactsDir: string;
  private readonly settingsPath: string;
  private readonly projectsPath: string;
  private readonly gatewayUsagePath: string;

  private memoryRuns = new Map<string, RunRecord>();
  private memoryArtifacts = new Map<string, Buffer>();
  private memoryGatewayUsage: GatewayUsageEvent[] | null = null;
  private usageWriteQueue: Promise<void> = Promise.resolve();
  private runSaveQueues = new Map<string, Promise<void>>();
  public readonly warnings: string[] = [];

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    this.runsDir = path.join(baseDir, 'runs');
    this.artifactsDir = path.join(baseDir, 'artifacts');
    this.settingsPath = path.join(baseDir, 'settings.json');
    this.projectsPath = path.join(baseDir, 'projects.json');
    this.gatewayUsagePath = path.join(baseDir, 'gateway-usage.json');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.runsDir, { recursive: true });
    await fs.mkdir(this.artifactsDir, { recursive: true });
  }

  async getSettings(): Promise<AppSettings> {
    try {
      const raw = await fs.readFile(this.settingsPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      const defaults = createDefaultSettings();
      const merged: AppSettings = {
        groqLimits: parsed.groqLimits ?? DEFAULT_GROQ_LIMITS,
        agents: { ...defaults.agents, ...(parsed.agents ?? {}) },
        safety: { ...defaults.safety, ...(parsed.safety ?? {}) },
        ...(parsed.gateway ? { gateway: parsed.gateway } : {}),
      };
      return {
        ...merged,
        gateway: ensureGatewayConfig(merged),
      };
    } catch {
      return createDefaultSettings();
    }
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    await this.init();
    const tmp = `${this.settingsPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(settings, null, 2), 'utf8');
    await fs.rename(tmp, this.settingsPath);
  }

  async saveRun(run: RunRecord): Promise<void> {
    this.memoryRuns.set(run.id, structuredClone(run));
    const prev = this.runSaveQueues.get(run.id) ?? Promise.resolve();
    const next = prev.then(async () => {
      const latest = this.memoryRuns.get(run.id) ?? run;
      try {
        await fs.mkdir(this.runsDir, { recursive: true });
        const filePath = path.join(this.runsDir, `${this.safeId(run.id)}.json`);
        const tmp = `${filePath}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(latest, null, 2), 'utf8');
        await fs.rename(tmp, filePath);
      } catch (err) {
        // NFR-11: degrade gracefully and keep run state in memory without crashing executors
        const msg = `Store write buffered in memory for run ${run.id}: ${err instanceof Error ? err.message : String(err)}`;
        this.warnings.push(msg);
      }
    });
    const tracked = next.catch(() => {});
    this.runSaveQueues.set(run.id, tracked);
    await next;
    if (this.runSaveQueues.get(run.id) === tracked) {
      this.runSaveQueues.delete(run.id);
    }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const mem = this.memoryRuns.get(runId);
    if (mem) return structuredClone(mem);
    try {
      const raw = await fs.readFile(path.join(this.runsDir, `${this.safeId(runId)}.json`), 'utf8');
      const parsed = JSON.parse(raw) as RunRecord;
      this.memoryRuns.set(runId, parsed);
      return structuredClone(parsed);
    } catch {
      return null;
    }
  }

  async listRuns(): Promise<RunRecord[]> {
    const seen = new Map<string, RunRecord>();
    for (const [id, run] of this.memoryRuns.entries()) {
      seen.set(id, structuredClone(run));
    }
    try {
      const files = await fs.readdir(this.runsDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const id = file.slice(0, -5);
        if (seen.has(id)) continue;
        try {
          const raw = await fs.readFile(path.join(this.runsDir, file), 'utf8');
          const parsed = JSON.parse(raw) as RunRecord;
          seen.set(parsed.id, parsed);
        } catch {
          // Skip corrupted file gracefully
        }
      }
    } catch {
      // Directory may not exist yet
    }
    return [...seen.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  private collectRunArtifacts(run: RunRecord): string[] {
    const keys: string[] = [];
    for (const res of run.results ?? []) keys.push(...(res.evidenceKeys ?? []));
    for (const f of run.findings ?? []) keys.push(...(f.evidenceKeys ?? []));
    return keys;
  }

  async deleteRun(runId: string): Promise<boolean> {
    const deleted = await this.clearRuns([runId]);
    return deleted > 0;
  }

  async clearRuns(runIds: string[]): Promise<number> {
    if (runIds.length === 0) return 0;
    const idSet = new Set(runIds);
    const candidateKeys = new Set<string>();
    let removed = 0;

    for (const runId of idSet) {
      const existing = await this.getRun(runId);
      if (!existing) continue;
      for (const k of this.collectRunArtifacts(existing)) candidateKeys.add(k);
      this.memoryRuns.delete(runId);
      await fs.unlink(path.join(this.runsDir, `${this.safeId(runId)}.json`)).catch(() => {});
      removed++;
    }

    if (candidateKeys.size > 0) {
      const remaining = await this.listRuns();
      const stillReferenced = new Set<string>();
      for (const r of remaining) {
        for (const k of this.collectRunArtifacts(r)) stillReferenced.add(k);
      }
      for (const key of candidateKeys) {
        if (stillReferenced.has(key)) continue;
        const safeKey = path.basename(key);
        this.memoryArtifacts.delete(safeKey);
        await fs.unlink(path.join(this.artifactsDir, safeKey)).catch(() => {});
      }
    }

    return removed;
  }

  async getPriorRunForTarget(targetUrl: string, excludeRunId: string): Promise<RunRecord | null> {
    const normalized = targetUrl.replace(/\/+$/, '').toLowerCase();
    const runs = await this.listRuns();
    return (
      runs.find(
        (r) =>
          r.id !== excludeRunId &&
          r.status === 'completed' &&
          r.targetUrl.replace(/\/+$/, '').toLowerCase() === normalized
      ) ?? null
    );
  }

  async saveArtifact(nameHint: string, content: string | Buffer, ext = 'json'): Promise<string> {
    const safeHint = nameHint.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    const key = `${Date.now()}_${safeHint}.${ext.replace(/[^a-zA-Z0-9]/g, '') || 'txt'}`;
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(redactString(content), 'utf8');
    this.memoryArtifacts.set(key, rawBuf);

    try {
      await fs.mkdir(this.artifactsDir, { recursive: true });
      await fs.writeFile(path.join(this.artifactsDir, key), rawBuf);
    } catch (err) {
      this.warnings.push(
        `Artifact ${key} buffered in memory: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return key;
  }

  async readArtifact(key: string): Promise<string | null> {
    const safeKey = path.basename(key);
    const mem = this.memoryArtifacts.get(safeKey);
    if (mem) return mem.toString('utf8');
    try {
      const buf = await fs.readFile(path.join(this.artifactsDir, safeKey));
      return buf.toString('utf8');
    } catch {
      return null;
    }
  }

  formatReportMarkdown(run: RunRecord): string {
    const report: FinalReport | undefined = run.report;
    if (!report) return `# Run ${run.id}\n\nReport not yet generated.`;
    const safeReport = redactValue(report);
    const outcomes = splitCaseOutcomes(run);

    const lines: string[] = [
      `# Aether-Breaker Security & Chaos Report`,
      ``,
      `- **Run ID**: \`${safeReport.runId}\``,
      `- **Target**: \`${safeReport.targetUrl}\``,
      `- **Generated**: ${safeReport.generatedAt}`,
      `- **Dry Run**: ${run.dryRun ? 'Yes' : 'No'}`,
      ``,
      ...(run.attackSurface?.projectBrief
        ? [
            `## Project Brief`,
            run.attackSurface.projectBrief.summary,
            ...(run.attackSurface.projectBrief.primaryUseCases.length > 0
              ? [
                  `- **Primary Use Cases**: ${run.attackSurface.projectBrief.primaryUseCases.join(' | ')}`,
                ]
              : []),
            ...(run.attackSurface.projectBrief.criticalAssets.length > 0
              ? [`- **Critical Assets**: ${run.attackSurface.projectBrief.criticalAssets.join(' | ')}`]
              : []),
            ``,
          ]
        : []),
      `## Executive Summary`,
      safeReport.executiveSummary,
      ``,
      `## Statistics`,
      `- Test Cases Planned: ${outcomes.totalCount} (Verified Safe: ${outcomes.passedCount}, Exploits Found: ${outcomes.exploits.length}, Inconclusive / Blocked: ${outcomes.inconclusive.length}, Agent Errors / Skipped: ${outcomes.agentIssues.length})`,
      `- Total Findings: ${safeReport.stats.totalFindings} (Critical: ${safeReport.stats.bySeverity.critical}, High: ${safeReport.stats.bySeverity.high}, Medium: ${safeReport.stats.bySeverity.medium}, Low: ${safeReport.stats.bySeverity.low}, Info: ${safeReport.stats.bySeverity.info})`,
      `- Manifest Contradictions: ${safeReport.stats.manifestContradictions}`,
      ``,
      `## Agent / Execution Issues & Skipped Cases (${outcomes.agentIssues.length})`,
      `> Cases the runner/agent skipped or could not complete (safety guardrails, timeouts, or executor errors — not website vulnerabilities).`,
      ...(outcomes.agentIssues.length === 0
        ? [`None — all planned checks executed cleanly without agent or runner errors.`]
        : outcomes.agentIssues.map(
            (row) => `- \`${row.id}\` (${row.status} · ${row.executor}) — \`${row.target}\`: ${row.reason}`
          )),
      ``,
      `## Blocked / Inconclusive Checks (${outcomes.inconclusive.length})`,
      `> Checks where probes were blocked before reaching handler logic (HTTP 402/429/404, failed browser login, schema 400 rejection, or empty LLM output). Excluded from Verified Safe checks.`,
      ...(outcomes.inconclusive.length === 0
        ? [`None — every executed check genuinely exercised its target handler.`]
        : outcomes.inconclusive.map(
            (row) => `- \`${row.id}\` (${row.executor}) — \`${row.target}\`: ${row.reason}`
          )),
      ``,
      `## Target App Exploits Triggered (${outcomes.exploits.length})`,
      `> Cases where the target site failed expected security behavior (real vulnerabilities verified by agents).`,
      ...(outcomes.exploits.length === 0
        ? [`None detected.`]
        : outcomes.exploits.map(
            (row) => `- \`${row.id}\` (${row.executor}) — \`${row.target}\`: ${row.reason}`
          )),
      ``,
      `## Findings by Layer`,
    ];

    const appendFindingItems = (title: string, items: Finding[]) => {
      lines.push(`### ${title} (${items.length})`);
      if (items.length === 0) {
        lines.push(`None detected.`, ``);
        return;
      }
      for (const f of items) {
        lines.push(
          `#### [${f.severity.toUpperCase()}] ${f.title} (\`${f.testCaseId}\`)`,
          `- **Category**: ${f.category}`,
          `- **Target**: \`${f.target}\``,
          `- **Observed**: ${f.observedBehavior}`,
          `- **Expected**: ${f.expectedBehavior}`,
          f.rootCauseHypothesis ? `- **Root Cause Hypothesis**: ${f.rootCauseHypothesis}` : '',
          `- **Remediation**: ${f.remediation}`,
          f.evidenceKeys.length ? `- **Evidence Keys**: ${f.evidenceKeys.map((k) => `\`${k}\``).join(', ')}` : '',
          ``
        );
      }
    };

    const caseTypes = new Map(run.testCases.map((tc) => [tc.id, tc.type]));
    const sections: Record<FindingDomain, Finding[]> = safeReport.sections ?? {
      backend: [],
      frontend: [],
      browser: [],
      resilience: [],
      manifest: safeReport.manifestContradictions,
    };
    if (!safeReport.sections) {
      for (const f of safeReport.rankedFindings) {
        sections[classifyFindingDomain(f, caseTypes.get(f.testCaseId))].push(f);
      }
    }

    appendFindingItems('Backend & API Issues', sections.backend);
    appendFindingItems('Frontend & UI Issues', sections.frontend);
    appendFindingItems('Browser & DevTools Issues', sections.browser);
    appendFindingItems('Infrastructure & Resilience Issues', sections.resilience);

    lines.push(`## Manifest Contradictions (FR-4)`);
    if (sections.manifest.length === 0) {
      lines.push(`None detected (or no manifest supplied).`, ``);
    } else {
      for (const c of sections.manifest) {
        lines.push(
          `- **${c.title}** (\`${c.target}\`): ${c.observedBehavior} (Expected per manifest/safety: ${c.expectedBehavior})`
        );
      }
      lines.push(``);
    }

    lines.push(`## Infrastructure Fault Recovery Behavior`, safeReport.chaosRecoverySummary, ``);

    if (safeReport.endpointMetrics.length > 0) {
      const benchMetrics = safeReport.endpointMetrics
        .filter((m) => m.rps !== undefined || m.requests >= 10)
        .sort((a, b) => (b.rps ?? 0) - (a.rps ?? 0) || b.requests - a.requests);
      const singleProbes = safeReport.endpointMetrics.filter((m) => m.rps === undefined && m.requests < 10);
      lines.push(`## Load & Concurrency Telemetry (autocannon)`);
      if (benchMetrics.length > 0) {
        lines.push(`| Target | Requests | RPS | Avg (ms) | p95 (ms) | p99 (ms) | KB/s | 429 | Failures |`);
        lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
        for (const m of benchMetrics) {
          lines.push(
            `| \`${m.target}\` | ${m.requests} | ${m.rps ?? '-'} | ${m.avgLatencyMs} | ${m.p95Ms ?? '-'} | ${m.p99Ms ?? '-'} | ${m.throughputKBps ?? '-'} | ${m.statusCounts?.s429 ?? 0} | ${m.failures} |`
          );
        }
      }
      if (singleProbes.length > 0) {
        const fastest = Math.min(...singleProbes.filter((m) => m.requests > 0).map((m) => m.avgLatencyMs));
        const slowest = Math.max(0, ...singleProbes.map((m) => m.avgLatencyMs));
        lines.push(
          `- **Single-Probe Targets (${singleProbes.length})**: Latency span ${Number.isFinite(fastest) ? fastest : 0}ms – ${slowest}ms.`
        );
      }
      lines.push(``);
    }

    const lhReports = run.lighthouseReports?.length
      ? run.lighthouseReports
      : run.lighthouseReport
        ? [run.lighthouseReport]
        : [];
    for (const rawLh of lhReports) {
      const lh = redactValue(rawLh);
      lines.push(`## Lighthouse Web Audit (${lh.preset})`);
      if (lh.error) {
        lines.push(`Audit failed: ${lh.error}`, ``);
      } else {
        lines.push(
          `- **Scores**: Performance **${lh.scores.performance}**/100 · Accessibility **${lh.scores.accessibility}**/100 · Best Practices **${lh.scores.bestPractices}**/100 · SEO **${lh.scores.seo}**/100`,
          `- **Core Web Vitals**: LCP ${lh.metrics.lcpDisplay ?? 'n/a'} · CLS ${lh.metrics.clsDisplay ?? 'n/a'} · FCP ${lh.metrics.fcpDisplay ?? 'n/a'} · TBT ${lh.metrics.tbtDisplay ?? 'n/a'} · TTFB ${lh.metrics.ttfbDisplay ?? 'n/a'}`,
          lh.htmlArtifactKey ? `- **HTML Report Artifact**: \`${lh.htmlArtifactKey}\`` : '',
          lh.issues.length > 0
            ? `- **Top Issues (${lh.issues.length})**: ${lh.issues.slice(0, 6).map((i) => `[${i.category}] ${i.title}`).join('; ')}`
            : `- **Issues**: None flagged below score 0.90.`,
          ``
        );
      }
    }

    const simReports = run.simulationReports?.length
      ? run.simulationReports
      : run.simulationReport
        ? [run.simulationReport]
        : [];
    for (const rawSim of simReports) {
      const sim = redactValue(rawSim);
      lines.push(`## Population & Network Chaos Simulation (${sim.preset})`);
      if (sim.error) {
        lines.push(`Simulation failed: ${sim.error}`, ``);
      } else {
        lines.push(
          `- **Summary**: ${sim.verdict}`,
          `- **Throughput & Latency**: ${sim.totalRequests} requests · ${sim.avgRps} avg RPS (peak ${sim.peakRps}) · p50=${sim.p50Ms}ms · p95=${sim.p95Ms}ms · p99=${sim.p99Ms}ms · Failures=${sim.failRatePct}%`,
          sim.breakpointUsers ? `- **Detected Breakpoint**: ~${sim.breakpointUsers} concurrent virtual users` : `- **Detected Breakpoint**: None observed up to ${sim.targetUsers} VUs`,
          sim.resources
            ? `- **Resource Telemetry**: ${sim.resources.containerName ?? 'Process'} · Peak CPU ${sim.resources.peakCpuPct ?? 'n/a'}% · Peak Mem ${sim.resources.peakMemMb ?? sim.resources.processRssMb ?? 'n/a'} MB`
            : '',
          sim.slowUxProbe ? `- **Slow-3G UX Probe**: ${sim.slowUxProbe.summary}` : '',
          sim.locustScriptArtifactKey ? `- **Locust Script Artifact**: \`${sim.locustScriptArtifactKey}\`` : '',
          ``
        );
        if (sim.personas.length > 0) {
          lines.push(`| Persona | Network Tier | Requests | Failures | Fail % | p50 (ms) | p95 (ms) |`);
          lines.push(`| --- | --- | ---: | ---: | ---: | ---: | ---: |`);
          for (const p of sim.personas) {
            lines.push(
              `| ${p.personaName} | \`${p.networkProfile}\` | ${p.requests} | ${p.failures} | ${p.failRatePct}% | ${p.p50Ms} | ${p.p95Ms} |`
            );
          }
          lines.push(``);
        }
      }
    }

    if ((run.gatewayUsage?.length ?? 0) > 0) {
      const usageSummary = aggregateGatewayAnalytics(redactValue(run.gatewayUsage!));
      lines.push(
        `## LLM Token Usage`,
        `- **Total Tokens**: ${usageSummary.totalTokens.toLocaleString()} (Prompt: ${usageSummary.promptTokens.toLocaleString()}, Output: ${usageSummary.completionTokens.toLocaleString()}${usageSummary.reasoningTokens > 0 ? `, Reasoning: ${usageSummary.reasoningTokens.toLocaleString()}` : ''})`,
        `- **Calls & Routing**: ${usageSummary.totalCalls} calls (${usageSummary.okCalls} OK · ${usageSummary.failoverRescues} fallback rescues · ${usageSummary.rateLimitHits} rate limits · Avg ${usageSummary.avgLatencyMs}ms / P95 ${usageSummary.p95LatencyMs}ms)`,
        ...usageSummary.byRole.map(
          (r) =>
            `  - \`${r.virtualKey}\` (${r.role}): ${r.totalTokens.toLocaleString()} tok (${r.tokenSharePct}%) across ${r.calls} call(s)`
        ),
        ``
      );
    }

    if (safeReport.priorRunComparison) {
      const diff = safeReport.priorRunComparison;
      lines.push(
        `## Comparison vs Prior Run (\`${diff.priorRunId}\`)`,
        `- New Findings: ${diff.newFindings.length ? diff.newFindings.join('; ') : 'None'}`,
        `- Resolved Findings: ${diff.resolvedFindings.length ? diff.resolvedFindings.join('; ') : 'None'}`,
        `- Persisting Findings: ${diff.persistingFindings.length}`,
        `- Avg Latency Delta: ${diff.avgLatencyDeltaMs >= 0 ? '+' : ''}${diff.avgLatencyDeltaMs.toFixed(1)} ms`,
        ``
      );
    }

    return redactString(lines.filter((l) => l !== undefined).join('\n'));
  }

  async listProjects(): Promise<TargetProject[]> {
    try {
      const raw = await fs.readFile(this.projectsPath, 'utf8');
      const parsed = JSON.parse(raw) as TargetProject[];
      return [...parsed].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order);
    } catch {
      return [];
    }
  }

  private async writeProjects(projects: TargetProject[]): Promise<void> {
    await this.init();
    const tmp = `${this.projectsPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(projects, null, 2), 'utf8');
    await fs.rename(tmp, this.projectsPath);
  }

  async saveProject(project: TargetProject): Promise<TargetProject[]> {
    const list = await this.listProjects();
    const idx = list.findIndex((p) => p.id === project.id);
    if (idx >= 0) list[idx] = project;
    else list.push({ ...project, order: list.length });
    await this.writeProjects(list);
    return this.listProjects();
  }

  async deleteProject(projectId: string): Promise<TargetProject[]> {
    const list = (await this.listProjects()).filter((p) => p.id !== projectId);
    list.forEach((p, idx) => {
      p.order = idx;
    });
    await this.writeProjects(list);
    return this.listProjects();
  }

  async reorderProjects(orderedIds: string[]): Promise<TargetProject[]> {
    const list = await this.listProjects();
    const byId = new Map(list.map((p) => [p.id, p]));
    const reordered: TargetProject[] = [];
    for (const id of orderedIds) {
      const item = byId.get(id);
      if (item) {
        reordered.push({ ...item, order: reordered.length });
        byId.delete(id);
      }
    }
    for (const leftover of byId.values()) {
      reordered.push({ ...leftover, order: reordered.length });
    }
    await this.writeProjects(reordered);
    return this.listProjects();
  }

  async listGatewayUsage(): Promise<GatewayUsageEvent[]> {
    if (this.memoryGatewayUsage) return structuredClone(this.memoryGatewayUsage);
    try {
      const raw = await fs.readFile(this.gatewayUsagePath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? (parsed as GatewayUsageEvent[]) : [];
      this.memoryGatewayUsage = list.slice(-500);
      return structuredClone(this.memoryGatewayUsage);
    } catch {
      this.memoryGatewayUsage = [];
      return [];
    }
  }

  async appendGatewayUsage(event: GatewayUsageEvent): Promise<void> {
    const entry = structuredClone(event);
    this.usageWriteQueue = this.usageWriteQueue.then(async () => {
      const cur = await this.listGatewayUsage();
      const next = [...cur, entry].slice(-500);
      this.memoryGatewayUsage = next;
      try {
        await this.init();
        const tmp = `${this.gatewayUsagePath}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
        await fs.rename(tmp, this.gatewayUsagePath);
      } catch (err) {
        this.warnings.push(
          `Gateway usage write buffered in memory: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });
    await this.usageWriteQueue;
  }

  async clearGatewayUsage(): Promise<void> {
    this.usageWriteQueue = this.usageWriteQueue.then(async () => {
      this.memoryGatewayUsage = [];
      try {
        await fs.unlink(this.gatewayUsagePath);
      } catch {
        // Ignore if file doesn't exist yet
      }
    });
    await this.usageWriteQueue;
  }

  private safeId(id: string): string {
    return id.replace(/[^a-zA-Z0-9_-]/g, '_');
  }
}
