import { motion } from 'motion/react';
import type { FinalReport, LighthouseAuditReport } from '../shared/types';
import { SPRING_GENTLE, SPRING_SNAPPY, SpringNumber } from './MotionPrimitives';

type Endpoint = FinalReport['endpointMetrics'][number];

const categories = [
  ['performance', 'Performance'],
  ['accessibility', 'Accessibility'],
  ['bestPractices', 'Best practices'],
  ['seo', 'SEO'],
] as const;

const timings = [
  ['lcpDisplay', 'LCP', 'Largest contentful paint'],
  ['clsDisplay', 'CLS', 'Cumulative layout shift'],
  ['fcpDisplay', 'FCP', 'First contentful paint'],
  ['tbtDisplay', 'TBT', 'Total blocking time'],
  ['ttfbDisplay', 'TTFB', 'Time to first byte'],
] as const;

export function LighthouseResults({ report }: { report: LighthouseAuditReport }) {
  return (
    <div className="lighthouse-results">
      <div className="score-list" role="group" aria-label="Lighthouse scores out of 100">
        {categories.map(([key, label]) => {
          const score = report.scores[key];
          const clampedScore = Math.min(100, Math.max(0, score));
          const tone = score >= 90 ? 'safe' : score >= 50 ? 'warn' : 'danger';
          return (
            <div key={key} className="score-measure">
              <div className="score-dial" data-tone={tone}>
                <svg aria-hidden="true" viewBox="0 0 64 64">
                  <circle cx="32" cy="32" r="28" />
                  <motion.circle
                    cx="32"
                    cy="32"
                    r="28"
                    pathLength="100"
                    initial={false}
                    animate={{ strokeDasharray: `${clampedScore} 100` }}
                    transition={SPRING_GENTLE}
                  />
                </svg>
                <strong><SpringNumber value={score} /></strong>
              </div>
              {label}
            </div>
          );
        })}
      </div>
      <dl className="timing-list">
        {timings.map(([key, short, name]) => (
          <div key={key}>
            <dt><abbr title={name}>{short}</abbr><span>{name}</span></dt>
            <dd>{report.metrics[key] ?? 'n/a'}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function LatencyBar({ endpoint, maximum }: { endpoint: Endpoint; maximum: number }) {
  const tone = endpoint.failures > 0 ? 'danger' : endpoint.avgLatencyMs >= 500 ? 'warn' : 'normal';
  const pct = Math.min(100, Math.max(2, (endpoint.avgLatencyMs / Math.max(1, maximum)) * 100));
  return (
    <span className="latency-track" aria-hidden="true">
      <motion.span
        data-tone={tone}
        initial={false}
        animate={{ width: `${pct.toFixed(1)}%` }}
        transition={SPRING_SNAPPY}
      />
    </span>
  );
}

export function LatencyCharts({ bursts, slowest, maximum, onSelectEndpoint }: {
  bursts: Endpoint[];
  slowest: Endpoint[];
  maximum: number;
  onSelectEndpoint?: (target: string) => void;
}) {
  if (!bursts.length && !slowest.length) return <p>No latency samples for this run.</p>;
  return (
    <div className="latency-charts">
      {bursts.length > 0 && (
        <section>
          <h3>Load bursts <span>Average response time</span></h3>
          {bursts.map(m => (
            <div
              key={m.target}
              className="burst-row"
              style={onSelectEndpoint ? { cursor: 'pointer' } : undefined}
              onClick={onSelectEndpoint ? () => onSelectEndpoint(m.target) : undefined}
              title={onSelectEndpoint ? `Filter findings by ${m.target}` : undefined}
            >
              <div className="chart-line">
                <code title={m.target}>{m.target}</code>
                <strong>{m.avgLatencyMs} ms</strong>
              </div>
              <LatencyBar endpoint={m} maximum={maximum} />
              <div className="burst-values">
                <span>{m.requests.toLocaleString()} {m.requests === 1 ? 'request' : 'requests'}</span>
                {m.rps !== undefined && <span>{m.rps} RPS</span>}
                {m.throughputKBps !== undefined && <span>{m.throughputKBps} KB/s</span>}
                <span>429s {m.statusCounts?.s429 ?? 0}</span>
                {m.p95Ms !== undefined && <span>p95 {m.p95Ms} ms</span>}
                {m.p99Ms !== undefined && <span>p99 {m.p99Ms} ms</span>}
              </div>
            </div>
          ))}
        </section>
      )}
      {slowest.length > 0 && (
        <section>
          <h3>Slowest checks <span>Peak average {maximum} ms</span></h3>
          {slowest.map(m => (
            <div
              key={m.target}
              className="rank-row"
              style={onSelectEndpoint ? { cursor: 'pointer' } : undefined}
              onClick={onSelectEndpoint ? () => onSelectEndpoint(m.target) : undefined}
              title={onSelectEndpoint ? `Filter findings by ${m.target}` : undefined}
            >
              <code title={m.target}>{m.target}</code>
              <LatencyBar endpoint={m} maximum={maximum} />
              <strong>{m.avgLatencyMs} ms</strong>
              <span>{m.requests} req</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
