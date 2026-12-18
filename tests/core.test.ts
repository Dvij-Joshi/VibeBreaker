import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeResultsAndAdapt, compileFinalReport, designTestCases, parseManifestYaml, runLiveRecon } from '../src/core/agents.ts';
import { splitCaseOutcomes } from '../src/shared/caseOutcomes.ts';
import { createDockerBrowserAdapter, filterBrowserActionsForScope } from '../src/core/browser-adapter.ts';
import {
  ApiExecutor,
  BrowserExecutorSlot,
  ChaosExecutor,
  registerBrowserExecutor,
} from '../src/core/executors.ts';
import { lighthouseReportToFindings, runLighthouseAudit } from '../src/core/lighthouse.ts';
import { openManagedToxiproxySession } from '../src/core/network-sim.ts';
import {
  buildDefaultPopulationPlan,
  detectSimulationBreakpoint,
  executeFullSimulation,
  simulationReportToFindings,
} from '../src/core/population.ts';
import { parseDockerStatsMemMb, parsePrometheusMetricsText } from '../src/core/telemetry.ts';
import { callAgentJson, extractJson, HttpLLMClient, LLMClient, MissingAgentConfigError } from '../src/core/llm.ts';
import { RunOrchestrator } from '../src/core/orchestrator.ts';
import {
  assertUrlAllowed,
  createGuardedFetch,
  GlobalRateLimiter,
  KillSwitch,
  redactString,
  redactValue,
  SafetyBlockedError,
} from '../src/core/safety.ts';
import { createDefaultSettings, DataStore } from '../src/core/store.ts';
import { AgentLLMConfig, AgentRole, AppSettings, MonitorEvent, RunRecord, TestCase } from '../src/shared/types.ts';
import { createReferenceServer } from '../targets/reference-ecommerce/server.mjs';

function makeConfiguredSettings(allowlist: string[]): AppSettings {
  const s = createDefaultSettings();
  const cfg: AgentLLMConfig = {
    provider: 'local',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: '',
    model: 'test-model',
    temperature: 0,
    maxTokens: 1024,
  };
  for (const role of Object.keys(s.agents) as AgentRole[]) {
    s.agents[role] = { ...cfg };
  }
  s.safety.allowlist = allowlist;
  s.safety.maxRequestsPerMinute = 6000;
  return s;
}

class StubBrainLLM implements LLMClient {
  public callsByRole: Record<string, number> = {};

  async complete(role: AgentRole, _cfg: AgentLLMConfig, messages: Array<{ role: string; content: string }>) {
    this.callsByRole[role] = (this.callsByRole[role] ?? 0) + 1;
    const userMsg = messages[messages.length - 1]?.content ?? '';

    if (role === 'recon') {
      const parsed = JSON.parse(userMsg) as { crawledRoutes: Array<{ method: string; path: string; observedRequiresAuth?: boolean }> };
      const normalized = parsed.crawledRoutes.map((r) => ({
        method: r.method,
        path: r.path.replace(/\/orders\/\d+$/, '/orders/:id'),
        requiresAuth: r.observedRequiresAuth,
        inputFields: [],
      }));
      return JSON.stringify({
        routes: normalized,
        authBoundaries: ['Cookie role used client-side; /api/profile requires Authorization header'],
        inferredDbModels: [{ name: 'orders', columns: [{ name: 'id', type: 'number' }] }],
      });
    }

    if (role === 'designer') {
      return JSON.stringify({
        testCases: [
          {
            type: 'api_security',
            platform: 'api',
            target: 'GET /api/admin/users',
            hypothesis: 'Admin endpoint may omit server-side auth enforcement',
            expected_safe_behavior: 'Returns 401/403 without admin auth',
            steps: ['Request /api/admin/users without credentials'],
            params: { method: 'GET', path: '/api/admin/users', requiresAuth: true },
          },
          {
            type: 'api_security',
            platform: 'api',
            target: 'GET /api/orders/:id',
            hypothesis: 'Order endpoint may allow IDOR across order IDs',
            expected_safe_behavior: 'Rejects unauthenticated cross-user order access',
            steps: ['Request /api/orders/1 and /api/orders/2 without auth'],
            params: { method: 'GET', path: '/api/orders/:id', requiresAuth: true },
          },
          {
            type: 'api_security',
            platform: 'api',
            target: 'GET /api/search',
            hypothesis: 'Search query may reflect unescaped output',
            expected_safe_behavior: 'Output is HTML-escaped',
            steps: ['Send canary token to /api/search?q='],
            params: { method: 'GET', path: '/api/search' },
          },
          {
            type: 'api_security',
            platform: 'api',
            target: 'POST /api/checkout',
            hypothesis: 'Checkout lacks CSRF origin enforcement and idempotency lock',
            expected_safe_behavior: 'Rejects cross-origin requests and concurrent duplicates',
            steps: ['Send cross-origin POST and concurrent burst to /api/checkout'],
            params: { method: 'POST', path: '/api/checkout', sampleBody: { itemId: 1, quantity: 1 } },
          },
        ],
      });
    }

    if (role === 'analyst') {
      return JSON.stringify({ findings: [], followUpRequests: [] });
    }

    if (role === 'reporter') {
      return JSON.stringify({
        executiveSummary: 'Autonomous audit completed against reference e-commerce target.',
        chaosRecoverySummary: 'No infrastructure faults degraded availability permanently.',
      });
    }

    if (role === 'chaos') {
      return JSON.stringify({ durationMs: 500, latencyMs: 100 });
    }

    return '{}';
  }

  async testConnectivity(role: AgentRole) {
    return { role, ok: true, latencyMs: 1, message: 'OK' };
  }
}

test('NFR-1: Allowlist guard rejects empty allowlist, non-allowlisted hosts, and unsafe redirects', async () => {
  assert.throws(() => assertUrlAllowed('http://localhost:4010', []), SafetyBlockedError);
  assert.throws(() => assertUrlAllowed('http://example.com/api', ['localhost:4010']), SafetyBlockedError);
  assert.doesNotThrow(() => assertUrlAllowed('http://127.0.0.1:4010/api', ['127.0.0.1:4010']));

  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://evil-external.invalid/leak' });
    res.end();
  });
  await new Promise<void>((r) => redirectServer.listen(0, '127.0.0.1', r));
  const port = (redirectServer.address() as { port: number }).port;

  try {
    const safety = makeConfiguredSettings([`127.0.0.1:${port}`]).safety;
    const guarded = createGuardedFetch(safety, new GlobalRateLimiter(6000), new KillSwitch());
    await assert.rejects(() => guarded(`http://127.0.0.1:${port}/start`), SafetyBlockedError);
  } finally {
    redirectServer.close();
  }
});

test('NFR-2 & NFR-3: Rate limiter throttles requests and kill switch aborts & runs cleanups immediately', async () => {
  const limiter = new GlobalRateLimiter(1200); // 20 req/sec -> 50ms interval
  const ks = new KillSwitch();
  let cleaned = false;
  ks.onKill(() => {
    cleaned = true;
  });

  const t0 = Date.now();
  await limiter.acquire(ks.signal);
  await limiter.acquire(ks.signal);
  await limiter.acquire(ks.signal);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 70, `Expected >=70ms throttling, got ${elapsed}ms`);

  await ks.trigger('stop now');
  assert.equal(ks.isKilled(), true);
  assert.equal(cleaned, true);
  await assert.rejects(() => limiter.acquire(ks.signal));
});

test('Section 3.5: Orchestrator refuses to start when agents lack configured providers', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-test-cfg-'));
  const store = new DataStore(tmpDir);
  const orchestrator = new RunOrchestrator(store, new StubBrainLLM());
  const defaultSettings = createDefaultSettings(); // unconfigured agents
  defaultSettings.safety.allowlist = ['localhost:4010'];

  await assert.rejects(
    () =>
      orchestrator.startRun(
        { targetUrl: 'http://localhost:4010' },
        () => { },
        defaultSettings
      ),
    MissingAgentConfigError
  );
});

test('FR-33: Secret redaction strips credentials from strings, objects, and reports', () => {
  const raw = 'Authorization: Bearer secretToken12345678, JWT eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYWRtaW4ifQ.signature123, key sk-1234567890abcdef';
  const redacted = redactString(raw);
  assert.equal(redacted.includes('secretToken12345678'), false);
  assert.equal(redacted.includes('signature123'), false);
  assert.equal(redacted.includes('sk-1234567890abcdef'), false);
  assert.ok(redacted.includes('[REDACTED:TOKEN]'));
  assert.ok(redacted.includes('[REDACTED:JWT]'));
  assert.ok(redacted.includes('[REDACTED:API_KEY]'));

  const obj = redactValue({ headers: { authorization: 'Bearer abcdef123456', host: 'localhost' } });
  assert.equal(obj.headers.authorization, '[REDACTED:SECRET]');
  assert.equal(obj.headers.host, 'localhost');
});

test('NFR-5 & NFR-12: Browser slot respects opt-in gates and plugs external adapter cleanly', async () => {
  const slot = new BrowserExecutorSlot();
  const baseSafety = makeConfiguredSettings(['127.0.0.1:4010']).safety;
  const tc: TestCase = {
    id: 'tc_b1',
    runId: 'r1',
    type: 'browser_internals',
    platform: 'web',
    target: 'cookie:role',
    hypothesis: 'test',
    expected_safe_behavior: 'safe',
    steps: ['check'],
    lineage: { source: 'recon', refId: 'r1' },
    status: 'queued',
    createdAt: new Date().toISOString(),
  };
  const makeCtx = (safety = baseSafety) => ({
    runId: 'r1',
    targetBaseUrl: 'http://127.0.0.1:4010',
    dryRun: false,
    safety,
    signal: new AbortController().signal,
    emit: () => { },
    saveArtifact: async () => 'art_1',
    guardedFetch: fetch,
  });

  assert.equal(baseSafety.browserTestingOptIn, true);
  assert.equal(baseSafety.browserInternalsOptIn, true);

  const resNoOpt = await slot.execute(
    tc,
    makeCtx({ ...baseSafety, browserTestingOptIn: false, browserInternalsOptIn: false })
  );
  assert.equal(resNoOpt.skippedReason, 'opt_in_required');

  const resInternalsDisabled = await slot.execute(
    tc,
    makeCtx({ ...baseSafety, browserTestingOptIn: true, browserInternalsOptIn: false })
  );
  assert.equal(resInternalsDisabled.skippedReason, 'browser_internals_opt_in_required');

  const resAwaiting = await slot.execute(
    tc,
    makeCtx({ ...baseSafety, browserTestingOptIn: true, browserInternalsOptIn: true })
  );
  assert.equal(resAwaiting.skippedReason, 'awaiting_browser_agent');

  registerBrowserExecutor({
    name: 'MockBrowserPlugin',
    supports: (t) => t.type === 'browser_internals',
    execute: async (t) => ({
      testCaseId: t.id,
      runId: 'r1',
      executor: 'MockBrowserPlugin',
      type: t.type,
      ok: true,
      summary: 'Plugged adapter executed',
      latencyMs: 5,
      evidenceKeys: [],
      timestamp: new Date().toISOString(),
    }),
  });
  try {
    const resPlugged = await slot.execute(
      tc,
      makeCtx({ ...baseSafety, browserTestingOptIn: true, browserInternalsOptIn: true })
    );
    assert.equal(resPlugged.executor, 'MockBrowserPlugin');
  } finally {
    registerBrowserExecutor(null);
  }
});

