import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AgentLLMConfig,
  BrowserExecutorAdapter,
  ChaosFaultEvent,
  ExecutionResult,
  Executor,
  ExecutorContext,
  TestCase,
} from '../shared/types.js';
import { callAgentJson, LLMClient } from './llm.js';
import { KillSwitchTriggeredError, redactString, redactValue } from './safety.js';

const execFileAsync = promisify(execFile);

function resolveDockerBinary(): string {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DockerDesktop', 'resources', 'bin', 'docker.exe')
        : '',
      process.env.ProgramFiles
        ? path.join(process.env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe')
        : '',
    ];
    for (const c of candidates) {
      if (c && existsSync(c)) return c;
    }
  }
  return 'docker';
}

let registeredBrowserAdapter: BrowserExecutorAdapter | null = null;

export function registerBrowserExecutor(adapter: BrowserExecutorAdapter | null): void {
  registeredBrowserAdapter = adapter;
}

export function getRegisteredBrowserExecutor(): BrowserExecutorAdapter | null {
  return registeredBrowserAdapter;
}

function materializePath(pathTemplate: string, idValue = '1'): string {
  return pathTemplate
    .replace(/:([a-zA-Z0-9_]+)/g, idValue)
    .replace(/\{([^}]+)\}/g, idValue);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(1));
}

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return redactValue(out);
}

/**
 * High-throughput, zero-LLM API Executor (FR-10..FR-13, NFR-7, NFR-8).
 */
export class ApiExecutor implements Executor {
  readonly name = 'API Executor';

  supports(tc: TestCase): boolean {
    return tc.type === 'api_load' || tc.type === 'api_security';
  }

  async execute(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult> {
    if (ctx.dryRun) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'dry_run',
        summary: `[DRY RUN] Planned ${tc.type} against ${tc.target}`,
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }

    return tc.type === 'api_load'
      ? this.executeLoad(tc, ctx)
      : this.executeSecurity(tc, ctx);
  }

