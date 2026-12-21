import { SafetyConfig } from '../shared/types.js';

export class SafetyBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyBlockedError';
  }
}

export class KillSwitchTriggeredError extends Error {
  constructor(message = 'Global kill switch triggered') {
    super(message);
    this.name = 'KillSwitchTriggeredError';
  }
}

export function assertUrlAllowed(rawUrl: string, allowlist: string[]): URL {
  if (!allowlist || allowlist.length === 0) {
    throw new SafetyBlockedError('Allowlist is empty; all outbound target requests are blocked (NFR-1).');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafetyBlockedError(`Invalid target URL rejected: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SafetyBlockedError(`Disallowed protocol "${parsed.protocol}" for URL "${rawUrl}"`);
  }

  const hostLower = parsed.host.toLowerCase();
  const hostnameLower = parsed.hostname.toLowerCase();
  const matched = allowlist.some((entry) => {
    const clean = entry.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    if (!clean) return false;
    return clean.includes(':') ? hostLower === clean : hostnameLower === clean;
  });

  if (!matched) {
    throw new SafetyBlockedError(
      `Host "${parsed.host}" is not in the configured allowlist [${allowlist.join(', ')}] (NFR-1).`
    );
  }
  return parsed;
}

export class KillSwitch {
  private controller = new AbortController();
  private killed = false;
  private cleanups: Array<() => Promise<void> | void> = [];

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  isKilled(): boolean {
    return this.killed;
  }

  onKill(fn: () => Promise<void> | void): () => void {
    this.cleanups.push(fn);
    return () => {
      this.cleanups = this.cleanups.filter((c) => c !== fn);
    };
  }

  async trigger(reason = 'Operator activated global kill switch'): Promise<void> {
    if (this.killed) return;
    this.killed = true;
    this.controller.abort(new KillSwitchTriggeredError(reason));
    await Promise.allSettled(this.cleanups.map((fn) => Promise.resolve(fn())));
  }
}

/**
 * Token-bucket global rate limiter enforcing maxRequestsPerMinute (NFR-3).
 * Uses a single serialized queue so concurrent workers never exceed the cap.
 */
export class GlobalRateLimiter {
  private readonly maxPerMinute: number;
  private readonly intervalMs: number;
  private nextSlotMs = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(maxRequestsPerMinute: number) {
    this.maxPerMinute = Math.max(1, Math.floor(maxRequestsPerMinute));
    this.intervalMs = 60_000 / this.maxPerMinute;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new KillSwitchTriggeredError());
    }
    const run = this.tail.then(() => this.waitForSlot(signal));
    // Keep chain alive even if a caller aborts
    this.tail = run.catch(() => {});
    return run;
  }

  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new KillSwitchTriggeredError();
    const now = Date.now();
    const scheduled = Math.max(now, this.nextSlotMs);
    this.nextSlotMs = scheduled + this.intervalMs;
    const waitMs = scheduled - now;
    if (waitMs <= 1) return;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new KillSwitchTriggeredError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export function createGuardedFetch(
  safety: SafetyConfig,
  rateLimiter: GlobalRateLimiter,
  killSwitch: KillSwitch,
  fetchImpl: typeof fetch = fetch
): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    if (killSwitch.isKilled()) throw new KillSwitchTriggeredError();
    let currentUrl = assertUrlAllowed(url, safety.allowlist).toString();

    for (let hop = 0; hop < 4; hop++) {
      await rateLimiter.acquire(killSwitch.signal);
      if (killSwitch.isKilled()) throw new KillSwitchTriggeredError();

      const mergedSignal = init.signal
        ? AbortSignal.any([killSwitch.signal, init.signal])
        : killSwitch.signal;

      const res = await fetchImpl(currentUrl, {
        ...init,
        redirect: 'manual',
        signal: mergedSignal,
      });

      const location = res.headers.get('location');
      if (init.redirect !== 'manual' && res.status >= 300 && res.status < 400 && location) {
        const nextUrl = new URL(location, currentUrl).toString();
        assertUrlAllowed(nextUrl, safety.allowlist);
        currentUrl = nextUrl;
        continue;
      }
      return res;
    }
    throw new SafetyBlockedError(`Too many redirects for "${url}"`);
  };
}

const SENSITIVE_KEY_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|[a-z0-9_-]*api[_-]?key|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|jwt|private[_-]?key)$/i;

export function redactString(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:PRIVATE_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [REDACTED:TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:JWT]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{16,})\b/g, '[REDACTED:API_KEY]')
    .replace(/("(?:password|passwd|secret|token|[a-z0-9_-]*apiKey|[a-z0-9_-]*api_key|access_token)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED:SECRET]"')
    .replace(/(\b(?:session|token|auth|sid|jwt)=)([^;\s&]+)/gi, '$1[REDACTED:COOKIE]');
}

export function redactValue<T>(value: T): T {
  if (typeof value === 'string') {
    return redactString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) && v !== undefined && v !== null && String(v).length > 0) {
        out[k] = '[REDACTED:SECRET]';
      } else {
        out[k] = redactValue(v);
      }
    }
    return out as T;
  }
  return value;
}
