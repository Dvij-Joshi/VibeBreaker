import yaml from 'js-yaml';
import type { AttackSurfaceRole } from './types.js';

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