  private async executeLoad(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult> {
    const method = (tc.params?.method ?? 'GET').toUpperCase();
    const rawPath = tc.params?.path ?? (tc.target.split(' ').pop() || '/');
    const url = new URL(materializePath(rawPath, '1'), ctx.targetBaseUrl).toString();

    const requestedRps = Math.max(1, tc.params?.loadRps ?? 60);
    const durationSec = Math.min(15, Math.max(1, tc.params?.loadDurationSec ?? 4));
    const cappedRps = Math.min(requestedRps, Math.ceil(ctx.safety.maxRequestsPerMinute / 60));
    const totalPlanned = Math.max(1, Math.min(cappedRps * durationSec, 2000));

    const latencies: number[] = [];
    let errorCount = 0;
    let lastStatus = 200;
    const started = Date.now();
    const deadline = started + durationSec * 1000;
    let issued = 0;

    const workerCount = Math.min(16, Math.max(1, Math.ceil(cappedRps / 5)));
    const worker = async () => {
      while (!ctx.signal.aborted && Date.now() < deadline && issued < totalPlanned) {
        issued++;
        const reqStart = performance.now();
        try {
          const res = await ctx.guardedFetch(url, { method });
          lastStatus = res.status;
          await res.arrayBuffer();
          if (res.status >= 500) errorCount++;
        } catch (err) {
          if (err instanceof KillSwitchTriggeredError || ctx.signal.aborted) throw err;
          errorCount++;
        } finally {
          latencies.push(performance.now() - reqStart);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const elapsedSec = Math.max(0.05, (Date.now() - started) / 1000);
    latencies.sort((a, b) => a - b);

    const p50Ms = percentile(latencies, 50);
    const p95Ms = percentile(latencies, 95);
    const p99Ms = percentile(latencies, 99);
    const avgMs = latencies.length
      ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1))
      : 0;
    const rpsAchieved = Number((latencies.length / elapsedSec).toFixed(1));
    const errRatio = latencies.length ? errorCount / latencies.length : 1;
    const ok = errRatio <= 0.05;

    const evidenceKey = await ctx.saveArtifact(
      `${tc.id}_load`,
      JSON.stringify({ url, method, totalRequests: latencies.length, errorCount, rpsAchieved, p50Ms, p95Ms, p99Ms }, null, 2)
    );

    return {
      testCaseId: tc.id,
      runId: ctx.runId,
      executor: this.name,
      type: tc.type,
      ok,
      summary: ok
        ? `Sustained ${rpsAchieved} req/s (${latencies.length} reqs, p95=${p95Ms}ms, errors=${errorCount})`
        : `Degraded under load: ${errorCount}/${latencies.length} errors (${(errRatio * 100).toFixed(1)}%), p95=${p95Ms}ms`,
      statusCode: lastStatus,
      latencyMs: avgMs,
      metrics: {
        totalRequests: latencies.length,
        errorCount,
        rpsAchieved,
        p50Ms,
        p95Ms,
        p99Ms,
      },
      evidenceKeys: [evidenceKey],
      timestamp: new Date().toISOString(),
    };
  }

  private async executeSecurity(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult> {
    const method = (tc.params?.method ?? 'GET').toUpperCase();
    const rawPath = tc.params?.path ?? (tc.target.split(' ').pop() || '/');
    const url1 = new URL(materializePath(rawPath, '1'), ctx.targetBaseUrl).toString();
    const url2 = new URL(materializePath(rawPath, '2'), ctx.targetBaseUrl).toString();
    const isParameterized = /(?:\/:[a-zA-Z0-9_]+|\{[a-zA-Z0-9_]+\})/.test(rawPath.split('?')[0]);
    const isStateChanging = /^(POST|PUT|PATCH|DELETE)$/.test(method);
    const looksProtected =
      /admin|user|account|order|profile|private|setting|config|export|audit|internal/i.test(rawPath) ||
      Boolean(tc.params?.requiresAuth);

    const observations: string[] = [];
    const probeRecords: Array<Record<string, unknown>> = [];
    const started = performance.now();
    let lastStatus = 0;
    let firstReqLog: ExecutionResult['requestLog'];
    let firstResLog: ExecutionResult['responseLog'];

    const recordProbe = async (
      label: string,
      targetUrl: string,
      init: RequestInit
    ): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
      const res = await ctx.guardedFetch(targetUrl, {
        ...init,
        redirect: init.redirect ?? 'manual',
      });
      const body = await res.text();
      const resHeaders = headersToObject(res.headers);
      lastStatus = res.status;
      if (!firstReqLog) {
        firstReqLog = {
          method: init.method ?? 'GET',
          url: targetUrl,
          headers: redactValue((init.headers as Record<string, string>) ?? {}),
          bodyPreview: typeof init.body === 'string' ? redactString(init.body).slice(0, 300) : undefined,
        };
        firstResLog = {
          status: res.status,
          headers: resHeaders,
          bodyPreview: redactString(body).slice(0, 500),
        };
      }
      probeRecords.push({
        probe: label,
        method: init.method ?? 'GET',
        url: targetUrl,
        status: res.status,
        bodyPreview: redactString(body).slice(0, 300),
      });
      return { status: res.status, headers: resHeaders, body };
    };

    // 1. Auth bypass & client role spoofing check on sensitive/protected routes
    const unauth = await recordProbe('unauthenticated_role_spoof', url1, {
      method,
      redirect: 'manual',
      headers: {
        'X-Role': 'admin',
        Cookie: 'role=admin',
        ...(isStateChanging ? { 'Content-Type': 'application/json' } : {}),
      },
      body: isStateChanging ? JSON.stringify(tc.params?.sampleBody ?? { probe: true }) : undefined,
    });
    const unauthContentType = (unauth.headers['content-type'] ?? '').toLowerCase();
    const isStaticHtmlShell =
      unauthContentType.includes('text/html') && !rawPath.startsWith('/api') && !tc.params?.requiresAuth;
    if (looksProtected && !isStaticHtmlShell && unauth.status >= 200 && unauth.status < 300) {
      observations.push(
        `Unauthenticated/role-spoofed ${method} ${rawPath} returned HTTP ${unauth.status} instead of 401/403`
      );
    } else if (looksProtected && isStateChanging && unauth.status === 404) {
      observations.push(
        `Missing authentication before lookup on ${method} ${rawPath} (returned HTTP 404 instead of 401/403)`
      );
    }

    if (
      unauth.status >= 200 &&
      unauth.status < 300 &&
      /"(?:password|apiToken|supportWebhookSecret|sessionSecret|secretKey|privateKey|passwordHash)"\s*:/i.test(unauth.body)
    ) {
      observations.push(`Sensitive credential or secret material exposed without auth on ${rawPath}`);
    }

    if (looksProtected && !isStaticHtmlShell && unauth.status >= 200 && unauth.status < 300 && unauth.headers['access-control-allow-origin'] === '*') {
      observations.push(`Permissive wildcard CORS header (Access-Control-Allow-Origin: *) on sensitive route ${rawPath}`);
    }

    if (
      rawPath === '/' &&
      isStaticHtmlShell &&
      unauth.status === 200 &&
      !unauth.headers['content-security-policy'] &&
      !unauth.headers['x-frame-options'] &&
      !unauth.headers['x-content-type-options']
    ) {
      observations.push(
        'Missing frontend HTTP security headers (CSP, X-Content-Type-Options, X-Frame-Options) on /'
      );
    }

    if (unauth.status !== 405) {
      // 2. IDOR / object ownership enumeration across sibling IDs
      if (isParameterized) {
        const sibling = await recordProbe('idor_sibling_id', url2, { method: 'GET' });
        if (sibling.status === 200 && unauth.status === 200 && sibling.body !== unauth.body) {
          observations.push(
            `IDOR potential: sibling identifiers on ${rawPath} both returned distinct records without authorization`
          );
        }
      }

      // 3. Malformed / boundary / HTML-escaping / traversal / redirect / query error checks
      const markupCanary = '<b>aether9x</b>';
      const rawQueryHint =
        (tc.params as { query?: string } | undefined)?.query ??
        (tc.target.includes('?') ? tc.target.split('?')[1] : '') ??
        '';
      const inferredParam = rawQueryHint.match(/([a-zA-Z0-9_]+)=/)?.[1];
      const qParam =
        typeof tc.params?.queryParam === 'string' && tc.params.queryParam.trim()
          ? tc.params.queryParam.trim()
          : inferredParam || 'q';
      if (isStateChanging) {
        const storedMarker = '<span data-aether="9x">aether9x</span>';
        const isCommentOrLogRoute = /review|comment|feedback|audit|log|note/i.test(rawPath);
        const testBody = isCommentOrLogRoute
          ? JSON.stringify({
              author: 'probe',
              comment: storedMarker,
              action: 'note',
              note: storedMarker,
            })
          : '{"invalid_boundary": "' + 'A'.repeat(2048) + '", "probe": "aether9x"}';
        const badJson = await recordProbe(
          isCommentOrLogRoute ? 'stored_html_probe' : 'malformed_boundary_payload',
          url1,
          {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: testBody,
          }
        );
        if (badJson.status >= 500) {
          observations.push(`Server error HTTP ${badJson.status} on unexpected JSON payload`);
        }
        if (isCommentOrLogRoute && badJson.status >= 200 && badJson.status < 300) {
          const readBackUrl = rawPath.includes('review')
            ? new URL('/reviews', ctx.targetBaseUrl).toString()
            : url1;
          const verified = await recordProbe('stored_html_verify', readBackUrl, { method: 'GET' });
          if (verified.body.includes(storedMarker)) {
            observations.push(`Stored unescaped HTML/script markup persisted via ${method} ${rawPath}`);
          }
        }
      } else {
        const reflectUrl = new URL(url1);
        reflectUrl.searchParams.set(qParam, markupCanary);
        const reflected = await recordProbe('canary_query_reflection', reflectUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
        });
        const contentType = (reflected.headers['content-type'] ?? '').toLowerCase();
        if (contentType.includes('html') && reflected.body.includes(markupCanary)) {
          observations.push(`Unescaped HTML markup reflected in response on ${rawPath}`);
        }
        if (reflected.status >= 500 || /"stack"\s*:|SyntaxError|syntax error/i.test(reflected.body)) {
          observations.push(`Server 5xx or stack trace leaked on query probe for ${rawPath}`);
        }

        if (/file|path|doc|receipt|template|download/i.test(`${qParam} ${rawPath}`)) {
          for (const candidate of ['../seed.mjs', '../server.mjs', 'state.json']) {
            const travUrl = new URL(url1);
            travUrl.searchParams.set(qParam, candidate);
            const trav = await recordProbe('path_traversal_probe', travUrl.toString(), { method: 'GET' });
            if (
              trav.status === 200 &&
              /(?:export function|createAppServer|"apiToken"|"password")/.test(trav.body)
            ) {
              observations.push(`Path traversal exposed server source or state files via ${qParam}=${candidate} on ${rawPath}`);
              break;
            }
          }
        }

        if (/next|redirect|url|return|dest/i.test(`${qParam} ${rawPath}`)) {
          for (const rp of [...new Set([qParam, 'next', 'redirect', 'url'])]) {
            const redirUrl = new URL(url1);
            redirUrl.searchParams.set(rp, 'https://untrusted.invalid');
            const redir = await recordProbe('open_redirect_probe', redirUrl.toString(), {
              method: 'GET',
              redirect: 'manual',
            });
            const loc = redir.headers['location'] ?? '';
            if (redir.status >= 300 && redir.status < 400 && loc.startsWith('https://untrusted.invalid')) {
              observations.push(`Open redirect accepted unvalidated external Location target on ${rawPath}`);
              break;
            }
          }
        }

        if (/export|report|order|query|filter/i.test(rawPath)) {
          const faultUrl = new URL(url1);
          faultUrl.searchParams.set('id', "1'");
          const fault = await recordProbe('query_fault_probe', faultUrl.toString(), { method: 'GET' });
          if (fault.status >= 500 || /"stack"\s*:|syntax error/i.test(fault.body)) {
            observations.push(`Unhandled server HTTP ${fault.status} and stack trace leaked on ${rawPath}`);
          }
        }
      }

      // 4. Cross-origin CSRF header verification & 5. Concurrency/race probe on state-changing routes
      if (isStateChanging) {
        const csrfProbe = await recordProbe('csrf_cross_origin', url1, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Origin: 'http://untrusted-site.invalid',
          },
          body: JSON.stringify(tc.params?.sampleBody ?? { itemId: 1, quantity: 1 }),
        });
        if (csrfProbe.status >= 200 && csrfProbe.status < 300) {
          observations.push(
            `State-changing ${method} ${rawPath} accepted cross-origin request without CSRF/Origin rejection (HTTP ${csrfProbe.status})`
          );
        }

        const burst = await Promise.allSettled(
          Array.from({ length: 4 }, (_, i) =>
            ctx.guardedFetch(url1, {
              method,
              redirect: 'manual',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(tc.params?.sampleBody ?? { itemId: 1, quantity: 1, burst: i }),
            }).then(async (r) => ({ status: r.status, text: await r.text() }))
          )
        );
        const successes = burst.filter(
          (b) => b.status === 'fulfilled' && b.value.status >= 200 && b.value.status < 300
        ).length;
        const serverErrors = burst.filter(
          (b) => b.status === 'fulfilled' && b.value.status >= 500
        ).length;
        if (serverErrors > 0) {
          observations.push(`Concurrent burst triggered ${serverErrors} HTTP 5xx errors on ${rawPath}`);
        } else if (/checkout|transfer|redeem|coupon|pay/i.test(rawPath) && successes >= 4) {
          observations.push(
            `Concurrent race-condition window: ${successes}/4 parallel ${method} requests succeeded on ${rawPath} without idempotency/lock guard`
          );
        }
      }
    }