test('FR-21 & FR-23: ChaosExecutor blocks unpermitted targets and injects/rolls back Toxiproxy fault', async () => {
  const toxCalls: string[] = [];
  const toxServer = http.createServer((req, res) => {
    toxCalls.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => toxServer.listen(0, '127.0.0.1', r));
  const toxPort = (toxServer.address() as { port: number }).port;

  try {
    const settings = makeConfiguredSettings(['127.0.0.1:4010']);
    settings.safety.toxiproxyUrl = `http://127.0.0.1:${toxPort}`;
    settings.safety.permittedChaosTargets = [
      { id: 'c1', kind: 'toxiproxy', name: 'orders_db', allowedFaults: ['latency'] },
    ];
    const llm = new StubBrainLLM();
    const chaos = new ChaosExecutor(
      llm,
      () => settings.agents.chaos,
      () => { },
      () => () => { }
    );
    const baseCtx = {
      runId: 'r_chaos',
      targetBaseUrl: 'http://127.0.0.1:4010',
      dryRun: false,
      safety: settings.safety,
      signal: new AbortController().signal,
      emit: () => { },
      saveArtifact: async () => 'art_c',
      guardedFetch: fetch,
    };

    const blockedRes = await chaos.execute(
      {
        id: 'tc_c_bad',
        runId: 'r_chaos',
        type: 'chaos',
        platform: 'infra',
        target: 'docker:prod_db',
        hypothesis: 'test',
        expected_safe_behavior: 'safe',
        steps: ['stop'],
        params: { chaosTargetId: 'unknown', chaosFault: 'container_stop' },
        lineage: { source: 'recon', refId: '1' },
        status: 'queued',
        createdAt: new Date().toISOString(),
      },
      baseCtx
    );
    assert.equal(blockedRes.skippedReason, 'unpermitted_chaos_target');

    const okRes = await chaos.execute(
      {
        id: 'tc_c_ok',
        runId: 'r_chaos',
        type: 'chaos',
        platform: 'infra',
        target: 'toxiproxy:orders_db',
        hypothesis: 'latency test',
        expected_safe_behavior: 'recovers',
        steps: ['inject latency'],
        params: { chaosTargetId: 'c1', chaosFault: 'latency', chaosDurationMs: 500 },
        lineage: { source: 'recon', refId: '1' },
        status: 'queued',
        createdAt: new Date().toISOString(),
      },
      baseCtx
    );
    assert.equal(okRes.ok, true);
    assert.ok(toxCalls.some((c) => c.startsWith('POST /proxies/orders_db/toxics')));
    assert.ok(toxCalls.some((c) => c.startsWith('DELETE /proxies/orders_db/toxics/aether_tc_c_ok')));
  } finally {
    toxServer.close();
  }
});

test('DoD #1-3 & NFR-6 & NFR-7: End-to-end Dry-Run, Exploit-First (no manifest), and Manifest Contradiction run', async () => {
  let targetHitCount = 0;
  const refServer = createReferenceServer();
  refServer.on('request', () => {
    targetHitCount++;
  });
  await new Promise<void>((r) => refServer.listen(0, '127.0.0.1', r));
  const port = (refServer.address() as { port: number }).port;
  const targetUrl = `http://127.0.0.1:${port}`;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-e2e-'));
  const store = new DataStore(tmpDir);
  const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);
  await store.saveSettings(settings);

  try {
    // 1. Dry-run sends ZERO HTTP requests to target (NFR-6)
    const dryLlm = new StubBrainLLM();
    const orch = new RunOrchestrator(store, dryLlm);
    const dryRun = await orch.startRun(
      { targetUrl, dryRun: true, skipLoad: true },
      () => { }
    );
    assert.equal(dryRun.status, 'completed');
    assert.equal(targetHitCount, 0);
    assert.ok(dryRun.results.every((r) => r.skippedReason === 'dry_run'));

    // 2. Full exploit-first run with NO manifest (DoD #2)
    const liveLlm = new StubBrainLLM();
    const events: MonitorEvent[] = [];
    const run1 = await orch.startRun(
      { targetUrl, dryRun: false, loadRps: 40, loadDurationSec: 1 },
      (ev) => events.push(ev)
    );
    assert.equal(run1.status, 'completed');
    assert.ok(targetHitCount > 20, 'Live run should probe target');
    assert.ok((run1.attackSurface?.routes.length ?? 0) >= 5, 'Should discover routes without manifest');
    assert.ok(
      run1.findings.some((f) => f.target.includes('/api/admin/users')),
      'Should find unprotected /api/admin/users'
    );
    assert.ok(
      run1.findings.some((f) => f.target.includes('/api/orders/:id')),
      'Should find IDOR on /api/orders/:id'
    );
    assert.equal(run1.report?.manifestContradictions.length, 0);
    assert.ok(events.some((e) => e.plane === 'brain'));
    assert.ok(events.some((e) => e.plane === 'muscle'));

    // Verify zero LLM calls from ApiExecutor (NFR-7)
    assert.equal(liveLlm.callsByRole['api_executor'] ?? 0, 0);

    // Verify discrete artifact stored on disk (Section 6.2)
    const firstArtifactKey = run1.findings.find((f) => f.evidenceKeys.length > 0)?.evidenceKeys[0];
    assert.ok(firstArtifactKey);
    const artifactBody = await store.readArtifact(firstArtifactKey!);
    assert.ok(artifactBody && artifactBody.includes('unauthenticated_role_spoof'));

    // 3. Subsequent run WITH inaccurate manifest (DoD #3, FR-4, FR-32)
    const manifestYaml = await fs.readFile(
      path.resolve(import.meta.dirname, '../targets/reference-ecommerce/security_audit.breaker'),
      'utf8'
    );
    const run2 = await orch.startRun(
      { targetUrl, manifestYaml, dryRun: false, skipLoad: true },
      () => { }
    );
    assert.equal(run2.status, 'completed');
    assert.ok(
      (run2.report?.manifestContradictions.length ?? 0) >= 2,
      'Should surface manifest contradictions distinctly (FR-4)'
    );
    assert.ok(
      run2.report?.manifestContradictions.some((c) => c.target.includes('/api/admin/users')),
      'Should flag contradiction on /api/admin/users'
    );
    assert.ok(run2.report?.priorRunComparison, 'Should compare against Run 1 (FR-32)');
    assert.equal(run2.report?.priorRunComparison?.priorRunId, run1.id);

    const md = store.formatReportMarkdown(run2);
    assert.ok(md.includes('## Manifest Contradictions (FR-4)'));
    assert.ok(md.includes('## Comparison vs Prior Run'));
  } finally {
    refServer.close();
  }
});

test('DataStore projects: empty default, saving, pinning, reordering, and deletion', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-proj-'));
  const store = new DataStore(tmpDir);

  const initial = await store.listProjects();
  assert.equal(initial.length, 0);

  await store.saveProject({
    id: 'proj_api_1',
    name: 'Storefront Web',
    targetUrl: 'http://localhost:4010',
    description: 'Local storefront target',
    tag: 'local-docker',
    pinned: true,
    order: 0,
    createdAt: new Date().toISOString(),
  });
  await store.saveProject({
    id: 'proj_api_2',
    name: 'Orders API',
    targetUrl: 'http://localhost:5000',
    description: 'Order microservice',
    tag: 'local-docker',
    pinned: false,
    order: 1,
    createdAt: new Date().toISOString(),
  });
  await store.saveProject({
    id: 'proj_api_3',
    name: 'Auth Service',
    targetUrl: 'http://localhost:5001',
    description: 'Identity provider',
    tag: 'staging',
    pinned: true,
    order: 2,
    createdAt: new Date().toISOString(),
  });

  const afterSave = await store.listProjects();
  assert.equal(afterSave.length, 3); // 3 saved projects; pinned items sort first
  assert.ok(afterSave[0].pinned);

  const reordered = await store.reorderProjects(['proj_api_2', 'proj_api_3', 'proj_api_1']);
  assert.ok(reordered[0].pinned); // pinned stays prioritized

  await store.saveProject({ ...reordered.find((p) => p.id === 'proj_api_1')!, pinned: false });
  const unpinnedReordered = await store.saveProject({ ...reordered.find((p) => p.id === 'proj_api_3')!, pinned: false });
  assert.equal(unpinnedReordered[0].id, 'proj_api_2');

  const afterDel = await store.deleteProject('proj_api_2');
  assert.equal(afterDel.length, 2);
  assert.equal(afterDel.some((p) => p.id === 'proj_api_2'), false);
});

test('LLM JSON extraction repairs missing commas, trailing commas, comments, trailing prose, and retries on syntax failure', async () => {
  const malformed = `Here is the surface:
\`\`\`json
{
  // comment
  "routes": [
    {"method": "GET", "path": "/"}
    {"method": "POST", "path": "/api/checkout",}
  ]
}
\`\`\`
Trailing note with {braces}.`;

  const parsed = extractJson<{ routes: Array<{ method: string; path: string }> }>(malformed);
  assert.equal(parsed.routes.length, 2);
  assert.equal(parsed.routes[1].path, '/api/checkout');

  let calls = 0;
  const retryClient: LLMClient = {
    async complete() {
      calls++;
      if (calls === 1) return '{"routes": [broken_unquoted_token]}';
      return '{"routes": [{"method": "GET", "path": "/api/ok"}]}';
    },
    async testConnectivity(role) {
      return { role, ok: true, latencyMs: 1, message: 'OK' };
    },
  };

  const settings = makeConfiguredSettings(['127.0.0.1:4010']);
  const retried = await callAgentJson<{ routes: Array<{ method: string; path: string }> }>(
    retryClient,
    'recon',
    settings.agents.recon,
    'sys',
    'user'
  );
  assert.equal(calls, 2);
  assert.equal(retried.routes[0].path, '/api/ok');
});

