import { useId, useMemo, useState } from 'react';
import { AxisBottom, AxisLeft } from '@visx/axis';
import { curveMonotoneX } from '@visx/curve';
import { localPoint } from '@visx/event';
import { GridRows } from '@visx/grid';
import { ParentSize } from '@visx/responsive';
import { scaleBand, scaleLinear } from '@visx/scale';
import { AreaClosed, LinePath } from '@visx/shape';
import { TooltipWithBounds, useTooltip } from '@visx/tooltip';
import { motion } from 'motion/react';
import type { FindingSeverity, RunRecord } from '../shared/types';
import { SPRING_SNAPPY } from './MotionPrimitives';

export interface TimeSeriesSpec<T> {
  id: string;
  label: string;
  color: string;
  dashed?: boolean;
  area?: boolean;
  percentAxis?: boolean;
  getValue: (item: T) => number | undefined;
  formatValue?: (val: number, item: T) => string;
}

export interface TimeSeriesMarker<T> {
  index: number;
  color: string;
  label?: string;
  item: T;
}

interface InteractiveTimeSeriesProps<T> {
  data: T[];
  series: TimeSeriesSpec<T>[];
  getXLabel: (item: T, index: number) => string;
  getTooltipTitle?: (item: T, index: number) => string;
  getTooltipDetail?: (item: T, index: number) => string | undefined;
  markers?: TimeSeriesMarker<T>[];
  onSelectPoint?: (item: T, index: number) => void;
  height?: number;
  ariaLabel: string;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function InteractiveTimeSeriesChart<T>({
  data,
  series,
  getXLabel,
  getTooltipTitle,
  getTooltipDetail,
  markers = [],
  onSelectPoint,
  height = 196,
  ariaLabel,
}: InteractiveTimeSeriesProps<T>) {
  const uid = useId();
  const [hiddenIds, setHiddenIds] = useState<string[]>([]);
  const { showTooltip, hideTooltip, tooltipOpen, tooltipData, tooltipLeft = 0, tooltipTop = 0 } =
    useTooltip<{ index: number; item: T }>();

  const activeSeries = useMemo(() => {
    const visible = series.filter((s) => !hiddenIds.includes(s.id));
    return visible.length > 0 ? visible : series.slice(0, 1);
  }, [series, hiddenIds]);

  const toggleSeries = (id: string) => {
    setHiddenIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (activeSeries.length <= 1 && activeSeries[0]?.id === id) return prev;
      return [...prev, id];
    });
  };

  if (data.length < 2) return null;

  const markerByIdx = new Map<number, TimeSeriesMarker<T>>();
  for (const m of markers) markerByIdx.set(m.index, m);

  return (
    <div className="visx-chart-shell">
      <div className="visx-series-bar">
        {series.map((s) => {
          const isOn = activeSeries.some((a) => a.id === s.id);
          return (
            <button
              key={s.id}
              type="button"
              className={`visx-series-toggle ${isOn ? 'is-on' : 'is-off'}`}
              aria-pressed={isOn}
              onClick={() => toggleSeries(s.id)}
            >
              <span
                className={`visx-series-swatch ${s.dashed ? 'is-dashed' : ''}`}
                style={{ '--series-color': s.color } as React.CSSProperties}
                aria-hidden="true"
              />
              <span>{s.label}</span>
            </button>
          );
        })}
        {onSelectPoint && <span className="muted tiny visx-hint-right">Click point to inspect</span>}
      </div>

      <div className="visx-plot-frame" style={{ height }}>
        <ParentSize>
          {({ width }) => {
            if (width < 40) return null;
            const margin = { top: 12, right: 16, bottom: 26, left: 46 };
            const innerW = Math.max(40, width - margin.left - margin.right);
            const innerH = Math.max(40, height - margin.top - margin.bottom);

            const xScale = scaleLinear<number>({
              domain: [0, Math.max(1, data.length - 1)],
              range: [0, innerW],
            });

            const nonPercentVals = activeSeries
              .filter((s) => !s.percentAxis)
              .flatMap((s) =>
                data.map((d) => s.getValue(d)).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
              );
            const yMax = Math.max(10, ...(nonPercentVals.length ? nonPercentVals : [100]));
            const yScale = scaleLinear<number>({
              domain: [0, Math.ceil(yMax * 1.12)],
              range: [innerH, 0],
              nice: true,
            });
            const pctScale = scaleLinear<number>({
              domain: [0, 100],
              range: [innerH, 0],
            });

            const tickStep = Math.max(1, Math.ceil(data.length / 6));
            const xTicks = data
              .map((_, i) => i)
              .filter((i) => i === 0 || i === data.length - 1 || i % tickStep === 0);

            const handlePointer = (event: React.PointerEvent<SVGRectElement>) => {
              const pt = localPoint(event);
              if (!pt) return;
              const rawIdx = Math.round(xScale.invert(pt.x - margin.left));
              const index = clamp(rawIdx, 0, data.length - 1);
              const item = data[index];
              const primarySeries = activeSeries[0];
              const primaryVal = primarySeries?.getValue(item) ?? 0;
              const scaleToUse = primarySeries?.percentAxis ? pctScale : yScale;
              showTooltip({
                tooltipData: { index, item },
                tooltipLeft: margin.left + xScale(index),
                tooltipTop: margin.top + scaleToUse(clamp(primaryVal, 0, yMax * 2)),
              });
            };

            const hoverIdx = tooltipOpen && tooltipData ? tooltipData.index : null;
            const hoverX = hoverIdx !== null ? xScale(hoverIdx) : null;

            return (
              <>
                <svg
                  width={width}
                  height={height}
                  className="visx-svg"
                  role="img"
                  aria-label={ariaLabel}
                >
                  <defs>
                    {activeSeries
                      .filter((s) => s.area)
                      .map((s) => (
                        <linearGradient
                          key={s.id}
                          id={`${uid}-${s.id}-grad`}
                          x1="0"
                          y1="0"
                          x2="0"
                          y2="1"
                        >
                          <stop offset="0%" stopColor={s.color} stopOpacity={0.22} />
                          <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
                        </linearGradient>
                      ))}
                  </defs>

                  <g transform={`translate(${margin.left}, ${margin.top})`}>
                    <GridRows
                      scale={yScale}
                      width={innerW}
                      numTicks={4}
                      stroke="var(--border-subtle)"
                      strokeDasharray="2 3"
                    />

                    <AxisLeft
                      scale={yScale}
                      numTicks={4}
                      hideAxisLine
                      hideTicks
                      tickFormat={(v) => {
                        const n = Number(v);
                        return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
                      }}
                      tickLabelProps={() => ({
                        fill: 'var(--tide)',
                        fontSize: 10.5,
                        fontFamily: 'var(--font-mono)',
                        textAnchor: 'end',
                        dx: -6,
                        dy: '0.33em',
                      })}
                    />

                    <AxisBottom
                      top={innerH}
                      scale={xScale}
                      tickValues={xTicks}
                      stroke="var(--border)"
                      tickStroke="var(--border)"
                      tickFormat={(v) => getXLabel(data[clamp(Math.round(Number(v)), 0, data.length - 1)], Math.round(Number(v)))}
                      tickLabelProps={() => ({
                        fill: 'var(--tide)',
                        fontSize: 10.5,
                        fontFamily: 'var(--font-mono)',
                        textAnchor: 'middle',
                        dy: 3,
                      })}
                    />

                    {activeSeries.map((s) => {
                      const scaleForSeries = s.percentAxis ? pctScale : yScale;
                      const defined = (d: T) => typeof s.getValue(d) === 'number';
                      const yAccessor = (d: T) => scaleForSeries(s.getValue(d) ?? 0);

                      return (
                        <g key={s.id}>
                          {s.area && (
                            <AreaClosed<T>
                              data={data}
                              x={(_, i) => xScale(i)}
                              y={yAccessor}
                              yScale={scaleForSeries}
                              defined={defined}
                              curve={curveMonotoneX}
                              fill={`url(#${uid}-${s.id}-grad)`}
                            />
                          )}
                          <LinePath<T>
                            data={data}
                            x={(_, i) => xScale(i)}
                            y={yAccessor}
                            defined={defined}
                            curve={curveMonotoneX}
                            stroke={s.color}
                            strokeWidth={2}
                            strokeDasharray={s.dashed ? '5 3' : undefined}
                            strokeLinecap="round"
                          />
                        </g>
                      );
                    })}

                    {markers.map((m) => {
                      const primary = activeSeries[0];
                      const val = primary?.getValue(m.item);
                      if (typeof val !== 'number') return null;
                      const scaleToUse = primary?.percentAxis ? pctScale : yScale;
                      return (
                        <circle
                          key={`${m.index}-${m.label ?? 'm'}`}
                          cx={xScale(clamp(m.index, 0, data.length - 1))}
                          cy={scaleToUse(val)}
                          r={4}
                          fill={m.color}
                          stroke="white"
                          strokeWidth={1.5}
                        />
                      );
                    })}

                    {hoverIdx !== null && hoverX !== null && (
                      <g pointerEvents="none">
                        <line
                          x1={hoverX}
                          x2={hoverX}
                          y1={0}
                          y2={innerH}
                          stroke="var(--ink)"
                          strokeOpacity={0.35}
                          strokeDasharray="3 3"
                        />
                        {activeSeries.map((s) => {
                          const val = s.getValue(data[hoverIdx]);
                          if (typeof val !== 'number') return null;
                          const scaleToUse = s.percentAxis ? pctScale : yScale;
                          return (
                            <circle
                              key={s.id}
                              cx={hoverX}
                              cy={scaleToUse(val)}
                              r={4.2}
                              fill={s.color}
                              stroke="white"
                              strokeWidth={2}
                            />
                          );
                        })}
                      </g>
                    )}

                    <rect
                      x={0}
                      y={0}
                      width={innerW}
                      height={innerH}
                      fill="transparent"
                      style={{ cursor: onSelectPoint ? 'pointer' : 'crosshair' }}
                      onPointerMove={handlePointer}
                      onPointerLeave={hideTooltip}
                      onClick={() => {
                        if (onSelectPoint && hoverIdx !== null && data[hoverIdx]) {
                          onSelectPoint(data[hoverIdx], hoverIdx);
                        }
                      }}
                    />
                  </g>
                </svg>

                {tooltipOpen && tooltipData && (
                  <TooltipWithBounds
                    top={tooltipTop}
                    left={tooltipLeft}
                    unstyled
                    className="visx-tooltip-card"
                  >
                    <div className="visx-tooltip-title">
                      {getTooltipTitle
                        ? getTooltipTitle(tooltipData.item, tooltipData.index)
                        : getXLabel(tooltipData.item, tooltipData.index)}
                    </div>
                    <div className="visx-tooltip-rows">
                      {activeSeries.map((s) => {
                        const val = s.getValue(tooltipData.item);
                        if (typeof val !== 'number') return null;
                        return (
                          <div key={s.id} className="visx-tooltip-row">
                            <span className="visx-tooltip-key">
                              <i style={{ background: s.color }} />
                              {s.label}
                            </span>
                            <strong className="mono">
                              {s.formatValue ? s.formatValue(val, tooltipData.item) : val.toLocaleString()}
                            </strong>
                          </div>
                        );
                      })}
                    </div>
                    {markerByIdx.get(tooltipData.index)?.label && (
                      <div className="visx-tooltip-note">
                        {markerByIdx.get(tooltipData.index)?.label}
                      </div>
                    )}
                    {getTooltipDetail?.(tooltipData.item, tooltipData.index) && (
                      <div className="visx-tooltip-note">
                        {getTooltipDetail(tooltipData.item, tooltipData.index)}
                      </div>
                    )}
                  </TooltipWithBounds>
                )}
              </>
            );
          }}
        </ParentSize>
      </div>
    </div>
  );
}

