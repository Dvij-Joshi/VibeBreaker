import { setTimeout as delay } from 'node:timers/promises';
import {
  AgentLLMConfig,
  BrowserExecutorAdapter,
  ExecutionResult,
  ExecutorContext,
  TestCase,
} from '../shared/types.js';
import { callAgentJson, LLMClient } from './llm.js';
import { assertUrlAllowed, KillSwitchTriggeredError, redactString, redactValue } from './safety.js';

export const BROWSER_DECISION_PLAN_PROMPT = `You are the Aether-Breaker Browser & DevTools Security Agent. Inspect the live Chrome DevTools snapshot (DOM, forms, hidden/disabled controls, cookies, localStorage/sessionStorage, inline scriptHints, and networkApis) and output up to 8 targeted non-destructive DevTools exploit actions.
Available action tools:
- {"tool":"goto","path":"/admin"}
- {"tool":"unhide_enable","selector":"#hidden-id, [disabled]","andClick":true}
- {"tool":"set_storage","storage":"local","entries":{"key":"value"},"reload":true}
- {"tool":"set_cookie","name":"role","value":"admin","reload":true}
- {"tool":"replay_fetch","method":"POST","path":"/api/...","headers":{"X-Role":"admin"},"body":{"role":"admin"}}
- {"tool":"fill_submit","formSelector":"#review-form","inputs":{"comment":"<span data-qa-xss=\\"1\\">QA-CANARY</span>"}}
- {"tool":"probe_dom_xss","hash":"notice=<span id=\\"qa-hash-xss\\">QA</span>","query":"q=<span id=\\"qa-url-xss\\">QA</span>"}
- {"tool":"click","selector":"button#..."}
- {"tool":"inspect_dom","selector":"#..."}
Scoping rule:
- If testCase.type is "ui_security", stay strictly within testCase.target and testCase.hypothesis (test only that route, search control, or form); do NOT run unrelated storage/cookie tampering, hash DOM XSS, or other endpoints like /api/orders.
- If testCase.type is "browser_internals", aggressively exploit hidden panels, disabled buttons, client-trusted role/feature/promo storage/cookies, DOM hash/banner sinks, and privileged or IDOR replay_fetch endpoints.
Return strict JSON: {"actions":[...]}`;

export const BROWSER_DECISION_JUDGE_PROMPT = `You are verifying DevTools browser exploit results.
Rules:
- ONLY confirm a finding if actionResults prove real impact (e.g. replay_fetch returned 2xx with privileged/tampered data, injectedNodes > 0, or unhide revealed leaked sensitive state).
- Stay strictly within testCase.target scope when testCase.type is "ui_security" — ignore unrelated endpoints or storage/hash side effects outside that control.
- NEVER claim XSS when injectedNodes === 0 (escaped text is safe).
- NEVER claim privilege escalation when server endpoints returned 401 or 403 regardless of UI badge changes.
Return strict JSON: {"done":true,"confirmedFindings":["concise observed flaw..."],"notes":["safe check note..."],"moreActions":[]}`;

export function filterBrowserActionsForScope(
  tc: TestCase,
  rawActions: unknown
): Array<Record<string, unknown>> {
  const list = Array.isArray(rawActions)
    ? rawActions.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
    : [];
  if (tc.type !== 'ui_security') return list;

  const scopeText = `${tc.target} ${tc.hypothesis}`.toLowerCase();
  const targetRouteMatch = tc.target.match(/(\/[a-z0-9_/-]+)/i);
  const targetRoute = targetRouteMatch?.[1]?.toLowerCase() ?? (tc.params?.path && tc.params.path !== '/' ? tc.params.path.toLowerCase() : '');

  return list.filter((act) => {
    const tool = String(act.tool ?? '');
    if (tool === 'set_storage' || tool === 'set_cookie') {
      return /cookie|storage|token|promo|discount|role|admin/i.test(scopeText);
    }
    if (tool === 'probe_dom_xss') {
      return /hash|fragment|banner|notice/i.test(scopeText);
    }
    if (tool === 'replay_fetch' || tool === 'goto') {
      const actPath = String(act.path ?? '').toLowerCase();
      return Boolean(targetRoute && actPath && actPath.includes(targetRoute));
    }
    if (tool === 'fill_submit' && /search/i.test(scopeText)) {
      const sel = String(act.formSelector ?? '').toLowerCase();
      return !sel || sel.includes('search');
    }
    return true;
  });
}

