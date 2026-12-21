import yaml from 'js-yaml';
import type { AttackSurfaceRole, TargetServiceIntegration } from './types.js';

function toStrList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(Boolean);
}

/**
 * Extracts and orders role definitions from security_audit.breaker YAML for both
 * the renderer credential prompt and core multi-role session acquisition.
 */
export function parseManifestRolesFromYaml(rawYaml: string): AttackSurfaceRole[] {
  if (!rawYaml.trim()) return [];
  try {
    const doc = (yaml.load(rawYaml) ?? {}) as Record<string, unknown>;
    const rolesRaw = Array.isArray(doc?.roles)
      ? doc.roles
      : Array.isArray(doc?.roles_and_identities)
        ? doc.roles_and_identities
        : [];
    return rolesRaw
      .map((r): AttackSurfaceRole | null => {
        const obj = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        const name = String(obj.name ?? obj.role ?? '').trim();
        if (!name) return null;
        const rawLogin = obj.sample_login_route ?? obj.loginRoute ?? obj.login_route;
        return {
          name,
          privilegeLevel: Number(obj.privilege_level ?? obj.privilegeLevel ?? 0) || 0,
          ...(typeof rawLogin === 'string' && rawLogin.trim() ? { loginRoute: rawLogin.trim() } : {}),
          privilegedRoutes: toStrList(obj.privileged_routes ?? obj.privilegedRoutes),
        };
      })
      .filter((x): x is AttackSurfaceRole => x !== null)
      .sort((a, b) => a.privilegeLevel - b.privilegeLevel);
  } catch {
    return [];
  }
}

function inferProviderHint(text: string): string | undefined {
  if (/groq/i.test(text)) return 'groq';
  if (/openai/i.test(text)) return 'openai';
  if (/anthropic|claude/i.test(text)) return 'anthropic';
  if (/gemini/i.test(text)) return 'gemini';
  if (/openrouter/i.test(text)) return 'openrouter';
  return undefined;
}

function normalizeRouteSpec(raw?: unknown, defaultMethod = 'PATCH'): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parts = raw.trim().split(/\s+/);
  if (parts.length >= 2 && /^(GET|POST|PUT|PATCH|DELETE)$/i.test(parts[0])) {
    return `${parts[0].toUpperCase()} ${parts[1].startsWith('/') ? parts[1] : `/${parts[1]}`}`;
  }
  const p = parts[0].startsWith('/') ? parts[0] : `/${parts[0]}`;
  return `${defaultMethod} ${p}`;
}

/**
 * Extracts target external API integrations from `external_integrations:` or
 * auto-infers them from write routes accepting `*ApiKey` / `api_key` settings fields.
 */
export function parseManifestIntegrationsFromYaml(rawYaml: string): TargetServiceIntegration[] {
  if (!rawYaml.trim()) return [];
  try {
    const doc = (yaml.load(rawYaml) ?? {}) as Record<string, unknown>;
    const roles = parseManifestRolesFromYaml(rawYaml);
    const routesRaw = Array.isArray(doc?.routes) ? doc.routes : [];
    const stackText = doc?.tech_stack ? JSON.stringify(doc.tech_stack) : '';
    const rawIntegrations = Array.isArray(doc?.external_integrations)
      ? doc.external_integrations
      : Array.isArray(doc?.service_integrations)
        ? doc.service_integrations
        : Array.isArray(doc?.integrations)
          ? doc.integrations
          : [];

    const out: TargetServiceIntegration[] = [];
    const seenKeyFields = new Set<string>();

    const hasGetRoute = (routePath: string): boolean =>
      routesRaw.some((r) => {
        const obj = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        const method = String(obj.method ?? 'GET').toUpperCase();
        const p = String(obj.path ?? obj.route ?? '').trim();
        return method === 'GET' && p === routePath;
      });

    for (const item of rawIntegrations) {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const keyField = String(obj.key_field ?? obj.keyField ?? '').trim();
      if (!keyField) continue;
      const name = String(obj.name ?? obj.title ?? keyField).trim();
      const provider =
        typeof obj.provider === 'string' && obj.provider.trim()
          ? obj.provider.trim().toLowerCase()
          : inferProviderHint(`${name} ${keyField} ${stackText}`);
      const settingsRoute = normalizeRouteSpec(obj.settings_route ?? obj.settingsRoute, 'PATCH');
      const settingsPath = settingsRoute ? settingsRoute.split(/\s+/)[1] : undefined;
      const explicitStatus = normalizeRouteSpec(obj.status_route ?? obj.statusRoute, 'GET');
      const statusRoute = explicitStatus ?? (settingsPath && hasGetRoute(settingsPath) ? `GET ${settingsPath}` : undefined);
      const statusField = typeof (obj.status_field ?? obj.statusField) === 'string'
        ? String(obj.status_field ?? obj.statusField).trim()
        : undefined;
      const role = typeof (obj.role ?? obj.required_role) === 'string'
        ? String(obj.role ?? obj.required_role).trim()
        : undefined;

      seenKeyFields.add(keyField.toLowerCase());
      out.push({
        id: keyField,
        name,
        ...(provider ? { provider } : {}),
        ...(settingsRoute ? { settingsRoute } : {}),
        keyField,
        ...(statusRoute ? { statusRoute } : {}),
        ...(statusField ? { statusField } : {}),
        ...(role ? { role } : {}),
        inferred: false,
      });
    }

    for (const r of routesRaw) {
      const obj = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      const method = String(obj.method ?? 'GET').toUpperCase();
      if (!/^(POST|PUT|PATCH)$/.test(method)) continue;
      const routePath = String(obj.path ?? obj.route ?? '').split(' ')[0].trim();
      if (!routePath) continue;
      const bodyFields = toStrList(obj.body_fields ?? obj.bodyFields ?? obj.payload_fields);
      const middleware = toStrList(obj.middleware ?? obj.decorators);
      for (const field of bodyFields) {
        if (!/^(?:[a-z0-9_]*api[_-]?key|groq[_-]?key|openai[_-]?key)$/i.test(field)) continue;
        if (seenKeyFields.has(field.toLowerCase())) continue;
        seenKeyFields.add(field.toLowerCase());

        const provider = inferProviderHint(`${field} ${routePath} ${stackText}`);
        const roleOwner =
          roles.find((rl) => rl.privilegedRoutes.some((pr) => pr.includes(routePath)))?.name ??
          (middleware.some((m) => /admin/i.test(m)) ? roles[roles.length - 1]?.name : undefined);
        const statusRoute = hasGetRoute(routePath) ? `GET ${routePath}` : undefined;

        out.push({
          id: field,
          name: `${provider ? `${provider.charAt(0).toUpperCase() + provider.slice(1)} ` : ''}API Key (${field})`,
          ...(provider ? { provider } : {}),
          settingsRoute: `${method} ${routePath}`,
          keyField: field,
          ...(statusRoute ? { statusRoute } : {}),
          ...(roleOwner ? { role: roleOwner } : {}),
          inferred: true,
        });
      }
    }

    return out;
  } catch {
    return [];
  }
}