interface SeverityTrendDatum {
  run: RunRecord;
  label: string;
  critical: number;
  high: number;
  medium: number;
  low: number;
  total: number;
}

const SEV_STACKS: Array<{ key: Exclude<FindingSeverity, 'info'>; label: string; color: string }> = [
  { key: 'critical', label: 'Critical', color: 'var(--danger)' },
  { key: 'high', label: 'High', color: 'var(--warn)' },
  { key: 'medium', label: 'Medium', color: 'var(--signal)' },
  { key: 'low', label: 'Low', color: 'var(--storm)' },
];

/**
 * Cross-run severity stacked bar chart for comparing findings across recent audits.
 * Clicking any bar opens that run in Reports.
 */
export function SeverityTrendChart({
  runs,
  activeRunId,
  onSelectRun,
}: {
  runs: RunRecord[];
  activeRunId?: string | null;
  onSelectRun: (runId: string) => void;
}) {
  const { showTooltip, hideTooltip, tooltipOpen, tooltipData, tooltipLeft = 0, tooltipTop = 0 } =
    useTooltip<SeverityTrendDatum>();

  const recentRuns = useMemo<SeverityTrendDatum[]>(() => {
    return runs
      .slice(0, 10)
      .reverse()
      .map((run) => {
        const d = new Date(run.startedAt);
        const counts = { critical: 0, high: 0, medium: 0, low: 0 };
        for (const f of run.report?.rankedFindings ?? run.findings) {
          if (f.severity in counts) {
            counts[f.severity as keyof typeof counts] += 1;
          }
        }
        return {
          run,
          label: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
          ...counts,
          total: counts.critical + counts.high + counts.medium + counts.low,
        };
      });
  }, [runs]);

  if (recentRuns.length < 2) return null;

  const height = 148;

  return (
    <div className="visx-chart-shell">
      <div className="visx-series-bar">
        {SEV_STACKS.map((s) => (
          <span key={s.key} className="visx-legend-static">
            <i className="visx-legend-dot" style={{ background: s.color }} />
            <span>{s.label}</span>
          </span>
        ))}
        <span className="muted tiny visx-hint-right">Click a run bar to open</span>
      </div>

      <div className="visx-plot-frame" style={{ height }}>
        <ParentSize>
          {({ width }) => {
            if (width < 40) return null;
            const margin = { top: 10, right: 12, bottom: 24, left: 34 };
            const innerW = Math.max(40, width - margin.left - margin.right);
            const innerH = Math.max(40, height - margin.top - margin.bottom);

            const xScale = scaleBand<number>({
              domain: recentRuns.map((_, i) => i),
              range: [0, innerW],
              padding: 0.34,
            });
            const maxTotal = Math.max(4, ...recentRuns.map((d) => d.total));
            const yScale = scaleLinear<number>({
              domain: [0, maxTotal],
              range: [innerH, 0],
              nice: true,
            });

            return (
              <>
                <svg
                  width={width}
                  height={height}
                  className="visx-svg"
                  role="img"
                  aria-label="Severity trend across recent audit runs"
                >
                  <g transform={`translate(${margin.left}, ${margin.top})`}>
                    <GridRows
                      scale={yScale}
                      width={innerW}
                      numTicks={3}
                      stroke="var(--border-subtle)"
                      strokeDasharray="2 3"
                    />
                    <AxisLeft
                      scale={yScale}
                      numTicks={3}
                      hideAxisLine
                      hideTicks
                      tickLabelProps={() => ({
                        fill: 'var(--tide)',
                        fontSize: 10.5,
                        fontFamily: 'var(--font-mono)',
                        textAnchor: 'end',
                        dx: -6,
                        dy: '0.33em',
                      })}
                    />
                    <AxisBottom
                      top={innerH}
                      scale={xScale}
                      stroke="var(--border)"
                      tickStroke="var(--border)"
                      tickFormat={(i) => recentRuns[Number(i)]?.label ?? ''}
                      tickLabelProps={() => ({
                        fill: 'var(--tide)',
                        fontSize: 10.5,
                        fontFamily: 'var(--font-mono)',
                        textAnchor: 'middle',
                        dy: 3,
                      })}
                    />

                    {recentRuns.map((d, idx) => {
                      const barX = xScale(idx) ?? 0;
                      const barW = xScale.bandwidth();
                      const isActive = d.run.id === activeRunId;
                      let yCursor = innerH;

                      return (
                        <g
                          key={d.run.id}
                          className="visx-bar-col"
                          style={{ cursor: 'pointer' }}
                          onPointerEnter={() =>
                            showTooltip({
                              tooltipData: d,
                              tooltipLeft: margin.left + barX + barW / 2,
                              tooltipTop: margin.top + yScale(d.total),
                            })
                          }
                          onPointerLeave={hideTooltip}
                          onClick={() => onSelectRun(d.run.id)}
                        >
                          {isActive && (
                            <rect
                              x={barX - 3}
                              y={0}
                              width={barW + 6}
                              height={innerH}
                              rx={4}
                              fill="var(--selection)"
                              stroke="var(--ink)"
                              strokeWidth={1.25}
                            />
                          )}
                          {SEV_STACKS.map((stack) => {
                            const count = d[stack.key];
                            if (count <= 0) return null;
                            const nextY = yScale(
                              (stack.key === 'critical'
                                ? d.critical
                                : stack.key === 'high'
                                  ? d.critical + d.high
                                  : stack.key === 'medium'
                                    ? d.critical + d.high + d.medium
                                    : d.total)
                            );
                            const barH = Math.max(2, yCursor - nextY);
                            const rectY = yCursor - barH;
                            yCursor = rectY;
                            return (
                              <motion.rect
                                key={stack.key}
                                x={barX}
                                width={barW}
                                rx={2}
                                fill={stack.color}
                                initial={false}
                                animate={{ y: rectY, height: barH }}
                                transition={SPRING_SNAPPY}
                              />
                            );
                          })}
                          <rect
                            x={barX - 2}
                            y={0}
                            width={barW + 4}
                            height={innerH}
                            fill="transparent"
                          />
                        </g>
                      );
                    })}
                  </g>
                </svg>

                {tooltipOpen && tooltipData && (
                  <TooltipWithBounds
                    top={tooltipTop}
                    left={tooltipLeft}
                    unstyled
                    className="visx-tooltip-card"
                  >
                    <div className="visx-tooltip-title">
                      {tooltipData.run.label || new Date(tooltipData.run.startedAt).toLocaleString()}
                    </div>
                    <div className="visx-tooltip-rows">
                      <div className="visx-tooltip-row">
                        <span>Total findings</span>
                        <strong className="mono">{tooltipData.total}</strong>
                      </div>
                      {SEV_STACKS.map((s) => (
                        <div key={s.key} className="visx-tooltip-row">
                          <span className="visx-tooltip-key">
                            <i style={{ background: s.color }} />
                            {s.label}
                          </span>
                          <strong className="mono">{tooltipData[s.key]}</strong>
                        </div>
                      ))}
                    </div>
                  </TooltipWithBounds>
                )}
              </>
            );
          }}
        </ParentSize>
      </div>
    </div>
  );
}
