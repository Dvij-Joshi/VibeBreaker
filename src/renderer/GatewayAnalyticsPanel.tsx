import { motion } from 'motion/react';
import { useMemo, useState } from 'react';
import {
  aggregateGatewayAnalytics,
  formatGatewayUsageCsv,
} from '../shared/gateway';
import {
  AgentRole,
  GatewayEntryHealth,
  GatewayPoolEntry,
  GatewayUsageEvent,
} from '../shared/types';
import {
  ActivityIcon,
  DownloadIcon,
  RefreshIcon,
  TrashIcon,
  ZapIcon,
} from './Icons';
import { HoldConfirmButton, SPRING_SNAPPY, Tooltip } from './MotionPrimitives';

type TimeWindow = '1h' | '24h' | 'all';

interface Props {
  usage: GatewayUsageEvent[];
  pool: GatewayPoolEntry[];
  healthMap: Record<string, GatewayEntryHealth>;
  onRefresh: () => void;
  onClearUsage: () => Promise<void>;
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

function triggerDownload(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function outcomeBadge(ev: GatewayUsageEvent) {
  if (ev.status === 'ok') {
    return { cls: 'pill pill-ok', label: ev.failoverAttempt > 0 ? 'Rescued' : 'OK' };
  }
  if (ev.status === 'rate_limited') return { cls: 'pill pill-warn', label: '429 Limit' };
  if (ev.status === 'length_cutoff') return { cls: 'pill pill-warn', label: 'Length Cut' };
  if (ev.status === 'auth_failed') return { cls: 'pill pill-crit', label: 'Auth Fail' };
  return { cls: 'pill pill-crit', label: 'Error' };
}

export function GatewayAnalyticsPanel({
  usage,
  pool,
  healthMap,
  onRefresh,
  onClearUsage,
}: Props) {
  const [windowFilter, setWindowFilter] = useState<TimeWindow>('all');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [endpointFilter, setEndpointFilter] = useState<string>('all');
  const [clearing, setClearing] = useState(false);

  const uniqueEndpoints = useMemo(() => {
    const map = new Map<string, string>();
    for (const ev of usage) {
      const k = ev.entryId || `${ev.provider}:${ev.model}:${ev.entryLabel}`;
      if (!map.has(k)) map.set(k, `${ev.entryLabel} (${ev.model})`);
    }
    return [...map.entries()];
  }, [usage]);

  const filtered = useMemo(() => {
    const now = Date.now();
    const cutoff =
      windowFilter === '1h'
        ? now - 3_600_000
        : windowFilter === '24h'
          ? now - 86_400_000
          : 0;
    return usage.filter((ev) => {
      if (cutoff && Date.parse(ev.timestamp) < cutoff) return false;
      if (roleFilter !== 'all' && ev.role !== (roleFilter as AgentRole)) return false;
      if (endpointFilter !== 'all') {
        const k = ev.entryId || `${ev.provider}:${ev.model}:${ev.entryLabel}`;
        if (k !== endpointFilter) return false;
      }
      return true;
    });
  }, [usage, windowFilter, roleFilter, endpointFilter]);

  const summary = useMemo(() => aggregateGatewayAnalytics(filtered), [filtered]);
  const recentChrono = useMemo(() => filtered.slice(-40), [filtered]);
  const latestNewestFirst = useMemo(() => filtered.slice(-60).reverse(), [filtered]);

  const chartW = 560;
  const chartH = 148;
  const padX = 14;
  const padY = 14;
  const maxChartTok = Math.max(
    100,
    ...recentChrono.map((ev) => Math.max(ev.promptTokens, ev.completionTokens))
  );
  const promptPoints = buildPolylinePoints(
    recentChrono.map((ev) => ev.promptTokens),
    maxChartTok,
    chartW,
    chartH,
    padX,
    padY
  );
  const outputPoints = buildPolylinePoints(
    recentChrono.map((ev) => ev.completionTokens),
    maxChartTok,
    chartW,
    chartH,
    padX,
    padY
  );

  const headroomRows = useMemo(
    () =>
      pool
        .filter((e) => e.enabled !== false)
        .map((e) => {
          const h = healthMap[e.id];
          const tpmCap = h?.windowTpmCap ?? e.tpmLimit;
          const rpmCap = h?.windowRpmCap ?? e.rpmLimit;
          const tokUsed = h?.windowTokensUsed ?? 0;
          const reqUsed = h?.windowRequestsUsed ?? 0;
          return { entry: e, health: h, tpmCap, rpmCap, tokUsed, reqUsed };
        })
        .filter((r) => Boolean(r.tpmCap || r.rpmCap || (r.health && r.health.requestsServed > 0))),
    [pool, healthMap]
  );

  const handleClear = async () => {
    setClearing(true);
    try {
      await onClearUsage();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Filters & Export Bar */}
      <div className="panel toolbar-bar">
        <div className="row wrap gap-xs">
          <div className="segmented-pills" role="group" aria-label="Time window filter">
            {(
              [
                { id: '1h', label: 'Last 1h' },
                { id: '24h', label: 'Last 24h' },
                { id: 'all', label: `All (${usage.length.toLocaleString()})` },
              ] as const
            ).map((opt) => {
              const active = windowFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`seg-btn has-indicator ${active ? 'is-selected' : ''}`}
                  onClick={() => setWindowFilter(opt.id)}
                >
                  {active && (
                    <motion.span layoutId="gatewayRangePill" className="seg-indicator" transition={SPRING_SNAPPY} />
                  )}
                  <span className="seg-text">{opt.label}</span>
                </button>
              );
            })}
          </div>

          <select
            aria-label="Filter by agent virtual key"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
            style={{ width: 175 }}
          >
            <option value="all">All Agents (vb-*)</option>
            <option value="recon">vb-recon (Recon)</option>
            <option value="designer">vb-designer (Designer)</option>
            <option value="analyst">vb-analyst (Analyst)</option>
            <option value="reporter">vb-reporter (Reporter)</option>
            <option value="chaos">vb-chaos (Chaos)</option>
            <option value="browser_decision">vb-browser (DevTools)</option>
          </select>

          <select
            aria-label="Filter by endpoint"
            value={endpointFilter}
            onChange={(e) => setEndpointFilter(e.target.value)}
            style={{ width: 210 }}
          >
            <option value="all">All Pool Endpoints</option>
            {uniqueEndpoints.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div className="row wrap gap-xs">
          <button type="button" className="ghost-btn small" onClick={onRefresh}>
            <RefreshIcon size={13} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="ghost-btn small"
            disabled={filtered.length === 0}
            onClick={() =>
              triggerDownload(
                `vibebreaker-gateway-usage-${Date.now()}.csv`,
                formatGatewayUsageCsv(filtered),
                'text/csv'
              )
            }
          >
            <DownloadIcon size={13} />
            <span>CSV</span>
          </button>
          <button
            type="button"
            className="ghost-btn small"
            disabled={filtered.length === 0}
            onClick={() =>
              triggerDownload(
                `vibebreaker-gateway-usage-${Date.now()}.json`,
                JSON.stringify({ summary, events: filtered }, null, 2),
                'application/json'
              )
            }
          >
            <DownloadIcon size={13} />
            <span>JSON</span>
          </button>
          <Tooltip label="Hold to clear usage log">
            <HoldConfirmButton
              className="ghost-btn small danger-text"
              disabled={usage.length === 0 || clearing}
              onConfirm={() => void handleClear()}
              label={clearing ? 'Clearing...' : 'Clear Log'}
              holdingLabel="Hold…"
              icon={<TrashIcon size={13} />}
            />
          </Tooltip>
        </div>
      </div>

      {/* KPI Ribbon */}
      <div className="stats-ribbon stats-ribbon-4">
        <div className="stat-cell stat-accent">
          <div className="stat-top">
            <span className="stat-label">Total Tokens</span>
          </div>
          <div className="stat-num">{summary.totalTokens.toLocaleString()}</div>
          <div className="muted tiny">
            {summary.promptTokens.toLocaleString()} in · {summary.completionTokens.toLocaleString()} out
            {summary.reasoningTokens > 0 ? ` (${summary.reasoningTokens.toLocaleString()} reasoning)` : ''}
          </div>
        </div>

        <div className="stat-cell">
          <div className="stat-top">
            <span className="stat-label">Requests &amp; Failovers</span>
          </div>
          <div className="stat-num">
            {summary.okCalls.toLocaleString()}/{summary.totalCalls.toLocaleString()}
          </div>
          <div className="muted tiny">{summary.failoverRescues.toLocaleString()} rescued by backup keys</div>
        </div>

        <div className="stat-cell">
          <div className="stat-top">
            <span className="stat-label">429s &amp; Token Cutoffs</span>
          </div>
          <div className={`stat-num ${summary.rateLimitHits + summary.lengthCutoffs > 0 ? 'stat-danger' : ''}`}>
            {(summary.rateLimitHits + summary.lengthCutoffs).toLocaleString()}
          </div>
          <div className="muted tiny">
            {summary.rateLimitHits.toLocaleString()} rate limits · {summary.lengthCutoffs.toLocaleString()} length cutoffs
          </div>
        </div>

        <div className="stat-cell">
          <div className="stat-top">
            <span className="stat-label">Avg / p95 Latency</span>
          </div>
          <div className="stat-num">{summary.avgLatencyMs.toLocaleString()}ms</div>
          <div className="muted tiny">p95: {summary.p95LatencyMs.toLocaleString()}ms</div>
        </div>
      </div>

      {/* Actionable Insights */}
      <div className="panel">
        <div className="panel-head">
          <span className="row gap-xs">
            <ZapIcon size={15} />
            <span>Token Waste &amp; Routing Diagnostics</span>
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {summary.insights.map((line, i) => (
            <div key={i} className="alert-ok" style={{ margin: 0, padding: '8px 12px' }}>
              {line}
            </div>
          ))}
        </div>
      </div>

      {/* Live 60s Rate-Limit Headroom */}
      {headroomRows.length > 0 && (
        <div className="panel">
          <div className="panel-head wrap">
            <span>Live 60-Second Rate-Limit Headroom</span>
            <span className="muted tiny">Rolling minute budget per active API bucket</span>
          </div>
          <div className="grid-2">
            {headroomRows.map(({ entry, health, tpmCap, rpmCap, tokUsed, reqUsed }) => {
              const tpmPct = tpmCap ? Math.min(100, Math.round((tokUsed / tpmCap) * 100)) : 0;
              const rpmPct = rpmCap ? Math.min(100, Math.round((reqUsed / rpmCap) * 100)) : 0;
              const coolingSecs =
                health?.status === 'cooldown' && health.cooldownUntil && health.cooldownUntil > Date.now()
                  ? Math.ceil((health.cooldownUntil - Date.now()) / 1000)
                  : 0;
              const barColor =
                tpmPct >= 90 ? 'var(--danger)' : tpmPct >= 70 ? 'var(--warn)' : 'var(--ok)';
              return (
                <div key={entry.id} className="agent-editor-panel" style={{ padding: '10px 12px' }}>
                  <div className="row between gap-xs" style={{ marginBottom: 6 }}>
                    <strong>{entry.label}</strong>
                    <span className={`pill ${coolingSecs > 0 ? 'pill-warn' : 'pill-ok'}`}>
                      {coolingSecs > 0 ? `Cooldown ${coolingSecs}s` : 'Active Window'}
                    </span>
                  </div>
                  {tpmCap && (
                    <div style={{ marginBottom: 6 }}>
                      <div className="row between tiny muted" style={{ marginBottom: 3 }}>
                        <span>TPM Window</span>
                        <span className="mono">
                          {tokUsed.toLocaleString()} / {tpmCap.toLocaleString()} ({tpmPct}%)
                        </span>
                      </div>
                      <div style={{ height: 6, background: 'var(--border)', borderRadius: 4, overflow: 'hidden' }}>
                        <div style={{ width: `${tpmPct}%`, height: '100%', background: barColor }} />
                      </div>
                    </div>
                  )}
                  {rpmCap && (
                    <div>
                      <div className="row between tiny muted" style={{ marginBottom: 3 }}>
                        <span>RPM Window</span>
                        <span className="mono">
                          {reqUsed} / {rpmCap} ({rpmPct}%)
                        </span>
                      </div>
                      <div style={{ height: 6, background: 'var(--border)', borderRadius: 4, overflow: 'hidden' }}>
                        <div
                          style={{
                            width: `${rpmPct}%`,
                            height: '100%',
                            background: rpmPct >= 90 ? 'var(--danger)' : 'var(--shadow-grey)',
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Where Tokens Go: Agent Breakdown + Stacked Distribution */}
      <div className="panel">
        <div className="panel-head wrap">
          <span>Where Tokens Are Used — By Virtual Agent Key</span>
          <div className="row gap-xs tiny muted">
            <span className="row gap-xs">
              <span style={{ width: 9, height: 9, background: 'var(--shadow-grey)', borderRadius: 2, display: 'inline-block' }} />
              Prompt
            </span>
            <span className="row gap-xs">
              <span style={{ width: 9, height: 9, background: 'var(--ok)', borderRadius: 2, display: 'inline-block' }} />
              Visible Output
            </span>
            <span className="row gap-xs">
              <span style={{ width: 9, height: 9, background: 'var(--sun)', borderRadius: 2, display: 'inline-block' }} />
              Reasoning
            </span>
          </div>
        </div>

        {summary.byRole.length === 0 ? (
          <div className="muted">No matching usage events in this filter window.</div>
        ) : (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
              {summary.byRole.map((row) => {
                const maxTok = Math.max(1, summary.byRole[0]?.totalTokens ?? 1);
                const visibleOut = Math.max(0, row.completionTokens - row.reasoningTokens);
                const promptW = (row.promptTokens / maxTok) * 100;
                const visibleW = (visibleOut / maxTok) * 100;
                const reasonW = (row.reasoningTokens / maxTok) * 100;
                return (
                  <div key={row.role}>
                    <div className="row between tiny" style={{ marginBottom: 3 }}>
                      <span>
                        <strong className="mono">{row.virtualKey}</strong>{' '}
                        <span className="muted">
                          ({row.calls.toLocaleString()} {row.calls === 1 ? 'call' : 'calls'})
                        </span>
                      </span>
                      <span className="mono">
                        {row.totalTokens.toLocaleString()} tok ({row.tokenSharePct}%)
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        height: 9,
                        background: 'var(--paper-soft)',
                        border: '1px solid var(--border)',
                        borderRadius: 4,
                        overflow: 'hidden',
                      }}
                    >
                      <div style={{ width: `${promptW}%`, background: 'var(--shadow-grey)' }} />
                      <div style={{ width: `${visibleW}%`, background: 'var(--ok)' }} />
                      <div style={{ width: `${reasonW}%`, background: 'var(--sun)' }} />
                    </div>
                  </div>
                );
              })}
            </div>

            <table>
              <thead>
                <tr>
                  <th>Virtual Key</th>
                  <th>Calls</th>
                  <th>Failovers</th>
                  <th>Prompt</th>
                  <th>Output</th>
                  <th>Reasoning</th>
                  <th>Total</th>
                  <th>Share</th>
                  <th>Avg ms</th>
                </tr>
              </thead>
              <tbody>
                {summary.byRole.map((row) => (
                  <tr key={row.role}>
                    <td className="mono">{row.virtualKey}</td>
                    <td>{row.calls.toLocaleString()}</td>
                    <td>{row.failoverCalls.toLocaleString()}</td>
                    <td className="mono">{row.promptTokens.toLocaleString()}</td>
                    <td className="mono">{row.completionTokens.toLocaleString()}</td>
                    <td className="mono">{row.reasoningTokens.toLocaleString()}</td>
                    <td className="mono">
                      <strong>{row.totalTokens.toLocaleString()}</strong>
                    </td>
                    <td>{row.tokenSharePct}%</td>
                    <td className="mono">{row.avgLatencyMs.toLocaleString()}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      {/* Token Burn Timeline Chart */}
      {recentChrono.length >= 2 && (
        <div className="panel">
          <div className="panel-head wrap">
            <span className="row gap-xs">
              <ActivityIcon size={15} />
              <span>Token Burn Per Call (Last {recentChrono.length} Calls)</span>
            </span>
            <div className="row gap-xs tiny muted">
              <span>Solid: Prompt</span>
              <span>Dashed: Completion/Reasoning</span>
              <span>Peak: {maxChartTok.toLocaleString()} tok</span>
            </div>
          </div>
          <div className="sim-chart-card" style={{ marginTop: 0 }}>
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="sim-chart-svg" role="img" aria-label="Token burn timeline chart">
              <line x1={padX} y1={padY} x2={padX} y2={chartH - padY} className="sim-axis" />
              <line x1={padX} y1={chartH - padY} x2={chartW - padX} y2={chartH - padY} className="sim-axis" />
              <line x1={padX} y1={chartH / 2} x2={chartW - padX} y2={chartH / 2} className="sim-grid" />
              {promptPoints && <polyline points={promptPoints} className="sim-line-rps" />}
              {outputPoints && (
                <polyline
                  points={outputPoints}
                  fill="none"
                  stroke="var(--warn)"
                  strokeWidth={2}
                  strokeDasharray="5 3"
                />
              )}
              {recentChrono.map((ev, idx) => {
                if (ev.status === 'ok' && ev.failoverAttempt === 0) return null;
                const spanW = chartW - padX * 2;
                const x =
                  recentChrono.length === 1
                    ? padX + spanW / 2
                    : padX + (idx / (recentChrono.length - 1)) * spanW;
                const spanH = chartH - padY * 2;
                const y =
                  padY + spanH - Math.min(1, Math.max(0, ev.promptTokens / maxChartTok)) * spanH;
                return (
                  <circle
                    key={ev.id}
                    cx={x}
                    cy={y}
                    r={4}
                    fill={ev.status === 'ok' ? 'var(--sun)' : 'var(--danger)'}
                  />
                );
              })}
            </svg>
          </div>
        </div>
      )}

      {/* Provider / Pool Endpoint Efficiency */}
      {summary.byEndpoint.length > 0 && (
        <div className="panel">
          <div className="panel-head">
            <span>Pool Endpoint Efficiency &amp; Reliability</span>
          </div>
          <table>
            <thead>
              <tr>
                <th>Pool Entry</th>
                <th>Model</th>
                <th>Calls</th>
                <th>OK</th>
                <th>Rescues</th>
                <th>429s</th>
                <th>Cutoffs</th>
                <th>Total Tok</th>
                <th>Share</th>
                <th>Avg ms</th>
              </tr>
            </thead>
            <tbody>
              {summary.byEndpoint.map((ep) => (
                <tr key={ep.key}>
                  <td>
                    <strong>{ep.label}</strong>
                  </td>
                  <td className="mono">{ep.model}</td>
                  <td>{ep.calls.toLocaleString()}</td>
                  <td>{ep.calls ? Math.round((ep.okCalls / ep.calls) * 100) : 0}%</td>
                  <td>{ep.failoverRescues.toLocaleString()}</td>
                  <td>{ep.rateLimitedCount.toLocaleString()}</td>
                  <td>{ep.lengthCutoffCount.toLocaleString()}</td>
                  <td className="mono">{ep.totalTokens.toLocaleString()}</td>
                  <td>{ep.tokenSharePct}%</td>
                  <td className="mono">{ep.avgLatencyMs.toLocaleString()}ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Recent Gateway Call Ledger */}
      <div className="panel">
        <div className="panel-head wrap">
          <span>Recent Gateway Call Trace ({latestNewestFirst.length.toLocaleString()} shown)</span>
          <span className="muted tiny">Persisted locally across sessions (up to 500 recent calls)</span>
        </div>
        {latestNewestFirst.length === 0 ? (
          <div className="muted">No gateway calls recorded yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Virtual Key</th>
                <th>Served By</th>
                <th>Attempt</th>
                <th>Tokens (In / Out)</th>
                <th>Latency</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {latestNewestFirst.map((ev) => {
                const badge = outcomeBadge(ev);
                return (
                  <tr key={ev.id} title={ev.error || ''}>
                    <td className="mono tiny">{new Date(ev.timestamp).toLocaleTimeString()}</td>
                    <td className="mono">{ev.virtualKey}</td>
                    <td>
                      <strong>{ev.entryLabel}</strong>{' '}
                      <span className="muted tiny mono">({ev.model})</span>
                    </td>
                    <td className="mono">{ev.failoverAttempt === 0 ? 'Primary' : `Fallback #${ev.failoverAttempt}`}</td>
                    <td className="mono">
                      {ev.promptTokens.toLocaleString()} / {ev.completionTokens.toLocaleString()}
                      {ev.reasoningTokens > 0 ? ` (${ev.reasoningTokens.toLocaleString()}r)` : ''}
                    </td>
                    <td className="mono">{ev.latencyMs.toLocaleString()}ms</td>
                    <td>
                      <span className={badge.cls}>{badge.label}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
