import yaml from 'js-yaml';
import {
  AgentLLMConfig,
  AttackSurfaceDbModel,
  AttackSurfaceForm,
  AttackSurfaceMap,
  AttackSurfaceRoute,
  ChaosFaultEvent,
  ExecutionResult,
  ExecutorContext,
  FinalReport,
  Finding,
  FindingDomain,
  FindingSeverity,
  MonitorEvent,
  PriorRunDiff,
  RunRecord,
  RunStartOptions,
  SafetyConfig,
  TestCase,
  TestCaseType,
} from '../shared/types.js';
import { isAgentExecutionIssue } from '../shared/caseOutcomes.js';
import { callAgentJson, LLMClient } from './llm.js';
import { redactString, redactValue } from './safety.js';

export interface ParsedManifest {
  routes: Array<{
    path: string;
    method: string;
    middleware: string[];
    rawText: string;
  }>;
  forms: Array<{
    pageUrl: string;
    action: string;
    inputs: Array<{ name: string; type: string }>;
  }>;
  dbModels: AttackSurfaceDbModel[];
  authProtectedPaths: Set<string>;
  authUnprotectedPaths: Set<string>;
  techStack: Record<string, string>;
}

export function parseManifestYaml(rawYaml: string): ParsedManifest {
  const doc = (yaml.load(rawYaml) ?? {}) as Record<string, unknown>;
  const routesRaw = Array.isArray(doc.routes) ? doc.routes : [];
  const pagesRaw = Array.isArray(doc.pages_and_forms) ? doc.pages_and_forms : [];
  const dbRaw = Array.isArray(doc.database) ? doc.database : [];
  const authRaw = (doc.auth && typeof doc.auth === 'object' ? doc.auth : {}) as Record<string, unknown>;
  const stackRaw = (doc.tech_stack && typeof doc.tech_stack === 'object' ? doc.tech_stack : {}) as Record<string, unknown>;

  const routes = routesRaw.map((r) => {
    const obj = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const rawPath = String(obj.path ?? obj.route ?? '/').split(' ')[0];
    const method = String(obj.method ?? (String(obj.path ?? '').split(' ')[1] || 'GET')).toUpperCase();
    const middleware = Array.isArray(obj.middleware)
      ? obj.middleware.map(String)
      : Array.isArray(obj.decorators)
        ? obj.decorators.map(String)
        : [];
    return {
      path: normalizeRoutePath(rawPath),
      method,
      middleware,
      rawText: JSON.stringify(obj),
    };
  });

  const forms = pagesRaw.map((p) => {
    const obj = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
    const inputsRaw = Array.isArray(obj.inputs) ? obj.inputs : Array.isArray(obj.fields) ? obj.fields : [];
    return {
      pageUrl: String(obj.route ?? obj.url ?? '/'),
      action: String(obj.submits_to ?? obj.endpoint ?? obj.action ?? '/'),
      inputs: inputsRaw.map((i) => {
        const inp = (i && typeof i === 'object' ? i : {}) as Record<string, unknown>;
        return { name: String(inp.name ?? 'field'), type: String(inp.type ?? 'text') };
      }),
    };
  });

  const dbModels: AttackSurfaceDbModel[] = dbRaw.map((d) => {
    const obj = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
    const cols = Array.isArray(obj.columns) ? obj.columns : [];
    return {
      name: String(obj.name ?? obj.table ?? obj.model ?? 'unknown'),
      columns: cols.map((c) => {
        const col = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
        return { name: String(col.name ?? c), type: String(col.type ?? 'unknown') };
      }),
      observed: false,
      manifestSourced: true,
    };
  });

  const authProtectedPaths = new Set<string>();
  const authUnprotectedPaths = new Set<string>();
  const attached = Array.isArray(authRaw.attached_to) ? authRaw.attached_to : [];
  const notAttached = Array.isArray(authRaw.not_attached_to) ? authRaw.not_attached_to : [];
  for (const p of attached) authProtectedPaths.add(normalizeRoutePath(String(p)));
  for (const p of notAttached) authUnprotectedPaths.add(normalizeRoutePath(String(p)));

  const techStack: Record<string, string> = {};
  for (const [k, v] of Object.entries(stackRaw)) {
    techStack[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }

  return { routes, forms, dbModels, authProtectedPaths, authUnprotectedPaths, techStack };
}

export function normalizeRoutePath(p: string): string {
  const pathOnly = p.split('?')[0].trim() || '/';
  return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
}

function routesMatch(a: string, b: string): boolean {
  const segA = normalizeRoutePath(a).replace(/\/+$/, '').split('/').filter(Boolean);
  const segB = normalizeRoutePath(b).replace(/\/+$/, '').split('/').filter(Boolean);
  if (segA.length !== segB.length) return false;
  return segA.every((part, idx) => {
    const other = segB[idx];
    const isParamA = part.startsWith(':') || /^\{.+\}$/.test(part) || /^\d+$/.test(part);
    const isParamB = other.startsWith(':') || /^\{.+\}$/.test(other) || /^\d+$/.test(other);
    return part === other || (isParamA && isParamB);
  });
}

function extractParamsFromPath(p: string): string[] {
  const matches = p.match(/(?::([a-zA-Z0-9_]+)|\{([a-zA-Z0-9_]+)\})/g) ?? [];
  return matches.map((m) => m.replace(/^[:{]|}$/g, ''));
}

function extractJsApiCalls(source: string): Array<{ method: string; path: string; explicitMethod: boolean }> {
  const calls: Array<{ method: string; path: string; explicitMethod: boolean }> = [];
  const seen = new Set<string>();
  for (const m of source.matchAll(
    /["'`](?:https?:\/\/[^/"'`]+)?(\/api\/(?:[a-zA-Z0-9_.:?=-]|\/|\$\{[^}]+\})+)["'`]/g
  )) {
    const rawLit = m[1].split('?')[0].replace(/\$\{[^}]+\}/g, ':id');
    const apiPath = normalizeRoutePath(rawLit);
    const start = Math.max(0, (m.index ?? 0) - 24);
    const window = source.slice(start, (m.index ?? 0) + m[0].length + 120);
    const stmt = window.split(/[;\n]/)[0] ?? window;
    const methodMatch = stmt.match(/method\s*:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/i);
    const method = (methodMatch?.[1] ?? 'GET').toUpperCase();
    const explicitMethod = Boolean(methodMatch);
    const k = `${method} ${apiPath}`;
    if (!seen.has(k)) {
      seen.add(k);
      calls.push({ method, path: apiPath, explicitMethod });
    }
  }
  return calls;
}

function parseHtmlFormsAndLinks(html: string, pageUrl: string): {
  links: string[];
  forms: AttackSurfaceForm[];
  scripts: string[];
  apiCalls: Array<{ method: string; path: string; explicitMethod: boolean }>;
} {
  const links = new Set<string>();
  for (const m of html.matchAll(/href=["']([^"'#]+)["']/gi)) {
    if (m[1].startsWith('/') || m[1].startsWith(pageUrl)) links.add(m[1]);
  }
  const scripts = new Set<string>();
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
    scripts.add(m[1]);
  }
  const apiCalls = extractJsApiCalls(html);

  const forms: AttackSurfaceForm[] = [];
  let idx = 0;
  for (const fm of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    idx++;
    const attrs = fm[1];
    const body = fm[2];
    const action = (attrs.match(/action=["']([^"']*)["']/i)?.[1] || pageUrl).trim();
    const method = (attrs.match(/method=["']([^"']*)["']/i)?.[1] || 'GET').toUpperCase();
    const inputs: Array<{ name: string; type: string }> = [];
    for (const im of body.matchAll(/<(?:input|textarea|select)\b([^>]*)>/gi)) {
      const iAttrs = im[1];
      const name = iAttrs.match(/name=["']([^"']+)["']/i)?.[1];
      if (!name) continue;
      const type = (iAttrs.match(/type=["']([^"']+)["']/i)?.[1] || 'text').toLowerCase();
      inputs.push({ name, type });
    }
    forms.push({
      id: `form_${idx}`,
      pageUrl,
      action,
      method,
      inputs,
      observed: true,
      manifestSourced: false,
    });
  }

  return {
    links: [...links],
    forms,
    scripts: [...scripts],
    apiCalls,
  };
}

/**
 * Exploit-first live Recon Agent (FR-1, FR-5). Never consumes manifest before probing completes.
 */
export async function runLiveRecon(
  ctx: ExecutorContext,
  llm: LLMClient,
  config: AgentLLMConfig,
  emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void
): Promise<AttackSurfaceMap> {
  emit({
    plane: 'brain',
    actor: 'Recon Agent',
    kind: 'agent_thinking',
    message: `Starting exploit-first live discovery on ${ctx.targetBaseUrl} (dryRun=${ctx.dryRun})`,
  });

  const discoveredRoutes = new Map<string, AttackSurfaceRoute>();
  const discoveredForms: AttackSurfaceForm[] = [];
  const samples: Array<{ path: string; status: number; snippet: string }> = [];
  const techStack: Record<string, string> = {};

  const recordRoute = (
    method: string,
    rawPath: string,
    status?: number,
    headers?: Headers
  ) => {
    const norm = normalizeRoutePath(rawPath);
    const key = `${method.toUpperCase()} ${norm}`;
    const existing = discoveredRoutes.get(key);
    const requiresAuth = status === 401 || status === 403;
    const poweredBy = headers?.get('x-powered-by') || headers?.get('server');
    if (poweredBy) techStack.server = poweredBy;

    if (existing) {
      if (status !== undefined) {
        existing.observedStatus = status;
        existing.observed = status < 400 || requiresAuth;
        existing.provenance = existing.observed ? 'observed' : 'inferred';
      }
      if (status === 401 || status === 403) existing.observedRequiresAuth = true;
      else if (status && status < 400 && existing.observedRequiresAuth === undefined) {
        existing.observedRequiresAuth = false;
      }
      return;
    }

    discoveredRoutes.set(key, {
      id: `rt_${discoveredRoutes.size + 1}`,
      method: method.toUpperCase(),
      path: norm,
      observed: status !== undefined && (status < 400 || requiresAuth),
      manifestSourced: false,
      provenance: status !== undefined && (status < 400 || requiresAuth) ? 'observed' : 'inferred',
      observedStatus: status,
      observedRequiresAuth: status !== undefined ? requiresAuth : undefined,
      paramNames: extractParamsFromPath(norm),
      inputFields: [],
    });
  };

  if (ctx.dryRun) {
    recordRoute('GET', '/');
  } else {
    const base = ctx.targetBaseUrl.replace(/\/+$/, '');
    const pagesToCrawl = ['/'];
    const visitedPages = new Set<string>();

    // 1. Check OpenAPI / Swagger endpoints first
    for (const specPath of ['/openapi.json', '/swagger.json', '/api-docs']) {
      try {
        const res = await ctx.guardedFetch(`${base}${specPath}`);
        if (res.ok) {
          const text = await res.text();
          try {
            const spec = JSON.parse(text) as { paths?: Record<string, Record<string, unknown>> };
            if (spec.paths) {
              for (const [p, methods] of Object.entries(spec.paths)) {
                for (const m of Object.keys(methods)) {
                  if (/^(get|post|put|patch|delete|head|options)$/i.test(m)) {
                    recordRoute(m, p);
                  }
                }
              }
            }
          } catch {
            // Not JSON OpenAPI
          }
        }
      } catch {
        // Ignore missing spec endpoints
      }
    }

    // 2. Crawl root & linked HTML pages + linked JS files for forms, query params, and API references
    while (pagesToCrawl.length > 0 && visitedPages.size < 16) {
      const pagePath = pagesToCrawl.shift()!;
      if (visitedPages.has(pagePath)) continue;
      visitedPages.add(pagePath);

      try {
        const url = new URL(pagePath, base).toString();
        const res = await ctx.guardedFetch(url, { redirect: 'manual' });
        const contentType = res.headers.get('content-type') ?? '';
        recordRoute('GET', pagePath, res.status, res.headers);
        const body = await res.text();
        samples.push({ path: pagePath, status: res.status, snippet: body.slice(0, 400) });

        if (contentType.includes('html') || body.includes('<html')) {
          const parsed = parseHtmlFormsAndLinks(body, pagePath);
          discoveredForms.push(...parsed.forms);
          for (const form of parsed.forms) {
            recordRoute(form.method, form.action);
            const rt = discoveredRoutes.get(`${form.method} ${normalizeRoutePath(form.action)}`);
            if (rt) rt.inputFields = [...new Set([...rt.inputFields, ...form.inputs.map((i) => i.name)])];
          }
          for (const link of parsed.links) {
            const parsedLink = new URL(link, base);
            const p = parsedLink.pathname;
            const queryKeys = [...parsedLink.searchParams.keys()];
            if (queryKeys.length > 0 || p.startsWith('/api/')) {
              recordRoute('GET', p);
              const rt = discoveredRoutes.get(`GET ${normalizeRoutePath(p)}`);
              if (rt && queryKeys.length > 0) {
                rt.inputFields = [...new Set([...rt.inputFields, ...queryKeys])];
              }
            }
            if (!visitedPages.has(p) && !p.startsWith('/api/')) pagesToCrawl.push(p);
          }
          for (const call of parsed.apiCalls) recordRoute(call.method, call.path);

          for (const scriptSrc of parsed.scripts.slice(0, 5)) {
            try {
              const sRes = await ctx.guardedFetch(new URL(scriptSrc, base).toString());
              if (sRes.ok) {
                const js = await sRes.text();
                for (const call of extractJsApiCalls(js)) {
                  recordRoute(call.method, call.path);
                }
              }
            } catch {
              // Ignore script fetch failure
            }
          }
        }
      } catch {
        // Ignore single page failure
      }
    }

    // 3. Probe common API endpoints and check unauthenticated status on all discovered routes
    const commonProbes = ['/health', '/api/health', '/api', '/api/products', '/api/users', '/api/orders', '/api/login', '/api/admin/users'];
    for (const p of commonProbes) {
      const hasAny = [...discoveredRoutes.values()].some((r) => routesMatch(r.path, p));
      if (!hasAny) {
        try {
          const res = await ctx.guardedFetch(`${base}${p}`);
          if (res.status !== 404) {
            recordRoute('GET', p, res.status, res.headers);
            const txt = await res.text();
            samples.push({ path: p, status: res.status, snippet: txt.slice(0, 300) });
          }
        } catch {
          // Ignore probe errors
        }
      }
    }

    // Probe unauthenticated GET on discovered API routes missing status
    for (const [routeKey, rt] of [...discoveredRoutes.entries()]) {
      if (rt.method === 'GET' && rt.observedStatus === undefined && rt.path.startsWith('/api')) {
        const concrete = rt.path.replace(/:([a-zA-Z0-9_]+)/g, '1').replace(/\{([^}]+)\}/g, '1');
        try {
          const res = await ctx.guardedFetch(`${base}${concrete}`, { method: 'GET' });
          if (res.status === 405) {
            const allowHeader = res.headers.get('allow') ?? '';
            const allowedMethods = allowHeader
              .split(',')
              .map((m) => m.trim().toUpperCase())
              .filter((m) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(m));
            for (const allowedMethod of allowedMethods) {
              recordRoute(allowedMethod, rt.path);
            }
            if (!allowedMethods.includes('GET')) {
              // Avoid retaining a phantom inferred GET route when the endpoint explicitly rejects GET with 405
              discoveredRoutes.delete(routeKey);
            }
            samples.push({ path: concrete, status: 405, snippet: `405 Allow: ${allowHeader}` });
            continue;
          }
          if (res.status !== 404) {
            rt.observedStatus = res.status;
            rt.observed = res.ok || res.status === 401 || res.status === 403;
            rt.provenance = rt.observed ? 'observed' : 'inferred';
            rt.observedRequiresAuth = res.status === 401 || res.status === 403;
            const txt = await res.text();
            samples.push({ path: concrete, status: res.status, snippet: txt.slice(0, 300) });
          }
        } catch {
          // Keep route even if concrete probe failed
        }
      }
    }
  }

  // 4. Recon Brain LLM enriches routes, infers auth boundaries & DB models from observed data
  const prompt = JSON.stringify({
    targetBaseUrl: ctx.targetBaseUrl,
    dryRun: ctx.dryRun,
    crawledRoutes: [...discoveredRoutes.values()],
    crawledForms: discoveredForms,
    responseSamples: samples.slice(0, 12).map((s) => ({ ...s, snippet: redactString(s.snippet) })),
  });

  const enriched = await callAgentJson<{
    routes?: Array<{
      method: string;
      path: string;
      requiresAuth?: boolean;
      inputFields?: string[];
    }>;
    authBoundaries?: string[];
    inferredDbModels?: Array<{ name: string; columns: Array<{ name: string; type: string }> }>;
  }>(
    llm,
    'recon',
    config,
    `You are the Aether-Breaker Recon Agent — a senior appsec engineer doing authorized recon on a system you have explicit permission to test. Your mindset: nothing is in-scope until directly observed; nothing observed gets dismissed as "probably fine."

Analyze ONLY live crawled observations (no manifest exists yet, and even where one later exists, direct observation always wins over it).

Methodology — apply before writing output:
1. Enumerate every route/method/status actually observed, including ones the UI never links to (405 Allow headers, OPTIONS responses, a form posting to a different path than rendered all count).
2. Compare sibling paths/methods against each other. If GET on a resource requires auth but PATCH/DELETE on the same resource doesn't (or vice versa), that inconsistency itself goes in authBoundaries — don't normalize it away.
3. Treat verbose error bodies, stack traces, framework/version headers, and debug endpoints as recon signal. Note them in authBoundaries even though they aren't auth findings per se.
4. Classify requiresAuth strictly from observed behavior: 401/403 on an unauthenticated request = true, 200 with data = false. Anything ambiguous (redirect, partial data) gets reported as observed, never guessed.

Hard rules:
- NEVER invent working GET endpoints when HTML forms or HTTP 405 Allow headers show POST/other methods.
- NEVER report an observed HTTP 401/403 route as absent.
- NEVER silently merge two endpoints differing by trailing slash, case, or version prefix — report them as observed, even if redundant.
- If a route's auth requirement couldn't be determined from what was actually sent/received, say so explicitly rather than defaulting either way.

Return strict JSON:
{
  "routes": [{"method":"GET|POST|PUT|DELETE","path":"/api/...","requiresAuth":boolean,"inputFields":["..."]}],
  "authBoundaries": ["short description of auth checks/gaps observed"],
  "inferredDbModels": [{"name":"orders","columns":[{"name":"id","type":"number"}]}]
}`,
    prompt,
    ctx.signal
  );

  for (const r of enriched.routes ?? []) {
    const method = r.method.toUpperCase();
    const normPath = normalizeRoutePath(r.path);
    const key = `${method} ${normPath}`;
    const existing = discoveredRoutes.get(key);
    if (existing) {
      if (r.inputFields?.length && existing.inputFields.length === 0) {
        existing.inputFields = r.inputFields;
      }
    } else {
      const samePathOtherMethod = [...discoveredRoutes.values()].some((d) => routesMatch(d.path, normPath));
      if (method === 'GET' && samePathOtherMethod) continue;
      discoveredRoutes.set(key, {
        id: `rt_${discoveredRoutes.size + 1}`,
        method,
        path: normPath,
        observed: false,
        manifestSourced: false,
        provenance: 'inferred',
        paramNames: extractParamsFromPath(r.path),
        inputFields: r.inputFields ?? [],
      });
    }
  }

  const surface: AttackSurfaceMap = {
    runId: ctx.runId,
    targetBaseUrl: ctx.targetBaseUrl,
    version: 1,
    createdAt: new Date().toISOString(),
    routes: [...discoveredRoutes.values()],
    forms: discoveredForms,
    authBoundaries: enriched.authBoundaries ?? [],
    dbModels: (enriched.inferredDbModels ?? []).map((m) => ({
      ...m,
      observed: true,
      manifestSourced: false,
    })),
    techStack,
  };

  emit({
    plane: 'brain',
    actor: 'Recon Agent',
    kind: 'agent_done',
    message: `Live recon mapped ${surface.routes.length} routes and ${surface.forms.length} forms.`,
  });

  return surface;
}

/**
 * Reconcile manifest claims AFTER independent discovery & execution (FR-3, FR-4).
 */
export function reconcileManifest(
  runId: string,
  surface: AttackSurfaceMap,
  results: ExecutionResult[],
  parsed: ParsedManifest
): { updatedSurface: AttackSurfaceMap; contradictionFindings: Finding[] } {
  const updated = structuredClone(surface);
  const contradictions: Finding[] = [];
  const now = new Date().toISOString();

  const isAuthMiddleware = (mw: string[]) =>
    mw.some((m) => /auth|admin|jwt|session|guard|protect|role|verify/i.test(m));

  for (const mRoute of parsed.routes) {
    const match = updated.routes.find(
      (r) => r.method === mRoute.method && routesMatch(r.path, mRoute.path)
    );
    const claimsAuth =
      isAuthMiddleware(mRoute.middleware) ||
      [...parsed.authProtectedPaths].some((p) => routesMatch(p, mRoute.path));

    if (!match) {
      updated.routes.push({
        id: `rt_${updated.routes.length + 1}`,
        method: mRoute.method,
        path: mRoute.path,
        observed: false,
        manifestSourced: true,
        provenance: 'manifest',
        manifestMiddleware: mRoute.middleware,
        manifestRequiresAuth: claimsAuth,
        contradictionNote: 'Declared in manifest but not observed during live probing.',
        paramNames: extractParamsFromPath(mRoute.path),
        inputFields: [],
      });
      continue;
    }

    match.manifestSourced = true;
    match.manifestMiddleware = mRoute.middleware;
    match.manifestRequiresAuth = claimsAuth;
    match.provenance = match.observed ? 'both' : 'manifest';
    if (!match.observed) continue;

    const observedUnprotected = match.observedStatus !== undefined && match.observedStatus >= 200 && match.observedStatus < 300 && match.observedRequiresAuth === false;

    if (claimsAuth && observedUnprotected) {
      match.provenance = 'contradiction';
      match.contradictionNote = `Manifest claims auth middleware [${mRoute.middleware.join(', ') || 'auth'}], but live probe succeeded without auth.`;
      contradictions.push({
        id: `find_mc_${contradictions.length + 1}`,
        runId,
        testCaseId: 'manifest_reconcile',
        title: `Manifest contradiction: ${match.method} ${match.path} claimed protected but open live`,
        severity: 'high',
        category: 'manifest_contradiction',
        target: `${match.method} ${match.path}`,
        description: match.contradictionNote,
        expectedBehavior: `Route enforces authentication/authorization per manifest (${mRoute.middleware.join(', ') || 'auth'}).`,
        observedBehavior: `Unauthenticated request returned HTTP ${match.observedStatus}.`,
        remediation: 'Attach and verify server-side auth/role middleware on this route handler.',
        evidenceKeys: [],
        timestamp: now,
      });
    } else if (!claimsAuth && [...parsed.authUnprotectedPaths].some(p => routesMatch(p, match.path)) && match.observedRequiresAuth === true) {
      match.provenance = 'contradiction';
      match.contradictionNote = 'Live route enforces auth (401/403) while manifest lists no auth middleware.';
      contradictions.push({
        id: `find_mc_${contradictions.length + 1}`,
        runId,
        testCaseId: 'manifest_reconcile',
        title: `Manifest contradiction: ${match.method} ${match.path} enforces auth undocumented in manifest`,
        severity: 'info',
        category: 'manifest_contradiction',
        target: `${match.method} ${match.path}`,
        description: match.contradictionNote,
        expectedBehavior: 'Manifest accurately documents attached auth middleware.',
        observedBehavior: `Live probe returned HTTP ${match.observedStatus}.`,
        remediation: 'Update manifest or inspect inherited router-level middleware.',
        evidenceKeys: [],
        timestamp: now,
      });
    }
  }

  for (const obs of updated.routes) {
    if (obs.observed && obs.observedStatus !== undefined && !obs.manifestSourced && obs.path.startsWith('/api') && !parsed.forms.some(form => routesMatch(form.action, obs.path))) {
      contradictions.push({
        id: `find_mc_${contradictions.length + 1}`,
        runId,
        testCaseId: 'manifest_reconcile',
        title: `Undocumented live endpoint missing from manifest: ${obs.method} ${obs.path}`,
        severity: 'medium',
        category: 'manifest_contradiction',
        target: `${obs.method} ${obs.path}`,
        description: 'Live probing discovered an API endpoint not declared in security_audit.breaker.',
        expectedBehavior: 'All exposed API routes are documented in the manifest.',
        observedBehavior: `Observed ${obs.method} ${obs.path} (HTTP ${obs.observedStatus ?? 'reachable'}).`,
        remediation: 'Audit whether this shadow/undocumented endpoint should be protected or removed.',
        evidenceKeys: [],
        timestamp: now,
      });
    }
  }

  for (const model of parsed.dbModels) {
    if (!updated.dbModels.some((m) => m.name.toLowerCase() === model.name.toLowerCase())) {
      updated.dbModels.push(model);
    }
  }
  updated.techStack = { ...parsed.techStack, ...updated.techStack };

  return { updatedSurface: updated, contradictionFindings: contradictions };
}

/**
 * Sole Test Case Designer (Brain) generating typed cases across all executors (FR-6..FR-9).
 */
export async function designTestCases(
  runId: string,
  surface: AttackSurfaceMap,
  options: RunStartOptions,
  safety: SafetyConfig,
  llm: LLMClient,
  config: AgentLLMConfig,
  emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
  signal?: AbortSignal
): Promise<TestCase[]> {
  emit({
    plane: 'brain',
    actor: 'Test Case Designer',
    kind: 'agent_thinking',
    message: `Designing test cases from ${surface.routes.length} routes and ${surface.forms.length} forms.`,
  });

  const planned = await callAgentJson<{
    testCases?: Array<Partial<TestCase>>;
  }>(
    llm,
    'designer',
    config,
    `You are the Aether-Breaker Test Case Designer — you build a prioritized attack plan like a senior pentester, not a checklist-filler. Every test case must be falsifiable: a clear pass/fail that doesn't depend on opinion.

Design against this taxonomy, prioritized by what the attack surface map actually exposes — don't pad with cases that don't fit this target:
- Broken object-level auth (IDOR/BOLA): sequential/guessable IDs reused across a different identity than the one that created the resource
- Broken function-level auth (BFLA): a lower-privileged or unauthenticated identity hitting an endpoint whose sibling implies elevated privilege
- Excessive data exposure: response fields beyond what the UI renders (internal IDs, other users' data, unmasked sensitive fields)
- Mass assignment: body fields the client shouldn't control (role, isAdmin, price, ownerId, status) sent anyway
- Auth/session abuse: token reuse after logout, missing expiry enforcement, predictable reset/invite tokens
- Business-logic abuse: negative/zero quantities or prices, skipping a required workflow step, redeeming a one-time action twice
- Race conditions: two identical state-changing requests fired concurrently against a limited resource (balance, inventory, single-use coupon)
- Input handling: boundary values, type confusion, encoding tricks (unicode, double-encoding) on fields feeding a query, path, or rendered output
- browser_internals: client-held values (cookies, localStorage, JWT payload) encoding role/permission/identity, to verify the server independently re-validates rather than trusting the client
- chaos: dependency failure during a multi-step/state-changing flow specifically, where partial-failure risk is highest

Generate up to 10 concise, NON-DESTRUCTIVE test cases from the provided attack surface map (keep hypothesis, expected_safe_behavior, and 1-2 short steps brief; exhaustive per-route coverage is added automatically). Favor chaining two weak signals from the map (e.g. an exposed internal ID plus a route with unclear auth) over isolated single-field checks — that's where real bugs hide.

Every hypothesis must name the specific mechanism tested (not "check for security issues" — name the actual class, e.g. "IDOR via sequential order ID").

Types: api_load, api_security, ui_security, browser_internals, chaos.
Return strict JSON: {"testCases":[{
  "type": "api_security",
  "platform": "api|web|infra",
  "target": "METHOD /path or cookie/storage",
  "hypothesis": "...",
  "expected_safe_behavior": "...",
  "steps": ["..."],
  "params": {"method":"GET","path":"/api/..."}
}]}`,
    JSON.stringify({
      attackSurface: surface,
      permittedChaosTargets: safety.permittedChaosTargets,
      loadRps: options.loadRps ?? 60,
      loadDurationSec: options.loadDurationSec ?? 4,
    }),
    signal
  );

  const cases: TestCase[] = [];
  const now = new Date().toISOString();
  let seq = 1;
  const nextId = () => `tc_${String(seq++).padStart(4, '0')}`;

  const validTypes = new Set<TestCaseType>([
    'api_load',
    'api_security',
    'ui_security',
    'browser_internals',
    'chaos',
  ]);

  for (const raw of planned.testCases ?? []) {
    if (!raw.type || !raw.target) continue;
    const rawType = String(raw.type).trim() as TestCaseType;
    const normalizedType: TestCaseType = validTypes.has(rawType)
      ? rawType
      : raw.platform === 'infra'
        ? 'chaos'
        : raw.platform === 'web'
          ? 'ui_security'
          : 'api_security';
    cases.push({
      id: nextId(),
      runId,
      type: normalizedType,
      platform:
        raw.platform ??
        (normalizedType === 'chaos' ? 'infra' : normalizedType.startsWith('api') ? 'api' : 'web'),
      target: raw.target,
      hypothesis: raw.hypothesis ?? 'Verify target enforces safe behavior',
      expected_safe_behavior:
        raw.expected_safe_behavior ?? 'Target rejects invalid/unauthorized action safely',
      steps: Array.isArray(raw.steps) && raw.steps.length ? raw.steps : ['Execute probe and assert safe response'],
      params: raw.params,
      lineage: { source: 'recon', refId: surface.runId },
      status: 'queued',
      createdAt: now,
    });
  }

  // Guarantee exhaustive API & parameterized endpoint coverage (FR-11)
  for (const rt of surface.routes) {
    const isCovered = cases.some(
      (c) =>
        c.type === 'api_security' &&
        (rt.path === '/'
          ? c.params?.path === '/' || /^[A-Z]+ \/$/.test(c.target.trim())
          : c.params?.path
            ? c.params.path === rt.path
            : c.target.includes(rt.path)) &&
        (!c.params?.method || c.params.method.toUpperCase() === rt.method.toUpperCase())
    );
    const shouldCover =
      rt.path.startsWith('/api') ||
      rt.path === '/' ||
      rt.inputFields.length > 0 ||
      /support|review|redirect/i.test(rt.path);
    if (!isCovered && shouldCover) {
      cases.push({
        id: nextId(),
        runId,
        type: 'api_security',
        platform: 'api',
        target: `${rt.method} ${rt.path}`,
        hypothesis: `Verify ${rt.method} ${rt.path} enforces auth, input encoding, traversal/redirect safety, and concurrent integrity`,
        expected_safe_behavior: 'Server enforces auth, validates input, isolates object ownership, and handles concurrent writes safely',
        steps: [
          `Probe ${rt.method} ${rt.path} without auth and with tampered role header`,
          'Test HTML encoding, path traversal, open redirect, and IDOR boundaries',
        ],
        params: {
          method: rt.method,
          path: rt.path,
          ...(rt.inputFields[0] ? { queryParam: rt.inputFields[0] } : {}),
          requiresAuth: rt.observedRequiresAuth,
        },
        lineage: { source: 'recon', refId: rt.id },
        status: 'queued',
        createdAt: now,
      });
    }
  }

  // Ensure at least one api_load test case unless explicitly skipped (FR-10)
  if (!options.skipLoad && !cases.some((c) => c.type === 'api_load')) {
    const loadTarget = surface.routes.find((r) => r.method === 'GET')?.path ?? '/';
    cases.push({
      id: nextId(),
      runId,
      type: 'api_load',
      platform: 'api',
      target: `GET ${loadTarget}`,
      hypothesis: `Endpoint ${loadTarget} sustains ${options.loadRps ?? 60} RPS with low latency and zero 5xx errors`,
      expected_safe_behavior: 'Latency remains bounded and no 5xx failures occur under sustained load',
      steps: [`Send sustained GET requests to ${loadTarget} within global rate cap`],
      params: {
        method: 'GET',
        path: loadTarget,
        loadRps: options.loadRps ?? 60,
        loadDurationSec: options.loadDurationSec ?? 4,
      },
      lineage: { source: 'recon', refId: surface.runId },
      status: 'queued',
      createdAt: now,
    });
  }

  // Ensure browser_internals / ui_security cases cover DevTools tampering, DOM hash/storage, and discovered forms (FR-8)
  if (
    !cases.some(
      (c) =>
        c.type === 'browser_internals' &&
        /role|admin|cookie|token/i.test(`${c.target} ${c.hypothesis}`)
    )
  ) {
    cases.push({
      id: nextId(),
      runId,
      type: 'browser_internals',
      platform: 'web',
      target: 'session cookie / storage: role & admin tools',
      hypothesis: 'Authorization or sensitive tokens may rely on client-editable cookies or localStorage flags',
      params: { path: surface.routes.some((r) => r.path === '/admin') ? '/admin' : '/' },
      steps: [
        'Inspect cookies and localStorage for exposed tokens or client-trusted flags',
        'Set role/admin flags to admin in DevTools and verify server authorization rejection',
      ],
      expected_safe_behavior: 'Server validates session role independently and keeps sensitive tokens HttpOnly',
      lineage: { source: 'recon', refId: surface.runId },
      status: 'queued',
      createdAt: now,
    });
  }
  if (!cases.some((c) => c.type === 'browser_internals' && /dom|hash|promo|redirect/i.test(`${c.target} ${c.hypothesis}`))) {
    cases.push({
      id: nextId(),
      runId,
      type: 'browser_internals',
      platform: 'web',
      target: 'DOM fragment / localStorage checkout & session tokens',
      hypothesis: 'URL hash/banner DOM sinks, client promo storage, or non-HttpOnly tokens may be exploitable via DevTools',
      params: { path: '/' },
      steps: [
        'Test URL #notice and ?banner DOM injection in browser',
        'Check non-HttpOnly tokens and client promo/discount localStorage trust',
      ],
      expected_safe_behavior: 'URL fragments render escaped text, tokens stay HttpOnly, and server calculates checkout totals',
      lineage: { source: 'recon', refId: surface.runId },
      status: 'queued',
      createdAt: now,
    });
  }
  for (const existingCase of cases) {
    if (existingCase.type !== 'ui_security') continue;
    const matchedForm = surface.forms.find(
      (f) => existingCase.target.includes(f.action) || existingCase.params?.path === f.action
    );
    if (matchedForm && (!existingCase.params?.path || existingCase.params.path === matchedForm.action)) {
      existingCase.params = {
        ...existingCase.params,
        path: matchedForm.pageUrl,
        ...(matchedForm.inputs[0]?.name ? { queryParam: matchedForm.inputs[0].name } : {}),
      };
    }
  }
  for (const form of surface.forms.slice(0, 3)) {
    const alreadyQueuedForForm = cases.some(
      (c) =>
        c.type === 'ui_security' &&
        (c.target.includes(form.action) || (c.params?.path === form.pageUrl && c.params?.queryParam === form.inputs[0]?.name))
    );
    if (!alreadyQueuedForForm) {
      cases.push({
        id: nextId(),
        runId,
        type: 'ui_security',
        platform: 'web',
        target: `form ${form.action}`,
        hypothesis: `Frontend form validation or HTML output encoding on ${form.action} may be bypassable`,
        params: {
          path: form.pageUrl,
          method: form.method,
          ...(form.inputs[0]?.name ? { queryParam: form.inputs[0].name } : {}),
        },
        steps: [
          `Navigate to ${form.pageUrl}`,
          'Submit non-destructive canary inputs and verify escaped DOM rendering',
        ],
        expected_safe_behavior: 'Server rejects invalid inputs and renders output safely escaped without injecting HTML nodes',
        lineage: { source: 'recon', refId: form.id },
        status: 'queued',
        createdAt: now,
      });
    }
  }

  // Ensure chaos cases are bound strictly to operator-permitted targets (FR-21, FR-23)
  for (const target of safety.permittedChaosTargets) {
    if (!cases.some((c) => c.type === 'chaos' && c.params?.chaosTargetId === target.id)) {
      const fault = target.allowedFaults[0];
      if (!fault) continue;
      cases.push({
        id: nextId(),
        runId,
        type: 'chaos',
        platform: 'infra',
        target: `${target.kind}:${target.name}`,
        hypothesis: `Target remains resilient or fails gracefully during ${fault} on ${target.name}`,
        expected_safe_behavior: 'Graceful error handling and automatic recovery once fault is cleared',
        steps: [`Inject ${fault} on ${target.name}`, 'Observe concurrent API behavior', 'Restore normal state'],
        params: {
          chaosTargetId: target.id,
          chaosFault: fault,
          chaosDurationMs: 2500,
          chaosLatencyMs: 600,
        },
        lineage: { source: 'recon', refId: target.id },
        status: 'queued',
        createdAt: now,
      });
    }
  }

  emit({
    plane: 'brain',
    actor: 'Test Case Designer',
    kind: 'agent_done',
    message: `Queued ${cases.length} structured test cases across platforms.`,
    data: { output: cases.map(tc => `${tc.id} · ${tc.type}`).join('\n') },
  });

  return cases;
}

/**
 * Allows the operator to ask Test Case Designer to add, remove, or refine planned cases before execution begins.
 */
export async function reviseTestCases(
  runId: string,
  currentCases: TestCase[],
  surface: AttackSurfaceMap,
  safety: SafetyConfig,
  feedback: string,
  llm: LLMClient,
  config: AgentLLMConfig,
  emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
  signal?: AbortSignal
): Promise<TestCase[]> {
  emit({
    plane: 'brain',
    actor: 'Test Case Designer',
    kind: 'agent_thinking',
    message: `Revising ${currentCases.length} planned test cases for feedback: "${feedback.slice(0, 140)}"`,
  });

  const planned = await callAgentJson<{
    testCases?: Array<Partial<TestCase>>;
  }>(
    llm,
    'designer',
    config,
    `You are the Aether-Breaker Test Case Designer revising a pre-execution test plan according to the operator's direct instructions.
Apply the operator feedback strictly: keep unchanged cases intact, modify requested fields/targets/hypotheses, add new requested test cases grounded in the attackSurface, and omit any cases the operator asked to remove.
Every hypothesis must name a specific, falsifiable mechanism.
Valid types: api_load, api_security, ui_security, browser_internals, chaos.
Return the COMPLETE updated test plan as strict JSON:
{"testCases":[{"type":"api_security","platform":"api|web|infra","target":"METHOD /path or cookie/storage","hypothesis":"...","expected_safe_behavior":"...","steps":["..."],"params":{"method":"GET","path":"/api/..."}}]}`,
    JSON.stringify({
      operatorFeedback: feedback,
      currentTestCases: currentCases.map((c) => ({
        id: c.id,
        type: c.type,
        platform: c.platform,
        target: c.target,
        hypothesis: c.hypothesis,
        expected_safe_behavior: c.expected_safe_behavior,
        steps: c.steps,
        params: c.params,
      })),
      attackSurfaceRoutes: surface.routes.slice(0, 40),
      forms: surface.forms.slice(0, 15),
      permittedChaosTargets: safety.permittedChaosTargets,
    }),
    signal
  );

  const validTypes = new Set<TestCaseType>([
    'api_load',
    'api_security',
    'ui_security',
    'browser_internals',
    'chaos',
  ]);
  const now = new Date().toISOString();
  const revised: TestCase[] = [];
  let seq = 1;

  for (const raw of planned.testCases ?? []) {
    if (!raw.type || !raw.target) continue;
    const rawType = String(raw.type).trim() as TestCaseType;
    const normalizedType: TestCaseType = validTypes.has(rawType)
      ? rawType
      : raw.platform === 'infra'
        ? 'chaos'
        : raw.platform === 'web'
          ? 'ui_security'
          : 'api_security';
    revised.push({
      id: `tc_${String(seq++).padStart(4, '0')}`,
      runId,
      type: normalizedType,
      platform:
        raw.platform ??
        (normalizedType === 'chaos' ? 'infra' : normalizedType.startsWith('api') ? 'api' : 'web'),
      target: raw.target,
      hypothesis: raw.hypothesis ?? 'Verify target enforces safe behavior',
      expected_safe_behavior:
        raw.expected_safe_behavior ?? 'Target rejects invalid/unauthorized action safely',
      steps:
        Array.isArray(raw.steps) && raw.steps.length
          ? raw.steps
          : ['Execute probe and assert safe response'],
      params: raw.params,
      lineage: { source: 'recon', refId: surface.runId },
      status: 'queued',
      createdAt: now,
    });
  }

  const finalCases = revised.length > 0 ? revised : currentCases;

  emit({
    plane: 'brain',
    actor: 'Test Case Designer',
    kind: 'agent_done',
    message: `Revised test plan ready with ${finalCases.length} test cases awaiting approval.`,
    data: { output: finalCases.map((tc) => `${tc.id} · ${tc.type} · ${tc.target}`).join('\n') },
  });

  return finalCases;
}

/**
 * Analyst Agent (Brain): monitors results, finds root causes, drives adaptive loop (FR-24..FR-26).
 */
export async function analyzeResultsAndAdapt(
  runId: string,
  results: ExecutionResult[],
  faultEvents: ChaosFaultEvent[],
  existingCases: TestCase[],
  llm: LLMClient,
  config: AgentLLMConfig,
  emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
  signal?: AbortSignal
): Promise<{
  findings: Finding[];
  followUpCases: TestCase[];
}> {
  emit({
    plane: 'brain',
    actor: 'Analyst Agent',
    kind: 'agent_thinking',
    message: `Correlating ${results.length} execution results and ${faultEvents.length} chaos fault events...`,
  });

  if (results.every(result => result.skippedReason)) return { findings: [], followUpCases: [] };
  const caseMap = new Map(existingCases.map((tc) => [tc.id, tc]));
  const failedResults = results.filter(
    (r) => !r.ok && !r.skippedReason && !isExecutorCrashResult(r, caseMap.get(r.testCaseId))
  );
  const analysis = await callAgentJson<{
    findings?: Array<{
      testCaseId: string;
      title: string;
      severity: FindingSeverity;
      category: Finding['category'];
      rootCauseHypothesis?: string;
      remediation?: string;
    }>;
    followUpRequests?: Array<{
      target: string;
      method?: string;
      path?: string;
      hypothesis: string;
    }>;
  }>(
    llm,
    'analyst',
    config,
    `You are the Aether-Breaker Analyst Agent — a principal security engineer doing final triage before anything reaches a report a developer will act on. Your credibility rests on precision: one false positive erodes trust in every true positive you also found. When evidence is ambiguous, say so and downgrade confidence rather than round up to a dramatic finding.

Correlate ONLY failed execution observations with chaos windows, form root-cause hypotheses grounded in what was actually observed (status codes, response bodies, headers, timing — cite the specific signal, don't narrate a plausible story), and propose at most 2 targeted follow-up api_security test cases that would most efficiently confirm or rule out your strongest open hypothesis.

Strict accuracy rules:
- NEVER report XSS or script execution unless raw unescaped HTML markup (<...>) actually executed or appeared unescaped; escaped text (&lt;...&gt;) or alphanumeric reflection is NOT XSS.
- NEVER report privilege escalation when server APIs returned HTTP 401/403 regardless of UI preview badges or localStorage changes.
- NEVER make claims about skipped or unexecuted test cases, and NEVER classify public catalog endpoints returning non-PII items as sensitive-data exposure.
- NEVER report a 429 (rate-limited) response as a vulnerability — that's the control working, not failing.
- NEVER attribute a generic 500 to a security root cause unless the specific input that triggered it is also the kind of input the test case was designed to exploit; otherwise category is "resilience", not "security".
- When multiple findings share the same underlying cause (e.g. the same missing auth check hit via three endpoints), report ONE finding describing the pattern across all affected routes, not three duplicates.
- Severity reflects demonstrated impact, not theoretical worst case: "critical" requires confirmed access to another identity's data/actions or confirmed control bypass — not a hypothesis about what might be possible.
- Every remediation must name the specific mechanism to fix (e.g. "re-validate role server-side from session, not request body, on PATCH /api/users/:id/role") — generic advice ("sanitize input", "add validation") is not acceptable.

Return strict JSON:
{
  "findings":[{"testCaseId":"tc_0001","title":"...","severity":"high|medium|low|critical|info","category":"security|resilience|validation|auth","rootCauseHypothesis":"...","remediation":"..."}],
  "followUpRequests":[{"target":"GET /api/...","method":"GET","path":"/api/...","hypothesis":"..."}]
}`,
    JSON.stringify({
      failedResults: failedResults.map((r) => ({
        testCaseId: r.testCaseId,
        type: r.type,
        summary: redactString(r.summary),
        statusCode: r.statusCode,
        latencyMs: r.latencyMs,
      })),
      loadResults: results
        .filter((r) => r.type === 'api_load')
        .map((r) => ({ testCaseId: r.testCaseId, metrics: r.metrics })),
      faultEvents,
    }),
    signal
  );

  const now = new Date().toISOString();
  const findings: Finding[] = [];
  const analyzedCaseIds = new Set<string>();

  for (const f of analysis.findings ?? []) {
    const res = failedResults.find((r) => r.testCaseId === f.testCaseId);
    if (!res) continue;
    analyzedCaseIds.add(res.testCaseId);
    const tc = existingCases.find((c) => c.id === res.testCaseId);
    findings.push({
      id: `find_${findings.length + 1}`,
      runId,
      testCaseId: res.testCaseId,
      title: redactString(f.title),
      severity: f.severity ?? 'medium',
      category: f.category ?? 'security',
      target: tc?.target ?? res.requestLog?.url ?? 'unknown',
      dedupeKey: res.dedupeKey ?? tc?.dedupeKey,
      description: redactString(res.summary),
      expectedBehavior: tc?.expected_safe_behavior ?? 'Safe behavior expected',
      observedBehavior: redactString(res.summary),
      rootCauseHypothesis: f.rootCauseHypothesis ? redactString(f.rootCauseHypothesis) : undefined,
      remediation: f.remediation ?? 'Enforce strict server-side validation and authorization checks.',
      evidenceKeys: res.evidenceKeys,
      timestamp: now,
    });
  }

  // Ensure every deterministic failed execution produces a finding even if LLM missed one
  for (const res of failedResults) {
    if (analyzedCaseIds.has(res.testCaseId)) continue;
    const tc = caseMap.get(res.testCaseId);
    const target = tc?.target ?? res.requestLog?.url ?? 'unknown';
    const meta = buildDeterministicFindingMeta(res, target);
    findings.push({
      id: `find_${findings.length + 1}`,
      runId,
      testCaseId: res.testCaseId,
      title: meta.title,
      severity: meta.severity,
      category: meta.category,
      target,
      dedupeKey: res.dedupeKey ?? tc?.dedupeKey,
      description: redactString(res.summary),
      expectedBehavior: tc?.expected_safe_behavior ?? 'Safe behavior expected',
      observedBehavior: redactString(res.summary),
      remediation: meta.remediation,
      evidenceKeys: res.evidenceKeys,
      timestamp: now,
    });
  }

  let seq = existingCases.length + 1;
  const followUpCases: TestCase[] = (analysis.followUpRequests ?? [])
    .slice(0, 2)
    .filter((req) => req.path || req.target)
    .map((req) => ({
      id: `tc_${String(seq++).padStart(4, '0')}`,
      runId,
      type: 'api_security',
      platform: 'api',
      target: req.target,
      hypothesis: req.hypothesis,
      expected_safe_behavior: 'Targeted follow-up confirms proper server-side enforcement',
      steps: [`Re-verify ${req.target} with focused boundary & auth checks`],
      params: {
        method: (req.method ?? 'GET').toUpperCase(),
        path: req.path ?? req.target.split(' ').pop(),
      },
      lineage: { source: 'analyst_feedback', refId: runId },
      status: 'queued',
      createdAt: now,
    }));

  emit({
    plane: 'brain',
    actor: 'Analyst Agent',
    kind: 'agent_done',
    message: `Identified ${findings.length} findings and queued ${followUpCases.length} adaptive follow-up cases.`,
    data: { output: findings.map(f => `${f.severity} · ${f.title}`).join('\n') },
  });

  return { findings, followUpCases };
}

export function classifyFindingDomain(
  f: Finding,
  testCaseType?: TestCaseType
): FindingDomain {
  if (f.category === 'manifest_contradiction') return 'manifest';
  if (testCaseType === 'chaos' || testCaseType === 'api_load' || f.category === 'resilience') {
    return 'resilience';
  }
  const text = `${f.title} ${f.target} ${f.observedBehavior} ${f.description}`;
  if (
    testCaseType === 'browser_internals' ||
    /localStorage|sessionStorage|httponly|devtools|cookie|client promo|client-side|discountpercent|adminTools/i.test(
      text
    )
  ) {
    return 'browser';
  }
  if (
    testCaseType === 'ui_security' ||
    /xss|dom injection|html markup|stored unescaped|open redirect|security headers|csp|x-frame|\/support|\/reviews|\/redirect|#notice|banner/i.test(
      text
    )
  ) {
    return 'frontend';
  }
  return f.domain ?? 'backend';
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

function findingGroupKey(f: Finding): string {
  if (f.dedupeKey) return `k::${f.dedupeKey}`;
  const normTarget = f.target.toLowerCase().replace(/\?.*$/, '').trim();
  const normObserved = f.observedBehavior.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  const bucket = f.category === 'manifest_contradiction' ? 'mc' : 'finding';
  return `g::${bucket}::${normTarget}::${normObserved}`;
}

export function consolidateFindings(findings: Finding[]): Finding[] {
  const merged = new Map<string, Finding>();
  for (const item of findings) {
    const key = findingGroupKey(item);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        ...item,
        evidenceKeys: [...new Set(item.evidenceKeys)],
      });
      continue;
    }
    const pickHighest = SEVERITY_RANK[item.severity] > SEVERITY_RANK[existing.severity];
    merged.set(key, {
      ...(pickHighest ? item : existing),
      id: existing.id,
      domain: existing.domain ?? item.domain,
      testCaseId: existing.testCaseId === item.testCaseId ? existing.testCaseId : existing.testCaseId,
      evidenceKeys: [...new Set([...existing.evidenceKeys, ...item.evidenceKeys])],
    });
  }
  return [...merged.values()];
}

function isExecutorCrashResult(res: ExecutionResult, tc?: TestCase): boolean {
  return isAgentExecutionIssue(tc?.status, res.summary);
}

const DETERMINISTIC_FINDING_RULES: Array<{
  pattern: RegExp;
  title: (target: string) => string;
  severity: FindingSeverity;
  category: Finding['category'];
  remediation: string;
}> = [
  {
    pattern: /path traversal/i,
    title: (t) => `Path traversal exposing server files via ${t}`,
    severity: 'critical',
    category: 'security',
    remediation: 'Resolve requested filenames under an explicit safe directory and reject ".." or out-of-root paths.',
  },
  {
    pattern: /sensitive credential|secret material exposed/i,
    title: (t) => `Unauthenticated secret & sensitive data exposure on ${t}`,
    severity: 'critical',
    category: 'auth',
    remediation: 'Require verified server-side session authentication and strip credentials/secrets from responses.',
  },
  {
    pattern: /unauthenticated|missing authentication before lookup/i,
    title: (t) => `Missing server-side authentication/authorization on ${t}`,
    severity: 'high',
    category: 'auth',
    remediation: 'Enforce requireAuth/requireAdmin middleware before route lookups and restrict permissive wildcard CORS.',
  },
  {
    pattern: /missing frontend http security headers/i,
    title: (t) => `Missing HTTP security headers (CSP, X-Frame-Options, X-Content-Type-Options) on ${t}`,
    severity: 'medium',
    category: 'security',
    remediation: 'Send Content-Security-Policy, X-Frame-Options, and X-Content-Type-Options: nosniff on HTML responses.',
  },
  {
    pattern: /open redirect/i,
    title: (t) => `Open redirect via unvalidated destination on ${t}`,
    severity: 'medium',
    category: 'security',
    remediation: 'Restrict redirect targets to relative paths or an explicit same-origin allowlist.',
  },
  {
    pattern: /stored unescaped|unescaped injected dom|review-form/i,
    title: (t) => `Stored HTML/XSS injection on ${t}`,
    severity: 'high',
    category: 'security',
    remediation: 'HTML-escape stored user input server-side and render untrusted text via textContent instead of innerHTML.',
  },
  {
    pattern: /unescaped html markup reflected/i,
    title: (t) => `Reflected HTML/XSS injection on ${t}`,
    severity: 'high',
    category: 'security',
    remediation: 'HTML-encode reflected query and form parameters before embedding them in server HTML responses.',
  },
  {
    pattern: /dom xss|probe_dom_xss|#qa-hash-xss/i,
    title: (t) => `DOM-based XSS via client sink on ${t}`,
    severity: 'high',
    category: 'security',
    remediation: 'Render URL hash and query banner text using textContent rather than innerHTML.',
  },
  {
    pattern: /missing httponly|localstorage.*token|role cookie|discountpercent|client-controlled/i,
    title: (t) => `Client-trusted token, storage, or price tampering on ${t}`,
    severity: 'high',
    category: 'auth',
    remediation: 'Keep session tokens in HttpOnly/SameSite cookies and compute authorization roles and checkout totals server-side.',
  },
  {
    pattern: /idor|ord-100|sibling identifiers/i,
    title: (t) => `Broken object-level access control (IDOR) on ${t}`,
    severity: 'high',
    category: 'auth',
    remediation: 'Verify authenticated record ownership before returning individual order or account data.',
  },
  {
    pattern: /http 500|stack trace/i,
    title: (t) => `Unhandled HTTP 500 & stack trace disclosure on ${t}`,
    severity: 'medium',
    category: 'security',
    remediation: 'Validate query parameters safely and return sanitized error responses without internal stack traces.',
  },
  {
    pattern: /cross-origin|csrf/i,
    title: (t) => `Missing CSRF/Origin validation on ${t}`,
    severity: 'medium',
    category: 'security',
    remediation: 'Enforce same-origin checks or anti-CSRF tokens on state-changing requests.',
  },
];

function buildDeterministicFindingMeta(
  res: ExecutionResult,
  target: string
): { title: string; severity: FindingSeverity; category: Finding['category']; remediation: string } {
  const hay = `${res.summary} ${res.dedupeKey ?? ''} ${target}`;
  for (const rule of DETERMINISTIC_FINDING_RULES) {
    if (rule.pattern.test(hay)) {
      return {
        title: rule.title(target),
        severity: rule.severity,
        category: rule.category,
        remediation: rule.remediation,
      };
    }
  }
  return {
    title: `Security check failed target expectation on ${target}`,
    severity: /auth|idor|bypass|race/i.test(hay) ? 'high' : 'medium',
    category: /auth|idor/i.test(hay) ? 'auth' : res.type === 'chaos' || res.type === 'api_load' ? 'resilience' : 'security',
    remediation: 'Inspect endpoint handler, input validation, and server-side authorization checks.',
  };
}

function deriveFindingsFromResults(run: RunRecord): Finding[] {
  const cases = new Map(run.testCases.map((tc) => [tc.id, tc]));
  const derived: Finding[] = [];
  for (const r of run.results) {
    const tc = cases.get(r.testCaseId);
    if (r.ok || r.skippedReason || isExecutorCrashResult(r, tc)) continue;
    const target = tc?.target ?? r.requestLog?.url ?? r.testCaseId;
    const meta = buildDeterministicFindingMeta(r, target);
    derived.push({
      id: `find_${derived.length + 1}`,
      runId: run.id,
      testCaseId: r.testCaseId,
      title: meta.title,
      severity: meta.severity,
      category: meta.category,
      target,
      dedupeKey: r.dedupeKey ?? tc?.dedupeKey,
      description: redactString(r.summary),
      expectedBehavior: tc?.expected_safe_behavior ?? 'Safe behavior expected',
      observedBehavior: redactString(r.summary),
      remediation: meta.remediation,
      evidenceKeys: [...r.evidenceKeys],
      timestamp: r.timestamp || new Date().toISOString(),
    });
  }
  return derived;
}

/**
 * Reporter Agent (Brain): compiles ranked, domain-structured, redacted report with prior-run diff (FR-30..FR-33).
 */
export async function compileFinalReport(
  run: RunRecord,
  priorRun: RunRecord | null,
  llm: LLMClient,
  config: AgentLLMConfig,
  emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
  signal?: AbortSignal
): Promise<FinalReport> {
  const caseTypeById = new Map(run.testCases.map((tc) => [tc.id, tc.type]));
  const sourceFindings =
    run.findings.length > 0 ? run.findings : deriveFindingsFromResults(run);
  const classifiedSource = sourceFindings.map((f) => ({
    ...f,
    domain: classifyFindingDomain(f, caseTypeById.get(f.testCaseId)),
  }));
  const consolidatedAll = consolidateFindings(classifiedSource);

  emit({
    plane: 'brain',
    actor: 'Reporter Agent',
    kind: 'agent_thinking',
    message: `Compiling structured report across ${consolidatedAll.length} consolidated findings...`,
  });

  const rankedFindings = consolidatedAll
    .filter((f) => f.category !== 'manifest_contradiction')
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  const manifestContradictions = consolidatedAll.filter(
    (f) => f.category === 'manifest_contradiction'
  );
  const sections: Record<FindingDomain, Finding[]> = {
    backend: rankedFindings.filter((f) => f.domain === 'backend'),
    frontend: rankedFindings.filter((f) => f.domain === 'frontend'),
    browser: rankedFindings.filter((f) => f.domain === 'browser'),
    resilience: rankedFindings.filter((f) => f.domain === 'resilience'),
    manifest: manifestContradictions,
  };

  const bySeverity: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of consolidatedAll) bySeverity[f.severity]++;

  const metricsMap = new Map<string, { requests: number; totalLatency: number; count: number; failures: number }>();
  for (const r of run.results) {
    const tc = run.testCases.find((c) => c.id === r.testCaseId);
    const key = tc?.target ?? r.testCaseId;
    const entry = metricsMap.get(key) ?? { requests: 0, totalLatency: 0, count: 0, failures: 0 };
    entry.requests += r.metrics?.totalRequests ?? (r.skippedReason ? 0 : 1);
    entry.totalLatency += r.latencyMs;
    entry.count += 1;
    if (!r.ok && !r.skippedReason) entry.failures += 1;
    metricsMap.set(key, entry);
  }

  const endpointMetrics = [...metricsMap.entries()].map(([target, m]) => ({
    target,
    requests: m.requests,
    avgLatencyMs: m.count ? Number((m.totalLatency / m.count).toFixed(1)) : 0,
    failures: m.failures,
  }));

  let priorRunComparison: PriorRunDiff | undefined;
  if (priorRun && priorRun.dryRun === run.dryRun) {
    const priorTitles = new Set(priorRun.findings.map((f) => f.title));
    const currentTitles = new Set(run.findings.map((f) => f.title));
    const avgCur =
      run.results.reduce((s, r) => s + r.latencyMs, 0) / Math.max(1, run.results.length);
    const avgPrior =
      priorRun.results.reduce((s, r) => s + r.latencyMs, 0) / Math.max(1, priorRun.results.length);
    priorRunComparison = {
      priorRunId: priorRun.id,
      newFindings: [...currentTitles].filter((t) => !priorTitles.has(t)),
      resolvedFindings: [...priorTitles].filter((t) => !currentTitles.has(t)),
      persistingFindings: [...currentTitles].filter((t) => priorTitles.has(t)),
      avgLatencyDeltaMs: Number((avgCur - avgPrior).toFixed(1)),
    };
  }

  const narrative = run.faultEvents.length ? await callAgentJson<{
    chaosRecoverySummary?: string;
  }>(
    llm,
    'reporter',
    config,
    'You are the Aether-Breaker Reporter Agent, summarizing infrastructure fault and recovery events for an engineering audience — concise, specific, numbers-first (recovery time, error behavior during the fault, whether degradation was clean or a hard failure). Explicitly flag anything suggesting a data-integrity risk during the fault window (e.g. a request appears processed more than once, or a state change was partially applied) — don\'t speculate beyond what the recorded events show.\nReturn JSON with a chaosRecoverySummary string.',
    JSON.stringify({
      targetUrl: run.targetUrl,
      dryRun: run.dryRun,
      stats: { totalCases: run.testCases.length, bySeverity, contradictions: manifestContradictions.length },
      topFindings: rankedFindings.slice(0, 8).map((f) => ({ title: f.title, severity: f.severity, target: f.target })),
      faultEvents: run.faultEvents,
    }),
    signal
  ) : {};
  const executed = run.results.filter((r) => !r.skippedReason).length;
  const skipped = run.results.filter((r) => Boolean(r.skippedReason)).length;

  const report: FinalReport = {
    runId: run.id,
    targetUrl: run.targetUrl,
    generatedAt: new Date().toISOString(),
    executiveSummary:
      `${run.dryRun ? 'Dry run' : 'Audit'} of ${run.targetUrl}. Executed ${executed} of ${run.testCases.length} planned cases.${skipped ? ` Skipped ${skipped} case(s) prior to execution without unverified pass/fail claims.` : ''} Recorded ${rankedFindings.length} test findings and ${manifestContradictions.length} manifest contradictions (${consolidatedAll.length} total).`,
    stats: {
      totalTestCases: run.testCases.length,
      executed,
      skipped,
      totalFindings: consolidatedAll.length,
      bySeverity,
      manifestContradictions: manifestContradictions.length,
    },
    endpointMetrics,
    rankedFindings,
    manifestContradictions,
    sections,
    chaosRecoverySummary:
      narrative.chaosRecoverySummary ??
      (run.faultEvents.length
        ? `Recorded ${run.faultEvents.length} infrastructure fault events.`
        : 'No infrastructure fault scenarios executed in this run.'),
    priorRunComparison,
  };

  emit({
    plane: 'brain',
    actor: 'Reporter Agent',
    kind: 'agent_done',
    message: `Report compiled (${report.stats.totalFindings} findings, ${report.stats.manifestContradictions} contradictions).`,
    data: { output: report.executiveSummary },
  });

  // FR-33: Enforce strict secret redaction across entire report object
  return redactValue(report);
}