test('HttpLLMClient Groq limiter estimates tokens (not bytes), isolates by API key, and aborts wait cleanly', async () => {
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { total_tokens: 900 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  const client = new HttpLLMClient(mockFetch, async () => ({
    requestsPerMinute: 30,
    tokensPerMinute: 8000,
  }));

  const groqCfgA: AgentLLMConfig = {
    provider: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: 'gsk_key_alpha_1111',
    model: 'openai/gpt-oss-120b',
    temperature: 0,
    maxTokens: 2048,
  };
  const bigPrompt = 'route '.repeat(550); // ~3300 bytes -> ~880 tokens (previously 3300+2048 broke 2nd call!)

  // 4 sequential agent calls fit easily under 8000 TPM
  for (let i = 0; i < 4; i++) {
    const out = await client.complete('designer', groqCfgA, [{ role: 'user', content: bigPrompt }]);
    assert.equal(out, '{"ok":true}');
  }

  // Separate API key gets an independent bucket even on tight TPM
  const tightClient = new HttpLLMClient(
    (async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { total_tokens: 1500 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch,
    async () => ({ requestsPerMinute: 30, tokensPerMinute: 1800 })
  );

  await tightClient.complete('recon', groqCfgA, [{ role: 'user', content: 'hi' }]);
  // Key B must succeed immediately without inheriting Key A's 1500/1800 usage
  const keyBOut = await tightClient.complete(
    'recon',
    { ...groqCfgA, apiKey: 'gsk_key_beta_2222' },
    [{ role: 'user', content: 'hi' }]
  );
  assert.equal(keyBOut, 'OK');

  // Repeating on Key A enters pacing wait and aborts cleanly via signal (Kill Switch)
  await assert.rejects(
    () =>
      tightClient.complete(
        'designer',
        groqCfgA,
        [{ role: 'user', content: 'hi' }],
        AbortSignal.timeout(80)
      )
  );
});

test('extractJson repairs unescaped inner quotes and truncated JSON arrays; jsonMode falls back on HTTP 400', async () => {
  const withInnerQuotes = `{
    "testCases": [
      {
        "type": "api_security",
        "target": "GET /api/search",
        "hypothesis": "Query param "q" with "<b>QA-CANARY</b>" reflects unescaped"
      }
    ]
  }`;
  const parsedQuotes = extractJson<{ testCases: Array<{ hypothesis: string }> }>(withInnerQuotes);
  assert.equal(parsedQuotes.testCases.length, 1);
  assert.ok(parsedQuotes.testCases[0].hypothesis.includes('QA-CANARY'));

  const truncated = `{"testCases": [
    {"type": "api_security", "target": "GET /api/catalog"},
    {"type": "api_security", "target": "POST /api/checkout", "steps": ["send`;
  const parsedTruncated = extractJson<{ testCases: Array<{ target: string }> }>(truncated);
  assert.equal(parsedTruncated.testCases.length, 2);
  assert.equal(parsedTruncated.testCases[0].target, 'GET /api/catalog');

  let attempts = 0;
  const fallbackClient = new HttpLLMClient((async (_url, init) => {
    attempts++;
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.response_format) {
      return new Response('{"error":"unsupported response_format"}', { status: 400 });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"routes":[]}' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch);

  const cfg: AgentLLMConfig = {
    provider: 'openai-compatible',
    baseUrl: 'https://api.example.local/v1',
    apiKey: 'sk_test_1234',
    model: 'test-model',
    temperature: 0,
    maxTokens: 1024,
  };
  const out = await callAgentJson<{ routes: unknown[] }>(fallbackClient, 'recon', cfg, 'Return JSON', 'hi');
  assert.equal(attempts, 2);
  assert.deepEqual(out.routes, []);

  let groqAttempts = 0;
  const groqClient = new HttpLLMClient((async (_url, init) => {
    groqAttempts++;
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.response_format) {
      return new Response(
        '{"error":{"message":"Parsing failed","type":"invalid_request_error","code":"output_parse_failed","failed_generation":""}}',
        { status: 400 }
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '```json\n{"routes":[]}\n```' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch);
  const groqOut = await callAgentJson<{ routes: unknown[] }>(
    groqClient,
    'recon',
    { ...cfg, provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1' },
    'Return JSON',
    'hi'
  );
  assert.equal(groqAttempts, 2);
  assert.deepEqual(groqOut.routes, []);
});

test('DataStore deleteRun & clearRuns remove runs and orphaned artifacts while preserving shared ones', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-runs-del-'));
  const store = new DataStore(tmpDir);
  await store.init();

  const sharedArt = await store.saveArtifact('shared', '{"shared":true}');
  const orphanArt = await store.saveArtifact('orphan', '{"orphan":true}');

  await store.saveRun({
    id: 'run_keep',
    projectId: 'p1',
    label: 'Keep baseline',
    targetUrl: 'http://127.0.0.1:4020',
    status: 'completed',
    dryRun: false,
    manifestProvided: false,
    startedAt: '2026-12-08T10:00:00.000Z',
    testCases: [],
    results: [
      {
        testCaseId: 'tc_1',
        runId: 'run_keep',
        executor: 'API Executor',
        type: 'api_security',
        ok: true,
        summary: 'ok',
        latencyMs: 1,
        evidenceKeys: [sharedArt],
        timestamp: '2026-12-08T10:00:01.000Z',
      },
    ],
    findings: [],
    faultEvents: [],
  });

  await store.saveRun({
    id: 'run_drop',
    projectId: 'p1',
    label: 'Drop run',
    targetUrl: 'http://127.0.0.1:4020',
    status: 'completed',
    dryRun: false,
    manifestProvided: false,
    startedAt: '2026-12-08T11:00:00.000Z',
    testCases: [],
    results: [
      {
        testCaseId: 'tc_2',
        runId: 'run_drop',
        executor: 'API Executor',
        type: 'api_security',
        ok: false,
        summary: 'fail',
        latencyMs: 2,
        evidenceKeys: [sharedArt, orphanArt],
        timestamp: '2026-12-08T11:00:01.000Z',
      },
    ],
    findings: [],
    faultEvents: [],
  });

  const deleted = await store.deleteRun('run_drop');
  assert.equal(deleted, true);
  assert.equal(await store.getRun('run_drop'), null);
  assert.equal(await store.readArtifact(orphanArt), null);
  assert.ok(await store.readArtifact(sharedArt));

  const cleared = await store.clearRuns(['run_keep']);
  assert.equal(cleared, 1);
  assert.equal((await store.listRuns()).length, 0);
  assert.equal(await store.readArtifact(sharedArt), null);
});

test('DockerBrowserAdapter awaits running job, relays loopback via outbound HTTP, streams browser logs, and aborts cleanly', async () => {
  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('relay-reached');
  });
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
  const targetPort = (targetServer.address() as { port: number }).port;

  let pollCount = 0;
  let capturedTargetUrl = '';
  let capturedRelayMode = false;
  let relayedBody = '';
  let relayServed = false;
  let abortedJob = false;

  const runnerServer = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'POST' && url === '/audit') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedTargetUrl = body.targetBaseUrl;
      capturedRelayMode = Boolean(body.relayMode);
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_1' }));
      return;
    }
    if (req.method === 'GET' && url === '/audit/job_1/relay-next') {
      if (!relayServed) {
        relayServed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            done: false,
            requests: [
              {
                reqId: 'req_1',
                method: 'GET',
                url: `${capturedTargetUrl}/probe`,
                headers: {},
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ done: true, requests: [] }));
      return;
    }
    if (req.method === 'POST' && url === '/audit/job_1/relay-response') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      relayedBody = Buffer.from(body.bodyBase64 ?? '', 'base64').toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === 'GET' && url === '/audit/job_1') {
      pollCount++;
      if (pollCount < 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            phase: 'running',
            step: 'Opening Chromium',
            frame: 'data:image/jpeg;base64,/9j/4AAQ',
            logs: [{ seq: 1, level: 'info', step: 'Launching Chromium', detail: 'headless' }],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          phase: 'passed',
          ok: true,
          statusCode: 200,
          step: `Verified ${capturedTargetUrl}`,
          frame: 'data:image/jpeg;base64,/9j/4AAQ',
          logs: [
            { seq: 1, level: 'info', step: 'Launching Chromium', detail: 'headless' },
            { seq: 2, level: 'info', step: 'Browser check passed', detail: 'HTTP 200' },
          ],
          evidence: { url: capturedTargetUrl },
        })
      );
      return;
    }
    if (req.method === 'POST' && url === '/audit/job_1/abort') {
      abortedJob = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => runnerServer.listen(0, '127.0.0.1', r));
  const runnerPort = (runnerServer.address() as { port: number }).port;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-br-'));
  const store = new DataStore(tmpDir);
  const emitted: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];

  try {
    const adapter = createDockerBrowserAdapter({
      runnerBaseUrl: `http://127.0.0.1:${runnerPort}`,
      pollIntervalMs: 25,
    });
    registerBrowserExecutor(adapter);

    const slot = new BrowserExecutorSlot();
    const safety = makeConfiguredSettings([`127.0.0.1:${targetPort}`]).safety;
    safety.browserTestingOptIn = true;
    safety.browserInternalsOptIn = true;

    const tc: TestCase = {
      id: 'tc_br_1',
      runId: 'r_br',
      type: 'browser_internals',
      platform: 'web',
      target: 'session cookie: demoRole',
      hypothesis: 'verify server enforces role',
      expected_safe_behavior: '403',
      steps: ['tamper and reload'],
      lineage: { source: 'recon', refId: '1' },
      status: 'queued',
      createdAt: new Date().toISOString(),
    };

    const res = await slot.execute(tc, {
      runId: 'r_br',
      targetBaseUrl: `http://127.0.0.1:${targetPort}`,
      dryRun: false,
      safety,
      signal: new AbortController().signal,
      emit: (ev) => emitted.push({ kind: ev.kind, message: ev.message, data: ev.data }),
      saveArtifact: (hint, content, ext) => store.saveArtifact(hint, content, ext),
      guardedFetch: fetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.skippedReason, undefined);
    assert.equal(pollCount, 2);
    assert.equal(capturedTargetUrl, `http://127.0.0.1:${targetPort}`);
    assert.equal(capturedRelayMode, true);
    assert.equal(relayedBody, 'relay-reached');
    assert.ok(emitted.some((e) => e.kind === 'browser_frame'));
    assert.ok(emitted.some((e) => e.kind === 'browser_log' && e.message.includes('Launching Chromium')));
    assert.ok(emitted.some((e) => e.kind === 'browser_log' && e.message.includes('Browser check passed')));
    assert.equal(res.evidenceKeys.length, 2);
    assert.ok(res.summary.includes(`http://127.0.0.1:${targetPort}`));

    // Abort mid-poll triggers remote /abort
    pollCount = 0;
    const ks = new KillSwitch();
    setTimeout(() => void ks.trigger('stop'), 20);
    await assert.rejects(() =>
      adapter.execute(tc, {
        runId: 'r_br',
        targetBaseUrl: `http://127.0.0.1:${targetPort}`,
        dryRun: false,
        safety,
        signal: ks.signal,
        emit: () => { },
        saveArtifact: (hint, content, ext) => store.saveArtifact(hint, content, ext),
        guardedFetch: fetch,
      })
    );
    assert.equal(abortedJob, true);
  } finally {
    registerBrowserExecutor(null);
    targetServer.close();
    runnerServer.close();
  }
});

test('Accuracy: ApiExecutor ignores escaped reflections & static HTML shells, Recon honors 405 Allow, Reporter consolidates duplicates', async () => {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<html><body>
          <form action="/api/submit" method="POST"><input name="item" /></form>
          <script>fetch('/api/submit', { method: 'POST' }); fetch('/api/private');</script>
        </body></html>`
      );
      return;
    }
    if (req.method === 'GET' && u.pathname === '/admin') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Admin UI Shell</h1></body></html>');
      return;
    }
    if (req.method === 'GET' && u.pathname === '/search') {
      const q = u.searchParams.get('q') ?? '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body>Escaped: ${esc(q)}</body></html>`);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/submit') {
      res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
      res.end('{"error":"Method Not Allowed"}');
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/private') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"Unauthorized"}');
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/admin/leak') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"secret":true}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-acc-'));

  try {
    const store = new DataStore(tmpDir);
    const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);
    const api = new ApiExecutor();
    const ctx = {
      runId: 'run_acc',
      targetBaseUrl: baseUrl,
      dryRun: false,
      safety: settings.safety,
      signal: new AbortController().signal,
      emit: () => { },
      saveArtifact: (h: string, c: string | Buffer, e?: string) => store.saveArtifact(h, c, e),
      guardedFetch: fetch,
    };

    const mkCase = (id: string, method: string, p: string): TestCase => ({
      id,
      runId: 'run_acc',
      type: 'api_security',
      platform: 'api',
      target: `${method} ${p}`,
      hypothesis: 'verify accuracy',
      expected_safe_behavior: 'safe',
      steps: ['probe'],
      params: { method, path: p },
      lineage: { source: 'recon', refId: '1' },
      status: 'queued',
      createdAt: new Date().toISOString(),
    });

    // 1. Static HTML shell (/admin), escaped search (/search), and 405 method (/api/submit) do not false-positive
    assert.equal((await api.execute(mkCase('tc_html', 'GET', '/admin'), ctx)).ok, true);
    assert.equal((await api.execute(mkCase('tc_esc', 'GET', '/search'), ctx)).ok, true);
    assert.equal((await api.execute(mkCase('tc_405', 'GET', '/api/submit'), ctx)).ok, true);

    // 2. Actual unauthenticated JSON admin endpoint still fails cleanly
    assert.equal((await api.execute(mkCase('tc_leak', 'GET', '/api/admin/leak'), ctx)).ok, false);

    // 3. Recon honors 405 Allow: POST & JS POST fetch rather than inventing GET /api/submit, while preserving 401 /api/private
    const surface = await runLiveRecon(ctx, new StubBrainLLM(), settings.agents.recon, () => { });
    assert.ok(surface.routes.some((r) => r.method === 'POST' && r.path === '/api/submit'));
    assert.ok(!surface.routes.some((r) => r.method === 'GET' && r.path === '/api/submit'));
    const priv = surface.routes.find((r) => r.method === 'GET' && r.path === '/api/private');
    assert.equal(priv?.observedRequiresAuth, true);

    // 4. Reporter consolidates duplicate observations into 1 finding keeping both evidenceKeys and makes zero claims for skipped cases
    const syntheticRun: RunRecord = {
      id: 'run_dup',
      targetUrl: baseUrl,
      status: 'completed',
      dryRun: false,
      manifestProvided: false,
      startedAt: new Date().toISOString(),
      testCases: [
        { ...mkCase('tc_1', 'GET', '/api/admin/leak'), dedupeKey: 'missing-auth:/api/admin/leak', status: 'failed' },
        { ...mkCase('tc_2', 'GET', '/api/admin/leak'), dedupeKey: 'missing-auth:/api/admin/leak', status: 'failed' },
        {
          id: 'tc_skip',
          runId: 'run_dup',
          type: 'browser_internals',
          platform: 'web',
          target: 'session cookie: role',
          hypothesis: 'skipped case',
          expected_safe_behavior: '403',
          steps: ['check'],
          lineage: { source: 'recon', refId: '1' },
          status: 'skipped',
          createdAt: new Date().toISOString(),
        },
      ],
      results: [
        {
          testCaseId: 'tc_1',
          runId: 'run_dup',
          executor: 'API Executor',
          type: 'api_security',
          dedupeKey: 'missing-auth:/api/admin/leak',
          ok: false,
          statusCode: 200,
          summary: 'Unauthenticated GET /api/admin/leak returned HTTP 200',
          latencyMs: 5,
          evidenceKeys: ['ev_001'],
          timestamp: new Date().toISOString(),
        },
        {
          testCaseId: 'tc_2',
          runId: 'run_dup',
          executor: 'API Executor',
          type: 'api_security',
          dedupeKey: 'missing-auth:/api/admin/leak',
          ok: false,
          statusCode: 200,
          summary: 'Unauthenticated GET /api/admin/leak returned HTTP 200',
          latencyMs: 5,
          evidenceKeys: ['ev_002'],
          timestamp: new Date().toISOString(),
        },
        {
          testCaseId: 'tc_skip',
          runId: 'run_dup',
          executor: 'Browser Executor Slot',
          type: 'browser_internals',
          ok: true,
          skippedReason: 'opt_in_required',
          summary: 'Skipped prior to execution',
          latencyMs: 0,
          evidenceKeys: [],
          timestamp: new Date().toISOString(),
        },
      ],
      findings: [],
      faultEvents: [],
    };
    const report = await compileFinalReport(syntheticRun, null, new StubBrainLLM(), settings.agents.reporter, () => { });
    assert.equal(report.stats.executed, 2);
    assert.equal(report.stats.skipped, 1);
    assert.equal(report.rankedFindings.length, 1);
    assert.deepEqual(report.rankedFindings[0].evidenceKeys, ['ev_001', 'ev_002']);
    assert.equal(report.sections?.backend.length, 1);
    assert.equal(report.sections?.browser.length, 0);
    assert.ok(!report.rankedFindings.some((f) => f.testCaseId === 'tc_skip'));
    const synthMd = store.formatReportMarkdown({ ...syntheticRun, report, findings: report.rankedFindings });
    assert.ok(synthMd.includes('### Backend & API Issues (1)'));
    assert.ok(synthMd.includes('### Browser & DevTools Issues (0)'));
  } finally {
    srv.close();
  }
});

