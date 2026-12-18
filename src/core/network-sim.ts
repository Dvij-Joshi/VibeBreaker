import crypto from 'node:crypto';
import { assertUrlAllowed } from './safety.js';
import type { NetworkProfileId, NetworkProfileSpec } from '../shared/types.js';

export const NETWORK_PROFILES: Record<NetworkProfileId, NetworkProfileSpec> = {
  fiber_wifi: {
    id: 'fiber_wifi',
    label: 'Fiber Wi-Fi (10ms)',
    port: 18081,
    latencyMs: 10,
    jitterMs: 2,
  },
  average_mobile: {
    id: 'average_mobile',
    label: '4G Mobile (100ms · 5 Mbps)',
    port: 18082,
    latencyMs: 100,
    jitterMs: 30,
    bandwidthKBps: 640,
  },
  slow_3g: {
    id: 'slow_3g',
    label: 'Slow 3G (400ms · 500 Kbps)',
    port: 18083,
    latencyMs: 400,
    jitterMs: 80,
    bandwidthKBps: 64,
    slicerAvgBytes: 256,
  },
  flaky_drop: {
    id: 'flaky_drop',
    label: 'Flaky Drop (550ms · Slicer + Slow Close)',
    port: 18084,
    latencyMs: 550,
    jitterMs: 150,
    slicerAvgBytes: 180,
    slowCloseMs: 250,
  },
};

export interface ManagedToxiproxySession {
  active: boolean;
  proxyHosts: Partial<Record<NetworkProfileId, string>>;
  hostProxyUrls: Partial<Record<NetworkProfileId, string>>;
  createdProxies: string[];
  reason?: string;
  cleanup: () => Promise<void>;
}

export function toDockerUpstreamHostPort(rawUrl: string): {
  isHttp: boolean;
  dockerHostPort: string;
} {
  const parsed = new URL(rawUrl);
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  const port = parsed.port || defaultPort;
  const host = parsed.hostname.toLowerCase();
  const mappedHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)
    ? 'host.docker.internal'
    : parsed.hostname;
  return {
    isHttp: parsed.protocol === 'http:',
    dockerHostPort: `${mappedHost}:${port}`,
  };
}

