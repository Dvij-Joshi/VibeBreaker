import type { SimulationReport, SimulationSample } from '../shared/types';
import { ActivityIcon, ZapIcon } from './Icons';
import { InteractiveTimeSeriesChart, type TimeSeriesSpec } from './VisxCharts';

interface SimulationReportPanelProps {
  report: SimulationReport;
  onInspectArtifact?: (key: string) => void;
}

export function SimulationReportPanel({
  report,
  onInspectArtifact,
}: SimulationReportPanelProps) {
  if (report.error) {
    return (
      <div className="panel sim-panel">
        <div className="panel-head">
          <div className="row gap-xs">
            <ZapIcon size={15} />
            <span>Traffic and network simulation</span>
          </div>
          <span className="pill">{report.preset}</span>
        </div>
        <div className="alert-warn">
          <span>{report.error}</span>
        </div>
      </div>
    );
  }

  const timeline = report.timeline ?? [];
  const hasCpu = timeline.some((t) => t.cpuPct !== undefined);
  const simSeries: TimeSeriesSpec<SimulationSample>[] = [
    {
      id: 'rps',
      label: 'RPS',
      color: 'var(--ink)',
      area: true,
      getValue: (s) => s.rps,
      formatValue: (v) => `${v} req/s`,
    },
    {
      id: 'fail',
      label: 'Fail %',
      color: 'var(--danger)',
      percentAxis: true,
      getValue: (s) => s.failRatioPct,
      formatValue: (v) => `${v}%`,
    },
    ...(hasCpu
      ? [
          {
            id: 'cpu',
            label: 'CPU %',
            color: 'var(--warn)',
            dashed: true,
            percentAxis: true,
            getValue: (s: SimulationSample) => s.cpuPct,
            formatValue: (v: number) => `${v}%`,
          },
        ]
      : []),
  ];

  return (
    <div className="panel sim-panel">
      <div className="panel-head">
        <div className="row gap-xs wrap">
          <ActivityIcon size={15} />
          <span>Traffic and network simulation</span>
          <span className="pill">{report.preset}</span>
          <span className={`pill ${report.toxiproxyUsed ? 'pill-ok' : ''}`}>
            {report.toxiproxyUsed ? 'Toxiproxy 4-Tier Active' : 'Direct HTTP/TLS'}
          </span>
        </div>
        <div className="row gap-xs wrap">
          {report.locustScriptArtifactKey && onInspectArtifact && (
            <button
              type="button"
              className="ghost-btn small"
              onClick={() => onInspectArtifact(report.locustScriptArtifactKey!)}
            >
              View locustfile.py
            </button>
          )}
          {report.rawStatsArtifactKey && onInspectArtifact && (
            <button
              type="button"
              className="ghost-btn small"
              onClick={() => onInspectArtifact(report.rawStatsArtifactKey!)}
            >
              CSV Stats
            </button>
          )}
        </div>
      </div>

      <p className="muted tiny" style={{ margin: '0 0 10px' }}>
        {report.verdict}
      </p>

      <div className="lh-cwv-strip">
        <div className="lh-cwv-cell">
          <small>Total Requests</small>
          <strong className="mono">{report.totalRequests}</strong>
        </div>
        <div className="lh-cwv-cell">
          <small>Avg / Peak RPS</small>
          <strong className="mono">
            {report.avgRps} / {report.peakRps}
          </strong>
        </div>
        <div className="lh-cwv-cell">
          <small>Failure Rate</small>
          <strong className={`mono ${report.failRatePct >= 5 ? 'stat-danger' : ''}`}>
            {report.failRatePct}% ({report.totalFailures})
          </strong>
        </div>
        <div className="lh-cwv-cell">
          <small>p95 / p99 Latency</small>
          <strong className="mono">
            {report.p95Ms} / {report.p99Ms} ms
          </strong>
        </div>
        <div className="lh-cwv-cell">
          <small>Breakpoint</small>
          <strong className="mono">
            {report.breakpointUsers
              ? `~${report.breakpointUsers} VUs`
              : `Clean <= ${report.targetUsers} VUs`}
          </strong>
        </div>
      </div>

      {timeline.length >= 2 && (
        <div className="sim-chart-card">
          <InteractiveTimeSeriesChart
            data={timeline}
            series={simSeries}
            getXLabel={(s) => `${s.elapsedSec}s`}
            getTooltipTitle={(s) => `t = ${s.elapsedSec}s · ${s.users} VUs · p95 ${s.p95Ms}ms`}
            getTooltipDetail={(s) =>
              s.memMb !== undefined ? `Memory: ${s.memMb} MB · p50: ${s.p50Ms}ms` : `p50 latency: ${s.p50Ms}ms`
            }
            height={178}
            ariaLabel="Simulation throughput, failure rate, and CPU timeline"
          />
        </div>
      )}

      {(report.resources || report.slowUxProbe) && (
        <div className="sim-meta-row">
          {report.resources && (
            <div className="sim-meta-box">
              <span className="lh-score-label">
                Resource Telemetry ({report.resources.containerName ?? 'Target Process'})
              </span>
              <div className="mono tiny" style={{ marginTop: 4 }}>
                {report.resources.peakCpuPct !== undefined
                  ? `Peak CPU ${report.resources.peakCpuPct}% · `
                  : ''}
                Peak Mem {report.resources.peakMemMb ?? report.resources.processRssMb ?? 'n/a'} MB
                {report.resources.prometheusScraped ? ' · /metrics scraped' : ''}
              </div>
            </div>
          )}
          {report.slowUxProbe && (
            <div className={`sim-meta-box ${report.slowUxProbe.ok ? '' : 'sim-meta-warn'}`}>
              <span className="lh-score-label">Playwright Slow-3G + Disconnect UX Probe</span>
              <div className="tiny" style={{ marginTop: 4 }}>
                {report.slowUxProbe.summary}
              </div>
            </div>
          )}
        </div>
      )}

      {report.personas.length > 0 && (
        <div className="bench-table-wrap" style={{ marginTop: 10 }}>
          <table className="bench-table">
            <thead>
              <tr>
                <th>Persona Segment</th>
                <th>Network Tier</th>
                <th>Requests</th>
                <th>Failures</th>
                <th>Fail %</th>
                <th>p50 / p95</th>
              </tr>
            </thead>
            <tbody>
              {report.personas.map((p) => (
                <tr key={p.personaId}>
                  <td>{p.personaName}</td>
                  <td className="mono tiny">{p.networkProfile}</td>
                  <td className="mono">{p.requests}</td>
                  <td className="mono">{p.failures}</td>
                  <td>
                    <span className={`pill ${p.failRatePct >= 5 ? 'pill-crit' : 'pill-ok'}`}>
                      {p.failRatePct}%
                    </span>
                  </td>
                  <td className="mono">
                    {p.p50Ms} / {p.p95Ms} ms
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

