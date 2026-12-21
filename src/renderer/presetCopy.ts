import type { LighthousePreset, SimulationPreset } from '../shared/types';

export const SIMULATION_PRESET_COPY: Record<
  SimulationPreset,
  { shortLabel: string; tag: string; description: string }
> = {
  smoke_mix: {
    shortLabel: 'Smoke Mix · 40 VUs (12s)',
    tag: '40 VUs · 12s',
    description:
      'Check how the app responds on fiber, 4G, slow 3G and unreliable connections.',
  },
  launch_spike: {
    shortLabel: 'Launch Spike · 150 VUs (20s)',
    tag: '150 VUs · 20s',
    description:
      'Simulate a sudden increase in catalog and checkout activity.',
  },
  breakpoint_ramp: {
    shortLabel: 'Breakpoint Ramp · 320 VUs (28s)',
    tag: '320 VUs · 28s',
    description:
      'Increase traffic gradually and watch for server errors and memory spikes.',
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
      'Desktop Chrome at 1350 × 940 on a broadband connection.',
  },
  mobile: {
    shortLabel: 'Mobile · Slow 4G',
    tag: 'Phone Slow 4G',
    description:
      'Simulate a phone on slow 4G with a fourfold CPU slowdown.',
  },
  unthrottled: {
    shortLabel: 'Unthrottled · Local Baseline',
    tag: 'No Throttle',
    description:
      'Measure a local baseline without network throttling.',
  },
};