export async function openManagedToxiproxySession(params: {
  targetUrl: string;
  allowlist: string[];
  toxiproxyAdminUrl?: string;
  proxyHostnameInDocker?: string;
  signal?: AbortSignal;
}): Promise<ManagedToxiproxySession> {
  assertUrlAllowed(params.targetUrl, params.allowlist);

  const { isHttp, dockerHostPort } = toDockerUpstreamHostPort(params.targetUrl);
  if (!isHttp) {
    return {
      active: false,
      proxyHosts: {},
      hostProxyUrls: {},
      createdProxies: [],
      reason: 'Per-tier Toxiproxy HTTP proxying skipped for HTTPS targets; using direct TLS.',
      cleanup: async () => {},
    };
  }

  const adminUrl = (params.toxiproxyAdminUrl || 'http://127.0.0.1:8474').replace(/\/+$/, '');
  const proxyHostInDocker = params.proxyHostnameInDocker || 'toxiproxy';

  try {
    const verRes = await fetch(`${adminUrl}/version`, {
      signal: params.signal ? AbortSignal.any([params.signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500),
    });
    if (!verRes.ok) {
      return {
        active: false,
        proxyHosts: {},
        hostProxyUrls: {},
        createdProxies: [],
        reason: `Toxiproxy admin API returned HTTP ${verRes.status}`,
        cleanup: async () => {},
      };
    }
  } catch (err) {
    return {
      active: false,
      proxyHosts: {},
      hostProxyUrls: {},
      createdProxies: [],
      reason: `Toxiproxy unavailable: ${err instanceof Error ? err.message : String(err)}`,
      cleanup: async () => {},
    };
  }

  // Reclaim any orphaned simulation proxies from earlier aborted runs
  const simPorts = new Set(Object.values(NETWORK_PROFILES).map((p) => String(p.port)));
  try {
    const existingRes = await fetch(`${adminUrl}/proxies`, { signal: AbortSignal.timeout(2500) });
    if (existingRes.ok) {
      const existing = (await existingRes.json()) as Record<string, { name?: string; listen?: string }>;
      for (const [name, spec] of Object.entries(existing)) {
        const listenPort = String(spec?.listen ?? '').split(':').pop() ?? '';
        if (name.startsWith('vb_sim_') || simPorts.has(listenPort)) {
          await fetch(`${adminUrl}/proxies/${encodeURIComponent(name)}`, {
            method: 'DELETE',
            signal: AbortSignal.timeout(2000),
          }).catch(() => {});
        }
      }
    }
  } catch {
    // non-fatal cleanup attempt
  }

  const suffix = crypto.randomBytes(4).toString('hex');
  const createdProxies: string[] = [];
  const proxyHosts: Partial<Record<NetworkProfileId, string>> = {};
  const hostProxyUrls: Partial<Record<NetworkProfileId, string>> = {};
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await Promise.all(
      createdProxies.map((proxyName) =>
        fetch(`${adminUrl}/proxies/${encodeURIComponent(proxyName)}`, {
          method: 'DELETE',
          signal: AbortSignal.timeout(2000),
        }).catch(() => {})
      )
    );
  };

  const onAbort = () => {
    void cleanup();
  };
  params.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (const profile of Object.values(NETWORK_PROFILES)) {
      if (params.signal?.aborted) break;
      const proxyName = `vb_sim_${suffix}_${profile.id}`;
      const createRes = await fetch(`${adminUrl}/proxies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: proxyName,
          listen: `0.0.0.0:${profile.port}`,
          upstream: dockerHostPort,
          enabled: true,
        }),
        signal: AbortSignal.timeout(3000),
      });
      if (!createRes.ok) {
        const msg = await createRes.text().catch(() => '');
        throw new Error(`Failed to create Toxiproxy proxy ${proxyName}: ${createRes.status} ${msg}`);
      }
      createdProxies.push(proxyName);

      const attachToxic = async (name: string, type: string, attributes: Record<string, number>) => {
        const tRes = await fetch(`${adminUrl}/proxies/${encodeURIComponent(proxyName)}/toxics`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, type, stream: 'downstream', attributes }),
          signal: AbortSignal.timeout(3000),
        });
        if (!tRes.ok) {
          throw new Error(`Failed to attach toxic ${type} on ${proxyName}: ${tRes.status}`);
        }
      };

      await attachToxic(`${proxyName}_latency`, 'latency', {
        latency: profile.latencyMs,
        jitter: profile.jitterMs,
      });

      if (profile.bandwidthKBps) {
        await attachToxic(`${proxyName}_bw`, 'bandwidth', { rate: profile.bandwidthKBps });
      }
      if (profile.slicerAvgBytes) {
        await attachToxic(`${proxyName}_slicer`, 'slicer', {
          average_size: profile.slicerAvgBytes,
          size_variation: 64,
          delay: 4500,
        });
      }
      if (profile.slowCloseMs) {
        await attachToxic(`${proxyName}_slowclose`, 'slow_close', { delay: profile.slowCloseMs });
      }

      proxyHosts[profile.id] = `http://${proxyHostInDocker}:${profile.port}`;
      hostProxyUrls[profile.id] = `http://127.0.0.1:${profile.port}`;
    }

    return {
      active: createdProxies.length > 0,
      proxyHosts,
      hostProxyUrls,
      createdProxies,
      cleanup: async () => {
        params.signal?.removeEventListener('abort', onAbort);
        await cleanup();
      },
    };
  } catch (err) {
    params.signal?.removeEventListener('abort', onAbort);
    await cleanup();
    return {
      active: false,
      proxyHosts: {},
      hostProxyUrls: {},
      createdProxies: [],
      reason: err instanceof Error ? err.message : String(err),
      cleanup: async () => {},
    };
  }
}

