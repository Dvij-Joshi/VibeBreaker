import type { LighthousePreset, SimulationPreset } from '../shared/types';

export const SIMULATION_PRESET_COPY: Record<
  SimulationPreset,
  { shortLabel: string; tag: string; description: string }
> = {
  smoke_mix: {
    shortLabel: 'Smoke Mix · 40 VUs (12s)',
    tag: '40 VUs · 12s',
    description:
      'Gentle warmup across Fiber, 4G, Slow 3G & flaky drops — proves your app survives more than just you clicking Refresh.',
  },
  launch_spike: {
    shortLabel: 'Launch Spike · 150 VUs (20s)',
    tag: '150 VUs · 20s',
    description:
      'Product Hunt launch energy: 150 noisy users hit checkout & catalog at once, exposing race conditions and sluggish handlers.',
  },
  breakpoint_ramp: {
    shortLabel: 'Breakpoint Ramp · 320 VUs (28s)',
    tag: '320 VUs · 28s',
    description:
      'Turns traffic up to 320 concurrent bots until something throws HTTP 503, RAM spikes, or your JSON/SQLite lock begs for mercy.',
  },
};

export const LIGHTHOUSE_PRESET_COPY: Record<
  LighthousePreset,
  { shortLabel: string; tag: string; description: string }
> = {
  desktop: {
    shortLabel: 'Desktop · Broadband',
    tag: 'Desktop 10 Mbps',
    description:
      'Realistic desktop Chrome (1350x940 broadband). Fair audit of Core Web Vitals, CSP/security headers, SEO, and ARIA hygiene.',
  },
  mobile: {
    shortLabel: 'Mobile · Slow 4G',
    tag: 'Phone Slow 4G',
    description:
      'Humbling phone-on-train mode (4G throttling + 4x CPU slowdown). Exposes bloated JS bundles, layout shifts, and bad mobile UX.',
  },
  unthrottled: {
    shortLabel: 'Unthrottled · Local Baseline',
    tag: 'No Throttle',
    description:
      'Zero network throttling — raw speed baseline so you still get caught for missing CSP headers, SEO tags, and unlabeled buttons without blaming Wi-Fi.',
  },
};
