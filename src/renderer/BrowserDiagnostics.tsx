import { useEffect, useState } from 'react';
import type { AetherDesktopAPI } from '../electron/preload';
import { MonitorIcon } from './Icons';
import { StorefrontCheck } from './StorefrontCheck';

export function BrowserDiagnostics({ api }: { api: AetherDesktopAPI }) {
  const [adapter, setAdapter] = useState<'checking' | 'ok' | 'missing' | 'error'>('checking');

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
          <span className="hero-eyebrow">Chromium Runner Health</span>
          <h1 className="page-title">Browser Diagnostics</h1>
          <p className="page-subtitle">
            Run the bundled storefront check in Docker and watch headless Chromium verify DOM, CSS, and console telemetry.
          </p>
        </div>
        <span className={`pill ${adapter === 'ok' ? 'sev-low' : adapter === 'checking' ? '' : 'sev-medium'}`}>
          <MonitorIcon size={13} />
          {adapter === 'ok' ? 'Adapter Registered' : 'Adapter Check'}
        </span>
      </header>

      <div className="grid-2">
        <StorefrontCheck api={api} />
        <section className="card">
          <div className="card-title">
            <span>Default Verification Script</span>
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
            <label>Desktop Audit Adapter Status</label>
            <p role="status" style={{ fontWeight: 600 }}>
              {adapterText}
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
