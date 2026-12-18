import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveDockerBinary } from './executors.js';
import { assertUrlAllowed } from './safety.js';
import type {
  MonitorEvent,
  ResourceTelemetrySummary,
  SlowUxProbeResult,
} from '../shared/types.js';

const execFileAsync = promisify(execFile);

export function parsePrometheusMetricsText(text: string): {
  rssMb?: number;
  cpuSeconds?: number;
  looksValid: boolean;
} {
  if (!text || (!text.includes('# TYPE') && !text.includes('# HELP') && !text.includes('process_'))) {
    return { looksValid: false };
  }
  const rssMatch = text.match(/^(?:process_resident_memory_bytes|nodejs_heap_size_used_bytes)(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m);
  const cpuMatch = text.match(/^process_cpu_seconds_total(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m);
  const rssBytes = rssMatch ? Number(rssMatch[1]) : NaN;
  const cpuSec = cpuMatch ? Number(cpuMatch[1]) : NaN;
  return {
    looksValid: true,
    rssMb: Number.isFinite(rssBytes) ? Number((rssBytes / (1024 * 1024)).toFixed(1)) : undefined,
    cpuSeconds: Number.isFinite(cpuSec) ? Number(cpuSec.toFixed(2)) : undefined,
  };
}

export function parseDockerStatsMemMb(memUsageRaw: string): number | undefined {
  const firstPart = String(memUsageRaw || '').split('/')[0]?.trim() ?? '';
  const m = firstPart.match(/^([0-9.]+)\s*(B|KiB|KB|MiB|MB|GiB|GB)$/i);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return undefined;
  const unit = m[2].toLowerCase();
  if (unit === 'gib' || unit === 'gb') return Number((val * 1024).toFixed(1));
  if (unit === 'kib' || unit === 'kb') return Number((val / 1024).toFixed(1));
  if (unit === 'b') return Number((val / (1024 * 1024)).toFixed(2));
  return Number(val.toFixed(1));
}

export function parseDockerStatsLine(line: string): {
  cpuPct?: number;
  memMb?: number;
  memPct?: number;
} {
  try {
    const parsed = JSON.parse(line) as {
      CPUPerc?: string;
      MemUsage?: string;
      MemPerc?: string;
    };
    const cpuNum = parseFloat(String(parsed.CPUPerc ?? '').replace('%', ''));
    const memPctNum = parseFloat(String(parsed.MemPerc ?? '').replace('%', ''));
    const memMb = parsed.MemUsage ? parseDockerStatsMemMb(parsed.MemUsage) : undefined;
    return {
      cpuPct: Number.isFinite(cpuNum) ? Number(cpuNum.toFixed(1)) : undefined,
      memMb,
      memPct: Number.isFinite(memPctNum) ? Number(memPctNum.toFixed(1)) : undefined,
    };
  } catch {
    return {};
  }
}

export interface ResourceCollector {
  init: () => Promise<void>;
  sampleTick: () => { cpuPct?: number; memMb?: number; memPct?: number } | undefined;
  finalize: () => Promise<ResourceTelemetrySummary | undefined>;
}

export function createResourceTelemetryCollector(params: {
  targetUrl: string;
  allowlist: string[];
  containerName?: string;
  signal?: AbortSignal;
}): ResourceCollector {
  let detectedContainer = params.containerName?.trim() || undefined;
  let prometheusAvailable = false;
  let metricsUrl: string | undefined;
  let dockerBin: string | undefined;
  let lastPollMs = 0;
  let inFlight: Promise<void> | null = null;
  let lastTick: { cpuPct?: number; memMb?: number; memPct?: number } | undefined;

  let peakCpuPct: number | undefined;
  let peakMemMb: number | undefined;
  let peakMemPct: number | undefined;
  let latestRssMb: number | undefined;
  let sampleCount = 0;

  const init = async () => {
    const parsed = assertUrlAllowed(params.targetUrl, params.allowlist);
    dockerBin = resolveDockerBinary();

    if (!detectedContainer && ['localhost', '127.0.0.1'].includes(parsed.hostname.toLowerCase())) {
      const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      try {
        const { stdout } = await execFileAsync(
          dockerBin,
          ['ps', '--format', '{{.Names}}\t{{.Ports}}'],
          { windowsHide: true, timeout: 2500 }
        );
        for (const row of stdout.split(/\r?\n/)) {
          const [name, ports] = row.split('\t');
          if (!name || name.startsWith('vibebreaker-browser')) continue;
          if (ports && new RegExp(`:${targetPort}->`).test(ports)) {
            detectedContainer = name.trim();
            break;
          }
        }
      } catch {
        // Docker not running or unreachable; continue cleanly
      }
    }

    try {
      const candidate = new URL('/metrics', parsed.origin).toString();
      const res = await fetch(candidate, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const body = await res.text();
        const check = parsePrometheusMetricsText(body);
        if (check.looksValid) {
          prometheusAvailable = true;
          metricsUrl = candidate;
          if (check.rssMb !== undefined) latestRssMb = check.rssMb;
        }
      }
    } catch {
      // /metrics absent or non-Prometheus; silent fallback
    }
  };

  const pollOnce = async () => {
    if (params.signal?.aborted) return;
    const sample: { cpuPct?: number; memMb?: number; memPct?: number } = {};

    if (detectedContainer && /^[a-zA-Z0-9_.-]+$/.test(detectedContainer) && dockerBin) {
      try {
        const { stdout } = await execFileAsync(
          dockerBin,
          ['stats', '--no-stream', '--format', '{{json .}}', detectedContainer],
          { windowsHide: true, timeout: 3000 }
        );
        const firstLine = stdout.trim().split(/\r?\n/)[0];
        if (firstLine) {
          const parsedStats = parseDockerStatsLine(firstLine);
          sample.cpuPct = parsedStats.cpuPct;
          sample.memMb = parsedStats.memMb;
          sample.memPct = parsedStats.memPct;
          if (parsedStats.cpuPct !== undefined) {
            peakCpuPct = Math.max(peakCpuPct ?? 0, parsedStats.cpuPct);
          }
          if (parsedStats.memMb !== undefined) {
            peakMemMb = Math.max(peakMemMb ?? 0, parsedStats.memMb);
          }
          if (parsedStats.memPct !== undefined) {
            peakMemPct = Math.max(peakMemPct ?? 0, parsedStats.memPct);
          }
        }
      } catch {
        // transient docker stats error
      }
    }

    if (prometheusAvailable && metricsUrl) {
      try {
        const res = await fetch(metricsUrl, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          const parsedProm = parsePrometheusMetricsText(await res.text());
          if (parsedProm.rssMb !== undefined) {
            latestRssMb = parsedProm.rssMb;
            if (sample.memMb === undefined) {
              sample.memMb = parsedProm.rssMb;
              peakMemMb = Math.max(peakMemMb ?? 0, parsedProm.rssMb);
            }
          }
        }
      } catch {
        // transient scrape error
      }
    }

    if (sample.cpuPct !== undefined || sample.memMb !== undefined || sample.memPct !== undefined) {
      lastTick = sample;
      sampleCount += 1;
    }
  };

  const sampleTick = () => {
    const now = Date.now();
    if ((detectedContainer || prometheusAvailable) && !inFlight && now - lastPollMs >= 1300) {
      lastPollMs = now;
      inFlight = pollOnce().finally(() => {
        inFlight = null;
      });
    }
    return lastTick;
  };

  const finalize = async (): Promise<ResourceTelemetrySummary | undefined> => {
    if (inFlight) {
      await Promise.race([inFlight, new Promise((r) => setTimeout(r, 1500))]);
    }
    if (!detectedContainer && !prometheusAvailable && sampleCount === 0) {
      return undefined;
    }
    return {
      ...(detectedContainer ? { containerName: detectedContainer } : {}),
      prometheusScraped: prometheusAvailable,
      ...(peakCpuPct !== undefined ? { peakCpuPct } : {}),
      ...(peakMemMb !== undefined ? { peakMemMb } : {}),
      ...(peakMemPct !== undefined ? { peakMemPct } : {}),
      ...(latestRssMb !== undefined ? { processRssMb: latestRssMb } : {}),
      sampleCount,
    };
  };

  return { init, sampleTick, finalize };
}

export async function runSlowUxProbe(params: {
  targetUrl: string;
  allowlist: string[];
  browserRunnerUrl: string;
  signal?: AbortSignal;
  emit?: (event: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void;
}): Promise<SlowUxProbeResult> {
  assertUrlAllowed(params.targetUrl, params.allowlist);
  const base = params.browserRunnerUrl.replace(/\/+$/, '');

  params.emit?.({
    plane: 'muscle',
    actor: 'Browser Agent',
    kind: 'executor_start',
    testCaseId: 'population_sim_ux',
    message: `Running Slow-3G + offline-reconnect UX probe on ${params.targetUrl} during load`,
  });

  const startRes = await fetch(`${base}/simulate-ux`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-aether-check': 'simulate-ux',
    },
    body: JSON.stringify({ targetUrl: params.targetUrl }),
    signal: params.signal,
  });

  if (!startRes.ok) {
    const text = await startRes.text().catch(() => '');
    throw new Error(`Slow-3G UX probe failed to start (${startRes.status}): ${text.slice(0, 160)}`);
  }

  const { jobId } = (await startRes.json()) as { jobId?: string };
  if (!jobId) throw new Error('Browser runner returned no simulate-ux jobId.');

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (params.signal?.aborted) {
      await fetch(`${base}/simulate-ux/${encodeURIComponent(jobId)}/abort`, {
        method: 'POST',
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
      throw new Error('Slow-3G UX probe aborted.');
    }

    const pollRes = await fetch(`${base}/simulate-ux/${encodeURIComponent(jobId)}`, {
      cache: 'no-store',
      signal: params.signal,
    });
    if (!pollRes.ok) throw new Error(`Slow-3G UX probe poll failed (${pollRes.status}).`);

    const job = (await pollRes.json()) as {
      phase: 'running' | 'passed' | 'failed';
      error?: string;
      result?: SlowUxProbeResult;
    };

    if (job.phase === 'failed') {
      throw new Error(job.error || 'Slow-3G UX probe crashed.');
    }
    if (job.phase === 'passed' && job.result) {
      if (job.result.screenshotBase64) {
        params.emit?.({
          plane: 'muscle',
          actor: 'Browser Agent',
          kind: 'browser_frame',
          testCaseId: 'population_sim_ux',
          message: job.result.summary,
          data: { imageDataUrl: job.result.screenshotBase64 },
        });
      }
      params.emit?.({
        plane: 'muscle',
        actor: 'Browser Agent',
        kind: 'executor_result',
        testCaseId: 'population_sim_ux',
        message: job.result.summary,
      });
      return job.result;
    }

    await new Promise((r) => setTimeout(r, 600));
  }

  throw new Error('Slow-3G UX probe timed out.');
}