test('DockerBrowserAdapter runs multi-turn interactive browser_decision DevTools actions when LLM is configured', async () => {
  let jobPhase: 'awaiting_actions' | 'failed' = 'awaiting_actions';
  let postedActions: Array<Record<string, unknown>> = [];
  let finishedFindings: string[] = [];
  let capturedInteractive = false;

  const runnerSrv = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    const readJson = async () => {
      const c: Buffer[] = [];
      for await (const ch of req) c.push(ch);
      return JSON.parse(Buffer.concat(c).toString('utf8') || '{}');
    };
    if (req.method === 'POST' && url === '/audit') {
      const b = await readJson();
      capturedInteractive = Boolean(b.interactive);
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_dt' }));
      return;
    }
    if (req.method === 'POST' && url === '/audit/job_dt/actions') {
      const b = await readJson();
      postedActions = b.actions ?? [];
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === 'POST' && url === '/audit/job_dt/finish') {
      const b = await readJson();
      finishedFindings = b.findings ?? [];
      jobPhase = 'failed';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === 'GET' && url === '/audit/job_dt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jobId: 'job_dt',
          phase: jobPhase,
          ok: jobPhase !== 'failed',
          step: finishedFindings.join('; ') || 'DevTools snapshot captured',
          snapshot: { hiddenOrDisabled: [{ selector: '#admin-panel', hidden: true }], localStorage: { vip: '0' } },
          actionResults: postedActions.length ? [{ tool: 'unhide_enable', revealed: ['Secret Admin Key'] }] : [],
          logs: [{ seq: 1, level: 'info', step: 'CDP snapshot', detail: '1 hidden node' }],
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => runnerSrv.listen(0, '127.0.0.1', r));
  const port = (runnerSrv.address() as { port: number }).port;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-dt-'));

  try {
    const settings = makeConfiguredSettings([`127.0.0.1:${port}`, '127.0.0.1:4020']);
    let decisionTurn = 0;
    const llm: LLMClient = {
      async complete(role) {
        assert.equal(role, 'browser_decision');
        decisionTurn++;
        if (decisionTurn === 1) {
          return JSON.stringify({
            actions: [{ tool: 'unhide_enable', selector: '#admin-panel', andClick: true }],
          });
        }
        return JSON.stringify({
          done: true,
          confirmedFindings: ['Hidden #admin-panel unlocked via DevTools revealed Secret Admin Key'],
          notes: [],
        });
      },
      async testConnectivity(role: AgentRole) {
        return { role, ok: true, latencyMs: 1, message: 'ok' };
      },
    };

    const store = new DataStore(tmpDir);
    const adapter = createDockerBrowserAdapter({
      runnerBaseUrl: `http://127.0.0.1:${port}`,
      pollIntervalMs: 20,
      llm,
      getDecisionConfig: () => settings.agents.browser_decision,
    });

    const res = await adapter.execute(
      {
        id: 'tc_dt_1',
        runId: 'r_dt',
        type: 'browser_internals',
        platform: 'web',
        target: 'hidden controls',
        hypothesis: 'check hidden DOM',
        expected_safe_behavior: 'no leak',
        steps: ['inspect DOM'],
        lineage: { source: 'recon', refId: '1' },
        status: 'queued',
        createdAt: new Date().toISOString(),
      },
      {
        runId: 'r_dt',
        targetBaseUrl: 'http://127.0.0.1:4020',
        dryRun: false,
        safety: settings.safety,
        signal: new AbortController().signal,
        emit: () => { },
        saveArtifact: (h, c, e) => store.saveArtifact(h, c, e),
        guardedFetch: fetch,
      }
    );

    assert.equal(capturedInteractive, true);
    assert.equal(decisionTurn, 2);
    assert.equal(postedActions.length, 1);
    assert.equal(res.ok, false);
    assert.ok(res.summary.includes('Hidden #admin-panel unlocked'));
  } finally {
    runnerSrv.close();
  }
});

test('filterBrowserActionsForScope isolates ui_security routes from unrelated browser_internals probes', () => {
  const sampleActions = [
    { tool: 'inspect_dom', selector: '#search-status' },
    { tool: 'replay_fetch', method: 'GET', path: '/api/orders/ORD-1001' },
    { tool: 'replay_fetch', method: 'POST', path: '/api/reviews' },
    { tool: 'set_storage', storage: 'local', entries: { demoRole: 'admin' } },
    { tool: 'set_cookie', name: 'role', value: 'admin' },
    { tool: 'probe_dom_xss', hash: 'notice=<span>x</span>' },
    { tool: 'fill_submit', formSelector: '#review-form', inputs: { comment: 'hi' } },
  ];

  const baseCase: TestCase = {
    id: 'tc_scope',
    runId: 'r_scope',
    type: 'ui_security',
    platform: 'web',
    target: 'GET /search?q=<script>alert(1)</script>',
    hypothesis: 'Search query must be HTML-escaped',
    expected_safe_behavior: 'Escaped text',
    steps: [],
    lineage: { source: 'recon', refId: '1' },
    status: 'queued',
    createdAt: new Date().toISOString(),
  };

  const searchScoped = filterBrowserActionsForScope(baseCase, sampleActions);
  assert.deepEqual(
    searchScoped.map((a) => `${a.tool}:${a.path ?? ''}`),
    ['inspect_dom:']
  );

  const reviewScoped = filterBrowserActionsForScope(
    { ...baseCase, target: 'form /api/reviews', hypothesis: 'Stored HTML encoding on /api/reviews' },
    sampleActions
  );
  assert.deepEqual(
    reviewScoped.map((a) => `${a.tool}:${a.path ?? ''}`),
    ['inspect_dom:', 'replay_fetch:/api/reviews', 'fill_submit:']
  );

  const fullBrowser = filterBrowserActionsForScope({ ...baseCase, type: 'browser_internals' }, sampleActions);
  assert.equal(fullBrowser.length, sampleActions.length);
});

test('ApiExecutor reports open redirect on GET /redirect?next=https://evil.com without allowlist error', async () => {
  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/redirect') {
      const next = reqUrl.searchParams.get('next') ?? '/';
      res.writeHead(302, { Location: next });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-redir-'));

  try {
    const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);
    const store = new DataStore(tmpDir);
    const kill = new KillSwitch();
    const guardedFetch = createGuardedFetch(settings.safety, new GlobalRateLimiter(100), kill);
    const exec = new ApiExecutor();

    const res = await exec.execute(
      {
        id: 'tc_redir_1',
        runId: 'r_redir',
        type: 'api_security',
        platform: 'web',
        target: 'GET /redirect?next=https://evil.com',
        hypothesis: 'Open redirect via unvalidated next parameter',
        expected_safe_behavior: 'External URL blocked',
        steps: [],
        params: { method: 'GET', path: '/redirect?next=https://evil.com' },
        lineage: { source: 'recon', refId: '1' },
        status: 'queued',
        createdAt: new Date().toISOString(),
      },
      {
        runId: 'r_redir',
        targetBaseUrl: `http://127.0.0.1:${port}`,
        dryRun: false,
        safety: settings.safety,
        signal: kill.signal,
        emit: () => { },
        saveArtifact: (h, c, e) => store.saveArtifact(h, c, e),
        guardedFetch,
      }
    );

    assert.equal(res.ok, false);
    assert.ok(res.summary.includes('Open redirect accepted unvalidated external Location target'));
  } finally {
    srv.close();
  }
});

