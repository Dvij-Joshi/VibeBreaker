import { useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type {
  ExecutionResult,
  Finding,
  FindingDomain,
  FindingSeverity,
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
import { AnimatedNumber, SPRING_GENTLE, SPRING_SNAPPY } from './MotionPrimitives';
import { SimulationReportPanel } from './SimulationReportPanel';

interface Props {
  projectRuns: RunRecord[];
  reportRun: RunRecord | null;
  running: boolean;
  formatRunName: (run: RunRecord) => string;
  onSelectRun: (runId: string) => void;
  onDeleteRun: (runId: string) => void;
  onClearAllRuns: () => void;
  onExportReport: (runId: string, format: 'md' | 'json') => void;
  onInspectArtifact: (key: string) => void;
}

type LayerFilter = 'all' | FindingDomain;
type ReportSubView = 'inspector' | 'exploits' | 'agent_health';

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
  formatRunName,
  onSelectRun,
  onDeleteRun,
  onClearAllRuns,
  onExportReport,
  onInspectArtifact,
}: Props) {
  const [selectedLayer, setSelectedLayer] = useState<LayerFilter>('all');
  const [subView, setSubView] = useState<ReportSubView>('inspector');
  const [telemetryView, setTelemetryView] = useState<'charts' | 'table'>('charts');
  const [selectedFindingId, setSelectedFindingId] = useState<string>('');
  const [severityFilter, setSeverityFilter] = useState<'all' | 'high_crit'>('all');

  const report = reportRun?.report;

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

  const { passedCount, agentErrors, skippedCases } = useMemo(() => {
    let passed = 0;
    const errors: Array<{ tc: TestCase; result?: ExecutionResult }> = [];
    const skipped: Array<{ tc: TestCase; result?: ExecutionResult }> = [];

    for (const tc of reportRun?.testCases ?? []) {
      const res = resultByTcId.get(tc.id);
      if (tc.status === 'skipped' || res?.skippedReason) {
        skipped.push({ tc, result: res });
      } else if (isAgentOrRunnerFailure(tc, res)) {
        errors.push({ tc, result: res });
      } else if (res?.ok || tc.status === 'passed') {
        passed += 1;
      }
    }
    return { passedCount: passed, agentErrors: errors, skippedCases: skipped };
  }, [reportRun, resultByTcId]);

  const filteredFindings = useMemo(() => {
    return allAppFindings.filter(({ finding, domain }) => {
      if (selectedLayer !== 'all' && domain !== selectedLayer) return false;
      if (severityFilter === 'high_crit' && finding.severity !== 'critical' && finding.severity !== 'high') {
        return false;
      }
      return true;
    });
  }, [allAppFindings, selectedLayer, severityFilter]);

  const activeEntry = useMemo(() => {
    if (filteredFindings.length === 0) return null;
    return (
      filteredFindings.find((entry) => entry.finding.id === selectedFindingId) ?? filteredFindings[0]
    );
  }, [filteredFindings, selectedFindingId]);

  const totalCases = report?.stats.totalTestCases ?? reportRun?.testCases.length ?? 0;
  const executedCases =
    report?.stats.executed ??
    (reportRun?.results.filter((r) => !r.skippedReason).length ?? 0);
  const exploitCasesCount = Math.max(0, executedCases - passedCount - agentErrors.length);

  // Outcome ring geometry (SVG stroke-dasharray on r=30 -> circumference ~ 188.5)
  const radius = 30;
  const circumference = 2 * Math.PI * radius;
  const ringTotal = Math.max(1, passedCount + exploitCasesCount + agentErrors.length + skippedCases.length);
  const segPassed = (passedCount / ringTotal) * circumference;
  const segExploited = (exploitCasesCount / ringTotal) * circumference;
  const segAgentErr = (agentErrors.length / ringTotal) * circumference;
  const segSkipped = Math.max(0, circumference - segPassed - segExploited - segAgentErr);

  const highCritCount = severityCounts.critical + severityCounts.high;

  return (
    <section className="page-section reports-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">SECURITY AUDIT DOSSIER</span>
          <h1>Findings &amp; Reports</h1>
          <p className="muted">
            Verified target vulnerabilities separated cleanly from runner errors, safety skips, and manifest drift.
          </p>
        </div>

        <div className="row wrap gap-xs">
          <select
            className="run-picker"
            aria-label="Select audit run report"
            value={reportRun?.id ?? ''}
            onChange={(e) => onSelectRun(e.target.value)}
            disabled={projectRuns.length === 0}
          >
            {projectRuns.length === 0 && <option value="">No audit runs yet</option>}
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
                className="ghost-btn danger-text"
                onClick={() => onDeleteRun(reportRun.id)}
                disabled={running && reportRun.status === 'running'}
                title="Delete selected run"
              >
                <TrashIcon size={14} />
                <span>Delete</span>
              </button>
              <button
                type="button"
                className="ghost-btn"
                onClick={onClearAllRuns}
                disabled={running || projectRuns.length === 0}
              >
                Clear All
              </button>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => onExportReport(reportRun.id, 'md')}
              >
                <DownloadIcon size={14} />
                <span>.md</span>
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
          <h3>No completed report for this project</h3>
          <p className="muted">
            Configure a run in Audit Runner and click Launch Audit Run to populate target exploits and evidence logs.
          </p>
        </div>
      ) : (
        <>
          {/* Compact 4-cell Hairline KPI Ribbon */}
          <div className="stats-ribbon stats-ribbon-4">
            <div className="stat-cell stat-accent">
              <div className="stat-top">
                <span className="stat-label">App Exploits</span>
                <span className={`pill ${highCritCount > 0 ? 'pill-crit' : 'pill-ok'}`}>
                  {highCritCount > 0 ? `${highCritCount} crit/high` : 'Clean'}
                </span>
              </div>
              <div className={`stat-num ${allAppFindings.length > 0 ? 'stat-danger' : ''}`}>
                <AnimatedNumber value={allAppFindings.length} />
              </div>
            </div>

            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Manifest Drift</span>
                <span className="pill">{domainCounts.manifest > 0 ? 'Contradictions' : 'Aligned'}</span>
              </div>
              <div className="stat-num">
                <AnimatedNumber value={domainCounts.manifest} />
              </div>
            </div>

            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Checks Executed</span>
                <span className="pill">of {totalCases} planned</span>
              </div>
              <div className="stat-num">
                <AnimatedNumber value={executedCases} />
              </div>
            </div>

            <div className="stat-cell">
              <div className="stat-top">
                <span className="stat-label">Runner / Agent Health</span>
                <span className={`pill ${agentErrors.length > 0 ? 'pill-warn' : 'pill-ok'}`}>
                  {skippedCases.length} skipped
                </span>
              </div>
              <div className="stat-num">
                <AnimatedNumber value={agentErrors.length} />
              </div>
            </div>
          </div>

          {/* Executive Summary + Outcome Ring */}
          <div className="reports-bento">
            <div className="panel reports-exec-panel">
              <div className="panel-head">
                <div className="row gap-xs">
                  <ActivityIcon size={15} />
                  <span>Executive Verdict &amp; Coverage</span>
                </div>
                <span className={`pill ${reportRun.status === 'completed' ? 'pill-ok' : 'pill-warn'}`}>
                  {reportRun.status}
                </span>
              </div>
              <p className="exec-prose">
                {report?.executiveSummary ??
                  (reportRun.error
                    ? `Audit ended with error: ${reportRun.error}`
                    : 'Summary pending completion.')}
              </p>
              {report?.chaosRecoverySummary && (
                <div className="chaos-callout">
                  <ZapIcon size={14} />
                  <div>
                    <strong>Chaos Recovery Window: </strong>
                    <span>{report.chaosRecoverySummary}</span>
                  </div>
                </div>
              )}

              {/* Compact Severity Distribution Strip */}
              <div className="severity-strip">
                {(['critical', 'high', 'medium', 'low'] as FindingSeverity[]).map((sev) => (
                  <div key={sev} className="sev-chip-row">
                    <span className={`sev sev-${sev}`}>{sev}</span>
                    <strong>{severityCounts[sev]}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div className="panel reports-ring-panel">
              <div className="panel-head">
                <span>Test Execution Mix</span>
                <span className="mono tiny muted">{totalCases} total</span>
              </div>
              <div className="outcome-ring-wrap">
                <svg width="84" height="84" viewBox="0 0 84 84" className="outcome-ring-svg">
                  <circle cx="42" cy="42" r={radius} className="ring-track" />
                  {passedCount > 0 && (
                    <circle
                      cx="42"
                      cy="42"
                      r={radius}
                      className="ring-seg ring-pass"
                      strokeDasharray={`${segPassed} ${circumference}`}
                      strokeDashoffset={0}
                    />
                  )}
                  {exploitCasesCount > 0 && (
                    <circle
                      cx="42"
                      cy="42"
                      r={radius}
                      className="ring-seg ring-fail"
                      strokeDasharray={`${segExploited} ${circumference}`}
                      strokeDashoffset={-segPassed}
                    />
                  )}
                  {agentErrors.length > 0 && (
                    <circle
                      cx="42"
                      cy="42"
                      r={radius}
                      className="ring-seg ring-err"
                      strokeDasharray={`${segAgentErr} ${circumference}`}
                      strokeDashoffset={-(segPassed + segExploited)}
                    />
                  )}
                  {skippedCases.length > 0 && (
                    <circle
                      cx="42"
                      cy="42"
                      r={radius}
                      className="ring-seg ring-skip"
                      strokeDasharray={`${segSkipped} ${circumference}`}
                      strokeDashoffset={-(segPassed + segExploited + segAgentErr)}
                    />
                  )}
                  <text x="42" y="45" textAnchor="middle" className="ring-center-label">
                    {executedCases}
                  </text>
                </svg>

                <div className="ring-legend">
                  <div className="legend-row">
                    <span className="dot dot-pass" />
                    <span>Passed safe checks</span>
                    <strong>{passedCount}</strong>
                  </div>
                  <div className="legend-row">
                    <span className="dot dot-fail" />
                    <span>Failed / exploited cases</span>
                    <strong>{exploitCasesCount}</strong>
                  </div>
                  <div className="legend-row">
                    <span className="dot dot-err" />
                    <span>Agent or runner error</span>
                    <strong>{agentErrors.length}</strong>
                  </div>
                  <div className="legend-row">
                    <span className="dot dot-skip" />
                    <span>Safety-gate skipped</span>
                    <strong>{skippedCases.length}</strong>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {((report?.endpointMetrics?.length ?? 0) > 0 || Boolean(reportRun.lighthouseReport)) && (
            <div
              className={`telemetry-benchmarks-grid ${
                (report?.endpointMetrics?.length ?? 0) > 0 && reportRun.lighthouseReport
                  ? 'has-both'
                  : ''
              }`}
            >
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
                        <span>Load &amp; Latency Telemetry</span>
                        <span className="pill">{metrics.length} endpoints</span>
                      </div>
                      <div className="segmented-pills" role="tablist" aria-label="Telemetry display mode">
                        {(
                          [
                            { id: 'charts', label: 'Charts' },
                            { id: 'table', label: `Table (${metrics.length})` },
                          ] as const
                        ).map((opt) => {
                          const active = telemetryView === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={`seg-btn ${active ? 'is-selected' : ''}`}
                              onClick={() => setTelemetryView(opt.id)}
                            >
                              {active && (
                                <motion.span
                                  layoutId="telemetryViewPill"
                                  className="seg-indicator seg-dark"
                                  transition={SPRING_SNAPPY}
                                />
                              )}
                              <span className="seg-text">{opt.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="lh-cwv-strip" style={{ marginBottom: 12 }}>
                      <div className="lh-cwv-cell">
                        <small>Total Reqs</small>
                        <strong className="mono">{totalReqs.toLocaleString()}</strong>
                      </div>
                      <div className="lh-cwv-cell">
                        <small>Peak RPS</small>
                        <strong className="mono">{peakRps > 0 ? peakRps : '—'}</strong>
                      </div>
                      <div className="lh-cwv-cell">
                        <small>HTTP 429s</small>
                        <strong className="mono">{total429}</strong>
                      </div>
                      <div className="lh-cwv-cell">
                        <small>Failed Probes</small>
                        <strong className="mono">{totalErr}</strong>
                      </div>
                    </div>

                    {telemetryView === 'charts' ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {loadBenchmarks.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div className="tiny muted" style={{ fontWeight: 600 }}>
                              AUTOCANNON &amp; RATE-LIMIT BURSTS
                            </div>
                            {loadBenchmarks.slice(0, 4).map((m) => {
                              const pMax = Math.max(1, m.p99Ms ?? m.p95Ms ?? m.avgLatencyMs);
                              const avgW = Math.min(100, (m.avgLatencyMs / pMax) * 100);
                              const p95W = m.p95Ms ? Math.min(100, (m.p95Ms / pMax) * 100) : avgW;
                              return (
                                <div key={m.target} className="agent-editor-panel" style={{ padding: '10px 12px' }}>
                                  <div className="row between wrap gap-xs" style={{ marginBottom: 6 }}>
                                    <span className="mono tiny" style={{ fontWeight: 600 }}>{m.target}</span>
                                    <div className="row wrap gap-xs">
                                      <span className="pill mono">{m.requests} reqs</span>
                                      {m.rps !== undefined && <span className="pill pill-ok mono">{m.rps} RPS</span>}
                                      {m.throughputKBps !== undefined && (
                                        <span className="pill mono">{m.throughputKBps} KB/s</span>
                                      )}
                                      <span className={`pill ${(m.statusCounts?.s429 ?? 0) > 0 ? 'pill-ok' : ''}`}>
                                        429: {m.statusCounts?.s429 ?? 0}
                                      </span>
                                    </div>
                                  </div>
                                  <div className="row between tiny muted mono" style={{ marginBottom: 4 }}>
                                    <span>Avg {m.avgLatencyMs}ms</span>
                                    {m.p95Ms !== undefined && <span>p95 {m.p95Ms}ms</span>}
                                    {m.p99Ms !== undefined && <span>p99 {m.p99Ms}ms</span>}
                                  </div>
                                  <div
                                    style={{
                                      position: 'relative',
                                      height: 7,
                                      background: 'var(--border)',
                                      borderRadius: 4,
                                      overflow: 'hidden',
                                    }}
                                  >
                                    {m.p99Ms !== undefined && (
                                      <div style={{ position: 'absolute', inset: 0, width: '100%', background: 'var(--sun)', opacity: 0.55 }} />
                                    )}
                                    <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: `${p95W}%`, background: 'var(--warn)', opacity: 0.7 }} />
                                    <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: `${avgW}%`, background: 'var(--shadow-grey)' }} />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {slowestBars.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                            <div className="row between tiny muted">
                              <span style={{ fontWeight: 600 }}>TOP {slowestBars.length} SLOWEST CHECKS (MS)</span>
                              <span>Peak: {maxBarLatency} ms</span>
                            </div>
                            {slowestBars.map((m) => {
                              const pct = Math.max(2, (m.avgLatencyMs / maxBarLatency) * 100);
                              const color =
                                m.failures > 0
                                  ? 'var(--danger)'
                                  : m.avgLatencyMs >= 500
                                    ? 'var(--sun)'
                                    : 'var(--shadow-grey)';
                              return (
                                <div key={m.target}>
                                  <div className="row between tiny" style={{ marginBottom: 2, gap: 8 }}>
                                    <span
                                      className="mono"
                                      title={m.target}
                                      style={{
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        minWidth: 0,
                                      }}
                                    >
                                      {m.target}
                                    </span>
                                    <span className="mono muted" style={{ flexShrink: 0 }}>
                                      {m.avgLatencyMs} ms · {m.requests}r
                                    </span>
                                  </div>
                                  <div
                                    style={{
                                      height: 6,
                                      background: 'var(--paper-soft)',
                                      border: '1px solid var(--border)',
                                      borderRadius: 4,
                                      overflow: 'hidden',
                                    }}
                                  >
                                    <div style={{ width: `${pct}%`, height: '100%', background: color }} />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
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
                  </div>
                );
              })()}

              {reportRun.lighthouseReport && (
                <div className="panel">
                  <div className="panel-head">
                    <div className="row gap-xs">
                      <ActivityIcon size={15} />
                      <span>Lighthouse Web &amp; Security Scorecard</span>
                    </div>
                    <div className="row gap-xs">
                      <span className="pill">{reportRun.lighthouseReport.preset}</span>
                      {reportRun.lighthouseReport.htmlArtifactKey && (
                        <button
                          type="button"
                          className="ghost-btn small"
                          onClick={() =>
                            onInspectArtifact(reportRun.lighthouseReport!.htmlArtifactKey!)
                          }
                        >
                          Open HTML Report
                        </button>
                      )}
                    </div>
                  </div>
                  {reportRun.lighthouseReport.error ? (
                    <div className="alert-warn">
                      <span>{reportRun.lighthouseReport.error}</span>
                    </div>
                  ) : (
                    <>
                      <div className="lh-score-grid lh-score-grid-compact">
                        {[
                          { label: 'Perf', val: reportRun.lighthouseReport.scores.performance },
                          { label: 'A11y', val: reportRun.lighthouseReport.scores.accessibility },
                          { label: 'Best Prac', val: reportRun.lighthouseReport.scores.bestPractices },
                          { label: 'SEO', val: reportRun.lighthouseReport.scores.seo },
                        ].map((s) => {
                          const tone = s.val >= 90 ? 'safe' : s.val >= 50 ? 'warn' : 'danger';
                          return (
                            <div key={s.label} className={`lh-score-card lh-tone-${tone}`}>
                              <span className="lh-score-label">{s.label}</span>
                              <div className="lh-score-value mono">
                                {s.val}
                                <small>/100</small>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      <div className="lh-cwv-strip" style={{ marginTop: 10 }}>
                        <div className="lh-cwv-cell">
                          <small>LCP</small>
                          <strong className="mono">
                            {reportRun.lighthouseReport.metrics.lcpDisplay ?? 'n/a'}
                          </strong>
                        </div>
                        <div className="lh-cwv-cell">
                          <small>CLS</small>
                          <strong className="mono">
                            {reportRun.lighthouseReport.metrics.clsDisplay ?? 'n/a'}
                          </strong>
                        </div>
                        <div className="lh-cwv-cell">
                          <small>FCP</small>
                          <strong className="mono">
                            {reportRun.lighthouseReport.metrics.fcpDisplay ?? 'n/a'}
                          </strong>
                        </div>
                        <div className="lh-cwv-cell">
                          <small>TBT</small>
                          <strong className="mono">
                            {reportRun.lighthouseReport.metrics.tbtDisplay ?? 'n/a'}
                          </strong>
                        </div>
                        <div className="lh-cwv-cell">
                          <small>TTFB</small>
                          <strong className="mono">
                            {reportRun.lighthouseReport.metrics.ttfbDisplay ?? 'n/a'}
                          </strong>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {reportRun.simulationReport && (
            <div style={{ marginBottom: 14 }}>
              <SimulationReportPanel
                report={reportRun.simulationReport}
                onInspectArtifact={onInspectArtifact}
              />
            </div>
          )}

          {/* Layer & Sub-View Switcher Toolbar (Zero bloated boxes) */}
          <div className="panel toolbar-bar">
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
                    className={`seg-btn ${selected ? 'is-selected' : ''}`}
                    onClick={() => setSelectedLayer(layer)}
                  >
                    {selected && (
                      <motion.span
                        layoutId="reportLayerIndicator"
                        className="seg-indicator seg-dark"
                        transition={SPRING_SNAPPY}
                      />
                    )}
                    <span className="seg-text">
                      {layer !== 'all' && LAYER_META[layer].icon}
                      <span>{layer === 'all' ? 'All Layers' : LAYER_META[layer].shortLabel}</span>
                      <span className="seg-count">{count}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="segmented-pills" role="tablist" aria-label="Select report view">
              {[
                { id: 'inspector' as const, label: 'Inspector', count: filteredFindings.length },
                { id: 'exploits' as const, label: 'All Exploits', count: allAppFindings.length },
                {
                  id: 'agent_health' as const,
                  label: 'Runner Health',
                  count: agentErrors.length + skippedCases.length,
                },
              ].map((tab) => {
                const selected = subView === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`seg-btn ${selected ? 'is-selected' : ''}`}
                    onClick={() => setSubView(tab.id)}
                  >
                    {selected && (
                      <motion.span
                        layoutId="reportViewIndicator"
                        className="seg-indicator seg-dark"
                        transition={SPRING_SNAPPY}
                      />
                    )}
                    <span className="seg-text">
                      <span>{tab.label}</span>
                      <span className="seg-count">{tab.count}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Animated Sub-View Content */}
          <AnimatePresence mode="wait" initial={false}>
            {subView === 'inspector' && (
              <motion.div
                key="view-inspector"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={SPRING_GENTLE}
              >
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
                          className={`ghost-btn small ${severityFilter === 'high_crit' ? 'is-toggled' : ''}`}
                          onClick={() =>
                            setSeverityFilter((prev) => (prev === 'all' ? 'high_crit' : 'all'))
                          }
                        >
                          {severityFilter === 'high_crit' ? 'High/Crit only' : 'All severities'}
                        </button>
                      </div>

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
                      <AnimatePresence mode="wait" initial={false}>
                        {activeEntry && (
                          <motion.div
                            key={activeEntry.finding.id}
                            initial={{ opacity: 0, x: 8 }}
                            animate={{ opacity: 1, x: 0 }}
                            exit={{ opacity: 0, x: -6 }}
                            transition={SPRING_SNAPPY}
                            className="detail-body"
                          >
                            {(() => {
                              const { finding, domain } = activeEntry;
                              const execResult = resultByTcId.get(finding.testCaseId);
                              return (
                                <>
                                  <div className="detail-header">
                                    <div className="row gap-xs wrap">
                                      <span className={`sev sev-${finding.severity}`}>{finding.severity}</span>
                                      <span className="pill">{LAYER_META[domain].label}</span>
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
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>
                )}
              </motion.div>
            )}

            {subView === 'exploits' && (
              <motion.div
                key="view-exploits"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={SPRING_GENTLE}
                className="exploits-stack"
              >
                {LAYER_ORDER.filter((d) => selectedLayer === 'all' || selectedLayer === d).map((domain) => {
                  const group = allAppFindings.filter((item) => item.domain === domain);
                  if (group.length === 0) return null;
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
                })}
              </motion.div>
            )}

            {subView === 'agent_health' && (
              <motion.div
                key="view-health"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={SPRING_GENTLE}
                className="health-grid"
              >
                <div className="panel">
                  <div className="panel-head">
                    <div className="row gap-xs">
                      <CpuIcon size={15} />
                      <span>Runner &amp; Browser Executor Errors</span>
                    </div>
                    <span className={`pill ${agentErrors.length > 0 ? 'pill-warn' : 'pill-ok'}`}>
                      {agentErrors.length} errors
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
                      <span>Safety-Gate Skipped Cases</span>
                    </div>
                    <span className="pill">{skippedCases.length} skipped</span>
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
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}
    </section>
  );
}
