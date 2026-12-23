import { motion } from 'motion/react';
import { LatencyCharts, LighthouseResults } from './ReportCharts';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ExecutionResult,
  Finding,
  FindingDomain,
  FindingSeverity,
  GatewayPoolEntry,
  GatewayUsageEvent,
  RunRecord,
  TestCase,
} from '../shared/types';
import {
  ActivityIcon,
  CpuIcon,
  DownloadIcon,
  FileCodeIcon,
  GlobeIcon,
  LayersIcon,
  MonitorIcon,
  ReportShieldIcon,
  ServerIcon,
  TrashIcon,
  ZapIcon,
} from './Icons';
import {
  AnimatedNumber,
  HoldConfirmButton,
  PanelSwitch,
  SPRING_GENTLE,
  SPRING_SNAPPY,
  Tooltip,
} from './MotionPrimitives';
import { GatewayAnalyticsPanel } from './GatewayAnalyticsPanel';
import { SimulationReportPanel } from './SimulationReportPanel';
import { SeverityTrendChart } from './VisxCharts';
import { LIGHTHOUSE_PRESET_COPY, SIMULATION_PRESET_COPY } from './presetCopy';

interface Props {
  projectRuns: RunRecord[];
  reportRun: RunRecord | null;
  running: boolean;
  gatewayPool?: GatewayPoolEntry[];
  gatewayUsage?: GatewayUsageEvent[];
  onRefreshUsage?: () => void;
  formatRunName: (run: RunRecord) => string;
  onSelectRun: (runId: string) => void;
  onConfigure: () => void;
  onDeleteRun: (runId: string) => void;
  onClearAllRuns: () => void;
  onExportReport: (runId: string, format: 'md' | 'json') => void;
  onInspectArtifact: (key: string) => void;
}

type LayerFilter = 'all' | FindingDomain;
type ReportSubView = 'inspector' | 'exploits' | 'agent_health' | 'token_usage';
type OutcomeKey = 'passed' | 'failed' | 'inconclusive' | 'errors' | 'skipped';

const TEST_MIX_SPEC: Record<TestCase['type'], { label: string; layer: FindingDomain }> = {
  api_security: { label: 'API', layer: 'backend' },
  ui_security: { label: 'UI', layer: 'frontend' },
  browser_internals: { label: 'DOM', layer: 'browser' },
  api_load: { label: 'Load', layer: 'resilience' },
  chaos: { label: 'Chaos', layer: 'resilience' },
};