test('splitCaseOutcomes and compileFinalReport separate agent errors from target app vulnerabilities', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-sep-'));
  const store = new DataStore(tmpDir);
  await store.init();
  const settings = makeConfiguredSettings(['127.0.0.1:4020']);
  const llm: LLMClient = {
    async complete() {
      return JSON.stringify({ chaosRecoverySummary: 'No chaos injected.' });
    },
    async testConnectivity(role: AgentRole) {
      return { role, ok: true, latencyMs: 1, message: 'ok' };
    },
  };

  const now = new Date().toISOString();
  const run: RunRecord = {
    id: 'run_sep_1',
    targetUrl: 'http://127.0.0.1:4020',
    status: 'completed',
    dryRun: false,
    manifestProvided: false,
    startedAt: now,
    endedAt: now,
    testCases: [
      {
        id: 'tc_1',
        runId: 'run_sep_1',
        type: 'api_security',
        platform: 'api',
        target: 'GET /api/receipt',
        hypothesis: 'Path traversal check',
        expected_safe_behavior: 'Reject traversal',
        steps: [],
        lineage: { source: 'recon', refId: '1' },
        status: 'failed',
        createdAt: now,
      },
      {
        id: 'tc_2',
        runId: 'run_sep_1',
        type: 'api_security',
        platform: 'api',
        target: 'GET /redirect',
        hypothesis: 'Allowlist error',
        expected_safe_behavior: 'Reject external redirect',
        steps: [],
        lineage: { source: 'recon', refId: '2' },
        status: 'error',
        createdAt: now,
      },
      {
        id: 'tc_3',
        runId: 'run_sep_1',
        type: 'browser_internals',
        platform: 'web',
        target: 'session tokens',
        hypothesis: 'Timeout case',
        expected_safe_behavior: 'HttpOnly cookie',
        steps: [],
        lineage: { source: 'recon', refId: '3' },
        status: 'failed',
        createdAt: now,
      },
      {
        id: 'tc_4',
        runId: 'run_sep_1',
        type: 'api_load',
        platform: 'api',
        target: 'GET /',
        hypothesis: 'Load ok',
        expected_safe_behavior: 'Fast',
        steps: [],
        lineage: { source: 'recon', refId: '4' },
        status: 'passed',
        createdAt: now,
      },
    ],
    results: [
      {
        testCaseId: 'tc_1',
        runId: 'run_sep_1',
        executor: 'API Executor',
        type: 'api_security',
        ok: false,
        summary: 'Path traversal exposed server source or state files via file=../seed.mjs on /api/receipt',
        latencyMs: 5,
        evidenceKeys: [],
        timestamp: now,
      },
      {
        testCaseId: 'tc_2',
        runId: 'run_sep_1',
        executor: 'API Executor',
        type: 'api_security',
        ok: false,
        summary: 'Executor error: Host "evil.com" is not in allowlist',
        latencyMs: 0,
        evidenceKeys: [],
        timestamp: now,
      },
      {
        testCaseId: 'tc_3',
        runId: 'run_sep_1',
        executor: 'Docker Playwright Executor',
        type: 'browser_internals',
        ok: false,
        summary: 'Docker Browser Executor failed (http://127.0.0.1:4179): Timed out waiting for Docker browser job',
        latencyMs: 60000,
        evidenceKeys: [],
        timestamp: now,
      },
      {
        testCaseId: 'tc_4',
        runId: 'run_sep_1',
        executor: 'API Executor',
        type: 'api_load',
        ok: true,
        summary: 'Sustained 50 req/s',
        latencyMs: 100,
        evidenceKeys: [],
        timestamp: now,
      },
    ],
    faultEvents: [],
    findings: [],
  };

  const split = splitCaseOutcomes(run);
  assert.equal(split.passedCount, 1);
  assert.deepEqual(split.exploits.map((r) => r.id), ['tc_1']);
  assert.deepEqual(split.agentIssues.map((r) => r.id), ['tc_2', 'tc_3']);

  run.report = await compileFinalReport(run, null, llm, settings.agents.reporter, () => { });
  assert.equal(run.report.rankedFindings.length, 1);
  assert.equal(run.report.rankedFindings[0].testCaseId, 'tc_1');
  assert.ok(!run.report.rankedFindings[0].title.includes('Failed expectation'));
  assert.ok(run.report.rankedFindings[0].title.includes('Path traversal'));

  const md = store.formatReportMarkdown(run);
  assert.ok(md.includes('## Agent / Execution Issues & Skipped Cases (2)'));
  assert.ok(md.includes('## Target App Exploits Triggered (1)'));
});

test('RunOrchestrator approval gate pauses after test design, applies Designer revision feedback, and executes only after approvePendingRun', async () => {
  const srv = createReferenceServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const targetUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-approve-'));
  const store = new DataStore(tmpDir);
  await store.init();
  const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);

  let designerCalls = 0;
  const llm: LLMClient = {
    async complete(role, _cfg, messages) {
      if (role === 'designer') {
        designerCalls += 1;
        if (designerCalls === 1) {
          return JSON.stringify({
            testCases: [
              {
                type: 'api_security',
                platform: 'api',
                target: 'GET /api/products',
                hypothesis: 'Initial catalog test',
                expected_safe_behavior: '200 OK',
                steps: ['GET /api/products'],
                params: { method: 'GET', path: '/api/products' },
              },
            ],
          });
        }
        const promptText = messages.map((m) => m.content).join('\n');
        assert.ok(promptText.includes('IDOR on /api/orders/:id'));
        return JSON.stringify({
          testCases: [
            {
              type: 'api_security',
              platform: 'api',
              target: 'GET /api/orders/:id',
              hypothesis: 'IDOR on /api/orders/:id returns other user orders',
              expected_safe_behavior: 'Require ownership or return 403',
              steps: ['GET /api/orders/1 without session'],
              params: { method: 'GET', path: '/api/orders/:id' },
            },
          ],
        });
      }
      if (role === 'analyst') return JSON.stringify({ findings: [], followUpRequests: [] });
      if (role === 'reporter') return JSON.stringify({ chaosRecoverySummary: 'Dry run.' });
      return JSON.stringify({ routes: [], authBoundaries: [], inferredDbModels: [] });
    },
    async testConnectivity(role: AgentRole) {
      return { role, ok: true, latencyMs: 1, message: 'ok' };
    },
  };

  try {
    const orchestrator = new RunOrchestrator(store, llm);
    const events: MonitorEvent[] = [];
    let pausedResolve: ((runId: string) => void) | null = null;
    const pausedPromise = new Promise<string>((resolve) => {
      pausedResolve = resolve;
    });

    const runPromise = orchestrator.startRun(
      { targetUrl, dryRun: true, skipLoad: true, requireApproval: true },
      (ev) => {
        events.push(ev);
        if (ev.kind === 'plan_approval' && pausedResolve) {
          pausedResolve(ev.runId);
          pausedResolve = null;
        }
      },
      settings
    );

    const pausedRunId = await pausedPromise;
    assert.ok(!events.some((e) => e.kind === 'executor_start'));

    const savedPaused = await store.getRun(pausedRunId);
    assert.equal(savedPaused?.status, 'awaiting_approval');

    const revised = await orchestrator.revisePendingTestCases(
      pausedRunId,
      'Focus only on IDOR on /api/orders/:id'
    );
    assert.equal(revised.length, 1);
    assert.equal(revised[0].target, 'GET /api/orders/:id');
    assert.ok(!events.some((e) => e.kind === 'executor_start'));

    const approved = orchestrator.approvePendingRun(pausedRunId, revised);
    assert.equal(approved, true);

    const finished = await runPromise;
    assert.equal(finished.status, 'completed');
    assert.equal(finished.testCases.length, 1);
    assert.equal(finished.testCases[0].target, 'GET /api/orders/:id');
    assert.ok(events.some((e) => e.kind === 'executor_start'));
  } finally {
    srv.close();
  }
});

test('RunOrchestrator.startRun defaults browser opt-ins on fresh installs and honors per-run overrides both ways', async () => {
  const srv = createReferenceServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const targetUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-optin-'));
  const store = new DataStore(tmpDir);
  await store.init();
  const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);
  assert.equal(settings.safety.browserTestingOptIn, true);
  assert.equal(settings.safety.browserInternalsOptIn, true);

  const llm: LLMClient = {
    async complete(role) {
      if (role === 'designer') {
        return JSON.stringify({
          testCases: [
            {
              type: 'ui_security',
              platform: 'web',
              target: 'GET /',
              hypothesis: 'DOM XSS check',
              expected_safe_behavior: 'Input is escaped',
              steps: ['Open /'],
              params: { path: '/' },
            },
            {
              type: 'browser_internals',
              platform: 'web',
              target: 'localStorage',
              hypothesis: 'Storage tampering check',
              expected_safe_behavior: 'Server validates role',
              steps: ['Inspect localStorage'],
              params: { path: '/' },
            },
          ],
        });
      }
      if (role === 'analyst') return JSON.stringify({ findings: [], followUpRequests: [] });
      if (role === 'reporter') return JSON.stringify({ chaosRecoverySummary: 'Opt-in override test.' });
      return JSON.stringify({ routes: [], authBoundaries: [], inferredDbModels: [] });
    },
    async testConnectivity(role: AgentRole) {
      return { role, ok: true, latencyMs: 1, message: 'ok' };
    },
  };

  try {
    const orchestrator = new RunOrchestrator(store, llm);

    // Fresh-install defaults run browser & DevTools cases automatically
    const runDefaultEnabled = await orchestrator.startRun(
      { targetUrl, skipLoad: true, requireApproval: false },
      () => { },
      settings
    );
    assert.equal(
      runDefaultEnabled.results.find((r) => r.type === 'ui_security')?.skippedReason,
      'awaiting_browser_agent'
    );
    assert.equal(
      runDefaultEnabled.results.find((r) => r.type === 'browser_internals')?.skippedReason,
      'awaiting_browser_agent'
    );

    // Explicit per-run disable skips cleanly
    const runDisabledOverride = await orchestrator.startRun(
      {
        targetUrl,
        skipLoad: true,
        requireApproval: false,
        browserTestingOptIn: false,
        browserInternalsOptIn: false,
      },
      () => { },
      settings
    );
    assert.equal(
      runDisabledOverride.results.find((r) => r.type === 'ui_security')?.skippedReason,
      'opt_in_required'
    );
    assert.equal(
      runDisabledOverride.results.find((r) => r.type === 'browser_internals')?.skippedReason,
      'opt_in_required'
    );

    // Existing saved opt-out settings can still be overridden per run to true
    const legacySettings = {
      ...settings,
      safety: { ...settings.safety, browserTestingOptIn: false, browserInternalsOptIn: false },
    };
    const runWithOverride = await orchestrator.startRun(
      {
        targetUrl,
        skipLoad: true,
        requireApproval: false,
        browserTestingOptIn: true,
        browserInternalsOptIn: true,
      },
      () => { },
      legacySettings
    );
    assert.equal(
      runWithOverride.results.find((r) => r.type === 'ui_security')?.skippedReason,
      'awaiting_browser_agent'
    );
    assert.equal(
      runWithOverride.results.find((r) => r.type === 'browser_internals')?.skippedReason,
      'awaiting_browser_agent'
    );
  } finally {
    srv.close();
  }
});

