import { useState } from 'react';
import { GlobeIcon, RefreshIcon } from './Icons';

export function ProjectPreview({ name, targetUrl }: { name: string; targetUrl: string }) {
  const [attempt, setAttempt] = useState(0);
  const valid = /^https?:\/\//i.test(targetUrl);

  return (
    <section className="storefront-check preview-pane">
      <header>
        <div>
          <h2 className="row" style={{ gap: 8 }}>
            <GlobeIcon size={17} />
            {name} Preview
          </h2>
          <div className="mono preview-url-sub">{targetUrl}</div>
        </div>
        <button className="btn btn-primary" disabled={!valid} onClick={() => setAttempt((n) => n + 1)}>
          <RefreshIcon size={13} />
          {attempt ? 'Reload page' : 'Preview page'}
        </button>
      </header>
      <div className="check-screen">
        {valid && attempt > 0 ? (
          <iframe
            key={attempt}
            title={name}
            src={targetUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            style={{ width: '100%', height: '100%', border: 0, background: 'white' }}
          />
        ) : (
          <div className="preview-placeholder">
            <GlobeIcon size={24} />
            <span>
              {valid
                ? 'Sandboxed target iframe ready. Click Preview page to load the homepage here.'
                : 'Set an HTTP or HTTPS project URL.'}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
