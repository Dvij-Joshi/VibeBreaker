import { useEffect, useState } from 'react';
import type { AetherDesktopAPI } from '../electron/preload';
import { MonitorIcon, PlayTriangleIcon } from './Icons';

export function StorefrontCheck({ api }: { api: AetherDesktopAPI }) {
  const [result, setResult] = useState<Awaited<ReturnType<AetherDesktopAPI['storefrontCheck']>> | null>(null);
  const [setup, setSetup] = useState({ message: 'Checking Docker...', busy: true });
  const [offline, setOffline] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (starting) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let interval = 3000;
      try {
        const next = await api.storefrontCheck(false);
        if (!active) return;
        setResult(next);
        setOffline(false);
        if (next.phase === 'running') interval = 500;
      } catch {
        if (!active) return;
        const status = await api.storefrontSetup();
        if (!active) return;
        setSetup(status);
        setOffline(true);
        setResult(null);
      }
      timer = setTimeout(refresh, interval);
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, starting]);

  async function start() {
    setStarting(true);
    try {
      setResult(await api.storefrontCheck(true));
      setOffline(false);
    } catch {
      setResult(null);
      setOffline(true);
    } finally {
      setStarting(false);
    }
  }

  return (
    <section className="storefront-check">
      <header>
        <h2 className="row" style={{ gap: 8 }}>
          <MonitorIcon size={18} />
          Storefront Check
        </h2>
        <span className="check-status">
          {offline ? 'Offline' : result?.phase ?? 'Connecting'}
        </span>
      </header>

      <div className="check-screen">
        {result?.frame ? (
          <img src={result.frame} alt="Chromium showing the reference storefront checkout form" />
        ) : (
          <div style={{ padding: 18 }}>
            {offline ? (
              <>
                <p role="status">
                  {setup.message === 'Container connected.'
                    ? 'The browser container disconnected.'
                    : setup.message}
                </p>
                {!setup.busy && (
                  <button
                    className="btn"
                    style={{ marginTop: 10 }}
                    onClick={async () => {
                      await api.connectStorefront();
                      setSetup(await api.storefrontSetup());
                    }}
                  >
                    Retry Docker connection
                  </button>
                )}
              </>
            ) : (
              'Chromium preview ready'
            )}
          </div>
        )}
      </div>

      {result?.checks && (
        <ul aria-label="Inspection results">
          {result.checks.map((check) => (
            <li key={check.name}>
              <strong>
                {check.name} · {check.status}
              </strong>
              {check.detail && <div>{check.detail}</div>}
            </li>
          ))}
        </ul>
      )}

      <footer>
        <div aria-live="polite">{result?.step ?? 'Chromium Runner · Docker'}</div>
        <button
          className="btn btn-primary"
          disabled={!result || starting || result.phase === 'running'}
          onClick={start}
        >
          <PlayTriangleIcon size={13} />
          {result?.phase === 'running' ? 'Running...' : 'Run check'}
        </button>
      </footer>
    </section>
  );
}
