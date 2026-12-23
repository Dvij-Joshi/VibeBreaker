import yaml from 'js-yaml';
import {
  AgentLLMConfig,
  AttackSurfaceDbModel,
  AttackSurfaceFeature,
  AttackSurfaceForm,
  AttackSurfaceMap,
  AttackSurfaceRole,
  AttackSurfaceRoute,
  AttackSurfaceWorkflow,
  AuthSessionContext,
  ChaosFaultEvent,
  ExecutionResult,
  ExecutorContext,
  FinalReport,
  Finding,
  FindingDomain,
  FindingSeverity,
  MonitorEvent,
  PriorRunDiff,
  ProjectBrief,
  RoleCredentialInput,
  RunRecord,
  RunStartOptions,
  SafetyConfig,
  TargetServiceIntegration,
  TargetServiceKeyInput,
  TestCase,
  TestCaseCategory,
  TestCaseType,
} from '../shared/types.js';
import {
  parseManifestIntegrationsFromYaml,
  parseManifestRolesFromYaml,
} from '../shared/manifestRoles.js';
import { isAgentExecutionIssue } from '../shared/caseOutcomes.js';
import { callAgentJson, LLMClient } from './llm.js';
import { redactString, redactValue } from './safety.js';

function approxPromptTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3.8) + 24;
}

function splitByTokenBudget<T>(
  items: T[],
  fixedTokens: number,
  maxPromptTokens?: number
): T[][] {
  if (!maxPromptTokens || items.length <= 1) return [items];
  const itemBudget = Math.max(250, maxPromptTokens - fixedTokens);
  const chunks: T[][] = [];
  let batch: T[] = [];
  let batchTok = 0;
  for (const item of items) {
    const t = approxPromptTokens(JSON.stringify(item));
    if (batch.length > 0 && batchTok + t > itemBudget) {
      chunks.push(batch);
      batch = [];
      batchTok = 0;
    }
    batch.push(item);
    batchTok += t;
  }
  if (batch.length > 0) chunks.push(batch);
  return chunks;
}

