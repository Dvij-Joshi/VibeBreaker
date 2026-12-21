import { useEffect, useState } from 'react';
import type { AetherDesktopAPI } from '../electron/preload';
import type {
  LighthouseAuditReport,
  LighthousePreset,
  SimulationPreset,
  SimulationReport,
} from '../shared/types';
import { ActivityIcon, MonitorIcon, ZapIcon } from './Icons';
import { SwapButtonLabel } from './MotionPrimitives';
import { LIGHTHOUSE_PRESET_COPY, SIMULATION_PRESET_COPY } from './presetCopy';
import { SimulationReportPanel } from './SimulationReportPanel';
import { StorefrontCheck } from './StorefrontCheck';

interface BrowserDiagnosticsProps {
  api: AetherDesktopAPI;
  defaultTargetUrl?: string;
  onInspectArtifact?: (key: string) => void;
}

function scoreTone(score: number): 'safe' | 'warn' | 'danger' {
  if (score >= 90) return 'safe';
  if (score >= 50) return 'warn';
  return 'danger';
}

export function BrowserDiagnostics({
  api,
  defaultTargetUrl = 'http://localhost:4010',
  onInspectArtifact,
}: BrowserDiagnosticsProps) {
  const [adapter, setAdapter] = useState<'checking' | 'ok' | 'missing' | 'error'>('checking');
  const [lhUrl, setLhUrl] = useState(defaultTargetUrl);
  const [lhPreset, setLhPreset] = useState<LighthousePreset>('desktop');
  const [lhRunning, setLhRunning] = useState(false);
  const [lhReport, setLhReport] = useState<LighthouseAuditReport | null>(null);
  const [lhError, setLhError] = useState<string | null>(null);
  const [simUrl, setSimUrl] = useState(defaultTargetUrl);
  const [simPreset, setSimPreset] = useState<SimulationPreset>('smoke_mix');
  const [simContainer, setSimContainer] = useState('');
  const [simRunning, setSimRunning] = useState(false);
  const [simReport, setSimReport] = useState<SimulationReport | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  useEffect(() => {
    if (!defaultTargetUrl?.trim()) return;
    setLhUrl(defaultTargetUrl);
    setSimUrl(defaultTargetUrl);
  }, [defaultTargetUrl]);
  const [stackStatus, setStackStatus] = useState<{
    browserReady: boolean;
    locustReady: boolean;
    toxiproxyReady: boolean;
  } | null>(null);

  useEffect(() => {
    if (defaultTargetUrl && !lhRunning) {
      setLhUrl(defaultTargetUrl);
    }
    if (defaultTargetUrl && !simRunning) {
      setSimUrl(defaultTargetUrl);
    }
  }, [defaultTargetUrl]);

  useEffect(() => {
    let mounted = true;
    const pollStack = () => {
      api
        .simulationStatus()
        .then((s) => {
          if (mounted) {
            setStackStatus({
              browserReady: s.browserReady,
              locustReady: s.locustReady,
              toxiproxyReady: s.toxiproxyReady,
            });
          }
        })
        .catch(() => {});
    };
    pollStack();
    const timer = window.setInterval(pollStack, 6000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [api]);

  useEffect(() => {
    let mounted = true;
    api
      .browserAdapterRegistered()
      .then((registered) => {
        if (mounted) setAdapter(registered ? 'ok' : 'missing');
      })
      .catch(() => {
        if (mounted) setAdapter('error');
      });
    return () => {
      mounted = false;
    };
  }, [api]);

  const adapterText =
    adapter === 'checking'
      ? 'Checking registration…'
      : adapter === 'ok'
        ? 'Registered · Ready for Chrome DevTools audits'
        : adapter === 'missing'
          ? 'Missing · Browser audit cases will skip'
          : 'Could not read desktop adapter status';

  return (
    <div className="page-stage">
      <header className="page-header">
        <div>
          <h1 className="page-title">Browser diagnostics</h1>
          <p className="page-subtitle">Check the bundled storefront in Docker using Chromium.</p>
        </div>
        <span className={`pill ${adapter === 'ok' ? 'sev-low' : adapter === 'checking' ? '' : 'sev-medium'}`}>
          <MonitorIcon size={13} />
          {adapter === 'ok' ? 'Adapter registered' : 'Adapter check'}
        </span>
      </header>

      <div className="grid-2">
        <StorefrontCheck api={api} />
        <section className="card">
          <div className="card-title">
            <span>Verification steps</span>
            <span className="pill">No LLM calls</span>
          </div>
          <ol className="diag-steps">
            <li>Open the reference storefront and verify its heading.</li>
            <li>Inspect rendered typography, computed CSS, document headers, and console messages.</li>
            <li>Enter item 1 and quantity 2 into the checkout fixture.</li>
            <li>Verify both values and confirm the Checkout button is enabled.</li>
            <li>
              Inspect the QA storefront product-card fixture for missing images, click-handler exceptions, and mobile overflow.
            </li>
          </ol>
          <p className="muted">
            Orders remain unsubmitted. Interactive DevTools storage editing, breakpoints, and network request replay execute inside full audit runs.
          </p>
          <div className="detail-block" style={{ marginTop: 14 }}>
            <label>Desktop adapter status</label>
            <p role="status" style={{ fontWeight: 600 }}>
              {adapterText}
            </p>
          </div>
        </section>
      </div>

      <section className="card lh-panel">
        <div className="card-title">
          <div className="row gap-xs">
            <ZapIcon size={15} />
            <span>Lighthouse audit</span>
          </div>
          <span className="pill">Headless Chromium · Docker</span>
        </div>
        <p className="muted tiny" style={{ margin: '0 0 12px' }}>
          Check Core Web Vitals, SEO tags, contrast, button labels and Content Security Policy headers.
        </p>

        <div className="lh-controls-row">
          <div className="field lh-url-field">
            <label htmlFor="lighthouse-url">Target URL (allowed hosts only)</label>
            <input id="lighthouse-url"
              type="text"
              value={lhUrl}
              onChange={(e) => setLhUrl(e.target.value)}
              placeholder="http://localhost:4010"
            />
          </div>
          <div className="field lh-preset-field">
            <label htmlFor="lighthouse-profile">Network and device preset</label>
            <select id="lighthouse-profile"
              value={lhPreset}
              onChange={(e) => setLhPreset(e.target.value as LighthousePreset)}
            >
              {(Object.keys(LIGHTHOUSE_PRESET_COPY) as LighthousePreset[]).map((key) => (
                <option key={key} value={key}>
                  {LIGHTHOUSE_PRESET_COPY[key].shortLabel}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="primary-btn"
            disabled={lhRunning || !lhUrl.trim()}
            onClick={async () => {
              setLhRunning(true);
              setLhError(null);
              try {
                const res = await api.runLighthouseCheck(lhUrl.trim(), lhPreset);
                setLhReport(res);
                if (res.error) setLhError(res.error);
              } catch (err) {
                setLhError(err instanceof Error ? err.message : String(err));
              } finally {
                setLhRunning(false);
              }
            }}
          >
            <ZapIcon size={14} />
            <SwapButtonLabel
              active={lhRunning}
              idleLabel="Run Lighthouse audit"
              activeLabel="Running Lighthouse…"
            />
          </button>
        </div>

        <div className="preset-guide-list">
          {(Object.keys(LIGHTHOUSE_PRESET_COPY) as LighthousePreset[]).map((key) => {
            const info = LIGHTHOUSE_PRESET_COPY[key];
            return (
              <button
                key={key}
                type="button"
                className={`preset-guide-row ${lhPreset === key ? 'is-active' : ''}`}
                onClick={() => setLhPreset(key)}
              >
                <span className="preset-guide-tag mono">{info.tag}</span>
                <span className="preset-guide-text">{info.description}</span>
              </button>
            );
          })}
        </div>

        {lhError && (
          <div className="alert-error" style={{ marginTop: 12 }} role="alert">
            <strong>Lighthouse Error</strong>
            <div>{lhError}</div>
          </div>
        )}

        {lhReport && !lhReport.error && (
          <div className="lh-results-wrap">
            <div className="lh-score-grid">
              {[
                { key: 'performance', label: 'Performance', val: lhReport.scores.performance },
                { key: 'accessibility', label: 'Accessibility', val: lhReport.scores.accessibility },
                { key: 'bestPractices', label: 'Best Practices', val: lhReport.scores.bestPractices },
                { key: 'seo', label: 'SEO', val: lhReport.scores.seo },
              ].map((item) => {
                const tone = scoreTone(item.val);
                return (
                  <div key={item.key} className={`lh-score-card lh-tone-${tone}`}>
                    <span className="lh-score-label">{item.label}</span>
                    <div className="lh-score-value mono">
                      {item.val}
                      <small>/100</small>
                    </div>
                    <div className="lh-score-bar">
                      <div
                        className={`lh-score-fill lh-fill-${tone}`}
                        style={{ transform: `scaleX(${Math.max(0, Math.min(100, item.val)) / 100})` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="lh-cwv-strip">
              <div className="lh-cwv-cell">
                <small>LCP (Largest Contentful Paint)</small>
                <strong className="mono">{lhReport.metrics.lcpDisplay ?? 'n/a'}</strong>
              </div>
              <div className="lh-cwv-cell">
                <small>CLS (Cumulative Layout Shift)</small>
                <strong className="mono">{lhReport.metrics.clsDisplay ?? 'n/a'}</strong>
              </div>
              <div className="lh-cwv-cell">
                <small>FCP (First Contentful Paint)</small>
                <strong className="mono">{lhReport.metrics.fcpDisplay ?? 'n/a'}</strong>
              </div>
              <div className="lh-cwv-cell">
                <small>TBT (Total Blocking Time)</small>
                <strong className="mono">{lhReport.metrics.tbtDisplay ?? 'n/a'}</strong>
              </div>
              <div className="lh-cwv-cell">
                <small>TTFB (Server Response)</small>
                <strong className="mono">{lhReport.metrics.ttfbDisplay ?? 'n/a'}</strong>
              </div>
            </div>

            <div className="row between gap-sm wrap" style={{ marginTop: 12 }}>
              <span className="muted tiny">
                Audited <code className="mono">{lhReport.url}</code> ({lhReport.preset}) ·{' '}
                {lhReport.issues.length.toLocaleString()} audit {lhReport.issues.length === 1 ? 'finding' : 'findings'} below score 90
              </span>
              {lhReport.htmlArtifactKey && onInspectArtifact && (
                <button
                  type="button"
                  className="ghost-btn small"
                  onClick={() => onInspectArtifact(lhReport.htmlArtifactKey!)}
                >
                  Open Full Lighthouse HTML Report
                </button>
              )}
            </div>

            {lhReport.issues.length > 0 && (
              <div className="lh-issues-list">
                {lhReport.issues.slice(0, 10).map((issue) => (
                  <div key={`${issue.category}:${issue.id}`} className="lh-issue-row">
                    <span className="pill">{issue.category}</span>
                    <div className="lh-issue-body">
                      <strong>{issue.title}</strong>
                      {issue.displayValue && <span className="mono tiny muted"> · {issue.displayValue}</span>}
                      <p className="muted tiny">{issue.description}</p>
                    </div>
                    <span className="mono tiny">{Math.round(issue.score * 100)}%</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="card lh-panel">
        <div className="card-title">
          <div className="row gap-xs">
            <ActivityIcon size={15} />
            <span>Traffic and network simulation</span>
          </div>
          <div className="row gap-xs wrap">
            <span className={`pill ${stackStatus?.browserReady ? 'pill-ok' : ''}`}>
              Chromium {stackStatus?.browserReady ? 'Ready' : 'Offline'}
            </span>
            <span className={`pill ${stackStatus?.locustReady ? 'pill-ok' : ''}`}>
              Locust {stackStatus?.locustReady ? 'Ready' : 'Offline'}
            </span>
            <span className={`pill ${stackStatus?.toxiproxyReady ? 'pill-ok' : ''}`}>
              Toxiproxy {stackStatus?.toxiproxyReady ? 'Ready' : 'Offline'}
            </span>
          </div>
        </div>

        <p className="muted tiny" style={{ margin: '0 0 12px' }}>
          Simulate shoppers on fast, slow and unreliable connections. The check looks for duplicate orders, server errors and memory spikes.
        </p>

        <div className="lh-controls-row">
          <div className="field lh-url-field">
            <label htmlFor="simulation-url">Target URL</label>
            <input id="simulation-url"
              type="text"
              value={simUrl}
              onChange={(e) => setSimUrl(e.target.value)}
              placeholder="http://localhost:4010"
            />
          </div>
          <div className="field lh-preset-field">
            <label htmlFor="traffic-profile">Traffic preset</label>
            <select id="traffic-profile"
              value={simPreset}
              onChange={(e) => setSimPreset(e.target.value as SimulationPreset)}
            >
              {(Object.keys(SIMULATION_PRESET_COPY) as SimulationPreset[]).map((key) => (
                <option key={key} value={key}>
                  {SIMULATION_PRESET_COPY[key].shortLabel}
                </option>
              ))}
            </select>
          </div>
          <div className="field lh-preset-field">
            <label htmlFor="container-name">Container telemetry (optional)</label>
            <input id="container-name"
              type="text"
              value={simContainer}
              onChange={(e) => setSimContainer(e.target.value)}
              placeholder="Auto-detect by port"
            />
          </div>
          <button
            type="button"
            className="primary-btn"
            disabled={simRunning || !simUrl.trim()}
            onClick={async () => {
              setSimRunning(true);
              setSimError(null);
              try {
                const res = await api.runSimulationCheck({
                  targetUrl: simUrl.trim(),
                  preset: simPreset,
                  containerName: simContainer.trim() || undefined,
                });
                setSimReport(res);
                if (res.error) setSimError(res.error);
              } catch (err) {
                setSimError(err instanceof Error ? err.message : String(err));
              } finally {
                setSimRunning(false);
              }
            }}
          >
            <ActivityIcon size={14} />
            <SwapButtonLabel
              active={simRunning}
              idleLabel="Run simulation"
              activeLabel="Simulating Traffic…"
            />
          </button>
        </div>

        <div className="preset-guide-list">
          {(Object.keys(SIMULATION_PRESET_COPY) as SimulationPreset[]).map((key) => {
            const info = SIMULATION_PRESET_COPY[key];
            return (
              <button
                key={key}
                type="button"
                className={`preset-guide-row ${simPreset === key ? 'is-active' : ''}`}
                onClick={() => setSimPreset(key)}
              >
                <span className="preset-guide-tag mono">{info.tag}</span>
                <span className="preset-guide-text">{info.description}</span>
              </button>
            );
          })}
        </div>

        {simError && (
          <div className="alert-error" style={{ marginTop: 12 }} role="alert">
            <strong>Simulation Error</strong>
            <div>{simError}</div>
          </div>
        )}

        {simReport && !simReport.error && (
          <div style={{ marginTop: 14 }}>
            <SimulationReportPanel report={simReport} onInspectArtifact={onInspectArtifact} />
          </div>
        )}
      </section>
    </div>
  );
}