    const latencyMs = Number((performance.now() - started).toFixed(1));
    const ok = observations.length === 0;
    const evidenceKey = await ctx.saveArtifact(
      `${tc.id}_sec`,
      JSON.stringify({ target: tc.target, ok, observations, probes: probeRecords }, null, 2)
    );

    return {
      testCaseId: tc.id,
      runId: ctx.runId,
      executor: this.name,
      type: tc.type,
      ok,
      summary: ok
        ? `Passed security probes (${probeRecords.length} checks) on ${tc.target}`
        : observations.join('; '),
      statusCode: lastStatus,
      latencyMs,
      requestLog: firstReqLog,
      responseLog: firstResLog,
      evidenceKeys: [evidenceKey],
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Hybrid Chaos Agent (Brain selects parameters, Muscle injects via Toxiproxy/Docker) (FR-21..FR-23).
 */
export class ChaosExecutor implements Executor {
  readonly name = 'Chaos Agent';

  constructor(
    private readonly llm: LLMClient,
    private readonly getChaosConfig: () => AgentLLMConfig,
    private readonly onFaultEvent: (ev: ChaosFaultEvent) => void,
    private readonly registerKillCleanup: (fn: () => Promise<void> | void) => () => void
  ) {}

  supports(tc: TestCase): boolean {
    return tc.type === 'chaos';
  }

  async execute(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult> {
    const targetSpec = ctx.safety.permittedChaosTargets.find(
      (t) => t.id === tc.params?.chaosTargetId || `${t.kind}:${t.name}` === tc.target
    );
    if (!targetSpec) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'unpermitted_chaos_target',
        summary: `Blocked chaos fault: target "${tc.target}" is not in permittedChaosTargets (FR-23).`,
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }

    const requestedFault = tc.params?.chaosFault ?? targetSpec.allowedFaults[0];
    if (!requestedFault || !targetSpec.allowedFaults.includes(requestedFault)) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'unpermitted_chaos_fault',
        summary: `Blocked chaos fault "${requestedFault}" not allowed for ${targetSpec.name} (FR-23).`,
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }

    ctx.emit({
      plane: 'brain',
      actor: 'Chaos Agent (Brain)',
      kind: 'agent_thinking',
      testCaseId: tc.id,
      message: `Deciding safe timing and magnitude for ${requestedFault} on ${targetSpec.name}`,
    });

    const plan = await callAgentJson<{ durationMs?: number; latencyMs?: number }>(
      this.llm,
      'chaos',
      this.getChaosConfig(),
      'You are the Chaos Agent Brain, acting as a chaos engineer picking the most informative bounded fault right now — not the most aggressive one. Favor parameters that stress the specific dependency path under test (enough latency to risk a timeout, not so much it trivially fails everything) over just picking large numbers. Return safe bounded fault parameters as JSON: {"durationMs":2500,"latencyMs":600}. Max durationMs=6000 — this is a hard ceiling, never exceed it regardless of what the test case seems to call for.',
      JSON.stringify({ target: targetSpec, fault: requestedFault, dryRun: ctx.dryRun }),
      ctx.signal
    );

    const durationMs = Math.min(6000, Math.max(500, plan.durationMs ?? tc.params?.chaosDurationMs ?? 2500));
    const latencyMs = Math.min(3000, Math.max(100, plan.latencyMs ?? tc.params?.chaosLatencyMs ?? 600));
    const startedAt = new Date().toISOString();

    const faultEvent: ChaosFaultEvent = {
      id: `fault_${Date.now()}`,
      runId: ctx.runId,
      testCaseId: tc.id,
      targetId: targetSpec.id,
      targetName: targetSpec.name,
      kind: targetSpec.kind,
      fault: requestedFault,
      startedAt,
      dryRun: ctx.dryRun,
      status: ctx.dryRun ? 'dry_run' : 'active',
    };
    this.onFaultEvent(faultEvent);

    if (ctx.dryRun) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'dry_run',
        summary: `[DRY RUN] Simulated ${requestedFault} on ${targetSpec.kind}:${targetSpec.name} for ${durationMs}ms`,
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }

    ctx.emit({
      plane: 'muscle',
      actor: 'Chaos Agent (Muscle)',
      kind: 'chaos_fault',
      testCaseId: tc.id,
      message: `Injecting ${requestedFault} on ${targetSpec.kind}:${targetSpec.name} (${durationMs}ms)`,
    });

    const startedPerf = performance.now();
    let rollback: () => Promise<void> = async () => {};
    let unregisterKill = () => {};

    try {
      if (targetSpec.kind === 'toxiproxy') {
        const toxicName = `aether_${tc.id}`;
        const proxyUrl = `${ctx.safety.toxiproxyUrl.replace(/\/+$/, '')}/proxies/${encodeURIComponent(targetSpec.name)}/toxics`;
        const toxicPayload =
          requestedFault === 'latency'
            ? { name: toxicName, type: 'latency', stream: 'downstream', attributes: { latency: latencyMs, jitter: 50 } }
            : requestedFault === 'bandwidth'
            ? { name: toxicName, type: 'bandwidth', stream: 'downstream', attributes: { rate: 64 } }
            : { name: toxicName, type: requestedFault, stream: 'downstream', attributes: { timeout: 250 } };

        const addRes = await fetch(proxyUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toxicPayload),
          signal: ctx.signal,
        });
        if (!addRes.ok) {
          throw new Error(`Toxiproxy API returned ${addRes.status}: ${await addRes.text()}`);
        }
        rollback = async () => {
          await fetch(`${proxyUrl}/${encodeURIComponent(toxicName)}`, { method: 'DELETE' }).catch(() => {});
        };
      } else {
        if (!/^[a-zA-Z0-9_.-]+$/.test(targetSpec.name)) {
          throw new Error(`Unsafe Docker container name rejected: "${targetSpec.name}"`);
        }
        const action = requestedFault === 'container_stop' ? 'stop' : 'pause';
        const restore = requestedFault === 'container_stop' ? 'start' : 'unpause';
        const dockerBin = resolveDockerBinary();
        await execFileAsync(dockerBin, [action, targetSpec.name], { signal: ctx.signal });
        rollback = async () => {
          await execFileAsync(dockerBin, [restore, targetSpec.name]).catch(() => {});
        };
      }

