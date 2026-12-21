import type { SimulationReport } from '../shared/types';
import { ActivityIcon, ZapIcon } from './Icons';

interface SimulationReportPanelProps {
  report: SimulationReport;
  onInspectArtifact?: (key: string) => void;
}

function buildPolylinePoints(
  values: number[],
  maxVal: number,
  width: number,
  height: number,
  padX: number,
  padY: number
): string {
  if (values.length === 0) return '';
  const spanW = width - padX * 2;
  const spanH = height - padY * 2;
  const safeMax = Math.max(1, maxVal);
  return values
    .map((val, idx) => {
      const x =
        values.length === 1
          ? padX + spanW / 2
          : padX + (idx / (values.length - 1)) * spanW;
      const y = padY + spanH - Math.min(1, Math.max(0, val / safeMax)) * spanH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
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
  const maxRps = Math.max(1, ...timeline.map((t) => t.rps));
  const chartW = 560;
  const chartH = 148;
  const padX = 14;
  const padY = 14;
  const rpsPoints = buildPolylinePoints(
    timeline.map((t) => t.rps),
    maxRps,
    chartW,
    chartH,
    padX,
    padY
  );
  const failPoints = buildPolylinePoints(
    timeline.map((t) => t.failRatioPct),
    100,
    chartW,
    chartH,
    padX,
    padY
  );
  const hasCpu = timeline.some((t) => t.cpuPct !== undefined);
  const cpuPoints = hasCpu
    ? buildPolylinePoints(
        timeline.map((t) => t.cpuPct ?? 0),
        100,
        chartW,
        chartH,
        padX,
        padY
      )
    : '';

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
          <div className="row between gap-sm wrap" style={{ marginBottom: 6 }}>
            <span className="tiny muted">Traffic over time (0–{report.durationSec} s)</span>
            <div className="row gap-md tiny mono">
              <span className="sim-legend-item">
                <i className="sim-swatch sim-swatch-rps" /> RPS (max {maxRps})
              </span>
              <span className="sim-legend-item">
                <i className="sim-swatch sim-swatch-fail" /> Fail %
              </span>
              {hasCpu && (
                <span className="sim-legend-item">
                  <i className="sim-swatch sim-swatch-cpu" /> CPU %
                </span>
              )}
            </div>
          </div>
          <svg
            preserveAspectRatio="none"
            viewBox={`0 0 ${chartW} ${chartH}`}
            className="sim-chart-svg"
            role="img"
            aria-label="Simulation RPS and error progression"
          >
            <line x1={padX} y1={chartH - padY} x2={chartW - padX} y2={chartH - padY} className="sim-axis" />
            <line x1={padX} y1={padY} x2={padX} y2={chartH - padY} className="sim-axis" />
            <line
              x1={padX}
              y1={chartH / 2}
              x2={chartW - padX}
              y2={chartH / 2}
              className="sim-grid"
            />
            {rpsPoints && <polyline points={rpsPoints} className="sim-line-rps" />}
            {failPoints && <polyline points={failPoints} className="sim-line-fail" />}
            {cpuPoints && <polyline points={cpuPoints} className="sim-line-cpu" />}
          </svg>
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