test('DockerBrowserAdapter awaits ensureRunnerReady and uses resolved runner URL', async () => {
  let ensureCalls = 0;
  let hitAudit = false;

  const runnerSrv = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'POST' && url === '/audit') {
      hitAudit = true;
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_ready' }));
      return;
    }
    if (req.method === 'GET' && url === '/audit/job_ready') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_ready', phase: 'passed', ok: true, step: 'Ready' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => runnerSrv.listen(0, '127.0.0.1', r));
  const port = (runnerSrv.address() as { port: number }).port;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-ready-'));

  try {
    const store = new DataStore(tmpDir);
    const settings = makeConfiguredSettings(['127.0.0.1:4020']);
    const adapter = createDockerBrowserAdapter({
      runnerBaseUrl: 'http://127.0.0.1:1',
      pollIntervalMs: 15,
      ensureRunnerReady: async () => {
        ensureCalls += 1;
        return `http://127.0.0.1:${port}`;
      },
    });
    const res = await adapter.execute(
      {
        id: 'tc_ready_1',
        runId: 'r_ready',
        type: 'ui_security',
        platform: 'web',
        target: 'GET /',
        hypothesis: 'check ready hook',
        expected_safe_behavior: 'ok',
        steps: ['open'],
        lineage: { source: 'recon', refId: '1' },
        status: 'queued',
        createdAt: new Date().toISOString(),
      },
      {
        runId: 'r_ready',
        targetBaseUrl: 'http://127.0.0.1:4020',
        dryRun: false,
        safety: settings.safety,
        signal: new AbortController().signal,
        emit: () => { },
        saveArtifact: (h, c, e) => store.saveArtifact(h, c, e),
        guardedFetch: fetch,
      }
    );
    assert.equal(ensureCalls, 1);
    assert.equal(hitAudit, true);
    assert.equal(res.ok, true);
  } finally {
    runnerSrv.close();
  }
});