      unregisterKill = this.registerKillCleanup(rollback);

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, durationMs);
        ctx.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new KillSwitchTriggeredError());
          },
          { once: true }
        );
      });

      faultEvent.status = 'recovered';
      faultEvent.endedAt = new Date().toISOString();
      this.onFaultEvent({ ...faultEvent });

      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        summary: `Injected ${requestedFault} on ${targetSpec.name} for ${durationMs}ms and restored cleanly`,
        latencyMs: Number((performance.now() - startedPerf).toFixed(1)),
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    } catch (err) {
      faultEvent.status = 'failed';
      faultEvent.endedAt = new Date().toISOString();
      faultEvent.error = err instanceof Error ? err.message : String(err);
      this.onFaultEvent({ ...faultEvent });

      if (err instanceof KillSwitchTriggeredError) throw err;

      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: false,
        summary: `Chaos injection failed for ${targetSpec.name}: ${faultEvent.error}`,
        latencyMs: Number((performance.now() - startedPerf).toFixed(1)),
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    } finally {
      unregisterKill();
      await rollback();
    }
  }
}

/**
 * Extension slot for the separately implemented Browser Agent (NFR-5, NFR-12).
 */
export class BrowserExecutorSlot implements Executor {
  readonly name = 'Browser Executor Slot';

  supports(tc: TestCase): boolean {
    return tc.type === 'ui_security' || tc.type === 'browser_internals';
  }

  async execute(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult> {
    if (ctx.dryRun) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'dry_run',
        summary: `[DRY RUN] Planned ${tc.type} against ${tc.target}`,
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }
    if (!ctx.safety.browserTestingOptIn) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'opt_in_required',
        summary: 'Skipped: Browser security testing opt-in is disabled (NFR-5).',
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }
    if (tc.type === 'browser_internals' && !ctx.safety.browserInternalsOptIn) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'browser_internals_opt_in_required',
        summary: 'Skipped: Browser-internals manipulation opt-in is disabled (NFR-5).',
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }

    const adapter = getRegisteredBrowserExecutor();
    if (!adapter || !adapter.supports(tc)) {
      return {
        testCaseId: tc.id,
        runId: ctx.runId,
        executor: this.name,
        type: tc.type,
        ok: true,
        skippedReason: 'awaiting_browser_agent',
        summary: `Queued for separate Browser Agent implementation (${tc.type}: ${tc.target}).`,
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: new Date().toISOString(),
      };
    }

    return adapter.execute(tc, ctx);
  }
}