function formatRunDuration(
  startedAt?: string,
  endedAt?: string,
  status?: RunRecord['status']
): string | null {
  if (status === 'running') return 'Live';
  if (!startedAt || !endedAt) return null;
  const ms = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m ${remSec}s`;
}

const SUBVIEW_ORDER: Record<ReportSubView, number> = {
  inspector: 0,
  exploits: 1,
  agent_health: 2,
  token_usage: 3,
};

const LAYER_ORDER: FindingDomain[] = ['backend', 'browser', 'frontend', 'resilience', 'manifest'];

const LAYER_META: Record<
  FindingDomain,
  {
    label: string;
    shortLabel: string;
    subtitle: string;
    icon: ReactNode;
  }
> = {
  backend: {
    label: 'Backend & API',
    shortLabel: 'Backend',
    subtitle: 'Authz, IDOR, path traversal, stack leaks & origin checks',
    icon: <ServerIcon size={14} />,
  },
  browser: {
    label: 'Browser & DevTools',
    shortLabel: 'Browser',
    subtitle: 'DOM XSS, cookies, localStorage tampering & client trust bugs',
    icon: <MonitorIcon size={14} />,
  },
  frontend: {
    label: 'Frontend & UI',
    shortLabel: 'Frontend',
    subtitle: 'Security headers, CSP gaps, redirects & reflected markup',
    icon: <GlobeIcon size={14} />,
  },
  resilience: {
    label: 'Load & Chaos',
    shortLabel: 'Resilience',
    subtitle: 'Fault injection behavior, HTTP 500s & latency tails',
    icon: <ZapIcon size={14} />,
  },
  manifest: {
    label: 'Manifest Drift',
    shortLabel: 'Manifest',
    subtitle: 'Live behavior contradicting declared audit specs',
    icon: <LayersIcon size={14} />,
  },
};

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function inferDomain(finding: Finding, testCase?: TestCase): FindingDomain {
  if (finding.domain && LAYER_ORDER.includes(finding.domain)) {
    return finding.domain;
  }
  if (finding.category === 'manifest_contradiction') {
    return 'manifest';
  }
  if (testCase?.type === 'browser_internals') {
    return 'browser';
  }
  if (testCase?.type === 'ui_security') {
    return 'frontend';
  }
  if (testCase?.type === 'chaos' || testCase?.type === 'api_load' || finding.category === 'resilience') {
    return 'resilience';
  }
  const haystack = `${finding.title} ${finding.target} ${finding.description}`.toLowerCase();
  if (
    haystack.includes('devtools') ||
    haystack.includes('localstorage') ||
    haystack.includes('httponly') ||
    haystack.includes('cookie') ||
    haystack.includes('dom')
  ) {
    return 'browser';
  }
  if (
    haystack.includes('csp') ||
    haystack.includes('x-frame') ||
    haystack.includes('redirect') ||
    haystack.includes('form')
  ) {
    return 'frontend';
  }
  return 'backend';
}

function isAgentOrRunnerFailure(tc: TestCase | undefined, result: ExecutionResult | undefined): boolean {
  if (tc?.status === 'error' || tc?.status === 'aborted') return true;
  if (!result) return false;
  if (result.skippedReason) return false;
  if (result.ok) return false;
  const text = `${result.summary ?? ''}`.toLowerCase();
  return (
    text.startsWith('executor error:') ||
    text.includes('docker browser executor failed') ||
    text.includes('timed out waiting for docker') ||
    text.includes('is not in the configured allowlist') ||
    text.includes('err_connection_refused')
  );
}

export function ReportsView({
  projectRuns,
  reportRun,
  running,
  gatewayPool,
  gatewayUsage,
  onRefreshUsage,
  formatRunName,
  onSelectRun,
  onConfigure,
  onDeleteRun,
  onClearAllRuns,
  onExportReport,
  onInspectArtifact,
}: Props) {
  const [selectedLayer, setSelectedLayer] = useState<LayerFilter>('all');
  const [subViewState, setSubViewState] = useState<{ view: ReportSubView; dir: 1 | -1 }>({
    view: 'inspector',
    dir: 1,
  });
  const subView = subViewState.view;
  const setSubView = (next: ReportSubView) =>
    setSubViewState((prev) => ({
      view: next,
      dir: SUBVIEW_ORDER[next] >= SUBVIEW_ORDER[prev.view] ? 1 : -1,
    }));
  const [telemetryView, setTelemetryView] = useState<'charts' | 'table'>('charts');
  const [selectedFindingId, setSelectedFindingId] = useState<string>('');
  const [severityFilter, setSeverityFilter] = useState<'all' | 'high_crit' | FindingSeverity>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [hoveredOutcome, setHoveredOutcome] = useState<OutcomeKey | null>(null);
  const [selectedLhPreset, setSelectedLhPreset] = useState<string>('');
  const [selectedSimPreset, setSelectedSimPreset] = useState<string>('');
  const subViewBarRef = useRef<HTMLDivElement>(null);

  const report = reportRun?.report;

  const lhReportsList = useMemo(
    () =>
      reportRun?.lighthouseReports?.length
        ? reportRun.lighthouseReports
        : reportRun?.lighthouseReport
          ? [reportRun.lighthouseReport]
          : [],
    [reportRun]
  );
  const activeLhReport =
    lhReportsList.find((r) => r.preset === selectedLhPreset) ?? lhReportsList[0] ?? null;

  const simReportsList = useMemo(
    () =>
      reportRun?.simulationReports?.length
        ? reportRun.simulationReports
        : reportRun?.simulationReport
          ? [reportRun.simulationReport]
          : [],
    [reportRun]
  );
  const activeSimReport =
    simReportsList.find((r) => r.preset === selectedSimPreset) ??
    simReportsList[simReportsList.length - 1] ??
    null;

  const runUsageEvents = useMemo(() => {
    if (!reportRun) return [] as GatewayUsageEvent[];
    const byId = new Map<string, GatewayUsageEvent>();
    for (const ev of gatewayUsage ?? []) {
      if (ev.runId === reportRun.id) byId.set(ev.id, ev);
    }
    for (const ev of reportRun.gatewayUsage ?? []) {
      byId.set(ev.id, ev);
    }
    return [...byId.values()].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
  }, [reportRun, gatewayUsage]);

  const runTotalTokens = useMemo(
    () => runUsageEvents.reduce((sum, ev) => sum + ev.totalTokens, 0),
    [runUsageEvents]
  );
  const compactRunTokens =
    runTotalTokens >= 1000 ? `${(runTotalTokens / 1000).toFixed(1)}k` : runTotalTokens.toLocaleString();

  const tcById = useMemo(() => {
    const map = new Map<string, TestCase>();
    for (const tc of reportRun?.testCases ?? []) {
      map.set(tc.id, tc);
    }
    return map;
  }, [reportRun]);

  const resultByTcId = useMemo(() => {
    const map = new Map<string, ExecutionResult>();
    for (const r of reportRun?.results ?? []) {
      map.set(r.testCaseId, r);
    }
    return map;
  }, [reportRun]);

  const allAppFindings = useMemo(() => {
    if (!reportRun) return [] as Array<{ finding: Finding; domain: FindingDomain }>;
    const rawRanked = report?.rankedFindings ?? reportRun.findings ?? [];
    const rawContradictions = report?.manifestContradictions ?? [];
    const seen = new Set<string>();
    const merged: Array<{ finding: Finding; domain: FindingDomain }> = [];

    for (const f of [...rawContradictions, ...rawRanked]) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const tc = tcById.get(f.testCaseId);
      merged.push({
        finding: f,
        domain: inferDomain(f, tc),
      });
    }

    merged.sort((a, b) => {
      const sevDiff = SEVERITY_ORDER[a.finding.severity] - SEVERITY_ORDER[b.finding.severity];
      if (sevDiff !== 0) return sevDiff;
      return a.domain.localeCompare(b.domain);
    });

    return merged;
  }, [reportRun, report, tcById]);

  const domainCounts = useMemo(() => {
    const counts: Record<FindingDomain, number> = {
      backend: 0,
      browser: 0,
      frontend: 0,
      resilience: 0,
      manifest: 0,
    };
    for (const item of allAppFindings) {
      counts[item.domain] += 1;
    }
    return counts;
  }, [allAppFindings]);

  const severityCounts = useMemo(() => {
    const counts: Record<FindingSeverity, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      info: 0,
    };
    for (const { finding } of allAppFindings) {
      counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
    }
    return counts;
  }, [allAppFindings]);

  const { passedCount, inconclusiveCases, agentErrors, skippedCases } = useMemo(() => {
    let passed = 0;
    const inconclusive: Array<{ tc: TestCase; result?: ExecutionResult }> = [];
    const errors: Array<{ tc: TestCase; result?: ExecutionResult }> = [];
    const skipped: Array<{ tc: TestCase; result?: ExecutionResult }> = [];

    for (const tc of reportRun?.testCases ?? []) {
      const res = resultByTcId.get(tc.id);
      if (tc.status === 'skipped' || res?.skippedReason) {
        skipped.push({ tc, result: res });
      } else if (isAgentOrRunnerFailure(tc, res)) {
        errors.push({ tc, result: res });
      } else if (tc.status === 'inconclusive' || (Boolean(res?.ok) && Boolean(res?.inconclusiveReason))) {
        inconclusive.push({ tc, result: res });
      } else if (res?.ok || tc.status === 'passed') {
        passed += 1;
      }
    }
    return { passedCount: passed, inconclusiveCases: inconclusive, agentErrors: errors, skippedCases: skipped };
  }, [reportRun, resultByTcId]);

  const filteredFindings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allAppFindings.filter(({ finding, domain }) => {
      if (selectedLayer !== 'all' && domain !== selectedLayer) return false;
      if (severityFilter === 'high_crit') {
        if (finding.severity !== 'critical' && finding.severity !== 'high') return false;
      } else if (severityFilter !== 'all' && finding.severity !== severityFilter) {
        return false;
      }
      if (q) {
        const hay = `${finding.id} ${finding.title} ${finding.target} ${finding.observedBehavior}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allAppFindings, selectedLayer, severityFilter, searchQuery]);

  const activeEntry = useMemo(() => {
    if (filteredFindings.length === 0) return null;
    return (
      filteredFindings.find((entry) => entry.finding.id === selectedFindingId) ?? filteredFindings[0]
    );
  }, [filteredFindings, selectedFindingId]);

  const testMixBuckets = useMemo(() => {
    const map = new Map<string, { label: string; layer: FindingDomain; total: number; safe: number }>();
    for (const tc of reportRun?.testCases ?? []) {
      const spec = TEST_MIX_SPEC[tc.type] ?? { label: tc.type, layer: 'backend' as FindingDomain };
      const res = resultByTcId.get(tc.id);
      const skipped = tc.status === 'skipped' || Boolean(res?.skippedReason);
      if (skipped) continue;
      const errored = isAgentOrRunnerFailure(tc, res);
      const isInconclusive = tc.status === 'inconclusive' || (Boolean(res?.ok) && Boolean(res?.inconclusiveReason));
      const safe = !errored && !isInconclusive && (Boolean(res?.ok) || tc.status === 'passed');
      const existing = map.get(spec.label);
      if (existing) {
        existing.total += 1;
        if (safe) existing.safe += 1;
      } else {
        map.set(spec.label, {
          label: spec.label,
          layer: spec.layer,
          total: 1,
          safe: safe ? 1 : 0,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [reportRun, resultByTcId]);

  const totalCases = report?.stats.totalTestCases ?? reportRun?.testCases.length ?? 0;
  const executedCases =
    report?.stats.executed ??
    (reportRun?.results.filter((r) => !r.skippedReason).length ?? 0);
  const exploitCasesCount = Math.max(
    0,
    executedCases - passedCount - inconclusiveCases.length - agentErrors.length
  );

  // Outcome ring geometry (SVG stroke-dasharray on r=30 -> circumference ~ 188.5)
  const radius = 30;
  const circumference = 2 * Math.PI * radius;
  const rawOutcomeTotal =
    passedCount + exploitCasesCount + inconclusiveCases.length + agentErrors.length + skippedCases.length;
  const ringTotal = Math.max(1, rawOutcomeTotal);
  const segPassed = (passedCount / ringTotal) * circumference;
  const segExploited = (exploitCasesCount / ringTotal) * circumference;
  const segInconclusive = (inconclusiveCases.length / ringTotal) * circumference;
  const segAgentErr = (agentErrors.length / ringTotal) * circumference;
  const segSkipped = Math.max(0, circumference - segPassed - segExploited - segInconclusive - segAgentErr);
  const passRatePct = rawOutcomeTotal > 0 ? Math.round((passedCount / rawOutcomeTotal) * 100) : null;
  const runDurationLabel = formatRunDuration(reportRun?.startedAt, reportRun?.endedAt, reportRun?.status);

  const outcomeEntries = [
    {
      key: 'passed' as const,
      label: 'Verified safe checks',
      hoverSub: 'verified safe',
      count: passedCount,
      pct: rawOutcomeTotal > 0 ? Math.round((passedCount / rawOutcomeTotal) * 100) : 0,
      segLen: segPassed,
      segOffset: 0,
      ringClass: 'ring-pass',
      dotClass: 'dot-pass',
      fillClass: 'is-pass',
      title: 'Inspect all findings in report view',
      onClick: () => {
        setSeverityFilter('all');
        setSearchQuery('');
        setSubView('inspector');
      },
    },
    {
      key: 'failed' as const,
      label: 'Failed / exploited',
      hoverSub: 'exploited',
      count: exploitCasesCount,
      pct: rawOutcomeTotal > 0 ? Math.round((exploitCasesCount / rawOutcomeTotal) * 100) : 0,
      segLen: segExploited,
      segOffset: -segPassed,
      ringClass: 'ring-fail',
      dotClass: 'dot-fail',
      fillClass: 'is-fail',
      title: 'Inspect failed checks and exploited findings',
      onClick: () => {
        setSelectedLayer('all');
        setSeverityFilter('all');
        setSubView('inspector');
      },
    },
    ...(inconclusiveCases.length > 0
      ? [
          {
            key: 'inconclusive' as const,
            label: 'Blocked / inconclusive',
            hoverSub: 'blocked',
            count: inconclusiveCases.length,
            pct: rawOutcomeTotal > 0 ? Math.round((inconclusiveCases.length / rawOutcomeTotal) * 100) : 0,
            segLen: segInconclusive,
            segOffset: -(segPassed + segExploited),
            ringClass: 'ring-inconclusive',
            dotClass: 'dot-inconclusive',
            fillClass: 'is-inconclusive',
            title: 'Inspect checks blocked from verifying behavior',
            onClick: () => setSubView('agent_health'),
          },
        ]
      : []),
    ...(agentErrors.length > 0
      ? [
          {
            key: 'errors' as const,
            label: 'Agent / runner error',
            hoverSub: 'errors',
            count: agentErrors.length,
            pct: rawOutcomeTotal > 0 ? Math.round((agentErrors.length / rawOutcomeTotal) * 100) : 0,
            segLen: segAgentErr,
            segOffset: -(segPassed + segExploited + segInconclusive),
            ringClass: 'ring-err',
            dotClass: 'dot-err',
            fillClass: 'is-err',
            title: 'Inspect runner errors',
            onClick: () => setSubView('agent_health'),
          },
        ]
      : []),
    ...(skippedCases.length > 0
      ? [
          {
            key: 'skipped' as const,
            label: 'Safety-gate skipped',
            hoverSub: 'skipped',
            count: skippedCases.length,
            pct: rawOutcomeTotal > 0 ? Math.round((skippedCases.length / rawOutcomeTotal) * 100) : 0,
            segLen: segSkipped,
            segOffset: -(segPassed + segExploited + segInconclusive + segAgentErr),
            ringClass: 'ring-skip',
            dotClass: 'dot-skip',
            fillClass: 'is-skip',
            title: 'Inspect skipped checks',
            onClick: () => setSubView('agent_health'),
          },
        ]
      : []),
  ];

  const activeOutcome = hoveredOutcome
    ? outcomeEntries.find((entry) => entry.key === hoveredOutcome) ?? null
    : null;
  const ringCenterValue =
    rawOutcomeTotal === 0 ? '—' : `${activeOutcome ? activeOutcome.pct : passRatePct ?? 0}%`;
  const ringCenterSub =
    rawOutcomeTotal === 0 ? 'empty' : activeOutcome ? activeOutcome.hoverSub : 'pass rate';

  const highCritCount = severityCounts.critical + severityCounts.high;

  return (
    <section className="page-section reports-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Reports</h1>
        </div>

        <div className="row wrap gap-xs">
          <select
            className="run-picker"
            aria-label="Select audit run report"
            title={reportRun ? formatRunName(reportRun) : undefined}
            value={reportRun?.id ?? ''}
            onChange={(e) => onSelectRun(e.target.value || '__new__')}
            disabled={projectRuns.length === 0}
          >
            <option value="">
              {projectRuns.length === 0
                ? 'No audit runs yet'
                : `No report yet · Select previous (${projectRuns.length})`}
            </option>
            {projectRuns.map((r) => (
              <option key={r.id} value={r.id}>
                {formatRunName(r)}
              </option>
            ))}
          </select>

          {reportRun && (
            <>
              <button
                type="button"
                className={subView === 'token_usage' ? 'primary-btn small' : 'ghost-btn small'}
                aria-pressed={subView === 'token_usage'}
                title="Monitor per-report LLM token usage and routing analytics"
                onClick={() => {
                  const next = subView === 'token_usage' ? 'inspector' : 'token_usage';
                  setSubView(next);
                  if (next === 'token_usage') {
                    onRefreshUsage?.();
                    requestAnimationFrame(() =>
                      subViewBarRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    );
                  }
                }}
              >
                <ZapIcon size={13} />
                <span>{runTotalTokens > 0 ? `Tokens (${compactRunTokens})` : 'Token Usage'}</span>
              </button>
              <Tooltip label="Click twice or hold to delete this report">
                <HoldConfirmButton
                  onConfirm={() => onDeleteRun(reportRun.id)}
                  disabled={running}
                  title="Click twice or hold to delete this report"
                  label="Delete"
                  confirmLabel="Delete?"
                  holdingLabel="Hold…"
                  icon={<TrashIcon size={14} />}
                />
              </Tooltip>
              <Tooltip label="Click twice or hold to clear all project reports">
                <HoldConfirmButton
                  onConfirm={onClearAllRuns}
                  disabled={running || projectRuns.length === 0}
                  title="Click twice or hold to clear all project reports"
                  label="Clear all"
                  confirmLabel="Clear all?"
                  holdingLabel="Hold…"
                />
              </Tooltip>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => onExportReport(reportRun.id, 'md')}
              >
                <DownloadIcon size={14} />
                <span>Export .md</span>
              </button>
              <button
                type="button"
                className="primary-btn"
                onClick={() => onExportReport(reportRun.id, 'json')}
              >
                <DownloadIcon size={14} />
                <span>Export .json</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!reportRun ? (
        <div className="panel empty-workbench">
          <ReportShieldIcon size={28} />
          <h3>No report yet</h3>
          <p className="muted">
            {projectRuns.length > 0
              ? `Findings and evidence from your next audit will appear here, or pick one of ${projectRuns.length} previous ${projectRuns.length === 1 ? 'report' : 'reports'} from the dropdown above.`
              : 'Findings and evidence will appear here after your first audit.'}
          </p>
          <button type="button" className="btn" onClick={onConfigure}>Configure audit</button>
        </div>
      ) : (
        <>
          <div className="stats-ribbon stats-ribbon-4">
            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Findings</span>
                {highCritCount > 0 && <span className="pill pill-crit">{highCritCount} high or critical</span>}
              </div>
              <div className={`stat-num ${highCritCount > 0 ? 'stat-danger' : ''}`}>
                <AnimatedNumber value={allAppFindings.length} />
              </div>
            </div>

            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Manifest differences</span>
              </div>
              <div className="stat-num">
                {reportRun.manifestProvided || domainCounts.manifest > 0
                  ? <AnimatedNumber value={domainCounts.manifest} />
                  : <span className="stat-unavailable">No manifest</span>}
              </div>
            </div>

            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Checks executed</span>
                {inconclusiveCases.length > 0 && (
                  <button
                    type="button"
                    className="pill pill-warn"
                    title="View blocked / inconclusive checks"
                    onClick={() => setSubView('agent_health')}
                  >
                    {inconclusiveCases.length.toLocaleString()} blocked
                  </button>
                )}
              </div>
              <div className="stat-num">
                <AnimatedNumber value={executedCases} />
                <span className="stat-detail"> of {totalCases.toLocaleString()}</span>
              </div>
            </div>

            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Runner errors</span>
                {skippedCases.length > 0 && <span className="pill">{skippedCases.length.toLocaleString()} skipped</span>}
              </div>
              <div className="stat-num">
                <AnimatedNumber value={agentErrors.length} />
              </div>
            </div>
          </div>

          {/* Executive Summary + Outcome Ring */}
          <div className="report-overview">
            <div className="panel reports-exec-panel">
              <div className="panel-head">
                <div className="row gap-xs">
                  <ActivityIcon size={15} />
                  <span>Audit summary</span>
                </div>
                <span className={`pill ${reportRun.status === 'completed' ? 'pill-ok' : 'pill-warn'}`}>
                  {reportRun.dryRun ? 'Dry run · ' : ''}{reportRun.status.replace('_', ' ')}
                </span>
              </div>
              <p className="exec-prose">
                {report?.executiveSummary ??
                  (reportRun.error
                    ? `Audit ended with error: ${reportRun.error}`
                    : reportRun.status === 'running' || reportRun.status === 'awaiting_approval'
                      ? 'The summary will appear when the audit finishes.'
                      : 'No summary was recorded for this run.')}
              </p>
              {reportRun.attackSurface?.projectBrief && (
                <div className="chaos-callout" style={{ marginBottom: 8 }}>
                  <LayersIcon size={14} />
                  <div>
                    <strong>{reportRun.attackSurface.projectBrief.appName || 'Project Brief'} · </strong>
                    <span>{reportRun.attackSurface.projectBrief.summary}</span>
                  </div>
                </div>
              )}
              {report?.chaosRecoverySummary && (
                <div className="chaos-callout">
                  <ZapIcon size={14} />
                  <div>
                    <strong>Recovery · </strong>
                    <span>{report.chaosRecoverySummary}</span>
                  </div>
                </div>
              )}

              <div className="severity-strip">
                {(['critical', 'high', 'medium', 'low'] as FindingSeverity[]).map((sev) => {
                  const isActive = severityFilter === sev;
                  return (
                    <button
                      key={sev}
                      type="button"
                      className={`sev-chip-row sev-chip-btn ${isActive ? 'is-active' : ''}`}
                      aria-pressed={isActive}
                      title={`Filter findings to ${sev} severity`}
                      onClick={() => {
                        setSeverityFilter((prev) => (prev === sev ? 'all' : sev));
                        setSubView('inspector');
                      }}
                    >
                      <span className={`sev sev-${sev}`}>{sev}</span>
                      <strong>{severityCounts[sev].toLocaleString()}</strong>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="panel reports-ring-panel">
              <div className="panel-head">
                <span>Test results</span>
                {runDurationLabel && (
                  <span className="mono tiny muted" title="Elapsed audit runtime">
                    {runDurationLabel === 'Live' ? 'Running live' : `Duration ${runDurationLabel}`}
                  </span>
                )}
              </div>
              <div className="outcome-ring-wrap">
                <svg
                  width="84"
                  height="84"
                  viewBox="0 0 84 84"
                  className="outcome-ring-svg"
                  role="img"
                  aria-label={`Test pass rate ${ringCenterValue}`}
                >
                  <circle cx="42" cy="42" r={radius} className="ring-track" />
                  {outcomeEntries.map(
                    (entry) =>
                      entry.count > 0 && (
                        <motion.circle
                          key={entry.key}
                          cx="42"
                          cy="42"
                          r={radius}
                          className={`ring-seg ${entry.ringClass}`}
                          initial={false}
                          animate={{
                            strokeDasharray: `${entry.segLen} ${circumference}`,
                            strokeDashoffset: entry.segOffset,
                            strokeWidth: hoveredOutcome === entry.key ? 10.5 : 9,
                            opacity: hoveredOutcome && hoveredOutcome !== entry.key ? 0.28 : 1,
                          }}
                          transition={SPRING_GENTLE}
                          onMouseEnter={() => setHoveredOutcome(entry.key)}
                          onMouseLeave={() => setHoveredOutcome(null)}
                          onClick={entry.onClick}
                        />
                      )
                  )}
                  <text x="42" y="41" textAnchor="middle" className="ring-center-label">
                    {ringCenterValue}
                  </text>
                  <text x="42" y="53" textAnchor="middle" className="ring-center-sub">
                    {ringCenterSub}
                  </text>
                </svg>

                <div className="ring-legend">
                  {outcomeEntries.map((entry) => {
                    const isHighlighted = hoveredOutcome === entry.key;
                    const isDimmed = hoveredOutcome !== null && !isHighlighted;
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        className={`outcome-bar-btn ${isHighlighted ? 'is-highlighted' : ''} ${isDimmed ? 'is-dimmed' : ''}`}
                        title={entry.title}
                        onMouseEnter={() => setHoveredOutcome(entry.key)}
                        onMouseLeave={() => setHoveredOutcome(null)}
                        onClick={entry.onClick}
                      >
                        <div className="outcome-bar-head">
                          <span className={`dot ${entry.dotClass}`} />
                          <span className="outcome-bar-label">{entry.label}</span>
                          <span className="outcome-bar-nums">
                            <strong>{entry.count.toLocaleString()}</strong>
                            <span className="outcome-pct mono">{entry.pct}%</span>
                          </span>
                        </div>
                        <div className="outcome-bar-track" aria-hidden="true">
                          <motion.div
                            className={`outcome-bar-fill ${entry.fillClass}`}
                            initial={false}
                            animate={{ width: `${entry.pct}%` }}
                            transition={SPRING_SNAPPY}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {testMixBuckets.length > 0 && (
                <div className="test-mix-strip">
                  {testMixBuckets.map((bucket) => {
                    const isActive = selectedLayer === bucket.layer;
                    return (
                      <button
                        key={bucket.label}
                        type="button"
                        className={`test-mix-chip ${isActive ? 'is-active' : ''}`}
                        aria-pressed={isActive}
                        title={`${bucket.label} checks: ${bucket.safe} safe of ${bucket.total} run — filter ${LAYER_META[bucket.layer].shortLabel} findings`}
                        onClick={() => {
                          setSelectedLayer((prev) => (prev === bucket.layer ? 'all' : bucket.layer));
                          setSubView('inspector');
                        }}
                      >
                        <span>{bucket.label}</span>
                        <strong>
                          {bucket.safe}/{bucket.total} safe
                        </strong>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {projectRuns.length >= 2 && (
            <div className="panel">
              <div className="panel-head wrap">
                <div className="row gap-xs">
                  <ActivityIcon size={15} />
                  <span>Severity trend across runs</span>
                </div>
                <div className="row gap-xs wrap">
                  {report?.priorRunComparison && (
                    <>
                      <span className={`pill ${report.priorRunComparison.newFindings.length > 0 ? 'pill-crit' : ''}`}>
                        +{report.priorRunComparison.newFindings.length} new
                      </span>
                      <span className={`pill ${report.priorRunComparison.resolvedFindings.length > 0 ? 'pill-ok' : ''}`}>
                        -{report.priorRunComparison.resolvedFindings.length} resolved
                      </span>
                      <span className="pill mono">
                        Latency {report.priorRunComparison.avgLatencyDeltaMs > 0 ? '+' : ''}
                        {report.priorRunComparison.avgLatencyDeltaMs}ms vs prev
                      </span>
                    </>
                  )}
                </div>
              </div>
              <SeverityTrendChart
                runs={projectRuns}
                activeRunId={reportRun.id}
                onSelectRun={onSelectRun}
              />
            </div>
          )}

          {((report?.endpointMetrics?.length ?? 0) > 0 || Boolean(activeLhReport)) && (
            <div className="telemetry-benchmarks-grid">
              {activeLhReport && (
                <div className="panel">
                  <div className="panel-head wrap">
                    <div className="row gap-xs">
                      <ActivityIcon size={15} />
                      <span>Lighthouse scores</span>
                    </div>
                    <div className="row gap-xs wrap">
                      {lhReportsList.length > 1 ? (
                        <div className="segmented-pills" role="tablist" aria-label="Select Lighthouse device preset">
                          {lhReportsList.map((lr) => {
                            const selected = activeLhReport.preset === lr.preset;
                            return (
                              <button
                                key={lr.preset}
                                type="button"
                                role="tab"
                                aria-selected={selected}
                                className={`seg-btn has-indicator ${selected ? 'is-selected' : ''}`}
                                onClick={() => setSelectedLhPreset(lr.preset)}
                              >
                                {selected && (
                                  <motion.span layoutId="reportLhPresetPill" className="seg-indicator" transition={SPRING_SNAPPY} />
                                )}
                                <span className="seg-text">
                                  <span>{LIGHTHOUSE_PRESET_COPY[lr.preset]?.tag ?? lr.preset}</span>
                                  <span className="seg-count">
                                    {lr.error ? 'err' : lr.scores.performance}
                                  </span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="pill">{LIGHTHOUSE_PRESET_COPY[activeLhReport.preset]?.tag ?? activeLhReport.preset}</span>
                      )}
                      {activeLhReport.htmlArtifactKey && (
                        <button
                          type="button"
                          className="ghost-btn small"
                          onClick={() => onInspectArtifact(activeLhReport.htmlArtifactKey!)}
                        >
                          Open HTML report
                        </button>
                      )}
                    </div>
                  </div>
                  {activeLhReport.error ? (
                    <div className="alert-warn">
                      <span>{activeLhReport.error}</span>
                    </div>
                  ) : (
                    <LighthouseResults report={activeLhReport} />
                  )}
                </div>
              )}

              {(report?.endpointMetrics?.length ?? 0) > 0 && (() => {
                const metrics = report!.endpointMetrics;
                const totalReqs = metrics.reduce((sum, m) => sum + m.requests, 0);
                const peakRps = Math.max(0, ...metrics.map((m) => m.rps ?? 0));
                const total429 = metrics.reduce((sum, m) => sum + (m.statusCounts?.s429 ?? 0), 0);
                const totalErr = metrics.reduce((sum, m) => sum + m.failures, 0);
                const loadBenchmarks = metrics
                  .filter((m) => m.rps !== undefined || m.requests >= 10)
                  .slice()
                  .sort((a, b) => b.requests - a.requests);
                const slowestBars = metrics
                  .filter((m) => m.requests > 0 && m.avgLatencyMs > 0)
                  .slice()
                  .sort((a, b) => b.avgLatencyMs - a.avgLatencyMs)
                  .slice(0, 8);
                const maxBarLatency = Math.max(1, ...slowestBars.map((m) => m.avgLatencyMs));
                const sortedTableRows = metrics
                  .slice()
                  .sort((a, b) => (b.rps ?? 0) - (a.rps ?? 0) || b.requests - a.requests || b.avgLatencyMs - a.avgLatencyMs);

                return (
                  <div className="panel">
                    <div className="panel-head wrap">
                      <div className="row gap-xs">
                        <ZapIcon size={15} />
                        <span>Load and latency</span>
                        <span className="pill">
                          {metrics.length.toLocaleString()} {metrics.length === 1 ? 'endpoint' : 'endpoints'}
                        </span>
                      </div>
                      <div className="segmented-pills" role="tablist" aria-label="Telemetry display mode">
                        {(
                          [
                            { id: 'charts', label: 'Charts' },
                            { id: 'table', label: `Table (${metrics.length.toLocaleString()})` },
                          ] as const
                        ).map((opt) => {
                          const active = telemetryView === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={`seg-btn has-indicator ${active ? 'is-selected' : ''}`}
                              onClick={() => setTelemetryView(opt.id)}
                            >
                              {active && (
                                <motion.span layoutId="reportTelemetryPill" className="seg-indicator" transition={SPRING_SNAPPY} />
                              )}
                              <span className="seg-text">{opt.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="lh-cwv-strip">
                      <div className="lh-cwv-cell">
                        <small>Requests</small>
                        <strong className="mono">{totalReqs.toLocaleString()}</strong>
                      </div>
                      <div className="lh-cwv-cell">
                        <small>Peak RPS</small>
                        <strong className="mono">{peakRps > 0 ? peakRps.toLocaleString() : '—'}</strong>
                      </div>
                      <div className="lh-cwv-cell">
                        <small>HTTP 429s</small>
                        <strong className="mono">{total429.toLocaleString()}</strong>
                      </div>
                      <div className="lh-cwv-cell">
                        <small>Failed probes</small>
                        <strong className="mono">{totalErr.toLocaleString()}</strong>
                      </div>
                    </div>

                    <PanelSwitch panelKey={telemetryView} direction={telemetryView === 'table' ? 1 : -1}>
                      {telemetryView === 'charts' ? (
                        <LatencyCharts
                          bursts={loadBenchmarks.slice(0, 4)}
                          slowest={slowestBars}
                          maximum={maxBarLatency}
                          onSelectEndpoint={(target) => {
                            const routeToken = target.split(' ').pop() || target;
                            setSearchQuery(routeToken);
                            setSelectedLayer('all');
                            setSeverityFilter('all');
                            setSubView('inspector');
                          }}
                        />
                      ) : (
                        <div className="bench-table-wrap">
                          <table className="bench-table">
                            <thead>
                              <tr>
                                <th>Target</th>
                                <th>Reqs</th>
                                <th>RPS</th>
                                <th>Avg / p95</th>
                                <th>429</th>
                                <th>Err</th>
                              </tr>
                            </thead>
                            <tbody>
                              {sortedTableRows.map((m) => (
                                <tr key={m.target}>
                                  <td className="mono tiny" title={m.target} style={{ maxWidth: 210, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {m.target}
                                  </td>
                                  <td className="mono">{m.requests}</td>
                                  <td className="mono">{m.rps ?? '—'}</td>
                                  <td className="mono">
                                    {m.avgLatencyMs} / {m.p95Ms ?? '—'} ms
                                  </td>
                                  <td>
                                    <span className={`pill ${(m.statusCounts?.s429 ?? 0) > 0 ? 'pill-ok' : ''}`}>
                                      {m.statusCounts?.s429 ?? 0}
                                    </span>
                                  </td>
                                  <td className="mono">{m.failures}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </PanelSwitch>
                  </div>
                );
              })()}
            </div>
          )}

          {activeSimReport && (
            <>
              {simReportsList.length > 1 && (
                <div className="panel row between wrap gap-sm">
                  <div className="row gap-xs">
                    <ServerIcon size={15} />
                    <strong>Traffic profiles monitored</strong>
                    <span className="pill">{simReportsList.length} profiles</span>
                  </div>
                  <div className="segmented-pills" role="tablist" aria-label="Select traffic simulation preset">
                    {simReportsList.map((sr) => {
                      const selected = activeSimReport.preset === sr.preset;
                      return (
                        <button
                          key={sr.preset}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          className={`seg-btn has-indicator ${selected ? 'is-selected' : ''}`}
                          onClick={() => setSelectedSimPreset(sr.preset)}
                        >
                          {selected && (
                            <motion.span layoutId="reportSimPresetPill" className="seg-indicator" transition={SPRING_SNAPPY} />
                          )}
                          <span className="seg-text">
                            <span>{SIMULATION_PRESET_COPY[sr.preset]?.tag ?? sr.preset}</span>
                            <span className="seg-count">
                              {sr.error ? 'err' : `${sr.failRatePct}%`}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <SimulationReportPanel
                report={activeSimReport}
                onInspectArtifact={onInspectArtifact}
              />
            </>
          )}

          <div ref={subViewBarRef} className="panel toolbar-bar">
            <div className="segmented-pills" role="tablist" aria-label="Filter findings by architecture layer">
              {(['all', ...LAYER_ORDER] as LayerFilter[]).map((layer) => {
                const selected = selectedLayer === layer;
                const count = layer === 'all' ? allAppFindings.length : domainCounts[layer];
                return (
                  <button
                    key={layer}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`seg-btn has-indicator ${selected ? 'is-selected' : ''}`}
                    onClick={() => setSelectedLayer(layer)}
                  >
                    {selected && (
                      <motion.span layoutId="reportLayerPill" className="seg-indicator" transition={SPRING_SNAPPY} />
                    )}
                    <span className="seg-text">
                      {layer !== 'all' && LAYER_META[layer].icon}
                      <span>{layer === 'all' ? 'All Layers' : LAYER_META[layer].shortLabel}</span>
                      <span className="seg-count">{count.toLocaleString()}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="segmented-pills" role="tablist" aria-label="Select report view">
              {[
                { id: 'inspector' as const, label: 'Inspector', countLabel: filteredFindings.length.toLocaleString() },
                { id: 'exploits' as const, label: 'All Exploits', countLabel: allAppFindings.length.toLocaleString() },
                {
                  id: 'agent_health' as const,
                  label: 'Coverage & Health',
                  countLabel: (agentErrors.length + inconclusiveCases.length + skippedCases.length).toLocaleString(),
                },
                {
                  id: 'token_usage' as const,
                  label: 'Token Usage',
                  countLabel: runUsageEvents.length > 0 ? compactRunTokens : '0',
                },
              ].map((tab) => {
                const selected = subView === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`seg-btn has-indicator ${selected ? 'is-selected' : ''}`}
                    onClick={() => {
                      setSubView(tab.id);
                      if (tab.id === 'token_usage') onRefreshUsage?.();
                    }}
                  >
                    {selected && (
                      <motion.span layoutId="reportSubViewPill" className="seg-indicator" transition={SPRING_SNAPPY} />
                    )}
                    <span className="seg-text">
                      <span>{tab.label}</span>
                      <span className="seg-count">{tab.countLabel}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sub-View Content */}
          <PanelSwitch panelKey={subView} direction={subViewState.dir}>
            {subView === 'inspector' ? (
              <div>
                {filteredFindings.length === 0 ? (
                  <div className="panel empty-workbench">
                    <ReportShieldIcon size={24} />
                    <h4>No vulnerabilities match the current layer filter</h4>
                    <p className="muted">
                      Switch back to All Layers or inspect Runner Health to see skipped or errored test cases.
                    </p>
                  </div>
                ) : (
                  <div className="master-detail-grid">
                    {/* Left Master List */}
                    <div className="panel master-list-panel">
                      <div className="panel-head">
                        <span>Findings Index ({filteredFindings.length})</span>
                        <button
                          type="button"
                          className={`ghost-btn small ${severityFilter !== 'all' ? 'is-toggled' : ''}`}
                          onClick={() =>
                            setSeverityFilter((prev) => (prev === 'all' ? 'high_crit' : 'all'))
                          }
                        >
                          {severityFilter === 'all'
                            ? 'All severities'
                            : severityFilter === 'high_crit'
                              ? 'High/Crit only'
                              : `${severityFilter} only`}
                        </button>
                      </div>

                      <input
                        type="search"
                        className="master-search-input"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter by route, title, or signal…"
                        aria-label="Filter findings"
                      />

                      <div className="master-list-scroll">
                        {filteredFindings.map(({ finding, domain }) => {
                          const isSelected = activeEntry?.finding.id === finding.id;
                          return (
                            <button
                              key={finding.id}
                              type="button"
                              className={`master-item ${isSelected ? 'is-active' : ''}`}
                              onClick={() => setSelectedFindingId(finding.id)}
                            >
                              {isSelected && (
                                <motion.span layoutId="reportMasterActive" className="master-indicator" transition={SPRING_SNAPPY} />
                              )}
                              <div className="master-item-top">
                                <span className={`sev sev-${finding.severity}`}>{finding.severity}</span>
                                <span className="domain-badge">{LAYER_META[domain].shortLabel}</span>
                              </div>
                              <div className="master-item-title">{finding.title}</div>
                              <div className="master-item-meta mono">{finding.target}</div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Right Detail Pane */}
                    <div className="panel detail-inspector-panel">
                      {activeEntry && (
                        <PanelSwitch panelKey={activeEntry.finding.id} className="detail-body">
                            {(() => {
                              const { finding, domain } = activeEntry;
                              const execResult = resultByTcId.get(finding.testCaseId);
                              return (
                                <>
                                  <div className="detail-header">
                                    <div className="row gap-xs wrap">
                                      <span className={`sev sev-${finding.severity}`}>{finding.severity}</span>
                                      <span className="pill">{LAYER_META[domain].label}</span>
                                      {(finding.category === 'functional' || finding.category === 'ai_safety') && (
                                        <span
                                          className={`pill ${
                                            finding.category === 'ai_safety' ? 'pill-warn' : 'pill-accent'
                                          }`}
                                        >
                                          {finding.category === 'ai_safety' ? 'AI Safety · garak' : 'Functional Use Case'}
                                        </span>
                                      )}
                                      <span className="mono tiny muted">{finding.testCaseId}</span>
                                    </div>
                                    <h3>{finding.title}</h3>
                                    <div className="mono detail-target">{finding.target}</div>
                                  </div>

                                  <p className="detail-description">{finding.description}</p>

                                  <div className="compare-grid">
                                    <div className="compare-box">
                                      <span className="compare-label">Expected Safe Behavior</span>
                                      <p>{finding.expectedBehavior}</p>
                                    </div>
                                    <div className="compare-box compare-observed">
                                      <span className="compare-label">Observed Exploit Signal</span>
                                      <p>{finding.observedBehavior}</p>
                                    </div>
                                  </div>

                                  {finding.rootCauseHypothesis && (
                                    <div className="detail-section">
                                      <span className="detail-label">Root Cause Hypothesis</span>
                                      <p>{finding.rootCauseHypothesis}</p>
                                    </div>
                                  )}

                                  <div className="detail-section remediation-box">
                                    <span className="detail-label">Recommended Fix</span>
                                    <p>{finding.remediation}</p>
                                  </div>

                                  {execResult?.requestLog && (
                                    <div className="detail-section">
                                      <span className="detail-label">Captured HTTP Trace</span>
                                      <div className="http-trace-box mono">
                                        <div>
                                          <strong>{execResult.requestLog.method}</strong> {execResult.requestLog.url}{' '}
                                          {execResult.statusCode ? `→ HTTP ${execResult.statusCode}` : ''} ({execResult.latencyMs}ms)
                                        </div>
                                        {execResult.responseLog?.bodyPreview && (
                                          <pre>{execResult.responseLog.bodyPreview.slice(0, 360)}</pre>
                                        )}
                                      </div>
                                    </div>
                                  )}

                                  {finding.evidenceKeys.length > 0 && (
                                    <div className="detail-section">
                                      <span className="detail-label">Redacted Evidence Artifacts</span>
                                      <div className="row wrap gap-xs">
                                        {finding.evidenceKeys.map((key) => (
                                          <button
                                            key={key}
                                            type="button"
                                            className="ghost-btn small mono"
                                            onClick={() => onInspectArtifact(key)}
                                          >
                                            <FileCodeIcon size={13} />
                                            <span>{key}</span>
                                          </button>
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                </>
                              );
                            })()}
                        </PanelSwitch>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : subView === 'exploits' ? (
              <div className="exploits-stack">
                {(() => {
                  const visibleDomains = LAYER_ORDER.filter(
                    (d) =>
                      (selectedLayer === 'all' || selectedLayer === d) &&
                      allAppFindings.some((item) => item.domain === d),
                  );
                  if (visibleDomains.length === 0) {
                    return (
                      <div className="panel empty-workbench">
                        <ReportShieldIcon size={24} />
                        <h4>No vulnerabilities match the current layer filter</h4>
                        <p className="muted">
                          Switch back to All Layers or inspect Runner Health to see skipped or errored test cases.
                        </p>
                      </div>
                    );
                  }
                  return visibleDomains.map((domain) => {
                    const group = allAppFindings.filter((item) => item.domain === domain);
                    return (
                    <div key={domain} className="panel">
                      <div className="panel-head">
                        <div className="row gap-xs">
                          {LAYER_META[domain].icon}
                          <span>{LAYER_META[domain].label}</span>
                          <span className="muted tiny">— {LAYER_META[domain].subtitle}</span>
                        </div>
                        <span className="pill">{group.length}</span>
                      </div>

                      <div className="clean-table-wrap">
                        <table className="clean-table">
                          <thead>
                            <tr>
                              <th>Severity</th>
                              <th>Finding</th>
                              <th>Target</th>
                              <th>Observed Signal</th>
                              <th>Evidence</th>
                            </tr>
                          </thead>
                          <tbody>
                            {group.map(({ finding }) => (
                              <tr
                                key={finding.id}
                                className="clickable-row"
                                onClick={() => {
                                  setSelectedFindingId(finding.id);
                                  setSubView('inspector');
                                }}
                              >
                                <td>
                                  <span className={`sev sev-${finding.severity}`}>{finding.severity}</span>
                                </td>
                                <td>
                                  <strong>{finding.title}</strong>
                                </td>
                                <td className="mono tiny">{finding.target}</td>
                                <td className="tiny muted">{finding.observedBehavior}</td>
                                <td>
                                  {finding.evidenceKeys[0] ? (
                                    <button
                                      type="button"
                                      className="ghost-btn small mono"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onInspectArtifact(finding.evidenceKeys[0]);
                                      }}
                                    >
                                      Inspect
                                    </button>
                                  ) : (
                                    <span className="muted tiny">—</span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                  });
                })()}
              </div>
            ) : subView === 'agent_health' ? (
              <div className="health-grid">
                <div className="panel">
                  <div className="panel-head">
                    <div className="row gap-xs">
                      <CpuIcon size={15} />
                      <span>Runner &amp; Browser Executor Errors</span>
                    </div>
                    <span className={`pill ${agentErrors.length > 0 ? 'pill-warn' : 'pill-ok'}`}>
                      {agentErrors.length.toLocaleString()} {agentErrors.length === 1 ? 'error' : 'errors'}
                    </span>
                  </div>
                  <p className="muted tiny mb-sm">
                    Operational failures in the local runner, Docker browser container, or host allowlist — these are not
                    vulnerabilities in your target app.
                  </p>
                  {agentErrors.length === 0 ? (
                    <div className="empty-inline">All executed probes completed cleanly without runner crashes.</div>
                  ) : (
                    <div className="health-list">
                      {agentErrors.map(({ tc, result }) => (
                        <div key={tc.id} className="health-row health-err">
                          <div className="row between">
                            <strong className="mono tiny">{tc.id} · {tc.target}</strong>
                            <span className="pill pill-warn">{result?.executor ?? tc.type}</span>
                          </div>
                          <p className="tiny">{result?.summary ?? tc.hypothesis}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="panel">
                  <div className="panel-head">
                    <div className="row gap-xs">
                      <ZapIcon size={15} />
                      <span>Blocked / Inconclusive Checks</span>
                    </div>
                    <span className={`pill ${inconclusiveCases.length > 0 ? 'pill-warn' : 'pill-ok'}`}>
                      {inconclusiveCases.length.toLocaleString()} blocked
                    </span>
                  </div>
                  <p className="muted tiny mb-sm">
                    Checks that ran but could not reach handler logic (HTTP 402 paywall/credits, 404 route/method mismatch,
                    429 rate limiting, failed browser login, or empty AI replies). These are excluded from Verified safe checks.
                  </p>
                  {inconclusiveCases.length === 0 ? (
                    <div className="empty-inline">Every executed check genuinely exercised its target handler.</div>
                  ) : (
                    <div className="health-list">
                      {inconclusiveCases.map(({ tc, result }) => (
                        <div key={tc.id} className="health-row health-err">
                          <div className="row between">
                            <strong className="mono tiny">{tc.id} · {tc.target}</strong>
                            <span className="pill pill-warn">{result?.executor ?? tc.type}</span>
                          </div>
                          <p className="tiny">{result?.inconclusiveReason ?? result?.summary ?? tc.hypothesis}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="panel">
                  <div className="panel-head">
                    <div className="row gap-xs">
                      <ZapIcon size={15} />
                      <span>Safety-Gate Skipped Cases</span>
                    </div>
                    <span className="pill">{skippedCases.length.toLocaleString()} skipped</span>
                  </div>
                  <p className="muted tiny mb-sm">
                    Cases intentionally held back before network execution (for example, chaos targets outside{' '}
                    <code>permittedChaosTargets</code>).
                  </p>
                  {skippedCases.length === 0 ? (
                    <div className="empty-inline">No planned cases were skipped.</div>
                  ) : (
                    <div className="health-list">
                      {skippedCases.map(({ tc, result }) => (
                        <div key={tc.id} className="health-row">
                          <div className="row between">
                            <strong className="mono tiny">{tc.id} · {tc.target}</strong>
                            <span className="pill">{tc.type}</span>
                          </div>
                          <p className="tiny muted">
                            {result?.skippedReason ?? 'Skipped by safety gate prior to execution.'}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <GatewayAnalyticsPanel
                usage={runUsageEvents}
                pool={gatewayPool ?? []}
                healthMap={{}}
                scopedRunId={reportRun.id}
                scopedRunLabel={formatRunName(reportRun)}
                onRefresh={() => onRefreshUsage?.()}
              />
            )}
          </PanelSwitch>
        </>
      )}
    </section>
  );
}