export interface DockerBrowserLogEntry {
  seq?: number;
  timestamp?: string;
  level: 'info' | 'warn' | 'error';
  step: string;
  detail?: string;
}

interface RelayRequestPayload {
  reqId: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

function describeFetchError(err: unknown, url: string): string {
  const errObj = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = errObj?.cause?.code ?? errObj?.code;
  const baseMsg = errObj?.cause?.message ?? errObj?.message ?? String(err);
  if (code === 'ECONNREFUSED') {
    return `Connection refused by ${url} (ECONNREFUSED). Ensure the service is running.`;
  }
  return code ? `${baseMsg} (${code}) on ${url}` : `${baseMsg} on ${url}`;
}

function extractRelayHeaders(headers: Headers): Record<string, string> {
  const clean: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(lower)) return;
    clean[key] = value;
  });
  return clean;
}

export interface DockerBrowserAdapterOptions {
  runnerBaseUrl?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  llm?: LLMClient;
  getDecisionConfig?: () => Promise<AgentLLMConfig> | AgentLLMConfig;
  ensureRunnerReady?: (signal: AbortSignal) => Promise<string | void>;
}

export function createDockerBrowserAdapter(
  options: DockerBrowserAdapterOptions = {}
): BrowserExecutorAdapter {
  const runnerUrl = (options.runnerBaseUrl ?? 'http://127.0.0.1:4179').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const pollIntervalMs = options.pollIntervalMs ?? 300;
  const maxWaitMs = options.maxWaitMs ?? 60_000;
  const llm = options.llm;
  const getDecisionConfig = options.getDecisionConfig;
  const ensureRunnerReady = options.ensureRunnerReady;

  return {
    name: 'Docker Playwright Executor',

    supports(tc: TestCase): boolean {
      return tc.type === 'ui_security' || tc.type === 'browser_internals';
    },

    async execute(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult> {
      const parsedTarget = assertUrlAllowed(ctx.targetBaseUrl, ctx.safety.allowlist);
      const host = parsedTarget.hostname.toLowerCase();
      const relayMode = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      let decisionCfg: AgentLLMConfig | null = null;
      if (llm && getDecisionConfig) {
        try {
          const cfg = await getDecisionConfig();
          if (cfg.provider && cfg.model?.trim() && (cfg.provider === 'local' || cfg.apiKey?.trim())) {
            decisionCfg = cfg;
          }
        } catch {
          decisionCfg = null;
        }
      }
      const interactive =
        Boolean(decisionCfg) &&
        tc.category !== 'functional' &&
        tc.params?.checkMode !== 'functional';
      const started = performance.now();
      let activeRunnerUrl = runnerUrl;
      let jobId: string | null = null;

      const relayAbort = new AbortController();
      const onParentAbort = () => relayAbort.abort();
      ctx.signal.addEventListener('abort', onParentAbort, { once: true });

      const emitLog = (level: 'info' | 'warn' | 'error', step: string, detail?: string) => {
        ctx.emit({
          plane: 'muscle',
          actor: 'Docker Browser Executor',
          kind: 'browser_log',
          testCaseId: tc.id,
          message: detail ? `${step}: ${detail}` : step,
          data: { level, ok: level !== 'error', output: detail },
        });
      };

      const forwardRelayRequest = async (activeJobId: string, req: RelayRequestPayload) => {
        try {
          const body = req.bodyBase64 ? Buffer.from(req.bodyBase64, 'base64') : undefined;
          const upstreamRes = await ctx.guardedFetch(req.url, {
            method: req.method,
            headers: req.headers,
            body: body && !['GET', 'HEAD'].includes(req.method.toUpperCase()) ? body : undefined,
            redirect: 'manual',
            signal: relayAbort.signal,
          });
          const buf = Buffer.from(await upstreamRes.arrayBuffer());
          await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(activeJobId)}/relay-response`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reqId: req.reqId,
              status: upstreamRes.status,
              headers: extractRelayHeaders(upstreamRes.headers),
              bodyBase64: buf.toString('base64'),
            }),
            signal: relayAbort.signal,
          });
        } catch (err) {
          if (relayAbort.signal.aborted || ctx.signal.aborted) return;
          const detail = describeFetchError(err, req.url);
          await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(activeJobId)}/relay-response`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reqId: req.reqId, error: detail }),
          }).catch(() => {});
        }
      };

      const pumpRelay = async (activeJobId: string) => {
        while (!relayAbort.signal.aborted && !ctx.signal.aborted) {
          let nextRes: Response;
          try {
            nextRes = await fetchImpl(
              `${activeRunnerUrl}/audit/${encodeURIComponent(activeJobId)}/relay-next`,
              { signal: relayAbort.signal }
            );
          } catch {
            break;
          }
          if (!nextRes.ok) break;
          const batch = (await nextRes.json()) as {
            done?: boolean;
            requests?: RelayRequestPayload[];
          };
          if (Array.isArray(batch.requests) && batch.requests.length > 0) {
            await Promise.all(batch.requests.map((r) => forwardRelayRequest(activeJobId, r)));
          }
          if (batch.done) break;
        }
      };

      try {
        if (ensureRunnerReady) {
          const waitNotice = setTimeout(() => {
            emitLog(
              'info',
              'Starting Docker Chromium container',
              'Waiting for isolated Playwright Chromium runner to finish starting...'
            );
          }, 350);
          try {
            const resolvedUrl = await ensureRunnerReady(ctx.signal);
            if (typeof resolvedUrl === 'string' && resolvedUrl.trim()) {
              activeRunnerUrl = resolvedUrl.trim().replace(/\/+$/, '');
            }
          } finally {
            clearTimeout(waitNotice);
          }
        }

        emitLog(
          'info',
          `Submitting ${tc.id} (${tc.type})`,
          `Target ${parsedTarget.origin}${relayMode ? ' via outbound host relay (no firewall listener)' : ''}`
        );

        const startRes = await fetchImpl(`${activeRunnerUrl}/audit`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-aether-check': 'audit',
          },
          body: JSON.stringify({
            targetBaseUrl: parsedTarget.origin,
            relayMode,
            interactive,
            testCase: tc,
            ...(ctx.authSession
              ? {
                  authSession: {
                    roleName: ctx.authSession.roleName,
                    email: ctx.authSession.email,
                    bearerToken: ctx.authSession.bearerToken,
                    cookieHeader: ctx.authSession.cookieHeader,
                    loginPath: ctx.authSession.loginPath,
                  },
                }
              : {}),
            ...(ctx.browserLogin ? { loginCreds: ctx.browserLogin } : {}),
          }),
          signal: ctx.signal,
        });

        if (!startRes.ok) {
          throw new Error(`Docker browser runner returned HTTP ${startRes.status}: ${await startRes.text()}`);
        }

        const startJson = (await startRes.json()) as { jobId?: string };
        if (!startJson.jobId) {
          throw new Error('Docker browser runner did not return a jobId');
        }
        jobId = startJson.jobId;
        const relayLoop = relayMode ? pumpRelay(jobId) : Promise.resolve();

        let lastFrame: string | null = null;
        let emittedLogs = 0;
        let round = 0;
        let finalState: {
          phase: string;
          ok?: boolean;
          inconclusiveReason?: string;
          step?: string;
          statusCode?: number;
          frame?: string | null;
          snapshot?: Record<string, unknown> | null;
          actionResults?: Array<Record<string, unknown>>;
          logs?: DockerBrowserLogEntry[];
          evidence?: Record<string, unknown>;
        } = { phase: 'running' };

        const flushLogs = (entries?: DockerBrowserLogEntry[]) => {
          if (!Array.isArray(entries)) return;
          while (emittedLogs < entries.length) {
            const entry = entries[emittedLogs++];
            emitLog(entry.level ?? 'info', entry.step, entry.detail);
          }
        };

        let deadline = Date.now() + maxWaitMs;
        while (finalState.phase === 'running' || finalState.phase === 'awaiting_actions') {
          if (ctx.signal.aborted) throw new KillSwitchTriggeredError();
          if (Date.now() > deadline) {
            await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(jobId)}/abort`, {
              method: 'POST',
            }).catch(() => {});
            throw new Error(`Timed out waiting for Docker browser job ${jobId}`);
          }

          await delay(pollIntervalMs, undefined, { signal: ctx.signal }).catch(() => {
            throw new KillSwitchTriggeredError();
          });

          const pollRes = await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(jobId)}`, {
            signal: ctx.signal,
          });
          if (!pollRes.ok) {
            throw new Error(`Failed polling Docker browser job ${jobId} (HTTP ${pollRes.status})`);
          }

          finalState = (await pollRes.json()) as typeof finalState;
          flushLogs(finalState.logs);
          if (finalState.frame && finalState.frame !== lastFrame) {
            lastFrame = finalState.frame;
            ctx.emit({
              plane: 'muscle',
              actor: 'Docker Browser Executor',
              kind: 'browser_frame',
              testCaseId: tc.id,
              message: finalState.step ?? `Browser executing ${tc.target}`,
              data: { imageDataUrl: finalState.frame },
            });
          }

          if (finalState.phase === 'awaiting_actions') {
            let finishFindings: string[] = [];
            let finishNotes: string[] = [];
            try {
              if (!llm || !decisionCfg) throw new Error('No browser_decision LLM configured');
              if (round === 0) {
                round++;
                emitLog('info', 'Browser Decision Agent planning DevTools probes', tc.target);
                const plan = await callAgentJson<{ actions?: Array<Record<string, unknown>> }>(
                  llm,
                  'browser_decision',
                  decisionCfg,
                  BROWSER_DECISION_PLAN_PROMPT,
                  JSON.stringify(
                    redactValue({
                      testCase: { id: tc.id, type: tc.type, target: tc.target, hypothesis: tc.hypothesis },
                      snapshot: finalState.snapshot ?? {},
                    })
                  ),
                  ctx.signal
                );
                deadline = Date.now() + maxWaitMs;
                const actions = filterBrowserActionsForScope(tc, plan.actions).slice(0, 8);
                if (actions.length > 0) {
                  await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(jobId)}/actions`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ actions }),
                    signal: ctx.signal,
                  });
                  finalState.phase = 'running';
                  continue;
                }
              } else {
                const allowMore = round === 1;
                round++;
                const verdict = await callAgentJson<{
                  done?: boolean;
                  confirmedFindings?: string[];
                  notes?: string[];
                  moreActions?: Array<Record<string, unknown>>;
                }>(
                  llm,
                  'browser_decision',
                  decisionCfg,
                  BROWSER_DECISION_JUDGE_PROMPT,
                  JSON.stringify(
                    redactValue({
                      testCase: { id: tc.id, type: tc.type, target: tc.target },
                      actionResults: finalState.actionResults ?? [],
                      hiddenOrDisabled: finalState.snapshot?.hiddenOrDisabled ?? [],
                    })
                  ),
                  ctx.signal
                );
                deadline = Date.now() + maxWaitMs;
                const moreActions = filterBrowserActionsForScope(tc, verdict.moreActions).slice(0, 4);
                if (allowMore && !verdict.done && moreActions.length > 0) {
                  await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(jobId)}/actions`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ actions: moreActions }),
                    signal: ctx.signal,
                  });
                  finalState.phase = 'running';
                  continue;
                }
                finishFindings = Array.isArray(verdict.confirmedFindings) ? verdict.confirmedFindings : [];
                finishNotes = Array.isArray(verdict.notes) ? verdict.notes : [];
              }
            } catch (llmErr) {
              if (llmErr instanceof KillSwitchTriggeredError || ctx.signal.aborted) throw llmErr;
              const msg = llmErr instanceof Error ? llmErr.message : String(llmErr);
              emitLog('warn', 'Browser Decision fallback', `${msg}; using deterministic Chromium checks`);
            }
            deadline = Date.now() + maxWaitMs;
            await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(jobId)}/finish`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ findings: finishFindings, notes: finishNotes }),
              signal: ctx.signal,
            });
            finalState.phase = 'running';
          }
        }

        relayAbort.abort();
        await relayLoop.catch(() => {});
        flushLogs(finalState.logs);

        const evidenceKeys: string[] = [];
        if (lastFrame && lastFrame.includes('base64,')) {
          const b64 = lastFrame.split('base64,')[1] ?? '';
          if (b64) {
            const shotKey = await ctx.saveArtifact(
              `${tc.id}_browser`,
              Buffer.from(b64, 'base64'),
              'jpg'
            );
            evidenceKeys.push(shotKey);
          }
        }

        const rawEvidence = JSON.stringify(
          finalState.evidence ?? { step: finalState.step, logs: finalState.logs ?? [] },
          null,
          2
        );
        const evKey = await ctx.saveArtifact(`${tc.id}_browser_ev`, redactString(rawEvidence), 'json');
        evidenceKeys.push(evKey);

        const isInconclusive = finalState.phase === 'inconclusive' || Boolean(finalState.inconclusiveReason);
        const ok = (finalState.phase === 'passed' || isInconclusive) && finalState.ok !== false;
        const inconclusiveReason = isInconclusive
          ? finalState.inconclusiveReason ?? finalState.step ?? 'Browser check blocked before verification'
          : undefined;
        const summary = finalState.step ?? inconclusiveReason ?? (ok ? 'Browser check passed' : 'Browser check failed');

        return {
          testCaseId: tc.id,
          runId: ctx.runId,
          executor: this.name,
          type: tc.type,
          ok,
          ...(inconclusiveReason ? { inconclusiveReason } : {}),
          summary,
          statusCode: finalState.statusCode,
          latencyMs: Number((performance.now() - started).toFixed(1)),
          requestLog: {
            method: 'GET',
            url: new URL(
              tc.params?.path?.startsWith('/') ? tc.params.path : '/',
              parsedTarget.origin
            ).toString(),
            headers: {},
          },
          responseLog: {
            status: finalState.statusCode ?? 200,
            headers: {},
            bodyPreview: summary.slice(0, 400),
          },
          evidenceKeys,
          timestamp: new Date().toISOString(),
        };
      } catch (err) {
        relayAbort.abort();
        if (err instanceof KillSwitchTriggeredError || ctx.signal.aborted) {
          if (jobId) {
            await fetchImpl(`${activeRunnerUrl}/audit/${encodeURIComponent(jobId)}/abort`, {
              method: 'POST',
            }).catch(() => {});
          }
          throw new KillSwitchTriggeredError();
        }
        const detail = describeFetchError(err, activeRunnerUrl);
        emitLog(
          'error',
          'Docker Browser Executor failed',
          `${detail}. Check Docker Desktop is running or review Browser Diagnostics.`
        );
        return {
          testCaseId: tc.id,
          runId: ctx.runId,
          executor: this.name,
          type: tc.type,
          ok: false,
          summary: `Docker Browser Executor failed (${activeRunnerUrl}): ${detail}. Check Docker Desktop is running or review Browser Diagnostics.`,
          latencyMs: Number((performance.now() - started).toFixed(1)),
          evidenceKeys: [],
          timestamp: new Date().toISOString(),
        };
      } finally {
        relayAbort.abort();
        ctx.signal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}
