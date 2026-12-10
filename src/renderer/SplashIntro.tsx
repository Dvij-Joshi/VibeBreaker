import { useEffect, useState } from 'react';
import { BrandShieldLogo } from './Icons';

export function SplashIntro() {
  const [phase, setPhase] = useState<'enter' | 'exit' | 'done'>(() => {
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return 'done';
    }
    return 'enter';
  });

  useEffect(() => {
    if (phase !== 'enter') return;
    const tExit = window.setTimeout(() => setPhase('exit'), 980);
    return () => window.clearTimeout(tExit);
  }, [phase]);

  useEffect(() => {
    if (phase !== 'exit') return;
    const tDone = window.setTimeout(() => setPhase('done'), 420);
    return () => window.clearTimeout(tDone);
  }, [phase]);

  useEffect(() => {
    if (phase === 'done') return;
    const skip = () => setPhase('done');
    window.addEventListener('keydown', skip, { once: true });
    return () => window.removeEventListener('keydown', skip);
  }, [phase]);

  if (phase === 'done') return null;

  return (
    <div
      className={`splash-curtain ${phase === 'exit' ? 'exiting' : ''}`}
      onClick={() => setPhase('done')}
      role="presentation"
    >
      <div className="splash-inner">
        <div className="splash-ring-wrap">
          <div className="splash-orbit" />
          <div className="splash-logo-box">
            <BrandShieldLogo size={38} />
          </div>
        </div>
        <div className="splash-title">Aether-Breaker</div>
        <div className="splash-subtitle">Autonomous App Security &amp; Chaos Workbench</div>
        <div className="splash-bar">
          <div className="splash-bar-fill" />
        </div>
      </div>
    </div>
  );
}