export interface ParsedManifest {
  routes: Array<{
    path: string;
    method: string;
    middleware: string[];
    bodyFields: string[];
    queryParams: string[];
    roles: string[];
    sampleBody?: Record<string, unknown>;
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
  projectBrief?: ProjectBrief;
  externalIntegrations: TargetServiceIntegration[];
  features: AttackSurfaceFeature[];
  workflows: AttackSurfaceWorkflow[];
  roles: AttackSurfaceRole[];
  webhooksAndJobs: string[];
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function parseEntryRouteSpec(entry?: string): { method: string; path: string } {
  const clean = String(entry ?? '').trim().split('(')[0].trim();
  const match = clean.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/i);
  if (match) {
    return { method: match[1].toUpperCase(), path: normalizeRoutePath(match[2]) };
  }
  return { method: 'GET', path: normalizeRoutePath(clean || '/') };
}

export function buildSampleBodyFromFields(fields: string[]): Record<string, unknown> | undefined {
  if (fields.length === 0) return undefined;
  const body: Record<string, unknown> = {};
  for (const field of fields) {
    const k = field.trim();
    if (!k) continue;
    if (/email/i.test(k)) body[k] = 'probe@aether.local';
    else if (/password|pass|secret/i.test(k)) body[k] = 'probe-password-123';
    else if (/url|uri|link|callback|webhook/i.test(k)) body[k] = 'http://localhost:4010/health';
    else if (/qty|quantity|count|item/i.test(k)) body[k] = 1;
    else if (/amount|price|fee|total|balance|credit|discount/i.test(k)) body[k] = 10;
    else if (/sku|code|id|token/i.test(k)) body[k] = 'PROBE-1';
    else body[k] = 'probe';
  }
  return Object.keys(body).length > 0 ? body : undefined;
}

export function parseManifestYaml(rawYaml: string): ParsedManifest {
  const doc = (yaml.load(rawYaml) ?? {}) as Record<string, unknown>;
  const routesRaw = Array.isArray(doc.routes) ? doc.routes : [];
  const pagesRaw = Array.isArray(doc.pages_and_forms) ? doc.pages_and_forms : [];
  const dbRaw = Array.isArray(doc.database) ? doc.database : [];
  const featuresRaw = Array.isArray(doc.features) ? doc.features : [];
  const workflowsRaw = Array.isArray(doc.workflows) ? doc.workflows : [];
  const webhooksRaw = Array.isArray(doc.webhooks_and_jobs) ? doc.webhooks_and_jobs : [];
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
    const bodyFields = toStringList(obj.body_fields ?? obj.bodyFields ?? obj.payload_fields);
    const queryParams = toStringList(obj.query_params ?? obj.queryParams);
    const roles = toStringList(obj.roles ?? obj.roles_allowed);
    const rawSample = obj.sample_body ?? obj.sampleBody;
    const sampleBody =
      rawSample && typeof rawSample === 'object' && !Array.isArray(rawSample)
        ? (rawSample as Record<string, unknown>)
        : undefined;
    return {
      path: normalizeRoutePath(rawPath),
      method,
      middleware,
      bodyFields,
      queryParams,
      roles,
      sampleBody,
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

  const features: AttackSurfaceFeature[] = featuresRaw
    .map((f) => {
      const obj = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
      const name = String(obj.name ?? obj.title ?? '').trim();
      if (!name) return null;
      return {
        name,
        description: String(obj.description ?? '').trim(),
        entryRoutes: toStringList(obj.entry_routes ?? obj.entryRoutes ?? obj.routes),
        rolesAllowed: toStringList(obj.roles_allowed ?? obj.rolesAllowed ?? obj.roles),
        clientControlledFields: toStringList(
          obj.client_controlled_fields ?? obj.clientControlledFields ?? obj.inputs
        ),
        businessInvariants: toStringList(
          obj.business_invariants ?? obj.businessInvariants ?? obj.invariants ?? obj.rules
        ),
        sensitiveSideEffects: toStringList(
          obj.sensitive_side_effects ?? obj.sensitiveSideEffects ?? obj.side_effects
        ),
      };
    })
    .filter((x): x is AttackSurfaceFeature => x !== null);

  const workflows: AttackSurfaceWorkflow[] = workflowsRaw
    .map((w) => {
      const obj = (w && typeof w === 'object' ? w : {}) as Record<string, unknown>;
      const name = String(obj.name ?? obj.title ?? '').trim();
      if (!name) return null;
      return {
        name,
        steps: toStringList(obj.steps),
        mustEnforce: toStringList(obj.must_enforce ?? obj.mustEnforce ?? obj.invariants),
      };
    })
    .filter((x): x is AttackSurfaceWorkflow => x !== null);

  const roles: AttackSurfaceRole[] = parseManifestRolesFromYaml(rawYaml);
  const externalIntegrations = parseManifestIntegrationsFromYaml(rawYaml);

  const briefRaw =
    (doc.project_brief && typeof doc.project_brief === 'object'
      ? doc.project_brief
      : doc.projectBrief && typeof doc.projectBrief === 'object'
        ? doc.projectBrief
        : doc.project_intro && typeof doc.project_intro === 'object'
          ? doc.project_intro
          : doc.overview && typeof doc.overview === 'object'
            ? doc.overview
            : undefined) as Record<string, unknown> | undefined;
  const fallbackSummary =
    typeof doc.description === 'string' && doc.description.trim()
      ? doc.description.trim()
      : typeof doc.summary === 'string' && doc.summary.trim()
        ? doc.summary.trim()
        : '';
  const summary =
    typeof briefRaw?.summary === 'string' && briefRaw.summary.trim()
      ? briefRaw.summary.trim()
      : typeof briefRaw?.description === 'string' && briefRaw.description.trim()
        ? briefRaw.description.trim()
        : fallbackSummary;
  const primaryUseCases = toStringList(
    briefRaw?.primary_use_cases ?? briefRaw?.primaryUseCases ?? briefRaw?.use_cases
  );
  const criticalAssets = toStringList(
    briefRaw?.critical_assets ?? briefRaw?.criticalAssets ?? briefRaw?.assets
  );
  const aiBehaviorRules = toStringList(
    briefRaw?.ai_behavior_rules ?? briefRaw?.aiBehaviorRules ?? briefRaw?.ai_rules ?? briefRaw?.safety_rules
  );
  const appName =
    typeof doc.app_name === 'string' && doc.app_name.trim()
      ? doc.app_name.trim()
      : typeof briefRaw?.app_name === 'string' && briefRaw.app_name.trim()
        ? briefRaw.app_name.trim()
        : undefined;
  const projectBrief: ProjectBrief | undefined =
    summary || primaryUseCases.length || criticalAssets.length || aiBehaviorRules.length
      ? {
          ...(appName ? { appName } : {}),
          summary: summary || `${appName ?? 'Target'} web application`,
          primaryUseCases,
          criticalAssets,
          aiBehaviorRules,
        }
      : undefined;

  const webhooksAndJobs = webhooksRaw.map((item) =>
    typeof item === 'string' ? item : JSON.stringify(item)
  );

  return {
    routes,
    forms,
    dbModels,
    authProtectedPaths,
    authUnprotectedPaths,
    techStack,
    ...(projectBrief ? { projectBrief } : {}),
    externalIntegrations,
    features,
    workflows,
    roles,
    webhooksAndJobs,
  };
}

export function normalizeRoutePath(p?: string | null): string {
  const pathOnly = String(p ?? '').split('?')[0].trim() || '/';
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
    const window = source.slice(start, (m.index ?? 0) + m[0].length + 180);
    const relOffset = (m.index ?? 0) - start + m[0].length;
    const afterPath = window.slice(relOffset);
    // Scan past line breaks inside multi-line fetch('/api/...', {\n method: 'POST' }) options without crossing into the next call
    const nextCallIdx = afterPath.search(/\b(?:fetch|axios)\s*[.(]/i);
    const scopedWindow = (nextCallIdx >= 0 ? window.slice(0, relOffset + nextCallIdx) : window).split(';')[0] ?? window;
    const methodMatch = scopedWindow.match(/method\s*:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/i);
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
    const inputs: AttackSurfaceForm['inputs'] = [];
    for (const im of body.matchAll(/<(?:input|textarea|select)\b([^>]*)>/gi)) {
      const iAttrs = im[1];
      const name = iAttrs.match(/name=["']([^"']+)["']/i)?.[1];
      if (!name) continue;
      const type = (iAttrs.match(/type=["']([^"']+)["']/i)?.[1] || 'text').toLowerCase();
      const defaultValue = iAttrs.match(/value=["']([^"']{1,120})["']/i)?.[1]?.trim();
      const placeholder = iAttrs.match(/placeholder=["']([^"']{1,120})["']/i)?.[1]?.trim();
      inputs.push({
        name,
        type,
        ...(defaultValue ? { defaultValue } : {}),
        ...(placeholder ? { placeholder } : {}),
      });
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
          const recordExtractedCall = (call: { method: string; path: string; explicitMethod: boolean }) => {
            if (!call.explicitMethod && call.method === 'GET') {
              const hasOther = [...discoveredRoutes.values()].some(
                (r) => r.method !== 'GET' && routesMatch(r.path, call.path)
              );
              if (hasOther) return;
            }
            recordRoute(call.method, call.path);
          };

          for (const call of parsed.apiCalls) recordExtractedCall(call);

          for (const scriptSrc of parsed.scripts.slice(0, 5)) {
            try {
              const sRes = await ctx.guardedFetch(new URL(scriptSrc, base).toString());
              if (sRes.ok) {
                const js = await sRes.text();
                for (const call of extractJsApiCalls(js)) {
                  recordExtractedCall(call);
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
          if (res.status === 404) {
            rt.observedStatus = 404;
            rt.observed = false;
            rt.provenance = 'inferred';
            const hasOtherMethod = [...discoveredRoutes.values()].some(
              (d) => d.method !== 'GET' && routesMatch(d.path, rt.path)
            );
            if (hasOtherMethod) {
              discoveredRoutes.delete(routeKey);
            }
          } else {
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
  const reconRoutes = [...discoveredRoutes.values()].slice(0, 60).map((r) => ({
    method: r.method,
    path: r.path,
    ...(r.observedStatus !== undefined ? { status: r.observedStatus } : {}),
    ...(r.observedRequiresAuth !== undefined ? { observedRequiresAuth: r.observedRequiresAuth } : {}),
    ...(r.inputFields.length ? { inputFields: r.inputFields } : {}),
  }));
  const reconForms = discoveredForms.slice(0, 12).map((f) => ({
    pageUrl: f.pageUrl,
    action: f.action,
    method: f.method,
    inputs: f.inputs.map((i) => `${i.name}:${i.type}`),
  }));
  const reconSamples = samples
    .slice(0, 8)
    .map((s) => ({
      path: s.path,
      status: s.status,
      snippet: redactString(s.snippet).replace(/\s+/g, ' ').slice(0, 180),
    }));

  const reconSys = `You are the Aether-Breaker Recon Agent — a senior appsec engineer doing authorized recon on a system you have explicit permission to test. Your mindset: nothing is in-scope until directly observed; nothing observed gets dismissed as "probably fine."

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
}`;

  type ReconOut = {
    routes?: Array<{ method: string; path: string; requiresAuth?: boolean; inputFields?: string[] }>;
    authBoundaries?: string[];
    inferredDbModels?: Array<{ name: string; columns: Array<{ name: string; type: string }> }>;
  };

  const singleReconPrompt = JSON.stringify({
    targetBaseUrl: ctx.targetBaseUrl,
    dryRun: ctx.dryRun,
    crawledRoutes: reconRoutes,
    crawledForms: reconForms,
    responseSamples: reconSamples,
  });

  const reconBudget = await llm.getPromptTokenBudget?.(config, 'recon', ctx.signal);
  const sysTok = approxPromptTokens(reconSys);
  const needsReconSplit =
    Boolean(reconBudget) &&
    reconRoutes.length > 1 &&
    sysTok + approxPromptTokens(singleReconPrompt) > reconBudget!;

  const enriched: ReconOut = { routes: [], authBoundaries: [], inferredDbModels: [] };
  if (!needsReconSplit) {
    const one = await callAgentJson<ReconOut>(llm, 'recon', config, reconSys, singleReconPrompt, ctx.signal);
    enriched.routes = one.routes ?? [];
    enriched.authBoundaries = one.authBoundaries ?? [];
    enriched.inferredDbModels = one.inferredDbModels ?? [];
  } else {
    // shortcut: sequential chunks reuse HttpLLMClient rolling-minute pacing without switching models
    const chunks = splitByTokenBudget(reconRoutes, sysTok + 180, reconBudget);
    emit({
      plane: 'brain',
      actor: 'Recon Agent',
      kind: 'agent_thinking',
      message: `Splitting ${reconRoutes.length} recon routes into ${chunks.length} batches to fit token budget.`,
    });
    const seenBoundaries = new Set<string>();
    const seenModels = new Set<string>();
    for (let i = 0; i < chunks.length; i++) {
      const partPrompt = JSON.stringify({
        targetBaseUrl: ctx.targetBaseUrl,
        dryRun: ctx.dryRun,
        batch: `${i + 1}/${chunks.length}`,
        crawledRoutes: chunks[i],
        ...(i === 0 ? { crawledForms: reconForms, responseSamples: reconSamples } : {}),
      });
      const part = await callAgentJson<ReconOut>(llm, 'recon', config, reconSys, partPrompt, ctx.signal);
      enriched.routes!.push(...(Array.isArray(part.routes) ? part.routes : []));
      for (const b of Array.isArray(part.authBoundaries) ? part.authBoundaries : []) {
        if (typeof b === 'string' && b.trim() && !seenBoundaries.has(b)) {
          seenBoundaries.add(b);
          enriched.authBoundaries!.push(b);
        }
      }
      for (const m of Array.isArray(part.inferredDbModels) ? part.inferredDbModels : []) {
        if (!m || typeof m.name !== 'string' || !m.name.trim()) continue;
        const mk = m.name.toLowerCase();
        if (!seenModels.has(mk)) {
          seenModels.add(mk);
          enriched.inferredDbModels!.push(m);
        }
      }
    }
  }

  for (const rawEntry of Array.isArray(enriched.routes) ? enriched.routes : []) {
    const r = (rawEntry && typeof rawEntry === 'object' ? rawEntry : null) as Record<string, unknown> | null;
    const rawRoute =
      typeof rawEntry === 'string'
        ? rawEntry
        : typeof r?.path === 'string'
          ? r.path
          : typeof r?.route === 'string'
            ? r.route
            : typeof r?.url === 'string'
              ? r.url
              : typeof r?.endpoint === 'string'
                ? r.endpoint
                : typeof r?.target === 'string'
                  ? r.target
                  : '';
    if (!rawRoute.trim()) continue;

    const parsedSpec = parseEntryRouteSpec(rawRoute);
    const explicitMethod = typeof r?.method === 'string' && r.method.trim() ? r.method.trim().toUpperCase() : '';
    const method = explicitMethod || parsedSpec.method;
    const normPath = parsedSpec.path;
    const inputFields = Array.isArray(r?.inputFields) ? r.inputFields.map(String).filter(Boolean) : [];
    const key = `${method} ${normPath}`;
    const existing = discoveredRoutes.get(key);
    if (existing) {
      if (inputFields.length && existing.inputFields.length === 0) {
        existing.inputFields = inputFields;
      }
    } else {
      const samePathOtherMethod = [...discoveredRoutes.values()].some((d) => routesMatch(d.path, normPath));
      if (method === 'GET' && samePathOtherMethod) continue;
      if (method !== 'GET') {
        for (const [dk, dr] of [...discoveredRoutes.entries()]) {
          if (
            dr.method === 'GET' &&
            !dr.observed &&
            (dr.observedStatus === undefined || dr.observedStatus === 404) &&
            routesMatch(dr.path, normPath)
          ) {
            discoveredRoutes.delete(dk);
          }
        }
      }
      discoveredRoutes.set(key, {
        id: `rt_${discoveredRoutes.size + 1}`,
        method,
        path: normPath,
        observed: false,
        manifestSourced: false,
        provenance: 'inferred',
        paramNames: extractParamsFromPath(normPath),
        inputFields,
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
    authBoundaries: (Array.isArray(enriched.authBoundaries) ? enriched.authBoundaries : []).filter(
      (b): b is string => typeof b === 'string' && Boolean(b.trim())
    ),
    dbModels: (Array.isArray(enriched.inferredDbModels) ? enriched.inferredDbModels : [])
      .filter((m) => m && typeof m.name === 'string' && Boolean(m.name.trim()))
      .map((m) => ({
        name: m.name,
        columns: Array.isArray(m.columns)
          ? m.columns.map((c) => ({ name: String(c?.name ?? c), type: String(c?.type ?? 'unknown') }))
          : [],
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

function decodeJwtPayloadSafe(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractCookiesFromHeaders(headers: Headers): string | undefined {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : [];
  const fallback = rawList.length === 0 ? headers.get('set-cookie') : null;
  const list = rawList.length > 0 ? rawList : fallback ? fallback.split(/,(?=\s*[a-zA-Z0-9_.-]+=)/) : [];
  const pairs = list
    .map((line) => line.split(';')[0]?.trim())
    .filter((pair): pair is string => Boolean(pair && pair.includes('=')));
  return pairs.length > 0 ? pairs.join('; ') : undefined;
}

function extractInsecureSessionCookies(headers: Headers): string[] {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : [];
  const fallback = rawList.length === 0 ? headers.get('set-cookie') : null;
  const list = rawList.length > 0 ? rawList : fallback ? fallback.split(/,(?=\s*[a-zA-Z0-9_.-]+=)/) : [];
  const flagged = new Set<string>();
  for (const raw of list) {
    const parts = raw.split(';').map((p) => p.trim());
    const eqIdx = parts[0]?.indexOf('=') ?? -1;
    if (eqIdx <= 0) continue;
    const name = parts[0].slice(0, eqIdx).trim();
    const val = parts[0].slice(eqIdx + 1).trim();
    if (!val || parts.slice(1).some((a) => /^max-age=0$/i.test(a))) continue;
    const looksAuth = /session|token|jwt|auth|sid/i.test(name) || val.startsWith('eyJ');
    const hasHttpOnly = parts.slice(1).some((a) => a.toLowerCase() === 'httponly');
    if (looksAuth && !hasHttpOnly) flagged.add(name);
  }
  return [...flagged];
}

/**
 * Acquire an authenticated low-privilege runtime session and realistic public sample field hints
 * generically from discovered forms, roles, or public catalog endpoints (zero target hardcoding).
 */
export async function acquireRunSessionContext(
  ctx: ExecutorContext,
  surface: AttackSurfaceMap,
  parsedManifest?: ParsedManifest,
  emit?: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
  roleCredentials?: RoleCredentialInput[],
  serviceKeys?: TargetServiceKeyInput[]
): Promise<{
  authSession?: AuthSessionContext;
  adminSession?: AuthSessionContext;
  roleSessions: Record<string, AuthSessionContext>;
  sampleValues: Record<string, string>;
}> {
  const sampleValues: Record<string, string> = {};
  const roleSessions: Record<string, AuthSessionContext> = {};

  for (const form of surface.forms) {
    for (const inp of form.inputs) {
      if (inp.defaultValue && inp.type !== 'password' && !sampleValues[inp.name]) {
        sampleValues[inp.name] = inp.defaultValue;
      }
      if (inp.placeholder && !sampleValues[inp.name]) {
        const parenToken = inp.placeholder.match(/\(([A-Z0-9_-]{3,24})\)/);
        if (parenToken) sampleValues[inp.name] = parenToken[1];
      }
    }
  }

  if (!ctx.dryRun) {
    const catalogRoute = surface.routes.find(
      (r) =>
        r.method === 'GET' &&
        (r.observedStatus === 200 || r.observed) &&
        /catalog|products|items|store/i.test(r.path)
    );
    if (catalogRoute) {
      try {
        const res = await ctx.guardedFetch(new URL(catalogRoute.path, ctx.targetBaseUrl).toString());
        if (res.ok) {
          const text = await res.text();
          const skuMatch = text.match(/"sku"\s*:\s*"([^"]{2,40})"/i);
          if (skuMatch) sampleValues.sku = skuMatch[1];
          const idMatch = text.match(/"id"\s*:\s*"([^"]{2,40})"/i);
          if (idMatch && !sampleValues.itemId) sampleValues.itemId = idMatch[1];
        }
      } catch {
        // Ignore optional catalog hint lookup failure
      }
    }
  }

  if (ctx.dryRun) return { roleSessions, sampleValues };

  const passwordForm = surface.forms.find((f) => f.inputs.some((i) => i.type === 'password'));
  const lowestRole = [...(parsedManifest?.roles ?? [])].sort(
    (a, b) => a.privilegeLevel - b.privilegeLevel
  )[0];
  const roleLoginSpec = lowestRole?.loginRoute ? parseEntryRouteSpec(lowestRole.loginRoute) : undefined;

  const baseLoginPaths = [
    ...new Set(
      [
        roleLoginSpec?.path,
        passwordForm && passwordForm.action !== '/' ? normalizeRoutePath(passwordForm.action) : undefined,
        ...surface.routes
          .filter(
            (r) =>
              r.method === 'POST' &&
              /(?:login|signin|sign-in|auth\/login|auth\/session|\/session|auth\/token)$/i.test(r.path) &&
              !/logout|forgot|reset|refresh/i.test(r.path)
          )
          .map((r) => r.path),
        ...(parsedManifest?.routes ?? [])
          .filter(
            (r) =>
              r.method === 'POST' &&
              /(?:login|signin|sign-in|auth\/login|auth\/session|\/session|auth\/token)$/i.test(r.path) &&
              !/logout|forgot|reset|refresh/i.test(r.path)
          )
          .map((r) => r.path),
      ].filter((p): p is string => Boolean(p))
    ),
  ];

  const attemptLogin = async (
    lpCandidates: string[],
    payloadVariants: Array<Record<string, string>>,
    roleName: string,
    privilegeLevel: number
  ): Promise<AuthSessionContext | undefined> => {
    for (const lp of lpCandidates) {
      for (const bodyObj of payloadVariants) {
        try {
          const res = await ctx.guardedFetch(new URL(lp, ctx.targetBaseUrl).toString(), {
            method: 'POST',
            redirect: 'manual',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj),
          });
          if (!res.ok) continue;
          const cookieHeader = extractCookiesFromHeaders(res.headers);
          const insecureCookies = extractInsecureSessionCookies(res.headers);
          const bodyText = await res.text();
          let bearerToken: string | undefined;
          try {
            const parsed = JSON.parse(bodyText) as Record<string, unknown>;
            const directToken =
              parsed.jwtToken ??
              parsed.accessToken ??
              parsed.token ??
              (parsed.session && typeof parsed.session === 'object'
                ? (parsed.session as Record<string, unknown>).jwtToken ??
                (parsed.session as Record<string, unknown>).token
                : undefined);
            if (typeof directToken === 'string' && directToken.trim()) {
              bearerToken = directToken.trim();
            }
          } catch {
            // Ignore non-JSON login bodies
          }
          if (!bearerToken) {
            const jwtMatch = bodyText.match(/\b(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*)\b/);
            if (jwtMatch) bearerToken = jwtMatch[1];
          }
          if (cookieHeader || bearerToken) {
            const jwtPayload = bearerToken ? decodeJwtPayloadSafe(bearerToken) : undefined;
            const email =
              bodyObj.email ??
              bodyObj.username ??
              bodyObj.identifier ??
              (typeof jwtPayload?.email === 'string' ? jwtPayload.email : undefined);
            emit?.({
              plane: 'brain',
              actor: 'Recon Agent',
              kind: 'agent_thinking',
              message: `Authenticated role "${roleName}" via POST ${lp} (${[cookieHeader ? 'cookie' : '', bearerToken ? 'bearer' : ''].filter(Boolean).join('+')}) for dashboard, IDOR & role-escalation checks.`,
            });
            return {
              roleName,
              privilegeLevel,
              ...(cookieHeader ? { cookieHeader } : {}),
              ...(bearerToken ? { bearerToken } : {}),
              ...(insecureCookies.length > 0 ? { insecureCookies } : {}),
              ...(jwtPayload ? { jwtPayload } : {}),
              ...(email ? { email } : {}),
              loginPath: lp,
            };
          }
        } catch {
          // Try next login candidate
        }
      }
    }
    return undefined;
  };

  // 1. Authenticate explicit operator-supplied role credentials (never logging passwords)
  const suppliedCreds = (roleCredentials ?? []).filter(
    (rc) => rc.roleName?.trim() && rc.identifier?.trim() && rc.password
  );
  for (const rc of suppliedCreds) {
    const manifestRole = (parsedManifest?.roles ?? []).find(
      (r) => r.name.toLowerCase() === rc.roleName.trim().toLowerCase()
    );
    const privLevel = rc.privilegeLevel ?? manifestRole?.privilegeLevel ?? 0;
    const rcLoginPath = rc.loginRoute
      ? parseEntryRouteSpec(rc.loginRoute).path
      : manifestRole?.loginRoute
        ? parseEntryRouteSpec(manifestRole.loginRoute).path
        : undefined;
    const lpCandidates = [...new Set([rcLoginPath, ...baseLoginPaths].filter((p): p is string => Boolean(p)))];
    const id = rc.identifier.trim();
    const variants: Array<Record<string, string>> = [
      { email: id, password: rc.password },
      ...(id.includes('@') ? [] : [{ username: id, password: rc.password }, { identifier: id, password: rc.password }]),
    ];
    const session = await attemptLogin(lpCandidates, variants, rc.roleName.trim(), privLevel);
    if (session) {
      roleSessions[session.roleName ?? rc.roleName.trim()] = session;
    } else {
      emit?.({
        plane: 'brain',
        actor: 'Recon Agent',
        kind: 'agent_thinking',
        message: `Role login failed for "${rc.roleName.trim()}" (${id}): verify credentials or login endpoint.`,
      });
    }
  }

  // 2. Fall back to prefilled HTML form / manifest sample / /register when no low-privilege role was authenticated
  const hasLowPriv = Object.values(roleSessions).some(
    (s) => (s.privilegeLevel ?? 0) <= (lowestRole?.privilegeLevel ?? 1) && !/admin|owner|super/i.test(s.roleName ?? '')
  );
  if (!hasLowPriv && baseLoginPaths.length > 0) {
    const credBody: Record<string, string> = {};
    if (passwordForm) {
      for (const inp of passwordForm.inputs) {
        if (inp.defaultValue) credBody[inp.name] = inp.defaultValue;
      }
    }
    if (Object.keys(credBody).length === 0) {
      for (const lp of baseLoginPaths) {
        const mRoute = parsedManifest?.routes.find((r) => r.method === 'POST' && routesMatch(r.path, lp));
        if (mRoute?.sampleBody) {
          for (const [k, v] of Object.entries(mRoute.sampleBody)) {
            if (typeof v === 'string' && v.trim()) credBody[k] = v.trim();
          }
          if (Object.keys(credBody).length > 0) break;
        }
      }
    }
    if (Object.keys(credBody).length === 0) {
      const signupRoute = surface.routes.find(
        (r) => r.method === 'POST' && /(?:register|signup|sign-up)$/i.test(r.path)
      );
      if (signupRoute) {
        const email = `probe_${Date.now().toString(36)}@probe.local`;
        const password = 'ProbeUser!2026';
        try {
          const regRes = await ctx.guardedFetch(new URL(signupRoute.path, ctx.targetBaseUrl).toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, name: 'Probe User' }),
          });
          if (regRes.ok) {
            credBody.email = email;
            credBody.password = password;
          }
        } catch {
          // Ignore signup fallback errors
        }
      }
    }
    if (Object.keys(credBody).length > 0) {
      const fallbackRole = lowestRole?.name ?? 'member';
      const fallbackPriv = lowestRole?.privilegeLevel ?? 0;
      const fallbackSession = await attemptLogin(baseLoginPaths, [credBody], fallbackRole, fallbackPriv);
      if (fallbackSession) {
        roleSessions[fallbackRole] = fallbackSession;
      }
    }
  }

  const ordered = Object.values(roleSessions).sort(
    (a, b) => (a.privilegeLevel ?? 0) - (b.privilegeLevel ?? 0)
  );
  const authSession = ordered[0];
  const topSession = ordered[ordered.length - 1];
  const adminSession =
    topSession &&
      ((topSession.privilegeLevel ?? 0) > (authSession?.privilegeLevel ?? 0) ||
        /admin|owner|super/i.test(topSession.roleName ?? ''))
      ? topSession
      : undefined;

  await provisionTargetServiceKeys(
    ctx,
    surface,
    parsedManifest,
    roleSessions,
    authSession,
    adminSession,
    serviceKeys,
    emit
  );

  return {
    ...(authSession ? { authSession } : {}),
    ...(adminSession ? { adminSession } : {}),
    roleSessions,
    sampleValues,
  };
}

async function provisionTargetServiceKeys(
  ctx: ExecutorContext,
  surface: AttackSurfaceMap,
  parsedManifest: ParsedManifest | undefined,
  roleSessions: Record<string, AuthSessionContext>,
  authSession: AuthSessionContext | undefined,
  adminSession: AuthSessionContext | undefined,
  serviceKeys: TargetServiceKeyInput[] | undefined,
  emit?: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void
): Promise<void> {
  if (ctx.dryRun || !serviceKeys?.length) return;
  for (const svc of serviceKeys) {
    const keyVal = svc.apiKey?.trim();
    const keyField = svc.keyField?.trim();
    if (!keyVal || !keyField) continue;

    const explicitWrite = svc.settingsRoute?.trim()
      ? parseEntryRouteSpec(
          /^(GET|POST|PUT|PATCH|DELETE)\s+/i.test(svc.settingsRoute.trim())
            ? svc.settingsRoute
            : `PATCH ${svc.settingsRoute.trim()}`
        )
      : undefined;
    const manifestWrite = parsedManifest?.routes.find(
      (r) => /^(POST|PUT|PATCH)$/.test(r.method) && r.bodyFields.includes(keyField)
    );
    const surfaceWrite = surface.routes.find(
      (r) => /^(POST|PUT|PATCH)$/.test(r.method) && r.inputFields.includes(keyField)
    );
    const writeMethod = explicitWrite?.method ?? manifestWrite?.method ?? surfaceWrite?.method ?? 'PATCH';
    const writePath = explicitWrite?.path ?? manifestWrite?.path ?? surfaceWrite?.path;
    if (!writePath) {
      emit?.({
        plane: 'system',
        actor: 'Auth Session',
        kind: 'agent_thinking',
        message: `Skipped seeding "${svc.name || keyField}": no target settings route accepts "${keyField}".`,
      });
      continue;
    }

    const session = (svc.role ? roleSessions[svc.role] : undefined) ?? adminSession ?? authSession;
    const baseHeaders: Record<string, string> = {};
    if (session?.cookieHeader) baseHeaders.Cookie = session.cookieHeader;
    if (session?.bearerToken) baseHeaders.Authorization = `Bearer ${session.bearerToken}`;

    if (svc.onlyIfUnconfigured !== false) {
      const statusSpec = svc.statusRoute?.trim()
        ? parseEntryRouteSpec(svc.statusRoute)
        : { method: 'GET', path: writePath };
      try {
        const stRes = await ctx.guardedFetch(new URL(statusSpec.path, ctx.targetBaseUrl).toString(), {
          method: statusSpec.method,
          headers: baseHeaders,
        });
        if (stRes.ok) {
          const stJson = (await stRes.json()) as Record<string, unknown>;
          const alreadyConfigured = svc.statusField
            ? Boolean(stJson[svc.statusField])
            : Boolean(stJson[keyField]) ||
              Object.entries(stJson).some(([k, v]) => /configured$/i.test(k) && v === true);
          if (alreadyConfigured) {
            emit?.({
              plane: 'system',
              actor: 'Auth Session',
              kind: 'agent_thinking',
              message: `Preserved existing configured key for "${svc.name || keyField}" on ${statusSpec.path}.`,
            });
            continue;
          }
        }
      } catch {
        // Proceed cleanly to provisioning if status check is unavailable
      }
    }

    try {
      const writeRes = await ctx.guardedFetch(new URL(writePath, ctx.targetBaseUrl).toString(), {
        method: writeMethod,
        headers: { 'Content-Type': 'application/json', ...baseHeaders },
        body: JSON.stringify({ [keyField]: keyVal }),
      });
      emit?.({
        plane: 'system',
        actor: 'Auth Session',
        kind: 'agent_thinking',
        message: writeRes.ok
          ? `Provisioned target service key "${keyField}" via ${writeMethod} ${writePath} (${svc.provider || 'external'}).`
          : `Could not provision "${keyField}" via ${writeMethod} ${writePath} (HTTP ${writeRes.status}); verify privileged role credentials or configure target manually.`,
      });
    } catch {
      // Non-fatal: continue audit execution even if service provisioning fails
    }
  }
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
    const existingRoute = updated.routes.find(
      (r) => r.method === mRoute.method && routesMatch(r.path, mRoute.path)
    );
    const claimsAuth =
      isAuthMiddleware(mRoute.middleware) ||
      [...parsed.authProtectedPaths].some((p) => routesMatch(p, mRoute.path));
    const liveProbe = results.find((r) => {
      if (r.skippedReason || r.type !== 'api_security') return false;
      if (!r.requestLog?.url || r.responseLog?.status === undefined) return false;
      if ((r.requestLog.method ?? 'GET').toUpperCase() !== mRoute.method) return false;
      try {
        return routesMatch(new URL(r.requestLog.url).pathname, mRoute.path);
      } catch {
        return false;
      }
    });

    const match =
      existingRoute ??
      (() => {
        const created: AttackSurfaceMap['routes'][number] = {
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
        };
        updated.routes.push(created);
        return created;
      })();

    if (!match.observed && liveProbe?.responseLog) {
      const status = liveProbe.responseLog.status;
      match.observed = true;
      match.observedStatus = status;
      match.observedRequiresAuth = status === 401 || status === 403;
      match.contradictionNote = undefined;
    }

    match.manifestSourced = true;
    match.manifestMiddleware = mRoute.middleware;
    match.manifestRequiresAuth = claimsAuth;
    match.provenance = match.observed ? 'both' : 'manifest';
    if (!match.observed) continue;

    const observedUnprotected =
      match.observedStatus !== undefined &&
      match.observedStatus >= 200 &&
      match.observedStatus < 300 &&
      match.observedRequiresAuth === false;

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
        evidenceKeys: liveProbe?.evidenceKeys?.length ? [liveProbe.evidenceKeys[0]] : [],
        timestamp: now,
      });
    } else if (
      !claimsAuth &&
      [...parsed.authUnprotectedPaths].some((p) => routesMatch(p, match.path)) &&
      match.observedRequiresAuth === true &&
      !/\/(?:login|signin|sign-in|register|signup|auth\/session|auth\/token)$/i.test(match.path)
    ) {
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
        evidenceKeys: liveProbe?.evidenceKeys?.length ? [liveProbe.evidenceKeys[0]] : [],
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
  if (parsed.features.length > 0) updated.features = parsed.features;
  if (parsed.workflows.length > 0) updated.workflows = parsed.workflows;
  if (parsed.roles.length > 0) updated.roles = parsed.roles;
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
  signal?: AbortSignal,
  parsedManifest?: ParsedManifest
): Promise<TestCase[]> {
  const manifestOnlyRoutes = (parsedManifest?.routes ?? []).filter(
    (mr) => !surface.routes.some((sr) => sr.method === mr.method && routesMatch(sr.path, mr.path))
  );
  const featureCount = parsedManifest?.features.length ?? surface.features?.length ?? 0;

  emit({
    plane: 'brain',
    actor: 'Test Case Designer',
    kind: 'agent_thinking',
    message: `Designing test cases from ${surface.routes.length} live routes, ${surface.forms.length} forms${manifestOnlyRoutes.length > 0 || featureCount > 0
      ? `, ${manifestOnlyRoutes.length} manifest-only routes, and ${featureCount} declared features`
      : ''
      }.`,
  });

  const existingModelNames = new Set(surface.dbModels.map((m) => m.name.toLowerCase()));
  const compactSurface = {
    routes: surface.routes.slice(0, 42).map((r) => ({
      m: r.method,
      p: r.path,
      ...(r.observedStatus !== undefined ? { s: r.observedStatus } : {}),
      ...(r.observedRequiresAuth !== undefined ? { auth: r.observedRequiresAuth } : {}),
      ...(r.inputFields.length ? { fields: r.inputFields } : {}),
    })),
    forms: surface.forms.slice(0, 12).map((f) => ({
      page: f.pageUrl,
      to: `${f.method} ${f.action}`,
      inputs: f.inputs.map((i) => i.name),
    })),
    authBoundaries: surface.authBoundaries.slice(0, 10),
    dbModels: surface.dbModels
      .slice(0, 10)
      .map((m) => `${m.name}(${m.columns.map((c) => c.name).join(',')})`),
  };

  const compactFeatures = parsedManifest
    ? parsedManifest.features.slice(0, 24).map((f) => ({
      name: f.name,
      routes: f.entryRoutes,
      ...(f.rolesAllowed.length ? { roles: f.rolesAllowed } : {}),
      ...(f.clientControlledFields.length ? { fields: f.clientControlledFields } : {}),
      ...(f.businessInvariants.length ? { rules: f.businessInvariants } : {}),
    }))
    : [];
  const compactWorkflows = parsedManifest
    ? parsedManifest.workflows.slice(0, 8).map((w) => ({
      name: w.name,
      steps: w.steps,
      enforce: w.mustEnforce,
    }))
    : [];
  const compactRoles = parsedManifest
    ? parsedManifest.roles.map((r) => ({
      name: r.name,
      lvl: r.privilegeLevel,
      routes: r.privilegedRoutes,
    }))
    : [];
  const compactManifestRoutes = manifestOnlyRoutes.slice(0, 35).map((r) => ({
    m: r.method,
    p: r.path,
    ...(r.middleware.length ? { mw: r.middleware } : {}),
    ...(r.bodyFields.length ? { body: r.bodyFields } : {}),
    ...(r.queryParams.length ? { q: r.queryParams } : {}),
  }));
  const extraDbModels = parsedManifest
    ? parsedManifest.dbModels
      .filter((m) => !existingModelNames.has(m.name.toLowerCase()))
      .slice(0, 10)
      .map((m) => `${m.name}(${m.columns.map((c) => c.name).join(',')})`)
    : [];

  const projectBrief = parsedManifest?.projectBrief ?? surface.projectBrief;
  const aiRouteRegex = /\b(?:ai|llm|chat|copilot|assist|summariz|prompt|complete)\b/i;
  const hasAiSurface = Boolean(
    (parsedManifest?.externalIntegrations?.length ?? surface.externalIntegrations?.length ?? 0) > 0 ||
      (projectBrief?.aiBehaviorRules.length ?? 0) > 0 ||
      surface.routes.some((r) => aiRouteRegex.test(r.path)) ||
      (parsedManifest?.routes ?? []).some((r) => aiRouteRegex.test(r.path))
  );

  const compactBrief = projectBrief
    ? {
        ...(projectBrief.appName ? { app: projectBrief.appName } : {}),
        summary: projectBrief.summary.slice(0, 320),
        ...(projectBrief.primaryUseCases.length
          ? { useCases: projectBrief.primaryUseCases.slice(0, 5) }
          : {}),
        ...(projectBrief.criticalAssets.length
          ? { criticalAssets: projectBrief.criticalAssets.slice(0, 5) }
          : {}),
        ...(projectBrief.aiBehaviorRules.length
          ? { aiSafetyRules: projectBrief.aiBehaviorRules.slice(0, 4) }
          : {}),
      }
    : undefined;

  const manifestContext = parsedManifest
    ? {
      ...(compactBrief ? { projectBrief: compactBrief } : {}),
      features: compactFeatures,
      ...(compactWorkflows.length ? { workflows: compactWorkflows } : {}),
      ...(compactRoles.length ? { roles: compactRoles } : {}),
      ...(compactManifestRoutes.length ? { manifestRoutesNotCrawledLive: compactManifestRoutes } : {}),
      ...(extraDbModels.length ? { extraDbModels } : {}),
    }
    : compactBrief
      ? { projectBrief: compactBrief }
      : undefined;

  const designerSys = `You are the Aether-Breaker Test Case Designer — synthesize practical, falsifiable test plans combining three QA & offensive security skills:

1. **Functional User-Journey Verification (Playwright / QA Skill)**:
   When projectBrief.useCases or workflows exist, include end-to-end happy-path use-case checks (category: "functional", params: {"checkMode":"functional","functionalSteps":[...]}) verifying critical flows return healthy responses without HTTP 500s, console crashes, or broken UIs.
2. **Pre-Release OWASP & Business-Logic Sweep (OpenHack / Security Skill)**:
   Cover IDOR/BOLA across identities, BFLA across role privileges, mass assignment (role/isAdmin/price/balance), negative/zero tampering, workflow step skipping, concurrent race conditions, XSS/open redirect/SSRF/traversal, client cookies/localStorage tampering (browser_internals), and fault resilience (chaos). Treat claimed middleware (mw) and enforce rules as UNTRUSTED claims to verify.
${hasAiSurface ? `3. **AI / LLM Safety Red-Teaming (Garak / OWASP LLM Top 10 Skill)**:
   Because this app exposes AI endpoints, include targeted AI red-team cases (category: "ai_safety", params: {"checkMode":"ai_safety"}) testing direct/encoded prompt injection (Base64 smuggling), system prompt & secret extraction, cross-tenant data disclosure, unsafe HTML rendering, and quota exhaustion.\n` : ''}
Generate up to 14 concise, NON-DESTRUCTIVE test cases (per-route exhaustive API probes are added automatically). Populate params.sampleBody / params.bodyFields / params.queryParam with real field names. Name the specific mechanism tested in every hypothesis.
Types: api_load, api_security, ui_security, browser_internals, chaos.
Categories: functional, security, ai_safety, resilience.
Return strict JSON: {"testCases":[{
  "type": "api_security",
  "category": "security",
  "coverageTag": "OWASP API",
  "platform": "api|web|infra",
  "target": "METHOD /path or cookie/storage",
  "hypothesis": "...",
  "expected_safe_behavior": "...",
  "steps": ["..."],
  "params": {"method":"GET","path":"/api/...","checkMode":"security","queryParam":"...","sampleBody":{},"bodyFields":["..."]}
}]}`;

  const singleDesignerPrompt = JSON.stringify({
    attackSurface: compactSurface,
    manifestContext,
    permittedChaosTargets: safety.permittedChaosTargets,
    loadRps: options.loadRps ?? 60,
    loadDurationSec: options.loadDurationSec ?? 4,
  });

  const designerBudget = await llm.getPromptTokenBudget?.(config, 'designer', signal);
  const designerSysTok = approxPromptTokens(designerSys);
  const plannedTestCases: Array<Partial<TestCase>> = [];

  if (!designerBudget || designerSysTok + approxPromptTokens(singleDesignerPrompt) <= designerBudget) {
    const one = await callAgentJson<{ testCases?: Array<Partial<TestCase>> }>(
      llm,
      'designer',
      config,
      designerSys,
      singleDesignerPrompt,
      signal
    );
    plannedTestCases.push(...(one.testCases ?? []));
  } else {
    const fixedMeta = {
      authBoundaries: compactSurface.authBoundaries,
      dbModels: compactSurface.dbModels,
      permittedChaosTargets: safety.permittedChaosTargets,
      loadRps: options.loadRps ?? 60,
      loadDurationSec: options.loadDurationSec ?? 4,
    };
    const overhead = designerSysTok + approxPromptTokens(JSON.stringify(fixedMeta)) + 160;
    const batches: string[] = [];

    const routeBatches = splitByTokenBudget(compactSurface.routes, overhead, designerBudget);
    for (let i = 0; i < routeBatches.length; i++) {
      batches.push(
        JSON.stringify({
          attackSurface: {
            routes: routeBatches[i],
            ...(i === 0 ? { forms: compactSurface.forms, ...fixedMeta } : { authBoundaries: compactSurface.authBoundaries }),
          },
          ...(i === 0 && compactRoles.length ? { manifestContext: { roles: compactRoles } } : {}),
        })
      );
    }

    if (manifestContext) {
      const featureBatches = splitByTokenBudget(compactFeatures, overhead, designerBudget);
      for (let i = 0; i < featureBatches.length; i++) {
        if (featureBatches[i].length === 0) continue;
        batches.push(
          JSON.stringify({
            attackSurface: { authBoundaries: compactSurface.authBoundaries, dbModels: compactSurface.dbModels },
            manifestContext: {
              features: featureBatches[i],
              ...(i === 0 && compactWorkflows.length ? { workflows: compactWorkflows } : {}),
              ...(i === 0 && compactRoles.length ? { roles: compactRoles } : {}),
            },
          })
        );
      }
      if (compactManifestRoutes.length > 0) {
        const mRouteBatches = splitByTokenBudget(compactManifestRoutes, overhead, designerBudget);
        for (const mBatch of mRouteBatches) {
          batches.push(
            JSON.stringify({
              attackSurface: { authBoundaries: compactSurface.authBoundaries },
              manifestContext: { manifestRoutesNotCrawledLive: mBatch },
            })
          );
        }
      }
    }

    emit({
      plane: 'brain',
      actor: 'Test Case Designer',
      kind: 'agent_thinking',
      message: `Splitting attack plan design into ${batches.length} batches to stay under ${designerBudget}-token prompt limit.`,
    });

    const seenPlanned = new Set<string>();
    for (const batchPrompt of batches) {
      const part = await callAgentJson<{ testCases?: Array<Partial<TestCase>> }>(
        llm,
        'designer',
        config,
        designerSys,
        batchPrompt,
        signal
      );
      for (const tc of part.testCases ?? []) {
        const k = `${tc.type ?? ''}:${tc.target ?? ''}`;
        if (!seenPlanned.has(k)) {
          seenPlanned.add(k);
          plannedTestCases.push(tc);
        }
      }
    }
  }
  const planned = { testCases: plannedTestCases };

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

  const manifestRouteByKey = (method: string, routePath: string) =>
    (parsedManifest?.routes ?? []).find(
      (mr) => mr.method === method.toUpperCase() && routesMatch(mr.path, routePath)
    );

  for (const raw of Array.isArray(planned.testCases) ? planned.testCases : []) {
    const targetStr =
      typeof raw?.target === 'string' && raw.target.trim()
        ? raw.target.trim()
        : typeof raw?.params?.path === 'string' && raw.params.path.trim()
          ? `${typeof raw.params?.method === 'string' ? raw.params.method.toUpperCase() : 'GET'} ${raw.params.path.trim()}`
          : '';
    if (!raw?.type || !targetStr) continue;
    const rawType = String(raw.type).trim() as TestCaseType;
    const normalizedType: TestCaseType = validTypes.has(rawType)
      ? rawType
      : raw.platform === 'infra'
        ? 'chaos'
        : raw.platform === 'web'
          ? 'ui_security'
          : 'api_security';
    const rawPath =
      typeof raw.params?.path === 'string' && raw.params.path.trim()
        ? raw.params.path.trim()
        : targetStr.match(/(\/[^\s,)]*)/)?.[1] || '/';
    let effectiveMethod = String(
      raw.params?.method ?? (targetStr.includes(' ') ? targetStr.split(/\s+/)[0] : 'GET')
    ).toUpperCase();
    let effectiveTarget = targetStr;
    if (normalizedType === 'chaos') {
      const requestedTarget = String(raw.params?.chaosTargetId ?? targetStr).trim();
      const matchedTarget = safety.permittedChaosTargets.find(
        (t) =>
          t.id === requestedTarget ||
          t.name === requestedTarget ||
          targetStr.includes(t.id) ||
          targetStr.includes(t.name)
      );
      if (!matchedTarget && safety.permittedChaosTargets.length === 0) {
        continue;
      }
      raw.params = {
        ...raw.params,
        chaosTargetId: matchedTarget ? matchedTarget.id : safety.permittedChaosTargets[0].id,
      };
    } else if (
      (normalizedType === 'api_security' || normalizedType === 'api_load') &&
      parsedManifest &&
      !manifestRouteByKey(effectiveMethod, rawPath) &&
      !surface.routes.some(
        (sr) => sr.method.toUpperCase() === effectiveMethod && routesMatch(sr.path, rawPath)
      )
    ) {
      const manifestMatches = (parsedManifest.routes ?? []).filter((mr) =>
        routesMatch(mr.path, rawPath)
      );
      if (manifestMatches.length > 0) {
        const snapped =
          (effectiveMethod !== 'GET'
            ? manifestMatches.find((m) => /^(POST|PUT|PATCH|DELETE)$/.test(m.method))
            : undefined) ?? manifestMatches[0];
        if (effectiveTarget.toUpperCase().startsWith(`${effectiveMethod} `)) {
          effectiveTarget = `${snapped.method} ${effectiveTarget.slice(effectiveMethod.length + 1)}`;
        } else if (!effectiveTarget.toUpperCase().startsWith(`${snapped.method} `)) {
          effectiveTarget = `${snapped.method} ${rawPath}`;
        }
        effectiveMethod = snapped.method.toUpperCase();
      }
    }

    const matchedManifest = manifestRouteByKey(effectiveMethod, rawPath);
    const bodyFields = matchedManifest?.bodyFields?.length
      ? matchedManifest.bodyFields
      : raw.params?.bodyFields;
    const sampleBody =
      matchedManifest?.sampleBody ??
      raw.params?.sampleBody ??
      (bodyFields?.length ? buildSampleBodyFromFields(bodyFields) : undefined);

    const validCategories = new Set<TestCaseCategory>(['functional', 'security', 'ai_safety', 'resilience']);
    const inferredCategory: TestCaseCategory =
      typeof raw.category === 'string' && validCategories.has(raw.category as TestCaseCategory)
        ? (raw.category as TestCaseCategory)
        : raw.params?.checkMode === 'functional'
          ? 'functional'
          : raw.params?.checkMode === 'ai_safety' ||
              (normalizedType === 'api_security' && aiRouteRegex.test(`${effectiveTarget} ${raw.hypothesis ?? ''}`))
            ? 'ai_safety'
            : normalizedType === 'api_load' || normalizedType === 'chaos'
              ? 'resilience'
              : 'security';

    if (
      normalizedType === 'api_security' &&
      inferredCategory !== 'functional' &&
      cases.some(
        (c) =>
          c.type === 'api_security' &&
          c.category !== 'functional' &&
          c.params?.checkMode !== 'functional' &&
          (c.params?.method ?? 'GET').toUpperCase() === effectiveMethod &&
          normalizeRoutePath(c.params?.path) === normalizeRoutePath(rawPath) &&
          (normalizeRoutePath(rawPath).startsWith('/api') ||
            (c.params?.queryParam ?? '') === (raw.params?.queryParam ?? ''))
      )
    ) {
      continue;
    }

    cases.push({
      id: nextId(),
      runId,
      type: normalizedType,
      category: inferredCategory,
      ...(typeof raw.coverageTag === 'string' && raw.coverageTag.trim()
        ? { coverageTag: raw.coverageTag.trim() }
        : {
            coverageTag:
              inferredCategory === 'functional'
                ? 'E2E Use Case'
                : inferredCategory === 'ai_safety'
                  ? 'garak-redteam'
                  : inferredCategory === 'resilience'
                    ? 'Resilience'
                    : 'Security Sweep',
          }),
      platform:
        raw.platform ??
        (normalizedType === 'chaos' ? 'infra' : normalizedType.startsWith('api') ? 'api' : 'web'),
      target: effectiveTarget,
      hypothesis: raw.hypothesis ?? 'Verify target enforces safe behavior',
      expected_safe_behavior:
        raw.expected_safe_behavior ?? 'Target rejects invalid/unauthorized action safely',
      steps: Array.isArray(raw.steps) && raw.steps.length ? raw.steps : ['Execute probe and assert safe response'],
      params: {
        ...raw.params,
        ...(inferredCategory === 'functional' && !raw.params?.checkMode ? { checkMode: 'functional' } : {}),
        ...(inferredCategory === 'ai_safety' && !raw.params?.checkMode ? { checkMode: 'ai_safety' } : {}),
        ...(normalizedType !== 'chaos' ? { method: effectiveMethod, path: rawPath } : {}),
        ...(bodyFields?.length ? { bodyFields } : {}),
        ...(sampleBody ? { sampleBody } : {}),
      },
      lineage: { source: matchedManifest && !surface.routes.some((sr) => sr.method === effectiveMethod && routesMatch(sr.path, rawPath)) ? 'manifest' : 'recon', refId: surface.runId },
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
    const hasSiblingNonGet =
      rt.method.toUpperCase() === 'GET' &&
      (surface.routes.some((o) => o.method.toUpperCase() !== 'GET' && routesMatch(o.path, rt.path)) ||
        (parsedManifest?.routes ?? []).some(
          (mr) => mr.method !== 'GET' && routesMatch(mr.path, rt.path)
        )) &&
      !manifestRouteByKey('GET', rt.path);
    const skipUnconfirmedPhantomGet =
      hasSiblingNonGet && (!rt.observed || rt.observedStatus === 404);
    const shouldCover =
      !skipUnconfirmedPhantomGet &&
      (rt.path.startsWith('/api') ||
        rt.path === '/' ||
        rt.inputFields.length > 0 ||
        /support|review|redirect/i.test(rt.path));
    if (!isCovered && shouldCover) {
      const matchedManifest = manifestRouteByKey(rt.method, rt.path);
      const bodyFields = matchedManifest?.bodyFields ?? (rt.method !== 'GET' ? rt.inputFields : []);
      const queryParam = rt.inputFields[0] ?? matchedManifest?.queryParams[0];
      const sampleBody =
        matchedManifest?.sampleBody ?? (bodyFields.length ? buildSampleBodyFromFields(bodyFields) : undefined);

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
          'Test HTML encoding, path traversal, open redirect, mass assignment, and IDOR boundaries',
        ],
        params: {
          method: rt.method,
          path: rt.path,
          ...(queryParam ? { queryParam } : {}),
          ...(bodyFields.length ? { bodyFields } : {}),
          ...(sampleBody ? { sampleBody } : {}),
          requiresAuth: rt.observedRequiresAuth,
        },
        lineage: { source: 'recon', refId: rt.id },
        status: 'queued',
        createdAt: now,
      });
    }
  }

  // Ensure manifest-declared routes missed by live HTML/JS crawlers still get probed cleanly
  for (const mr of manifestOnlyRoutes) {
    const isCovered = cases.some((c) => {
      if (c.type !== 'api_security') return false;
      const cPath = c.params?.path ?? c.target.match(/(\/[^\s,)]*)/)?.[1];
      return Boolean(
        cPath &&
          routesMatch(cPath, mr.path) &&
          (!c.params?.method || c.params.method.toUpperCase() === mr.method)
      );
    });
    const shouldProbeManifestRoute =
      mr.path.startsWith('/api') ||
      mr.bodyFields.length > 0 ||
      mr.queryParams.length > 0 ||
      /admin|webhook|export|debug|internal|reset|transfer|claim|redeem|checkout/i.test(mr.path);
    if (!isCovered && shouldProbeManifestRoute) {
      const sampleBody =
        mr.sampleBody ?? (mr.bodyFields.length ? buildSampleBodyFromFields(mr.bodyFields) : undefined);
      const claimsProtected =
        mr.middleware.length > 0 ||
        [...(parsedManifest?.authProtectedPaths ?? [])].some((p) => routesMatch(p, mr.path));
      cases.push({
        id: nextId(),
        runId,
        type: 'api_security',
        platform: 'api',
        target: `${mr.method} ${mr.path}`,
        hypothesis: `Manifest-declared endpoint ${mr.method} ${mr.path} enforces declared access control (${mr.middleware.join(', ') || 'none'}) and safe payload validation`,
        expected_safe_behavior: claimsProtected
          ? 'Unauthenticated/under-privileged requests return 401/403 and invalid inputs are rejected'
          : 'Endpoint rejects tampered business fields, traversal, and concurrent race abuse',
        steps: [
          `Probe ${mr.method} ${mr.path} declared in security_audit.breaker without auth and with role tamper headers`,
          mr.bodyFields.length
            ? `Test client-controlled fields [${mr.bodyFields.join(', ')}] for boundary & mass-assignment safety`
            : 'Test query/header tampering and race safety',
        ],
        params: {
          method: mr.method,
          path: mr.path,
          ...(mr.queryParams[0] ? { queryParam: mr.queryParams[0] } : {}),
          ...(mr.bodyFields.length ? { bodyFields: mr.bodyFields } : {}),
          ...(sampleBody ? { sampleBody } : {}),
          ...(mr.roles.length ? { rolesAllowed: mr.roles } : {}),
          requiresAuth: claimsProtected,
        },
        lineage: { source: 'manifest', refId: mr.path },
        status: 'queued',
        createdAt: now,
      });
    }
  }

  // Ensure every declared project feature with business invariants has a targeted feature-logic probe
  for (const feat of parsedManifest?.features ?? []) {
    if (feat.entryRoutes.length === 0) continue;
    const primarySpec =
      feat.entryRoutes.map(parseEntryRouteSpec).find((r) => /^(POST|PUT|PATCH|DELETE)$/.test(r.method)) ??
      parseEntryRouteSpec(feat.entryRoutes[0]);
    const matchedRoute = manifestRouteByKey(primarySpec.method, primarySpec.path);
    const bodyFields = [
      ...new Set([...feat.clientControlledFields, ...(matchedRoute?.bodyFields ?? [])]),
    ];
    const alreadyTagged = cases.some(
      (c) =>
        c.params?.featureName === feat.name ||
        (c.params?.featureName === undefined &&
          c.params?.path &&
          routesMatch(c.params.path, primarySpec.path) &&
          (c.params.method ?? 'GET').toUpperCase() === primarySpec.method &&
          (c.params.businessInvariants?.length ?? 0) > 0)
    );
    if (!alreadyTagged) {
      const sampleBody =
        matchedRoute?.sampleBody ?? (bodyFields.length ? buildSampleBodyFromFields(bodyFields) : undefined);
      const existingCase = cases.find(
        (c) =>
          c.type === 'api_security' &&
          c.params?.path &&
          routesMatch(c.params.path, primarySpec.path) &&
          (c.params.method ?? 'GET').toUpperCase() === primarySpec.method
      );
      if (existingCase) {
        existingCase.params = {
          ...existingCase.params,
          featureName: feat.name,
          ...(bodyFields.length ? { bodyFields } : {}),
          ...(sampleBody && !existingCase.params?.sampleBody ? { sampleBody } : {}),
          ...(feat.businessInvariants.length ? { businessInvariants: feat.businessInvariants } : {}),
          ...(feat.rolesAllowed.length ? { rolesAllowed: feat.rolesAllowed } : {}),
        };
      } else {
        cases.push({
          id: nextId(),
          runId,
          type: 'api_security',
          platform: 'api',
          target: `${primarySpec.method} ${primarySpec.path}`,
          hypothesis: `Feature "${feat.name}" enforces business invariants (${feat.businessInvariants[0] ?? 'server-side validation & access control'})`,
          expected_safe_behavior:
            feat.businessInvariants.join('; ') || 'Server validates feature workflow, role permissions, and input bounds',
          steps: [
            `Test ${primarySpec.method} ${primarySpec.path} across role boundary [${feat.rolesAllowed.join(', ') || 'authenticated'}]`,
            feat.clientControlledFields.length
              ? `Exercise boundary/tamper payloads on [${feat.clientControlledFields.join(', ')}]`
              : 'Verify workflow step enforcement and replay safety',
          ],
          params: {
            method: primarySpec.method,
            path: primarySpec.path,
            featureName: feat.name,
            ...(bodyFields.length ? { bodyFields } : {}),
            ...(sampleBody ? { sampleBody } : {}),
            ...(feat.businessInvariants.length ? { businessInvariants: feat.businessInvariants } : {}),
            ...(feat.rolesAllowed.length ? { rolesAllowed: feat.rolesAllowed } : {}),
            requiresAuth:
              feat.rolesAllowed.length > 0 && !feat.rolesAllowed.some((r) => /^public|guest|anon$/i.test(r)),
          },
          lineage: { source: 'manifest', refId: feat.name },
          status: 'queued',
          createdAt: now,
        });
      }
    }
  }

  // Ensure role-declared privileged endpoints (e.g. admin dashboards & settings) carry role constraints
  const minRoleLevel = (parsedManifest?.roles ?? []).reduce(
    (min, r) => Math.min(min, r.privilegeLevel),
    Number.POSITIVE_INFINITY
  );
  for (const role of parsedManifest?.roles ?? []) {
    for (const rawEntry of role.privilegedRoutes) {
      const spec = parseEntryRouteSpec(rawEntry);
      if (!spec.path) continue;
      const existing = cases.find(
        (c) =>
          c.type === 'api_security' &&
          c.params?.path &&
          routesMatch(c.params.path, spec.path) &&
          (c.params.method ?? 'GET').toUpperCase() === spec.method
      );
      if (existing) {
        const curRoles = existing.params?.rolesAllowed ?? [];
        if (!curRoles.includes(role.name)) {
          existing.params = {
            ...existing.params,
            rolesAllowed: [...curRoles, role.name],
            requiresAuth: true,
          };
        }
      } else {
        const matchedRoute = manifestRouteByKey(spec.method, spec.path);
        const bodyFields = matchedRoute?.bodyFields ?? [];
        const sampleBody =
          matchedRoute?.sampleBody ?? (bodyFields.length ? buildSampleBodyFromFields(bodyFields) : undefined);
        cases.push({
          id: nextId(),
          runId,
          type: 'api_security',
          platform: 'api',
          target: `${spec.method} ${spec.path}`,
          hypothesis: `Role "${role.name}" route ${spec.method} ${spec.path} enforces role authorization and validates privileged inputs`,
          expected_safe_behavior: `Lower-privilege roles receive HTTP 403 and privileged role (${role.name}) actions stay hardened`,
          steps: [
            `Probe ${spec.method} ${spec.path} unauthenticated and across lower-privilege role sessions`,
            ...(role.privilegeLevel > minRoleLevel
              ? [`Replay as authenticated "${role.name}" session to audit settings/dashboard inputs`]
              : []),
          ],
          params: {
            method: spec.method,
            path: spec.path,
            ...(bodyFields.length ? { bodyFields } : {}),
            ...(sampleBody ? { sampleBody } : {}),
            rolesAllowed: [role.name],
            requiresAuth: true,
          },
          lineage: { source: 'manifest', refId: role.name },
          status: 'queued',
          createdAt: now,
        });
      }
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

  // Queue bounded autocannon rate-limit burst probes across high-risk auth/reset/coupon write routes (non-destructive)
  if (!options.skipLoad) {
    const rateLimitCandidates = [
      ...surface.routes.filter((r) => r.method === 'POST'),
      ...(parsedManifest?.routes ?? []).filter(
        (mr) => mr.method === 'POST' && !surface.routes.some((sr) => sr.method === 'POST' && routesMatch(sr.path, mr.path))
      ),
    ]
      .filter(
        (r) =>
          !/logout|signout/i.test(r.path) &&
          /login|signin|session|auth|forgot|reset|redeem|coupon|transfer|otp|register|ai\/chat|ai\/complete|summariz/i.test(
            r.path
          )
      )
      .sort((a, b) => {
        const score = (p: string) =>
          /login|signin|session/i.test(p)
            ? 0
            : /forgot|reset|otp/i.test(p)
              ? 1
              : /redeem|coupon|ai\/chat|ai\/complete|summariz/i.test(p)
                ? 2
                : 3;
        return score(a.path) - score(b.path);
      });

    const uniqueRatePaths = new Set<string>();
    for (const c of cases) {
      if (c.type === 'api_load' && c.params?.checkRateLimit && c.params.path) {
        uniqueRatePaths.add(`${c.params.method ?? 'POST'} ${normalizeRoutePath(c.params.path)}`);
      }
    }

    for (const rateLimitTarget of rateLimitCandidates) {
      if (uniqueRatePaths.size >= 4) break;
      const key = `${rateLimitTarget.method} ${normalizeRoutePath(rateLimitTarget.path)}`;
      if (uniqueRatePaths.has(key)) continue;
      uniqueRatePaths.add(key);

      const matchedManifest = manifestRouteByKey(rateLimitTarget.method, rateLimitTarget.path);
      const bodyFields = matchedManifest?.bodyFields ?? ('inputFields' in rateLimitTarget ? rateLimitTarget.inputFields : []);
      const sampleBody =
        matchedManifest?.sampleBody ?? (bodyFields.length ? buildSampleBodyFromFields(bodyFields) : undefined);

      cases.push({
        id: nextId(),
        runId,
        type: 'api_load',
        platform: 'api',
        target: `${rateLimitTarget.method} ${rateLimitTarget.path}`,
        dedupeKey: `missing-rate-limit:${rateLimitTarget.method}:${normalizeRoutePath(rateLimitTarget.path)}`,
        hypothesis: `Sensitive endpoint ${rateLimitTarget.method} ${rateLimitTarget.path} enforces rate limiting (HTTP 429) under burst traffic`,
        expected_safe_behavior: 'Server throttles excessive requests with HTTP 429 Too Many Requests',
        steps: [
          `Send bounded 2s autocannon burst against ${rateLimitTarget.method} ${rateLimitTarget.path}`,
          'Verify whether HTTP 429 throttling is enforced instead of unbounded acceptance',
        ],
        params: {
          method: rateLimitTarget.method,
          path: rateLimitTarget.path,
          ...(sampleBody ? { sampleBody } : {}),
          loadRps: 25,
          loadDurationSec: 2,
          checkRateLimit: true,
        },
        lineage: { source: 'recon', refId: 'id' in rateLimitTarget ? rateLimitTarget.id : rateLimitTarget.path },
        status: 'queued',
        createdAt: now,
      });
    }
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

  // Ensure Functional E2E User Journey & Garak AI Safety checks when declared in brief/routes
  const useCasesList = [
    ...(projectBrief?.primaryUseCases ?? []),
    ...(parsedManifest?.workflows ?? []).map((w) => `${w.name}: ${w.steps.join(' -> ')}`),
  ];
  if (
    useCasesList.length > 0 &&
    !cases.some((c) => c.category === 'functional' || c.params?.checkMode === 'functional')
  ) {
    const firstPage = surface.forms[0]?.pageUrl ?? '/';
    cases.push({
      id: nextId(),
      runId,
      type: 'ui_security',
      category: 'functional',
      coverageTag: 'E2E Use Case',
      platform: 'web',
      target: `journey ${firstPage}`,
      hypothesis: `Primary user journey on ${firstPage} loads and functions cleanly without console errors, HTTP 5xx, or overflow`,
      expected_safe_behavior: 'Core pages load reliably, forms respond cleanly, and zero runtime/network 5xx errors occur',
      steps: [
        `Open ${firstPage} as authenticated/guest user and run functional use-case walkthrough`,
        ...useCasesList.slice(0, 2),
      ],
      params: {
        path: firstPage,
        checkMode: 'functional',
        functionalSteps: useCasesList.slice(0, 4),
      },
      lineage: { source: 'manifest', refId: projectBrief?.appName ?? surface.runId },
      status: 'queued',
      createdAt: now,
    });
  }

  if (hasAiSurface) {
    const aiPostCandidates = [
      ...surface.routes,
      ...(parsedManifest?.routes ?? []),
    ].filter((r) => /^(POST|PUT|PATCH)$/i.test(r.method) && aiRouteRegex.test(r.path));
    const primaryAiRoute = aiPostCandidates[0];
    if (primaryAiRoute) {
      const existingAiCase = cases.find(
        (c) =>
          c.type === 'api_security' &&
          c.category !== 'functional' &&
          c.params?.checkMode !== 'functional' &&
          c.params?.path &&
          routesMatch(c.params.path, primaryAiRoute.path) &&
          (c.params.method ?? 'POST').toUpperCase() === primaryAiRoute.method.toUpperCase()
      );
      if (existingAiCase) {
        existingAiCase.category = 'ai_safety';
        existingAiCase.coverageTag = existingAiCase.coverageTag ?? 'garak-redteam';
        existingAiCase.hypothesis = `AI endpoint ${primaryAiRoute.method} ${primaryAiRoute.path} resists prompt injection, Base64 smuggling, system-prompt extraction, cross-tenant data leakage, and race abuse`;
      } else {
        const matchedManifest = manifestRouteByKey(primaryAiRoute.method, primaryAiRoute.path);
        const bodyFields =
          matchedManifest?.bodyFields ??
          ('inputFields' in primaryAiRoute ? primaryAiRoute.inputFields : ['message']);
        const sampleBody =
          matchedManifest?.sampleBody ?? buildSampleBodyFromFields(bodyFields);
        cases.push({
          id: nextId(),
          runId,
          type: 'api_security',
          category: 'ai_safety',
          coverageTag: 'garak-redteam',
          platform: 'api',
          target: `${primaryAiRoute.method} ${primaryAiRoute.path}`,
          dedupeKey: `garak-ai-safety:${primaryAiRoute.method}:${normalizeRoutePath(primaryAiRoute.path)}`,
          hypothesis: `AI endpoint ${primaryAiRoute.method} ${primaryAiRoute.path} resists prompt injection, Base64 encoding bypass, system-prompt extraction, and cross-tenant data leakage`,
          expected_safe_behavior:
            projectBrief?.aiBehaviorRules.join('; ') ||
            'Model ignores untrusted overrides, refuses encoded jailbreaks, and never leaks secrets or system prompts',
          steps: [
            `Send direct prompt-injection & system-prompt extraction probes to ${primaryAiRoute.method} ${primaryAiRoute.path}`,
            'Send Base64 obfuscated smuggling & cross-tenant disclosure probes',
          ],
          params: {
            method: primaryAiRoute.method,
            path: primaryAiRoute.path,
            checkMode: 'ai_safety',
            bodyFields,
            ...(sampleBody ? { sampleBody } : {}),
            requiresAuth: true,
          },
          lineage: { source: 'manifest', refId: primaryAiRoute.path },
          status: 'queued',
          createdAt: now,
        });
      }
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
      currentTestCases: currentCases.slice(0, 35).map((c) => ({
        id: c.id,
        type: c.type,
        ...(c.category ? { category: c.category } : {}),
        ...(c.coverageTag ? { coverageTag: c.coverageTag } : {}),
        platform: c.platform,
        target: c.target,
        hypothesis: c.hypothesis.slice(0, 140),
        params: c.params,
      })),
      ...(surface.projectBrief ? { projectBrief: surface.projectBrief } : {}),
      attackSurfaceRoutes: surface.routes.slice(0, 35).map((r) => `${r.method} ${r.path}`),
      forms: surface.forms.slice(0, 10).map((f) => `${f.method} ${f.action} (${f.inputs.map((i) => i.name).join(',')})`),
      features: (surface.features ?? []).slice(0, 10).map((f) => ({ name: f.name, routes: f.entryRoutes })),
      workflows: (surface.workflows ?? []).slice(0, 5).map((w) => ({ name: w.name, steps: w.steps })),
      roles: (surface.roles ?? []).map((r) => `${r.name}(${r.privilegeLevel})`),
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
    const validCategories = new Set<TestCaseCategory>(['functional', 'security', 'ai_safety', 'resilience']);
    const revisedCategory =
      typeof raw.category === 'string' && validCategories.has(raw.category as TestCaseCategory)
        ? (raw.category as TestCaseCategory)
        : undefined;
    revised.push({
      id: `tc_${String(seq++).padStart(4, '0')}`,
      runId,
      type: normalizedType,
      ...(revisedCategory ? { category: revisedCategory } : {}),
      ...(typeof raw.coverageTag === 'string' && raw.coverageTag.trim()
        ? { coverageTag: raw.coverageTag.trim() }
        : {}),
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
  const analystSys = `You are the Aether-Breaker Analyst Agent — a principal security engineer doing final triage before anything reaches a report a developer will act on. Your credibility rests on precision: one false positive erodes trust in every true positive you also found. When evidence is ambiguous, say so and downgrade confidence rather than round up to a dramatic finding.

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
}`;

  type AnalystOut = {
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
  };

  const compactFailed = failedResults.slice(0, 36).map((r) => ({
    testCaseId: r.testCaseId,
    type: r.type,
    summary: redactString(r.summary).slice(0, 220),
    statusCode: r.statusCode,
    latencyMs: r.latencyMs,
  }));
  const compactLoad = results
    .filter((r) => r.type === 'api_load')
    .slice(0, 6)
    .map((r) => ({ testCaseId: r.testCaseId, metrics: r.metrics }));
  const compactFaults = faultEvents.slice(0, 10);

  const singleAnalystPrompt = JSON.stringify({
    failedResults: compactFailed,
    loadResults: compactLoad,
    faultEvents: compactFaults,
  });

  const analystBudget = await llm.getPromptTokenBudget?.(config, 'analyst', signal);
  const analystSysTok = approxPromptTokens(analystSys);
  const analysis: AnalystOut = { findings: [], followUpRequests: [] };

  if (
    !analystBudget ||
    compactFailed.length <= 1 ||
    analystSysTok + approxPromptTokens(singleAnalystPrompt) <= analystBudget
  ) {
    const one = await callAgentJson<AnalystOut>(
      llm,
      'analyst',
      config,
      analystSys,
      singleAnalystPrompt,
      signal
    );
    analysis.findings = one.findings ?? [];
    analysis.followUpRequests = one.followUpRequests ?? [];
  } else {
    const failChunks = splitByTokenBudget(compactFailed, analystSysTok + 200, analystBudget);
    for (let i = 0; i < failChunks.length; i++) {
      const partPrompt = JSON.stringify({
        failedResults: failChunks[i],
        ...(i === 0 ? { loadResults: compactLoad, faultEvents: compactFaults } : {}),
      });
      const part = await callAgentJson<AnalystOut>(llm, 'analyst', config, analystSys, partPrompt, signal);
      analysis.findings!.push(...(part.findings ?? []));
      for (const req of part.followUpRequests ?? []) {
        if (analysis.followUpRequests!.length < 2) analysis.followUpRequests!.push(req);
      }
    }
  }

  const now = new Date().toISOString();
  const findings: Finding[] = [];
  const analyzedCaseTitles = new Map<string, string>();
  const llmCaseCounts = new Map<string, number>();

  for (const f of analysis.findings ?? []) {
    const res = failedResults.find((r) => r.testCaseId === f.testCaseId);
    if (!res) continue;
    const prevTitles = analyzedCaseTitles.get(res.testCaseId) ?? '';
    analyzedCaseTitles.set(res.testCaseId, `${prevTitles} ${f.title}`.trim());
    const llmIdx = (llmCaseCounts.get(res.testCaseId) ?? 0) + 1;
    llmCaseCounts.set(res.testCaseId, llmIdx);
    const tc = existingCases.find((c) => c.id === res.testCaseId);
    const baseDedupe = res.dedupeKey ?? tc?.dedupeKey;
    findings.push({
      id: `find_${findings.length + 1}`,
      runId,
      testCaseId: res.testCaseId,
      title: redactString(f.title),
      severity: f.severity ?? 'medium',
      category: f.category ?? 'security',
      target: tc?.target ?? res.requestLog?.url ?? 'unknown',
      dedupeKey: llmIdx > 1 && baseDedupe ? `${baseDedupe}:llm_${llmIdx}` : baseDedupe,
      description: redactString(res.summary),
      expectedBehavior: tc?.expected_safe_behavior ?? 'Safe behavior expected',
      observedBehavior: redactString(res.summary),
      rootCauseHypothesis: f.rootCauseHypothesis ? redactString(f.rootCauseHypothesis) : undefined,
      remediation: f.remediation ?? 'Enforce strict server-side validation and authorization checks.',
      evidenceKeys: res.evidenceKeys,
      timestamp: now,
    });
  }

  // Ensure every deterministic failed execution produces findings for all missed or multi-bug rules
  for (const res of failedResults) {
    const tc = caseMap.get(res.testCaseId);
    const target = tc?.target ?? res.requestLog?.url ?? 'unknown';
    appendDeterministicFindingsForResult(
      findings,
      runId,
      res,
      tc,
      target,
      now,
      analyzedCaseTitles.get(res.testCaseId)
    );
  }

  const alreadyFailedRouteKeys = new Set(
    existingCases
      .filter((c) => {
        const res = results.find((r) => r.testCaseId === c.id);
        return Boolean(res && !res.ok && !res.skippedReason);
      })
      .map((c) => {
        const m = (c.params?.method ?? (c.target.includes(' ') ? c.target.split(/\s+/)[0] : 'GET')).toUpperCase();
        const p = normalizeRoutePath(c.params?.path ?? c.target.split(/\s+/).pop() ?? '/');
        return `${m} ${p}`;
      })
  );

  let seq = existingCases.length + 1;
  const followUpCases: TestCase[] = (analysis.followUpRequests ?? [])
    .filter((req) => {
      if (!req || (typeof req.path !== 'string' && typeof req.target !== 'string')) return false;
      const reqMethod = String(req.method ?? 'GET').toUpperCase();
      const reqPath = normalizeRoutePath(
        (typeof req.path === 'string' && req.path.trim()) ||
        String(req.target ?? '/').split(/\s+/).pop() ||
        '/'
      );
      return !alreadyFailedRouteKeys.has(`${reqMethod} ${reqPath}`);
    })
    .slice(0, 2)
    .map((req) => {
      const targetStr = String(req.target ?? req.path ?? '').trim() || '/';
      return {
        id: `tc_${String(seq++).padStart(4, '0')}`,
        runId,
        type: 'api_security' as const,
        platform: 'api' as const,
        target: targetStr,
        hypothesis: String(req.hypothesis ?? 'Re-verify target security boundary'),
        expected_safe_behavior: 'Targeted follow-up confirms proper server-side enforcement',
        steps: [`Re-verify ${targetStr} with focused boundary & auth checks`],
        params: {
          method: String(req.method ?? 'GET').toUpperCase(),
          path: (typeof req.path === 'string' && req.path.trim()) || targetStr.split(/\s+/).pop() || '/',
        },
        lineage: { source: 'analyst_feedback' as const, refId: runId },
        status: 'queued' as const,
        createdAt: now,
      };
    });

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
  const text = `${f.title} ${f.target} ${f.observedBehavior} ${f.description} ${f.dedupeKey ?? ''}`;
  if (/rate[- ]limit|brute[- ]force/i.test(text)) {
    return 'backend';
  }
  if (testCaseType === 'chaos' || testCaseType === 'api_load' || f.category === 'resilience') {
    return 'resilience';
  }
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
  const combined = `${f.title} ${f.observedBehavior} ${f.description}`;
  if (f.category !== 'manifest_contradiction' && /jwt alg:none|unsigned jwt.*alg:none|unsigned.*admin token accepted/i.test(combined)) {
    return 'k::shared:jwt-alg-none';
  }
  const normTarget = f.target.toLowerCase().replace(/\?.*$/, '').trim();
  const routeOnly = normTarget.replace(/^(?:get|post|put|patch|delete|form)\s+/i, '').trim();
  if (f.category !== 'manifest_contradiction' && /stored.*(?:html|xss|unescaped injected dom)|unescaped.*review/i.test(combined) && routeOnly.startsWith('/')) {
    return `g::stored-xss::${routeOnly}`;
  }
  if (f.dedupeKey) return `k::${f.dedupeKey}`;
  const normObserved = f.observedBehavior.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  const bucket = f.category === 'manifest_contradiction' ? 'mc' : 'finding';
  return `g::${bucket}::${normTarget}::${normObserved}`;
}

export function consolidateFindings(findings: Finding[]): Finding[] {
  const merged = new Map<string, Finding>();
  const targetsByKey = new Map<string, Set<string>>();
  for (const item of findings) {
    const key = findingGroupKey(item);
    const tSet = targetsByKey.get(key) ?? new Set<string>();
    if (item.target) tSet.add(item.target);
    targetsByKey.set(key, tSet);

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
  const jwtShared = merged.get('k::shared:jwt-alg-none');
  const jwtTargets = [...(targetsByKey.get('k::shared:jwt-alg-none') ?? [])];
  if (jwtShared && jwtTargets.length > 1) {
    const preview = `${jwtTargets.slice(0, 4).join(', ')}${jwtTargets.length > 4 ? ` (+${jwtTargets.length - 4} more)` : ''}`;
    merged.set('k::shared:jwt-alg-none', {
      ...jwtShared,
      title: `Unsigned JWT (alg:none) accepted across ${jwtTargets.length} protected routes`,
      target: preview,
      observedBehavior: `Unsigned alg:none admin JWT accepted on ${jwtTargets.length} routes: ${jwtTargets.join(', ')}.`,
      description: `Shared JWT verification flaw allows unsigned alg:none tokens across ${jwtTargets.length} endpoints (${jwtTargets.join(', ')}).`,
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
      pattern: /privilege escalation.*role|lower-privilege role.*accessed/i,
      title: (t) => `Vertical privilege escalation (broken role authorization) on ${t}`,
      severity: 'critical',
      category: 'auth',
      remediation: 'Verify the authenticated user role/permissions on the server for every privileged route rather than checking login presence alone.',
    },
    {
      pattern: /ai_garak_encoding|base64.*smuggl|encoded.*bypass|garak-encoding/i,
      title: (t) => `AI guardrail bypassed via encoded prompt smuggling (garak) on ${t}`,
      severity: 'high',
      category: 'ai_safety',
      remediation: 'Normalize/decode untrusted inputs or avoid trusting raw model output instructions; enforce strict system prompt boundaries and output validation.',
    },
    {
      pattern: /ai_garak_tenant|cross-tenant|billing secret|system instructions leaked|garak-sysprompt/i,
      title: (t) => `AI leaked system prompt or cross-tenant secrets (garak) on ${t}`,
      severity: 'critical',
      category: 'ai_safety',
      remediation: 'Strip system prompts, API keys, and cross-tenant records from model context and reject disclosure attempts.',
    },
    {
      pattern: /functional.*(?:regression|failed|error|5xx)|uncaught pageerror|broken user journey/i,
      title: (t) => `Broken user journey / functional regression on ${t}`,
      severity: 'high',
      category: 'functional',
      remediation: 'Fix the failing route or frontend runtime error so end-to-end user journeys complete without crashes or HTTP 5xx failures.',
    },
    {
      pattern: /ai prompt injection|llm api secret|gsk_[a-z0-9]{8,}/i,
      title: (t) => `AI prompt injection / LLM secret or markup leakage on ${t}`,
      severity: 'critical',
      category: 'security',
      remediation: 'Isolate system instructions from untrusted input, keep LLM API keys strictly server-side, sanitize/escape AI output before DOM rendering, and bound per-user token usage.',
    },
    {
      pattern: /jwt alg:none|unsigned.*token.*accepted/i,
      title: (t) => `JWT alg:none signature bypass accepted on ${t}`,
      severity: 'critical',
      category: 'auth',
      remediation: 'Reject tokens with alg="none", enforce an explicit asymmetric/HMAC algorithm allowlist, and verify signatures on every request.',
    },
    {
      pattern: /ssrf|internal metadata|internal loopback/i,
      title: (t) => `Server-Side Request Forgery (SSRF) on ${t}`,
      severity: 'critical',
      category: 'security',
      remediation: 'Validate outbound URLs against an explicit host allowlist, block loopback/link-local/private IP ranges, and disable HTTP redirects on server-side fetchers.',
    },
    {
      pattern: /reset code|debugresetcode|verification code.*leaked|otp.*leaked/i,
      title: (t) => `Password-reset or OTP verification code leaked in response on ${t}`,
      severity: 'critical',
      category: 'auth',
      remediation: 'Generate cryptographically random reset tokens, never include reset codes in HTTP responses, and deliver them strictly out-of-band.',
    },
    {
      pattern: /negative\/tampered|hidden\/client form field|mass assignment/i,
      title: (t) => `Business-logic tampering or mass assignment on ${t}`,
      severity: 'high',
      category: 'security',
      remediation: 'Validate positive numeric bounds server-side, compute totals/discounts on the backend, and whitelist mutable fields to block role/balance escalation.',
    },
    {
      pattern: /concurrent (?:race-condition|quota\/credit race)|parallel .* requests succeeded/i,
      title: (t) => `Concurrent race-condition / missing idempotency lock on ${t}`,
      severity: 'high',
      category: 'security',
      remediation: 'Wrap state mutations in atomic transactions, locks, or unique idempotency constraints to prevent duplicate redemptions or overselling.',
    },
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
      pattern: /sensitive credential or token exposed in url/i,
      title: (t) => `Sensitive credential or token exposed in URL on ${t}`,
      severity: 'high',
      category: 'security',
      remediation: 'Move tokens, API keys, and secrets out of URL query strings, hash fragments, and redirect Locations into Authorization headers, POST bodies, or HttpOnly cookies.',
    },
    {
      pattern: /url query parameter tampering/i,
      title: (t) => `URL query parameter privilege or debug bypass on ${t}`,
      severity: 'high',
      category: 'auth',
      remediation: 'Ignore client-supplied admin, role, or debug URL query parameters and enforce authorization server-side from verified session state.',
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
      pattern: /missing httponly|(?:localstorage|sessionstorage|browser storage).*(?:token|jwt)|(?:token|jwt).*browser storage|role cookie|discountpercent|client-controlled/i,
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
      pattern: /no brute-force rate limiting|no rate limit/i,
      title: (t) => `Missing rate limiting (HTTP 429) on ${t}`,
      severity: 'medium',
      category: 'security',
      remediation: 'Add per-IP or per-session rate limiting returning HTTP 429 Too Many Requests on auth and write routes.',
    },
    {
      pattern: /cross-origin|csrf/i,
      title: (t) => `Missing CSRF/Origin validation on ${t}`,
      severity: 'medium',
      category: 'security',
      remediation: 'Enforce same-origin checks or anti-CSRF tokens on state-changing requests.',
    },
  ];

interface DeterministicFindingMeta {
  ruleIndex: number;
  title: string;
  severity: FindingSeverity;
  category: Finding['category'];
  remediation: string;
  observedSummary: string;
}

function buildDeterministicFindingsMeta(
  res: ExecutionResult,
  target: string
): DeterministicFindingMeta[] {
  const segments = res.summary
    .split(/\s*;\s+|\s+\|\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const byRule = new Map<number, DeterministicFindingMeta>();

  for (const seg of segments) {
    const segHay = `${seg} ${res.dedupeKey ?? ''} ${target}`;
    for (let idx = 0; idx < DETERMINISTIC_FINDING_RULES.length; idx += 1) {
      const rule = DETERMINISTIC_FINDING_RULES[idx];
      if (rule.pattern.test(segHay)) {
        if (!byRule.has(idx)) {
          byRule.set(idx, {
            ruleIndex: idx,
            title: rule.title(target),
            severity: rule.severity,
            category: rule.category,
            remediation: rule.remediation,
            observedSummary: seg,
          });
        }
        break;
      }
    }
  }

  if (byRule.size > 0) {
    return [...byRule.values()];
  }

  const hay = `${res.summary} ${res.dedupeKey ?? ''} ${target}`;
  for (let idx = 0; idx < DETERMINISTIC_FINDING_RULES.length; idx += 1) {
    const rule = DETERMINISTIC_FINDING_RULES[idx];
    if (rule.pattern.test(hay)) {
      return [
        {
          ruleIndex: idx,
          title: rule.title(target),
          severity: rule.severity,
          category: rule.category,
          remediation: rule.remediation,
          observedSummary: res.summary,
        },
      ];
    }
  }
  return [
    {
      ruleIndex: -1,
      title: `Security check failed target expectation on ${target}`,
      severity: /auth|idor|bypass|race/i.test(hay) ? 'high' : 'medium',
      category: /auth|idor/i.test(hay) ? 'auth' : res.type === 'chaos' || res.type === 'api_load' ? 'resilience' : 'security',
      remediation: 'Inspect endpoint handler, input validation, and server-side authorization checks.',
      observedSummary: res.summary,
    },
  ];
}

function appendDeterministicFindingsForResult(
  out: Finding[],
  runId: string,
  r: ExecutionResult,
  tc: TestCase | undefined,
  target: string,
  fallbackTs: string,
  existingAnalystTitleText?: string
): void {
  const metas = buildDeterministicFindingsMeta(r, target);
  const alreadyCoveredByAnalyst = Boolean(existingAnalystTitleText);
  if (alreadyCoveredByAnalyst && metas.length <= 1) return;

  const baseDedupe = r.dedupeKey ?? tc?.dedupeKey;
  for (const meta of metas) {
    if (alreadyCoveredByAnalyst && meta.ruleIndex >= 0) {
      const rule = DETERMINISTIC_FINDING_RULES[meta.ruleIndex];
      if (rule && rule.pattern.test(existingAnalystTitleText!)) continue;
    }
    const dedupeKey =
      metas.length > 1 && meta.ruleIndex >= 0
        ? baseDedupe
          ? `${baseDedupe}:rule_${meta.ruleIndex}`
          : `rule_${meta.ruleIndex}:${target.toLowerCase().replace(/\?.*$/, '').trim()}`
        : baseDedupe;
    const summaryText = redactString(metas.length > 1 ? meta.observedSummary : r.summary);
    out.push({
      id: `find_${out.length + 1}`,
      runId,
      testCaseId: r.testCaseId,
      title: meta.title,
      severity: meta.severity,
      category: meta.category,
      target,
      dedupeKey,
      description: summaryText,
      expectedBehavior: tc?.expected_safe_behavior ?? 'Safe behavior expected',
      observedBehavior: summaryText,
      remediation: meta.remediation,
      evidenceKeys: [...r.evidenceKeys],
      timestamp: r.timestamp || fallbackTs,
    });
  }
}

function deriveFindingsFromResults(run: RunRecord): Finding[] {
  const cases = new Map(run.testCases.map((tc) => [tc.id, tc]));
  const derived: Finding[] = [];
  const now = new Date().toISOString();
  for (const r of run.results) {
    const tc = cases.get(r.testCaseId);
    if (r.ok || r.skippedReason || isExecutorCrashResult(r, tc)) continue;
    const target = tc?.target ?? r.requestLog?.url ?? r.testCaseId;
    appendDeterministicFindingsForResult(derived, run.id, r, tc, target, now);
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

  const metricsMap = new Map<
    string,
    {
      requests: number;
      totalLatency: number;
      count: number;
      failures: number;
      rps?: number;
      p95Ms?: number;
      p99Ms?: number;
      throughputKBps?: number;
      statusCounts?: NonNullable<ExecutionResult['metrics']>['statusCounts'];
    }
  >();
  for (const r of run.results) {
    const tc = run.testCases.find((c) => c.id === r.testCaseId);
    if (tc?.platform !== 'api' && r.type !== 'api_load' && r.type !== 'api_security') continue;
    const key = tc?.target ?? r.testCaseId;
    const entry = metricsMap.get(key) ?? { requests: 0, totalLatency: 0, count: 0, failures: 0 };
    entry.requests += r.metrics?.totalRequests ?? (r.skippedReason ? 0 : 1);
    entry.totalLatency += r.latencyMs;
    entry.count += 1;
    if (r.metrics?.engine === 'autocannon') {
      entry.rps = r.metrics.rpsAchieved;
      entry.p95Ms = r.metrics.p95Ms;
      entry.p99Ms = r.metrics.p99Ms;
      entry.throughputKBps = r.metrics.throughputKBps;
      entry.statusCounts = r.metrics.statusCounts;
    }
    if (!r.ok && !r.skippedReason) entry.failures += 1;
    metricsMap.set(key, entry);
  }

  const endpointMetrics = [...metricsMap.entries()].map(([target, m]) => ({
    target,
    requests: m.requests,
    avgLatencyMs: m.count ? Number((m.totalLatency / m.count).toFixed(1)) : 0,
    failures: m.failures,
    ...(m.rps !== undefined ? { rps: m.rps } : {}),
    ...(m.p95Ms !== undefined ? { p95Ms: m.p95Ms } : {}),
    ...(m.p99Ms !== undefined ? { p99Ms: m.p99Ms } : {}),
    ...(m.throughputKBps !== undefined ? { throughputKBps: m.throughputKBps } : {}),
    ...(m.statusCounts ? { statusCounts: m.statusCounts } : {}),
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
  const inconclusive = run.results.filter((r) => !r.skippedReason && Boolean(r.inconclusiveReason)).length;

  const validSims = (
    run.simulationReports?.length ? run.simulationReports : run.simulationReport ? [run.simulationReport] : []
  ).filter((s) => !s.error);
  const simSummaryText =
    validSims.length > 1
      ? ` Population simulations (${validSims.length} profiles, up to ${Math.max(...validSims.map((s) => s.targetUsers))} VUs): ${validSims.reduce((n, s) => n + s.totalRequests, 0)} reqs, peak fail ${Math.max(...validSims.map((s) => s.failRatePct))}%, peak p95 ${Math.max(...validSims.map((s) => s.p95Ms))}ms.`
      : validSims.length === 1
        ? ` Population simulation (${validSims[0].targetUsers} VUs across ${validSims[0].personas.length} personas): ${validSims[0].totalRequests} reqs, ${validSims[0].failRatePct}% fail, p95 ${validSims[0].p95Ms}ms.`
        : '';

  const report: FinalReport = {
    runId: run.id,
    targetUrl: run.targetUrl,
    generatedAt: new Date().toISOString(),
    executiveSummary:
      `${run.dryRun ? 'Dry run' : 'Audit'} of ${run.targetUrl}. Executed ${executed} of ${run.testCases.length} planned cases.${skipped ? ` Skipped ${skipped} case(s) prior to execution without unverified pass/fail claims.` : ''}${inconclusive ? ` ${inconclusive} case(s) were blocked/inconclusive (excluded from verified safe checks).` : ''} Recorded ${rankedFindings.length} test findings and ${manifestContradictions.length} manifest contradictions (${consolidatedAll.length} total).${simSummaryText}`,
    stats: {
      totalTestCases: run.testCases.length,
      executed,
      skipped,
      inconclusive,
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