test('HttpLLMClient caches Groq jsonMode rejection across calls and separates pacing waits from 429 retries', async () => {
  const seenResponseFormats: Array<boolean> = [];
  let reqCount = 0;

  const client = new HttpLLMClient(
    (async (_url, init) => {
      reqCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      const hasJsonFormat = Boolean(body.response_format);
      seenResponseFormats.push(hasJsonFormat);

      if (hasJsonFormat) {
        return new Response(
          JSON.stringify({
            error: { message: 'Failed to validate JSON', code: 'json_validate_failed' },
            usage: { total_tokens: 400 },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (reqCount <= 3) {
        return new Response('{"error":"rate_limit_exceeded"}', {
          status: 429,
          headers: { 'retry-after': '1' },
        });
      }

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"routes":[{"method":"GET","path":"/ok"}]}' } }],
          usage: { total_tokens: 500 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
    async () => ({ requestsPerMinute: 30, tokensPerMinute: 8000 })
  );

  const groqCfg: AgentLLMConfig = {
    provider: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: 'gsk_retry_test_key',
    model: 'openai/gpt-oss-120b',
    temperature: 0.2,
    maxTokens: 1024,
  };

  const first = await callAgentJson<{ routes: Array<{ method: string; path: string }> }>(
    client,
    'analyst',
    groqCfg,
    'Return strict JSON',
    'Analyze findings'
  );
  assert.equal(first.routes[0].path, '/ok');
  assert.deepEqual(seenResponseFormats, [true, false, false, false]);

  const second = await callAgentJson<{ routes: Array<{ method: string; path: string }> }>(
    client,
    'reporter',
    groqCfg,
    'Return strict JSON',
    'Summarize findings'
  );
  assert.equal(second.routes[0].path, '/ok');
  assert.deepEqual(seenResponseFormats, [true, false, false, false, false]);
});

test('ApiExecutor autocannon benchmarks load, emits ticks, and detects missing vs active HTTP 429 rate limits', async () => {
  let limitedCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/api/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"authenticated":false}');
      return;
    }
    if (req.url === '/api/limited-login' && req.method === 'POST') {
      limitedCalls += 1;
      if (limitedCalls > 4) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end('{"error":"too many requests"}');
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"error":"invalid credentials"}');
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-autocannon-'));

  try {
    const store = new DataStore(tmpDir);
    await store.init();
    const apiExecutor = new ApiExecutor();
    const emitted: MonitorEvent[] = [];

    const safetyCfg = {
      ...createDefaultSettings().safety,
      allowlist: [`127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`],
      maxRequestsPerMinute: 1200,
    };
    const makeCtx = (runId: string) => ({
      runId,
      targetBaseUrl: baseUrl,
      dryRun: false,
      safety: safetyCfg,
      signal: new AbortController().signal,
      emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) =>
        emitted.push({ ...ev, id: `ev_${emitted.length}`, runId, timestamp: new Date().toISOString() }),
      saveArtifact: (name: string, content: string | Buffer, ext?: string) =>
        store.saveArtifact(name, content, ext),
      guardedFetch: createGuardedFetch(
        safetyCfg,
        new GlobalRateLimiter(1200),
        new KillSwitch()
      ),
    });

    const loadTc: TestCase = {
      id: 'tc_load_health',
      runId: 'run_ac',
      type: 'api_load',
      platform: 'api',
      target: 'GET /health',
      hypothesis: 'Baseline autocannon throughput benchmark',
      expected_safe_behavior: 'Sustained HTTP 200 without 5xx failures',
      steps: ['Run 1s autocannon benchmark'],
      params: { method: 'GET', path: '/health', loadRps: 20, loadDurationSec: 1 },
      lineage: { source: 'recon', refId: 'health' },
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    const loadRes = await apiExecutor.execute(loadTc, makeCtx('run_ac'));
    assert.equal(loadRes.ok, true);
    assert.equal(loadRes.metrics?.engine, 'autocannon');
    assert.ok((loadRes.metrics?.totalRequests ?? 0) >= 10);
    assert.ok((loadRes.metrics?.statusCounts?.s2xx ?? 0) >= 10);
    assert.ok(typeof loadRes.metrics?.p95Ms === 'number');
    assert.ok(loadRes.evidenceKeys.length === 1);
    assert.ok(emitted.some((e) => e.message.includes('autocannon load')));

    const noLimitTc: TestCase = {
      id: 'tc_ratelimit_open',
      runId: 'run_ac',
      type: 'api_load',
      platform: 'api',
      target: 'POST /api/login',
      hypothesis: 'Brute-force rate limiting enforcement (HTTP 429)',
      expected_safe_behavior: 'Return HTTP 429 after rapid login attempts',
      steps: ['Burst POST requests'],
      params: { method: 'POST', path: '/api/login', checkRateLimit: true, loadRps: 20, loadDurationSec: 1 },
      lineage: { source: 'recon', refId: 'login' },
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    const noLimitRes = await apiExecutor.execute(noLimitTc, makeCtx('run_ac'));
    assert.equal(noLimitRes.ok, false);
    assert.equal(noLimitRes.metrics?.engine, 'rate_limit_burst');
    assert.equal(noLimitRes.metrics?.rateLimited, false);
    assert.match(noLimitRes.summary, /No brute-force rate limiting \(HTTP 429\)/);

    const limitedTc: TestCase = {
      id: 'tc_ratelimit_ok',
      runId: 'run_ac',
      type: 'api_load',
      platform: 'api',
      target: 'POST /api/limited-login',
      hypothesis: 'Rate limiting blocks repeated auth probes',
      expected_safe_behavior: 'Return HTTP 429 after threshold',
      steps: ['Burst POST requests'],
      params: {
        method: 'POST',
        path: '/api/limited-login',
        checkRateLimit: true,
        loadRps: 20,
        loadDurationSec: 1,
      },
      lineage: { source: 'recon', refId: 'limited_login' },
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    const limitedRes = await apiExecutor.execute(limitedTc, makeCtx('run_ac'));
    assert.equal(limitedRes.ok, true);
    assert.equal(limitedRes.metrics?.rateLimited, true);
    assert.ok((limitedRes.metrics?.statusCounts?.s429 ?? 0) > 0);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Lighthouse: runLighthouseAudit enforces allowlist, saves artifacts, and maps frontend security/perf findings', async () => {
  await assert.rejects(
    runLighthouseAudit({
      targetUrl: 'http://blocked.example.com',
      preset: 'desktop',
      allowlist: ['localhost:4010'],
    }),
    SafetyBlockedError
  );

  let pollCount = 0;
  const mockRunner = http.createServer(async (req, res) => {
    if (req.url === '/lighthouse' && req.method === 'POST') {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'lh_job_1' }));
      return;
    }
    if (req.url === '/lighthouse/lh_job_1' && req.method === 'GET') {
      pollCount += 1;
      if (pollCount === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobId: 'lh_job_1', phase: 'running', step: 'Auditing...' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jobId: 'lh_job_1',
          phase: 'passed',
          report: {
            url: 'http://localhost:4010',
            preset: 'mobile',
            fetchedAt: new Date().toISOString(),
            scores: { performance: 42, accessibility: 76, bestPractices: 62, seo: 78 },
            metrics: {
              lcpMs: 5200,
              lcpDisplay: '5.2 s',
              cls: 0.28,
              clsDisplay: '0.28',
              fcpMs: 2100,
              fcpDisplay: '2.1 s',
              tbtMs: 710,
              tbtDisplay: '710 ms',
              ttfbMs: 320,
              ttfbDisplay: '320 ms',
            },
            issues: [
              {
                id: 'largest-contentful-paint',
                category: 'performance',
                title: 'Largest Contentful Paint',
                description: 'Slow hero image loading',
                displayValue: '5.2 s',
                score: 0.12,
              },
              {
                id: 'button-name',
                category: 'accessibility',
                title: 'Buttons do not have an accessible name',
                description: 'Screen readers cannot announce icon buttons.',
                score: 0,
              },
              {
                id: 'csp-xss',
                category: 'best-practices',
                title: 'Ensure CSP is effective against XSS attacks',
                description: 'No Content-Security-Policy header found.',
                score: 0,
              },
              {
                id: 'meta-description',
                category: 'seo',
                title: 'Document does not have a meta description',
                description: 'Add a concise description meta tag.',
                score: 0,
              },
            ],
            summary: 'Performance 42, Accessibility 76, Best Practices 62, SEO 78 (mobile)',
          },
          htmlReport: '<!doctype html><html><body><h1>Lighthouse HTML Report</h1></body></html>',
          lhrJson: '{"lighthouseVersion":"12.0.0"}',
        })
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockRunner.listen(0, '127.0.0.1', resolve));
  const addr = mockRunner.address();
  const runnerUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-lh-'));

  try {
    const store = new DataStore(tmpDir);
    await store.init();
    const report = await runLighthouseAudit({
      targetUrl: 'http://localhost:4010',
      preset: 'mobile',
      allowlist: ['localhost:4010'],
      ensureRunnerReady: async () => runnerUrl,
      saveArtifact: (name, content, ext) => store.saveArtifact(name, content, ext),
    });

    assert.equal(report.scores.performance, 42);
    assert.ok(report.htmlArtifactKey?.endsWith('.html'));
    assert.ok(report.jsonArtifactKey?.endsWith('.json'));
    const savedHtml = await store.readArtifact(report.htmlArtifactKey!);
    assert.match(savedHtml ?? '', /Lighthouse HTML Report/);

    const findings = lighthouseReportToFindings('run_lh', report);
    assert.equal(findings.length, 4);
    assert.ok(findings.every((f) => f.domain === 'frontend'));
    const cspFinding = findings.find((f) => f.dedupeKey === 'lighthouse:best-practices');
    assert.equal(cspFinding?.category, 'security');

    const dummyRun: RunRecord = {
      id: 'run_lh',
      targetUrl: 'http://localhost:4010',
      status: 'completed',
      dryRun: false,
      manifestProvided: false,
      startedAt: new Date().toISOString(),
      testCases: [],
      results: [],
      findings,
      faultEvents: [],
      lighthouseReport: report,
      report: {
        runId: 'run_lh',
        targetUrl: 'http://localhost:4010',
        generatedAt: new Date().toISOString(),
        executiveSummary: 'Lighthouse verified frontend issues.',
        stats: {
          totalTestCases: 1,
          executed: 1,
          skipped: 0,
          totalFindings: 4,
          bySeverity: { critical: 0, high: 1, medium: 2, low: 1, info: 0 },
          manifestContradictions: 0,
        },
        endpointMetrics: [
          {
            target: 'POST /api/login',
            requests: 25,
            avgLatencyMs: 8.4,
            failures: 0,
            rps: 24.5,
            p95Ms: 14.2,
            p99Ms: 18.0,
            throughputKBps: 12.1,
            statusCounts: { s2xx: 25, s3xx: 0, s4xx: 0, s429: 0, s5xx: 0 },
          },
        ],
        rankedFindings: findings,
        manifestContradictions: [],
        chaosRecoverySummary: 'No chaos tests executed.',
      },
    };
    const md = store.formatReportMarkdown(dummyRun);
    assert.match(md, /Load & Concurrency Telemetry \(autocannon\)/);
    assert.match(md, /Lighthouse Web Audit \(mobile\)/);
  } finally {
    mockRunner.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Toxiproxy Network Engine enforces allowlist, skips HTTPS safely, and creates/cleans 4 tier proxies', async () => {
  await assert.rejects(
    openManagedToxiproxySession({
      targetUrl: 'http://evil.example.com',
      allowlist: ['localhost:4010'],
    }),
    SafetyBlockedError
  );

  const httpsSession = await openManagedToxiproxySession({
    targetUrl: 'https://staging.example.com',
    allowlist: ['staging.example.com'],
  });
  assert.equal(httpsSession.active, false);
  assert.match(httpsSession.reason ?? '', /HTTPS/);
  await httpsSession.cleanup();

  const createdProxies: string[] = [];
  const attachedToxics: Array<{ proxy: string; type: string }> = [];
  const deletedProxies: string[] = [];

  const mockToxi = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/version' && req.method === 'GET') {
      res.writeHead(200).end('2.9.0');
      return;
    }
    if (req.url === '/proxies' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    if (req.url === '/proxies' && req.method === 'POST') {
      const parsed = JSON.parse(bodyText) as { name: string };
      createdProxies.push(parsed.name);
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(bodyText);
      return;
    }
    const toxicMatch = req.url?.match(/^\/proxies\/([^/]+)\/toxics$/);
    if (toxicMatch && req.method === 'POST') {
      const parsed = JSON.parse(bodyText) as { type: string };
      attachedToxics.push({ proxy: decodeURIComponent(toxicMatch[1]), type: parsed.type });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(bodyText);
      return;
    }
    const delMatch = req.url?.match(/^\/proxies\/([^/]+)$/);
    if (delMatch && req.method === 'DELETE') {
      deletedProxies.push(decodeURIComponent(delMatch[1]));
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockToxi.listen(0, '127.0.0.1', r));
  const addr = mockToxi.address();
  const toxiUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    const session = await openManagedToxiproxySession({
      targetUrl: 'http://localhost:4010',
      allowlist: ['localhost:4010'],
      toxiproxyAdminUrl: toxiUrl,
    });
    assert.equal(session.active, true);
    assert.equal(createdProxies.length, 4);
    assert.ok(attachedToxics.some((t) => t.type === 'slicer'));
    assert.ok(attachedToxics.some((t) => t.type === 'slow_close'));
    assert.ok(session.proxyHosts.slow_3g?.includes(':18083'));

    await session.cleanup();
    assert.equal(deletedProxies.length, 4);
  } finally {
    mockToxi.close();
  }
});

test('Resource telemetry & population breakpoint helpers parse metrics accurately', () => {
  const prom = parsePrometheusMetricsText(
    '# TYPE process_resident_memory_bytes gauge\nprocess_resident_memory_bytes 104857600\nprocess_cpu_seconds_total 12.34\n'
  );
  assert.equal(prom.looksValid, true);
  assert.equal(prom.rssMb, 100);
  assert.equal(prom.cpuSeconds, 12.34);
  assert.equal(parseDockerStatsMemMb('256MiB / 7.8GiB'), 256);
  assert.equal(parseDockerStatsMemMb('1.5GiB / 8GiB'), 1536);

  assert.equal(
    detectSimulationBreakpoint([
      { elapsedSec: 1, users: 15, rps: 30, failRatioPct: 0, p50Ms: 12, p95Ms: 25 },
      { elapsedSec: 3, users: 35, rps: 45, failRatioPct: 8.5, p50Ms: 180, p95Ms: 850 },
    ]),
    35
  );

  const plan = buildDefaultPopulationPlan();
  assert.equal(plan.length, 4);
  assert.equal(plan.reduce((s, p) => s + p.weightPct, 0), 100);
});

test('executeFullSimulation orchestrates Toxiproxy, Locust, Slow-3G UX, and /metrics into findings & Markdown', async () => {
  const targetSrv = http.createServer((req, res) => {
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('# HELP process_resident_memory_bytes Memory\n# TYPE process_resident_memory_bytes gauge\nprocess_resident_memory_bytes 209715200\n');
      return;
    }
    res.writeHead(200).end('OK');
  });

  const deletedOnExit: string[] = [];
  const toxiSrv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url === '/version') return res.writeHead(200).end('2.9.0');
    if (req.url === '/proxies' && req.method === 'GET') return res.writeHead(200).end('{}');
    if (req.url === '/proxies' && req.method === 'POST') return res.writeHead(201).end('{}');
    if (req.url?.includes('/toxics')) return res.writeHead(200).end('{}');
    if (req.method === 'DELETE') {
      deletedOnExit.push(req.url ?? '');
      return res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });

  let locustPolls = 0;
  const locustSrv = http.createServer(async (req, res) => {
    if (req.url === '/simulate' && req.method === 'POST') {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'sim_1' }));
      return;
    }
    if (req.url === '/simulate/sim_1' && req.method === 'GET') {
      locustPolls += 1;
      if (locustPolls === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jobId: 'sim_1',
          phase: 'running',
          step: 'Running...',
          timeline: [{ elapsedSec: 1, users: 20, rps: 40, failRatioPct: 0, p50Ms: 22, p95Ms: 45 }],
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jobId: 'sim_1',
        phase: 'passed',
        timeline: [
          { elapsedSec: 1, users: 20, rps: 40, failRatioPct: 0, p50Ms: 22, p95Ms: 45 },
          { elapsedSec: 3, users: 40, rps: 52, failRatioPct: 12.5, p50Ms: 420, p95Ms: 2100 },
        ],
        summary: {
          totalRequests: 240,
          totalFailures: 30,
          avgRps: 46,
          p50Ms: 180,
          p95Ms: 2100,
          p99Ms: 3200,
        },
        personas: [
          {
            personaId: 'fast_buyers',
            personaName: 'Fast Buyers',
            networkProfile: 'fiber_wifi',
            requests: 120,
            failures: 1,
            failRatePct: 0.8,
            p50Ms: 35,
            p95Ms: 90,
            avgMs: 42,
          },
          {
            personaId: 'flaky_retryers',
            personaName: 'Flaky-Net Retryers',
            networkProfile: 'flaky_drop',
            requests: 120,
            failures: 29,
            failRatePct: 24.2,
            p50Ms: 900,
            p95Ms: 3400,
            avgMs: 1100,
          },
        ],
        locustScript: 'from locust import HttpUser\n',
        rawStatsCsv: 'Name,Request Count\nAggregated,240\n',
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const browserSrv = http.createServer((req, res) => {
    if (req.url === '/simulate-ux' && req.method === 'POST') {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'ux_1' }));
      return;
    }
    if (req.url === '/simulate-ux/ux_1' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jobId: 'ux_1',
        phase: 'passed',
        result: {
          ok: false,
          profile: 'slow_3g_disconnect',
          pageUrl: 'http://127.0.0.1',
          domContentLoadedMs: 2400,
          consoleErrorCount: 1,
          pageErrorCount: 0,
          http5xxCount: 0,
          duplicatePostCount: 2,
          offlineRecoveryOk: true,
          summary: 'Duplicate checkout POSTs fired on Slow-3G double-click.',
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });

  await Promise.all([
    new Promise<void>((r) => targetSrv.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => toxiSrv.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => locustSrv.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => browserSrv.listen(0, '127.0.0.1', r)),
  ]);

  const addrPort = (s: http.Server) => {
    const a = s.address();
    return typeof a === 'object' && a ? a.port : 0;
  };
  const targetPort = addrPort(targetSrv);
  const targetUrl = `http://127.0.0.1:${targetPort}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-sim-'));

  try {
    const store = new DataStore(tmpDir);
    await store.init();
    const simReport = await executeFullSimulation({
      targetUrl,
      preset: 'smoke_mix',
      allowlist: [`127.0.0.1:${targetPort}`],
      ensureSimulationReady: async () => ({
        browserUrl: `http://127.0.0.1:${addrPort(browserSrv)}`,
        locustUrl: `http://127.0.0.1:${addrPort(locustSrv)}`,
        toxiproxyUrl: `http://127.0.0.1:${addrPort(toxiSrv)}`,
      }),
      saveArtifact: (name, content, ext) => store.saveArtifact(name, content, ext),
    });

    assert.equal(simReport.toxiproxyUsed, true);
    assert.equal(simReport.breakpointUsers, 40);
    assert.equal(simReport.resources?.prometheusScraped, true);
    assert.equal(simReport.resources?.processRssMb, 200);
    assert.equal(simReport.slowUxProbe?.duplicatePostCount, 2);
    assert.ok(simReport.locustScriptArtifactKey?.endsWith('.py'));
    assert.equal(deletedOnExit.length, 4);

    const findings = simulationReportToFindings('run_sim', simReport);
    assert.equal(findings.length, 3);
    assert.ok(findings.some((f) => f.dedupeKey === 'simulation:concurrency-breakpoint'));
    assert.ok(findings.some((f) => f.dedupeKey?.includes('network-fragility')));
    assert.ok(findings.some((f) => f.domain === 'frontend' && f.dedupeKey === 'simulation:slow-3g-ux'));

    const md = store.formatReportMarkdown({
      id: 'run_sim',
      targetUrl,
      status: 'completed',
      dryRun: false,
      manifestProvided: false,
      startedAt: new Date().toISOString(),
      testCases: [],
      results: [],
      findings,
      faultEvents: [],
      simulationReport: simReport,
      report: {
        runId: 'run_sim',
        targetUrl,
        generatedAt: new Date().toISOString(),
        executiveSummary: 'Simulation test done.',
        stats: {
          totalTestCases: 1,
          executed: 1,
          skipped: 0,
          totalFindings: findings.length,
          bySeverity: { critical: 0, high: 1, medium: 2, low: 0, info: 0 },
          manifestContradictions: 0,
        },
        endpointMetrics: [],
        rankedFindings: findings,
        manifestContradictions: [],
        chaosRecoverySummary: 'No chaos tests executed.',
      },
    });
    assert.match(md, /Population & Network Chaos Simulation \(smoke_mix\)/);
    assert.match(md, /Flaky-Net Retryers/);
    assert.match(md, /Slow-3G UX Probe/);
  } finally {
    targetSrv.close();
    toxiSrv.close();
    locustSrv.close();
    browserSrv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Enriched .breaker blueprint: parses features/workflows/roles, uncovers unlinked routes, and exploits business-logic & mass-assignment fields', async () => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (method === 'GET' && u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h1>App Shell</h1></body></html>');
        return;
      }
      if (method === 'POST' && u.pathname === '/api/wallet/transfer') {
        const body = JSON.parse(raw || '{}') as { amount?: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, transferred: body.amount ?? 0 }));
        return;
      }
      if (method === 'POST' && u.pathname === '/api/pricing-calc') {
        const reqOrigin = req.headers.origin;
        if (reqOrigin && reqOrigin.includes('untrusted')) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Cross-origin request rejected' }));
          return;
        }
        const body = JSON.parse(raw || '{}') as { amount?: number };
        if (typeof body.amount !== 'number' || body.amount <= 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Positive amount required' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (method === 'POST' && u.pathname === '/api/profile/upgrade') {
        const body = JSON.parse(raw || '{}') as { role?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, role: body.role ?? 'customer' }));
        return;
      }
      if (method === 'GET' && u.pathname === '/api/webhooks/preview') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, previewUrl: u.searchParams.get('url') ?? '' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const targetUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-blueprint-'));

  try {
    const blueprintYaml = `
routes:
  - path: /api/wallet/transfer
    method: POST
    middleware: [requireAuth]
    body_fields: [toEmail, amount]
  - path: /api/pricing-calc
    method: POST
    middleware: []
    body_fields: [displayName, amount]
  - path: /api/profile/upgrade
    method: POST
    middleware: []
    body_fields: [displayName]
  - path: /api/webhooks/preview
    method: GET
    middleware: []
    query_params: [url]

features:
  - name: Peer Wallet Transfers
    description: Transfers store credits between accounts
    entry_routes: [POST /api/wallet/transfer]
    roles_allowed: [customer]
    client_controlled_fields: [toEmail, amount]
    business_invariants: [Transfer amount must be positive]
    sensitive_side_effects: [Modifies wallet balances]

workflows:
  - name: Account Tier Upgrade
    steps: [POST /api/profile/upgrade]
    must_enforce: [Reject role self-escalation]

roles:
  - name: customer
    privilege_level: 1
    privileged_routes: [/api/wallet/transfer]
`;
    const parsed = parseManifestYaml(blueprintYaml);
    assert.equal(parsed.routes.length, 4);
    assert.deepEqual(parsed.routes[0].bodyFields, ['toEmail', 'amount']);
    assert.equal(parsed.features.length, 1);
    assert.equal(parsed.workflows.length, 1);
    assert.equal(parsed.roles.length, 1);

    let designerSawFeatures = false;
    let reconSawManifest = false;
    const llm: LLMClient = {
      async complete(role, _cfg, msgs) {
        const userText = msgs[msgs.length - 1]?.content ?? '';
        if (role === 'recon') {
          if (userText.includes('Peer Wallet Transfers')) reconSawManifest = true;
          return JSON.stringify({ routes: [], authBoundaries: [], inferredDbModels: [] });
        }
        if (role === 'designer') {
          const payload = JSON.parse(userText) as {
            manifestContext?: { features?: Array<{ name: string }> };
          };
          designerSawFeatures = (payload.manifestContext?.features ?? []).some(
            (f) => f.name === 'Peer Wallet Transfers'
          );
          return JSON.stringify({ testCases: [] });
        }
        if (role === 'analyst') return JSON.stringify({ findings: [], followUpRequests: [] });
        if (role === 'reporter') return JSON.stringify({ executiveSummary: 'Done', chaosRecoverySummary: 'N/A' });
        return '{}';
      },
      async testConnectivity(role) {
        return { role, ok: true, latencyMs: 1, message: 'OK' };
      },
    };

    const store = new DataStore(tmpDir);
    const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);
    await store.saveSettings(settings);
    const orch = new RunOrchestrator(store, llm);
    const run = await orch.startRun({ targetUrl, manifestYaml: blueprintYaml, skipLoad: true }, () => { });

    assert.equal(reconSawManifest, false, 'Live recon must stay blind to manifest (FR-5)');
    assert.equal(designerSawFeatures, true, 'Test Case Designer must receive feature blueprints');
    assert.ok(run.attackSurface?.features?.length === 1);
    assert.ok(run.testCases.some((tc) => tc.lineage.source === 'manifest' && tc.target.includes('/api/wallet/transfer')));

    const walletRes = run.results.find((r) => r.summary.includes('negative/tampered values') && r.summary.includes('/api/wallet/transfer'));
    const safeRes = run.results.find((r) => r.testCaseId === run.testCases.find((t) => t.target.includes('/api/pricing-calc'))?.id);
    const massRes = run.results.find((r) => r.summary.includes('Mass assignment') && r.summary.includes('/api/profile/upgrade'));
    const ssrfRes = run.results.find((r) => r.summary.includes('169.254.169.254') && r.summary.includes('/api/webhooks/preview'));

    assert.ok(walletRes && !walletRes.ok, 'Negative transfer bug should be flagged');
    assert.ok(safeRes && safeRes.ok && !safeRes.summary.includes('negative/tampered'), 'Validated transfer should not false-positive');
    assert.ok(massRes && !massRes.ok, 'Mass assignment role escalation should be flagged');
    assert.ok(ssrfRes && !ssrfRes.ok, 'GET SSRF webhook preview should be flagged');

    // Also confirm direct designTestCases unit helper queues manifest feature cases when surface lacks them
    const directCases = await designTestCases(
      'run_direct',
      { runId: 'run_direct', targetBaseUrl: targetUrl, version: 1, createdAt: new Date().toISOString(), routes: [], forms: [], authBoundaries: [], dbModels: [], techStack: {} },
      { targetUrl, skipLoad: true },
      settings.safety,
      llm,
      settings.agents.designer,
      () => { },
      undefined,
      parsed
    );
    assert.ok(directCases.some((tc) => tc.params?.featureName === 'Peer Wallet Transfers'));
  } finally {
    srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Prompt chunking splits Recon, Designer, and Analyst calls automatically when exceeding Groq prompt budget', async () => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/') {
      const links = Array.from({ length: 12 }, (_, i) => `<a href="/api/item/${i}?q=test">/api/item/${i}</a>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body>${links}</body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;

  try {
    const callsByRole: Record<string, number> = { recon: 0, designer: 0, analyst: 0 };
    const chunkClient: LLMClient = {
      async getPromptTokenBudget() {
        return 800; // tight prompt cap forces multi-batch chunking cleanly
      },
      async complete(role, _cfg, msgs) {
        callsByRole[role] = (callsByRole[role] ?? 0) + 1;
        if (role === 'recon') {
          const p = JSON.parse(msgs[msgs.length - 1].content) as { crawledRoutes: Array<{ path: string }> };
          return JSON.stringify({
            routes: p.crawledRoutes.map((r) => ({ method: 'GET', path: r.path })),
            authBoundaries: [`checked:${p.crawledRoutes[0]?.path ?? 'none'}`],
            inferredDbModels: [],
          });
        }
        if (role === 'designer') {
          return JSON.stringify({
            testCases: [
              {
                type: 'api_security',
                platform: 'api',
                target: `GET /api/batch_${callsByRole.designer}`,
                hypothesis: `Batch ${callsByRole.designer} check`,
                expected_safe_behavior: 'Safe',
                steps: ['Probe'],
                params: { method: 'GET', path: `/api/batch_${callsByRole.designer}` },
              },
            ],
          });
        }
        if (role === 'analyst') {
          const p = JSON.parse(msgs[msgs.length - 1].content) as {
            failedResults: Array<{ testCaseId: string }>;
          };
          return JSON.stringify({
            findings: p.failedResults.map((r) => ({
              testCaseId: r.testCaseId,
              title: `Finding ${r.testCaseId}`,
              severity: 'medium',
              category: 'security',
              remediation: 'Fix check',
            })),
            followUpRequests: [],
          });
        }
        return '{}';
      },
      async testConnectivity(role) {
        return { role, ok: true, latencyMs: 1, message: 'OK' };
      },
    };

    const settings = makeConfiguredSettings([`127.0.0.1:${port}`]);
    const ctx = {
      runId: 'r_chunk',
      targetBaseUrl: `http://127.0.0.1:${port}`,
      dryRun: false,
      safety: settings.safety,
      signal: new AbortController().signal,
      emit: () => { },
      saveArtifact: async () => 'art',
      guardedFetch: fetch,
    };

    const surface = await runLiveRecon(ctx, chunkClient, settings.agents.recon, () => { });
    assert.ok(callsByRole.recon >= 2, `Expected Recon to split into >=2 chunks, got ${callsByRole.recon}`);
    assert.ok(surface.routes.length >= 12);

    const manifest = parseManifestYaml(
      [
        'routes:',
        ...Array.from({ length: 12 }, (_, i) => `  - path: /api/extra/${i}\n    method: POST\n    middleware: []`),
        'features:',
        ...Array.from(
          { length: 6 },
          (_, i) =>
            `  - name: Feature ${i}\n    entry_routes: [POST /api/extra/${i}]\n    client_controlled_fields: [amount]\n    business_invariants: [Must validate positive amount ${i}]`
        ),
      ].join('\n')
    );

    const cases = await designTestCases(
      'r_chunk',
      surface,
      { targetUrl: ctx.targetBaseUrl, skipLoad: true },
      settings.safety,
      chunkClient,
      settings.agents.designer,
      () => { },
      undefined,
      manifest
    );
    assert.ok(callsByRole.designer >= 3, `Expected Designer to split into >=3 chunks, got ${callsByRole.designer}`);
    assert.ok(cases.some((c) => c.target.includes('/api/batch_1')));
    assert.ok(cases.some((c) => c.target.includes('/api/batch_2')));

    const manyFailures = Array.from({ length: 14 }, (_, i) => ({
      testCaseId: `tc_${String(i + 1).padStart(4, '0')}`,
      runId: 'r_chunk',
      executor: 'API Executor',
      type: 'api_security' as const,
      ok: false,
      summary: `Failure detail payload ${i} `.repeat(6),
      statusCode: 200,
      latencyMs: 5,
      evidenceKeys: [],
      timestamp: new Date().toISOString(),
    }));
    const analyzed = await analyzeResultsAndAdapt(
      'r_chunk',
      manyFailures,
      [],
      manyFailures.map((f) => ({
        id: f.testCaseId,
        runId: 'r_chunk',
        type: 'api_security' as const,
        platform: 'api',
        target: `GET /api/f/${f.testCaseId}`,
        hypothesis: 'check',
        expected_safe_behavior: 'safe',
        steps: ['step'],
        lineage: { source: 'recon' as const, refId: '1' },
        status: 'failed' as const,
        createdAt: new Date().toISOString(),
      })),
      chunkClient,
      settings.agents.analyst,
      () => { }
    );
    assert.ok(callsByRole.analyst >= 2, `Expected Analyst to split into >=2 chunks, got ${callsByRole.analyst}`);
    assert.equal(analyzed.findings.length, 14);
  } finally {
    srv.close();
  }
});
