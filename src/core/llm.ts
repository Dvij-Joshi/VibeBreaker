import { createHash } from 'node:crypto';
import {
  isGatewayEntryReady,
  isReasoningModel,
  resolveAgentPoolCandidates,
  VIRTUAL_AGENT_KEYS,
} from '../shared/gateway.js';
import {
  AgentLLMConfig,
  DEFAULT_GROQ_LIMITS,
  AgentRole,
  AppSettings,
  ConnectivityResult,
  GatewayCallOutcome,
  GatewayEntryHealth,
  GatewayPoolEntry,
  GatewayTestResult,
  GatewayUsageEvent,
  ModelListResult,
  ProviderRateLimitSnapshot,
  ProviderType,
} from '../shared/types.js';

function parseOptionalInt(val: string | null): number | undefined {
  if (!val || !val.trim()) return undefined;
  const n = Number(val.trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function parseResetAtMs(raw: string | null, now: number): { text?: string; at?: number } {
  if (!raw || !raw.trim()) return {};
  const text = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const isoAt = Date.parse(text);
    if (Number.isFinite(isoAt)) return { text, at: isoAt };
  }
  const unitRe = /(\d+(?:\.\d+)?)\s*(ms|d|h|m|s)(?![a-zA-Z])/gi;
  let totalMs = 0;
  let matched = false;
  for (const m of text.matchAll(unitRe)) {
    matched = true;
    const val = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (!Number.isFinite(val)) continue;
    if (unit === 'ms') totalMs += val;
    else if (unit === 's') totalMs += val * 1000;
    else if (unit === 'm') totalMs += val * 60_000;
    else if (unit === 'h') totalMs += val * 3_600_000;
    else if (unit === 'd') totalMs += val * 86_400_000;
  }
  if (matched && totalMs > 0) {
    return { text, at: now + Math.round(totalMs) };
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const secs = Number(text);
    if (Number.isFinite(secs) && secs >= 0) {
      return { text: `${secs}s`, at: now + Math.round(secs * 1000) };
    }
  }
  const isoAt = Date.parse(text);
  if (Number.isFinite(isoAt)) {
    return { text, at: isoAt };
  }
  return { text };
}

/**
 * Extracts live provider quota headers (Groq, OpenAI-compatible `x-ratelimit-*`, Anthropic `anthropic-ratelimit-*`).
 */
export function parseRateLimitHeaders(
  headers: Headers,
  now = Date.now()
): ProviderRateLimitSnapshot | undefined {
  const limitRequests = parseOptionalInt(
    headers.get('x-ratelimit-limit-requests') ?? headers.get('anthropic-ratelimit-requests-limit')
  );
  const remainingRequests = parseOptionalInt(
    headers.get('x-ratelimit-remaining-requests') ?? headers.get('anthropic-ratelimit-requests-remaining')
  );
  const resetReq = parseResetAtMs(
    headers.get('x-ratelimit-reset-requests') ?? headers.get('anthropic-ratelimit-requests-reset'),
    now
  );

  const limitTokens = parseOptionalInt(
    headers.get('x-ratelimit-limit-tokens') ?? headers.get('anthropic-ratelimit-tokens-limit')
  );
  const remainingTokens = parseOptionalInt(
    headers.get('x-ratelimit-remaining-tokens') ?? headers.get('anthropic-ratelimit-tokens-remaining')
  );
  const resetTok = parseResetAtMs(
    headers.get('x-ratelimit-reset-tokens') ?? headers.get('anthropic-ratelimit-tokens-reset'),
    now
  );
  const retryAfterSeconds = parseOptionalInt(headers.get('retry-after'));

  if (
    limitRequests === undefined &&
    remainingRequests === undefined &&
    limitTokens === undefined &&
    remainingTokens === undefined &&
    retryAfterSeconds === undefined
  ) {
    return undefined;
  }

  return {
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(resetReq.text ? { resetRequestsText: resetReq.text } : {}),
    ...(resetReq.at !== undefined ? { resetRequestsAt: resetReq.at } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetTok.text ? { resetTokensText: resetTok.text } : {}),
    ...(resetTok.at !== undefined ? { resetTokensAt: resetTok.at } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    capturedAt: new Date(now).toISOString(),
  };
}

export class MissingAgentConfigError extends Error {
  constructor(public readonly role: AgentRole, reason: string) {
    super(`Agent "${role}" is not configured: ${reason}`);
    this.name = 'MissingAgentConfigError';
  }
}

export interface LLMMessage {
  role: 'system' | 'user';
  content: string;
}

export interface CompleteOptions {
  jsonMode?: boolean;
  noInlineJsonFallback?: boolean;
  skipReasoningEffort?: boolean;
}

class JsonModeRejectedError extends Error {
  constructor(detail: string) {
    super(`Provider rejected json_object mode: ${detail.slice(0, 240)}`);
    this.name = 'JsonModeRejectedError';
  }
}

class ReasoningRejectedError extends Error {
  constructor(detail: string) {
    super(`Provider rejected reasoning_effort parameter: ${detail.slice(0, 240)}`);
    this.name = 'ReasoningRejectedError';
  }
}

class CompletionLengthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompletionLengthError';
  }
}

class HttpProviderError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'HttpProviderError';
  }
}

export interface LLMClient {
  observeRequests?(signal: AbortSignal, listener: RequestObserver): void;
  bindRunSettings?(signal: AbortSignal, settings: AppSettings, runId?: string): void;
  getUsageHistory?(): GatewayUsageEvent[];
  getPromptTokenBudget?(config: AgentLLMConfig, role?: AgentRole, signal?: AbortSignal): Promise<number | undefined>;
  complete(
    role: AgentRole,
    config: AgentLLMConfig,
    messages: LLMMessage[],
    signal?: AbortSignal,
    options?: CompleteOptions
  ): Promise<string>;
  testConnectivity(role: AgentRole, config: AgentLLMConfig): Promise<ConnectivityResult>;
}

export async function listModels(config: AgentLLMConfig, fetchImpl: typeof fetch = fetch): Promise<ModelListResult> {
  if (config.provider === 'anthropic') {
    return { models: [], message: 'Anthropic does not expose an OpenAI-compatible model list endpoint.' };
  }
  if (!config.baseUrl?.trim()) throw new Error('Base URL is required');
  if (config.provider !== 'local' && !config.apiKey?.trim()) throw new Error('API key is required');
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/models`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (config.apiKey?.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  const response = await fetchImpl(endpoint, { headers, signal: AbortSignal.timeout(15_000) });
  const body = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${config.provider}: ${body.slice(0, 240)}`);
  const parsed = JSON.parse(body) as { data?: Array<{ id?: string }> };
  const models = (parsed.data ?? []).map((item) => item.id).filter((id): id is string => Boolean(id));
  return { models: models.sort((a, b) => a.localeCompare(b)) };
}

export function validateAgentConfig(role: AgentRole, config?: AgentLLMConfig): AgentLLMConfig {
  if (!config) {
    throw new MissingAgentConfigError(role, 'missing configuration block');
  }
  if (!config.provider) {
    throw new MissingAgentConfigError(role, 'provider is required');
  }
  if (!config.baseUrl?.trim()) {
    throw new MissingAgentConfigError(role, 'base URL is required');
  }
  if (!config.model?.trim()) {
    throw new MissingAgentConfigError(role, 'model identifier is required');
  }
  if (config.provider !== 'local' && !config.apiKey?.trim()) {
    throw new MissingAgentConfigError(role, 'API key is required for non-local provider');
  }
  return config;
}

export function assertAgentsConfigured(settings: AppSettings, requiredRoles: AgentRole[]): void {
  for (const role of requiredRoles) {
    if (resolveAgentPoolCandidates(role, settings).length > 0) continue;
    if (settings.gateway?.enabled !== false && (settings.gateway?.pool?.length ?? 0) > 0) {
      throw new MissingAgentConfigError(
        role,
        'no enabled API entry in LLM Gateway (enable or add an API key in LLM Gateway)'
      );
    }
    validateAgentConfig(role, settings.agents[role]);
  }
}

type ProviderDriver = (
  config: AgentLLMConfig,
  messages: LLMMessage[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  options?: CompleteOptions
) => Promise<string>;

async function callOpenAICompatible(
  config: AgentLLMConfig,
  messages: LLMMessage[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  options?: CompleteOptions
): Promise<string> {
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey?.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const useJsonFormat =
    Boolean(options?.jsonMode) && (config.provider === 'groq' || config.provider === 'openai-compatible');
  const useReasoningEffort =
    !options?.skipReasoningEffort &&
    (config.provider === 'groq' || config.provider === 'openai-compatible') &&
    isReasoningModel(config.model);

  const sendReq = async (withJsonFormat: boolean, withReasoningEffort: boolean) => {
    const payload: Record<string, unknown> = {
      model: config.model.trim(),
      temperature: config.temperature ?? 0.2,
      max_tokens: config.maxTokens ?? 4096,
      messages,
    };
    if (withJsonFormat) {
      payload.response_format = { type: 'json_object' };
    }
    if (withReasoningEffort) {
      payload.reasoning_effort = 'low';
    }
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    return { res, text };
  };

  let curJson = useJsonFormat;
  let curReasoning = useReasoningEffort;
  let { res, text } = await sendReq(curJson, curReasoning);

  if (
    curReasoning &&
    res.status === 400 &&
    /reasoning_effort|reasoning\b|unrecognized|unknown/i.test(text)
  ) {
    if (options?.noInlineJsonFallback) {
      throw new ReasoningRejectedError(text);
    }
    curReasoning = false;
    ({ res, text } = await sendReq(curJson, false));
  }

  if (
    curJson &&
    res.status === 400 &&
    /response_format|json_object|json_validate_failed|output_parse_failed|failed_generation/i.test(text)
  ) {
    if (options?.noInlineJsonFallback) {
      throw new JsonModeRejectedError(text);
    }
    curJson = false;
    ({ res, text } = await sendReq(false, curReasoning));
  }

  if (!res.ok) {
    throw new HttpProviderError(
      res.status,
      `HTTP ${res.status} from ${config.provider}: ${text.slice(0, 240)}`
    );
  }
  const parsed = JSON.parse(text) as {
    choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
  };
  const content = parsed.choices?.[0]?.message?.content;
  if (!content) {
    const reason = parsed.choices?.[0]?.finish_reason;
    if (reason === 'length') {
      throw new CompletionLengthError(
        `${config.provider} used the completion token limit before producing an answer. Increase Max Tokens or choose another chat model.`
      );
    }
    throw new Error(
      `No text response from ${config.provider}/${config.model}${reason ? ` (finish reason: ${reason})` : ''}. Choose a text chat model.`
    );
  }
  return content;
}

async function callAnthropic(
  config: AgentLLMConfig,
  messages: LLMMessage[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<string> {
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/messages`;
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const userMessages = messages
    .filter((m) => m.role === 'user')
    .map((m) => ({ role: 'user' as const, content: m.content }));

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey.trim(),
      'anthropic-version': '2023-06-01',
    },
    signal,
    body: JSON.stringify({
      model: config.model.trim(),
      system: systemText || undefined,
      temperature: config.temperature ?? 0.2,
      max_tokens: config.maxTokens ?? 4096,
      messages: userMessages,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new HttpProviderError(
      res.status,
      `HTTP ${res.status} from anthropic: ${text.slice(0, 240)}`
    );
  }
  const parsed = JSON.parse(text) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const content = parsed.content?.find((c) => c.type === 'text')?.text;
  if (!content) {
    throw new Error('Empty completion content from anthropic');
  }
  return content;
}

/**
 * Provider driver table (NFR-13): adding a provider requires only registering a driver here.
 */
export const PROVIDER_DRIVERS: Record<ProviderType, ProviderDriver> = {
  'openai-compatible': callOpenAICompatible,
  groq: callOpenAICompatible,
  local: callOpenAICompatible,
  anthropic: callAnthropic,
};

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3.8) + 16;
}

type RequestObserver = (role: AgentRole, kind: 'model_request' | 'model_response',
  model: string, message: string, tokens?: number) => void;

interface ResolvedCandidate {
  entryId?: string;
  label?: string;
  config: AgentLLMConfig;
  rpmLimit?: number;
  tpmLimit?: number;
}

class CandidateFailoverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateFailoverError';
  }
}

export class HttpLLMClient implements LLMClient {
  private readonly observers = new WeakMap<AbortSignal, RequestObserver>();
  private readonly runSettings = new WeakMap<AbortSignal, AppSettings>();
  private readonly runIds = new WeakMap<AbortSignal, string>();
  private readonly usage = new Map<string, { at: number; tokens: number }[]>();
  private readonly cooldown = new Map<string, number>();
  private readonly disableJsonMode = new Set<string>();
  private readonly disableReasoning = new Set<string>();
  private readonly entryHealth = new Map<string, GatewayEntryHealth>();
  private readonly entryWindowMeta = new Map<string, { bucketKey: string; rpmCap?: number; tpmCap?: number }>();
  private readonly usageLog: GatewayUsageEvent[] = [];

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly readLimits: () => Promise<typeof DEFAULT_GROQ_LIMITS | undefined> = async () =>
      DEFAULT_GROQ_LIMITS,
    private readonly readSettings?: () => Promise<AppSettings | undefined>,
    private readonly onUsage?: (event: GatewayUsageEvent) => void
  ) {}

  observeRequests(signal: AbortSignal, listener: RequestObserver) {
    this.observers.set(signal, listener);
  }

  bindRunSettings(signal: AbortSignal, settings: AppSettings, runId?: string) {
    this.runSettings.set(signal, settings);
    if (runId) this.runIds.set(signal, runId);
  }

  resetGatewayHealth(): void {
    this.entryHealth.clear();
    this.entryWindowMeta.clear();
    this.cooldown.clear();
    this.disableJsonMode.clear();
    this.disableReasoning.clear();
  }

  getUsageHistory(): GatewayUsageEvent[] {
    return [...this.usageLog];
  }

  clearUsageHistory(): void {
    this.usageLog.length = 0;
  }

  getGatewayStatus(): GatewayEntryHealth[] {
    const now = Date.now();
    return [...this.entryHealth.values()].map((item) => {
      const meta = this.entryWindowMeta.get(item.entryId);
      const activeWindow = meta
        ? (this.usage.get(meta.bucketKey) ?? []).filter((entry) => entry.at + 60_000 > now)
        : [];
      const windowRequestsUsed = meta ? activeWindow.length : undefined;
      const windowTokensUsed = meta
        ? activeWindow.reduce((sum, entry) => sum + entry.tokens, 0)
        : undefined;
      const cooled = item.status === 'cooldown' && (!item.cooldownUntil || item.cooldownUntil <= now);
      return {
        ...item,
        status: cooled ? 'ready' : item.status,
        ...(cooled ? { cooldownUntil: undefined } : {}),
        ...(meta ? { windowRequestsUsed, windowTokensUsed, windowRpmCap: meta.rpmCap, windowTpmCap: meta.tpmCap } : {}),
      };
    });
  }

  private emitUsageEvent(ev: GatewayUsageEvent): void {
    this.usageLog.push(ev);
    if (this.usageLog.length > 500) {
      this.usageLog.splice(0, this.usageLog.length - 500);
    }
    try {
      this.onUsage?.(ev);
    } catch {
      // Usage listener failure must never break model completion
    }
  }

  private bucketKeyFor(config: AgentLLMConfig): string {
    const model = config.model.trim();
    const keyHash = createHash('sha256')
      .update(`${config.baseUrl.trim()}|${config.apiKey.trim()}`)
      .digest('hex')
      .slice(0, 12);
    return `${keyHash}:${model}`;
  }

  private recordEntryHealth(
    entryId: string | undefined,
    patch: Partial<GatewayEntryHealth>,
    addTokens?: number
  ): void {
    if (!entryId) return;
    const prev = this.entryHealth.get(entryId) ?? {
      entryId,
      status: 'ready' as const,
      requestsServed: 0,
      tokensServed: 0,
    };
    this.entryHealth.set(entryId, {
      ...prev,
      ...patch,
      requestsServed: prev.requestsServed + (patch.lastUsedAt ? 1 : 0),
      tokensServed: prev.tokensServed + (addTokens ?? 0),
    });
  }

  private async resolveCandidates(
    role: AgentRole,
    rawConfig: AgentLLMConfig,
    signal?: AbortSignal
  ): Promise<ResolvedCandidate[]> {
    const settings = (signal && this.runSettings.get(signal)) ?? (await this.readSettings?.());
    const pool = resolveAgentPoolCandidates(role, settings);
    if (pool.length > 0) {
      return pool.map((entry) => ({
        entryId: entry.id,
        label: entry.label,
        rpmLimit: entry.rpmLimit,
        tpmLimit: entry.tpmLimit,
        config: {
          provider: entry.provider,
          baseUrl: entry.baseUrl,
          apiKey: entry.apiKey,
          model: entry.model,
          temperature: entry.temperature,
          maxTokens: entry.maxTokens,
        },
      }));
    }
    if (settings?.gateway?.enabled !== false && (settings?.gateway?.pool?.length ?? 0) > 0) {
      throw new MissingAgentConfigError(
        role,
        'no enabled healthy API entry matched in LLM Gateway'
      );
    }
    return [{ config: validateAgentConfig(role, rawConfig) }];
  }

  private hasRateBucket(cand: ResolvedCandidate): boolean {
    return cand.config.provider === 'groq' || Boolean(cand.rpmLimit || cand.tpmLimit);
  }

  private async getLimitsForCandidate(cand: ResolvedCandidate) {
    const globalGroq = (await this.readLimits()) ?? DEFAULT_GROQ_LIMITS;
    return {
      requestsPerMinute: cand.rpmLimit ?? globalGroq.requestsPerMinute,
      tokensPerMinute: cand.tpmLimit ?? globalGroq.tokensPerMinute,
    };
  }

  private orderCandidates(candidates: ResolvedCandidate[], estimatedInputTokens: number): ResolvedCandidate[] {
    if (candidates.length <= 1) return candidates;
    const now = Date.now();
    const healthy: ResolvedCandidate[] = [];
    const saturated: ResolvedCandidate[] = [];
    const cooling: ResolvedCandidate[] = [];

    for (const cand of candidates) {
      const h = cand.entryId ? this.entryHealth.get(cand.entryId) : undefined;
      if (h?.status === 'auth_failed') continue;
      const bucket = this.bucketKeyFor(cand.config);
      const retryAt = Math.max(this.cooldown.get(bucket) ?? 0, h?.cooldownUntil ?? 0);
      if (retryAt > now) {
        cooling.push(cand);
        continue;
      }
      if (cand.config.provider === 'groq') {
        const records = (this.usage.get(bucket) ?? []).filter((e) => e.at + 60_000 > now);
        const usedTokens = records.reduce((sum, e) => sum + e.tokens, 0);
        const tpmCap = cand.tpmLimit ?? DEFAULT_GROQ_LIMITS.tokensPerMinute;
        const rpmCap = cand.rpmLimit ?? DEFAULT_GROQ_LIMITS.requestsPerMinute;
        if (records.length >= rpmCap || usedTokens + estimatedInputTokens + 256 > tpmCap) {
          saturated.push(cand);
          continue;
        }
      }
      healthy.push(cand);
    }

    cooling.sort((a, b) => {
      const ta = Math.max(
        this.cooldown.get(this.bucketKeyFor(a.config)) ?? 0,
        (a.entryId && this.entryHealth.get(a.entryId)?.cooldownUntil) || 0
      );
      const tb = Math.max(
        this.cooldown.get(this.bucketKeyFor(b.config)) ?? 0,
        (b.entryId && this.entryHealth.get(b.entryId)?.cooldownUntil) || 0
      );
      return ta - tb;
    });

    const ordered = [...healthy, ...saturated, ...cooling];
    return ordered.length > 0 ? ordered : candidates;
  }

  async getPromptTokenBudget(
    config: AgentLLMConfig,
    role?: AgentRole,
    signal?: AbortSignal
  ): Promise<number | undefined> {
    let activeConfig = config;
    let tpmCap: number | undefined;
    if (role) {
      const settings = (signal && this.runSettings.get(signal)) ?? (await this.readSettings?.());
      const pool = resolveAgentPoolCandidates(role, settings);
      if (pool.length > 0) {
        const ordered = this.orderCandidates(
          pool.map((e) => ({
            entryId: e.id,
            label: e.label,
            rpmLimit: e.rpmLimit,
            tpmLimit: e.tpmLimit,
            config: {
              provider: e.provider,
              baseUrl: e.baseUrl,
              apiKey: e.apiKey,
              model: e.model,
              temperature: e.temperature,
              maxTokens: e.maxTokens,
            },
          })),
          600
        );
        const top = ordered[0];
        if (top) {
          activeConfig = top.config;
          tpmCap = top.tpmLimit;
        }
      }
    }
    if (activeConfig.provider !== 'groq' && !tpmCap) return undefined;
    const limits = (await this.readLimits()) ?? DEFAULT_GROQ_LIMITS;
    const tpm = tpmCap ?? limits.tokensPerMinute;
    const outputReserve = Math.min(
      activeConfig.maxTokens ?? 4096,
      Math.max(256, Math.floor(tpm * 0.25))
    );
    return Math.max(600, Math.floor((tpm - outputReserve) * 0.85));
  }

  async complete(
    role: AgentRole,
    rawConfig: AgentLLMConfig,
    messages: LLMMessage[],
    signal?: AbortSignal,
    options?: CompleteOptions
  ): Promise<string> {
    const settings = (signal && this.runSettings.get(signal)) ?? (await this.readSettings?.());
    const virtualKey = settings?.gateway?.virtualRoutes?.[role]?.virtualKey || VIRTUAL_AGENT_KEYS[role];
    const runId = signal ? this.runIds.get(signal) : undefined;
    const candidates = await this.resolveCandidates(role, rawConfig, signal);
    const inputEstimate = estimateTokens(JSON.stringify(messages));
    const ordered = this.orderCandidates(candidates, inputEstimate);
    let lastError: unknown;

    for (let i = 0; i < ordered.length; i++) {
      signal?.throwIfAborted();
      const cand = ordered[i];
      const hasFallback = i < ordered.length - 1;
      try {
        return await this.completeCandidate(
          role,
          cand,
          messages,
          signal,
          options,
          hasFallback,
          i,
          virtualKey,
          runId
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
        if (hasFallback) {
          continue;
        }
        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error('All LLM Gateway endpoints failed.');
  }

  private async completeCandidate(
    role: AgentRole,
    cand: ResolvedCandidate,
    messages: LLMMessage[],
    signal: AbortSignal | undefined,
    options: CompleteOptions | undefined,
    hasFallback: boolean,
    failoverAttempt: number,
    virtualKey: string,
    runId?: string
  ): Promise<string> {
    const config = validateAgentConfig(role, cand.config);
    const driver = PROVIDER_DRIVERS[config.provider];
    if (!driver) {
      throw new MissingAgentConfigError(role, `unsupported provider "${config.provider}"`);
    }

    const attemptStartedAt = Date.now();
    const observe = signal && this.observers.get(signal);
    const modelLabel = cand.label
      ? `${cand.label} · ${config.provider}/${config.model}`
      : `${config.provider}/${config.model}`;
    const viaSuffix = cand.label ? ` via ${cand.label}` : '';
    const inputReserve = estimateTokens(JSON.stringify(messages));
    let metrics = {
      promptTokens: inputReserve,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: inputReserve,
      httpStatus: undefined as number | undefined,
    };

    const recordAttempt = (status: GatewayCallOutcome, errorMsg?: string) => {
      this.emitUsageEvent({
        id: `gwu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        ...(runId ? { runId } : {}),
        role,
        virtualKey,
        ...(cand.entryId ? { entryId: cand.entryId } : {}),
        entryLabel: cand.label || `${config.provider}/${config.model}`,
        provider: config.provider,
        model: config.model.trim(),
        promptTokens: metrics.promptTokens,
        completionTokens: metrics.completionTokens,
        reasoningTokens: metrics.reasoningTokens,
        totalTokens: metrics.totalTokens,
        latencyMs: Math.max(0, Date.now() - attemptStartedAt),
        status,
        ...(metrics.httpStatus !== undefined ? { httpStatus: metrics.httpStatus } : {}),
        failoverAttempt,
        ...(errorMsg ? { error: errorMsg.slice(0, 240) } : {}),
      });
    };

    const send: typeof fetch = async (url, init) => {
      observe?.(role, 'model_request', modelLabel, `Sent model request${viaSuffix}`);
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (err) {
        observe?.(role, 'model_response', modelLabel, `Request ended without a response${viaSuffix}`);
        throw err;
      }
      metrics.httpStatus = response.status;
      const rateLimits = parseRateLimitHeaders(response.headers);
      if (rateLimits) {
        this.recordEntryHealth(cand.entryId, { rateLimits });
      }
      const body = await response.clone().json().catch(() => null);
      const usage = body?.usage;
      const promptTok = Number(usage?.prompt_tokens ?? usage?.input_tokens);
      const completionTok = Number(usage?.completion_tokens ?? usage?.output_tokens);
      const reasonTok = Number(
        usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens ?? 0
      );
      const totalTok = Number(
        usage?.total_tokens ??
          (Number.isFinite(promptTok) && Number.isFinite(completionTok)
            ? promptTok +
              completionTok +
              (Number(usage?.cache_creation_input_tokens ?? 0) || 0) +
              (Number(usage?.cache_read_input_tokens ?? 0) || 0)
            : NaN)
      );
      if (Number.isFinite(promptTok) && promptTok >= 0) metrics.promptTokens = Math.round(promptTok);
      if (Number.isFinite(completionTok) && completionTok >= 0) {
        metrics.completionTokens = Math.round(completionTok);
      }
      if (Number.isFinite(reasonTok) && reasonTok > 0) metrics.reasoningTokens = Math.round(reasonTok);
      if (Number.isFinite(totalTok) && totalTok > 0) {
        metrics.totalTokens = Math.round(totalTok);
      } else {
        metrics.totalTokens = metrics.promptTokens + metrics.completionTokens;
      }

      observe?.(
        role,
        'model_response',
        modelLabel,
        `HTTP ${response.status}${viaSuffix}`,
        Number.isSafeInteger(metrics.totalTokens) && metrics.totalTokens > 0 ? metrics.totalTokens : undefined
      );
      return response;
    };

    const bucketKey = this.bucketKeyFor(config);
    const useRateBucket = this.hasRateBucket(cand);
    const limits = useRateBucket ? await this.getLimitsForCandidate(cand) : DEFAULT_GROQ_LIMITS;
    if (cand.entryId && useRateBucket) {
      this.entryWindowMeta.set(cand.entryId, {
        bucketKey,
        rpmCap: limits.requestsPerMinute,
        tpmCap: limits.tokensPerMinute,
      });
    }
    if (
      useRateBucket &&
      ![limits.requestsPerMinute, limits.tokensPerMinute].every((n) => Number.isSafeInteger(n) && n > 0)
    ) {
      throw new Error('Set positive whole numbers for the Groq usage limits in Settings.');
    }

    const baseRequested = config.maxTokens ?? 4096;
    const requestedOutput = isReasoningModel(config.model)
      ? Math.max(baseRequested, 4096)
      : baseRequested;
    const remaining = useRateBucket ? limits.tokensPerMinute - inputReserve : requestedOutput;
    if (useRateBucket && remaining < Math.min(128, requestedOutput)) {
      const msg = `Local Groq budget for ${role}: prompt estimate (~${inputReserve} tokens) leaves insufficient room under ${limits.tokensPerMinute} tokensPerMinute. Increase Tokens per minute in Settings.`;
      this.recordEntryHealth(cand.entryId, {
        status: 'cooldown',
        cooldownUntil: Date.now() + 20_000,
        lastError: msg,
      });
      recordAttempt('rate_limited', msg);
      if (hasFallback) throw new CandidateFailoverError(msg);
      throw new Error(msg);
    }

    let effectiveMaxTokens = useRateBucket ? Math.min(requestedOutput, remaining) : requestedOutput;
    const outputReserve = useRateBucket
      ? Math.min(effectiveMaxTokens, Math.max(256, Math.floor(limits.tokensPerMinute * 0.25)))
      : 0;
    const reserveTokens = useRateBucket
      ? Math.min(limits.tokensPerMinute, inputReserve + outputReserve)
      : 0;

    const max429Retries = 4;
    const maxPacingWaits = 12;
    let upstream429Retries = 0;
    let pacingWaits = 0;
    let jsonFallbackUsed = false;
    let reasoningFallbackUsed = false;
    let lengthRetryUsed = false;

    while (true) {
      signal?.throwIfAborted();
      if (useRateBucket) {
        const now = Date.now();
        const retryAt = this.cooldown.get(bucketKey) ?? 0;
        if (retryAt > now) {
          const waitMs = retryAt - now;
          if (hasFallback) {
            recordAttempt('rate_limited', `${cand.label ?? config.model} cooling down`);
            throw new CandidateFailoverError(`${cand.label ?? config.model} cooling down`);
          }
          if (waitMs > 65_000) {
            const msg = `Groq requested a cooldown. Try again in ${Math.ceil(waitMs / 1000)} seconds.`;
            recordAttempt('rate_limited', msg);
            throw new Error(msg);
          }
          if (pacingWaits >= maxPacingWaits) {
            const msg = `Shared Groq limit for ${config.model} exceeded after waiting. Increase Tokens per minute in Settings.`;
            recordAttempt('rate_limited', msg);
            throw new Error(msg);
          }
          pacingWaits += 1;
          await sleepWithSignal(waitMs + 100, signal);
          continue;
        }

        const records = (this.usage.get(bucketKey) ?? []).filter((entry) => entry.at + 60_000 > Date.now());
        let reserved = records.reduce((total, entry) => total + entry.tokens, 0);
        let expired = 0;
        while (
          records.length - expired >= limits.requestsPerMinute ||
          reserved + reserveTokens > limits.tokensPerMinute
        ) {
          reserved -= records[expired++].tokens;
        }
        if (expired > 0) {
          if (hasFallback) {
            recordAttempt('rate_limited', `${cand.label ?? config.model} rate window saturated`);
            throw new CandidateFailoverError(`${cand.label ?? config.model} rate window saturated`);
          }
          if (pacingWaits >= maxPacingWaits) {
            const msg = `Shared Groq limit for ${config.model} exceeded after retries. Increase Tokens per minute in Settings.`;
            recordAttempt('rate_limited', msg);
            throw new Error(msg);
          }
          pacingWaits += 1;
          const waitMs = Math.max(250, records[expired - 1].at + 60_050 - Date.now());
          this.usage.set(bucketKey, records);
          await sleepWithSignal(waitMs, signal);
          continue;
        }
      }

      const records = useRateBucket
        ? (this.usage.get(bucketKey) ?? []).filter((entry) => entry.at + 60_000 > Date.now())
        : [];
      const reservation = { at: Date.now(), tokens: reserveTokens };
      if (useRateBucket) {
        records.push(reservation);
        this.usage.set(bucketKey, records);
      }

      const useJsonForAttempt = Boolean(options?.jsonMode) && !this.disableJsonMode.has(bucketKey);
      const skipReasoning = Boolean(options?.skipReasoningEffort) || this.disableReasoning.has(bucketKey);

      try {
        const reply = await driver(
          { ...config, maxTokens: effectiveMaxTokens },
          messages,
          async (url, init) => {
            const response = await send(url, init);
            if (response.status === 429) {
              const seconds = Math.min(65, Math.max(1, Number(response.headers.get('retry-after')) || 15));
              this.cooldown.set(
                bucketKey,
                Math.max(this.cooldown.get(bucketKey) ?? 0, Date.now() + seconds * 1000)
              );
              this.recordEntryHealth(cand.entryId, {
                status: 'cooldown',
                cooldownUntil: Date.now() + seconds * 1000,
                lastError: `HTTP 429 (retry in ${seconds}s)`,
              });
              throw new Error(`GROQ_429:${seconds}`);
            }
            if (response.status === 400 && useJsonForAttempt) {
              const preview = await response.clone().text().catch(() => '');
              if (
                useRateBucket &&
                /response_format|json_object|json_validate_failed|output_parse_failed|failed_generation/i.test(
                  preview
                )
              ) {
                this.disableJsonMode.add(bucketKey);
                let parsed400: { usage?: { total_tokens?: number } } | null = null;
                try {
                  parsed400 = JSON.parse(preview);
                } catch {
                  parsed400 = null;
                }
                const billed = parsed400?.usage?.total_tokens;
                reservation.tokens =
                  Number.isSafeInteger(billed) && billed! > 0
                    ? billed!
                    : Math.min(limits.tokensPerMinute, inputReserve + 256);
              }
            }
            if (response.ok) {
              const body = await response.clone().json().catch(() => null);
              const actual = body?.usage?.total_tokens;
              if (useRateBucket && Number.isSafeInteger(actual) && actual > 0) reservation.tokens = actual;
            }
            return response;
          },
          signal,
          {
            ...options,
            jsonMode: useJsonForAttempt,
            noInlineJsonFallback: true,
            skipReasoningEffort: skipReasoning,
          }
        );
        this.recordEntryHealth(
          cand.entryId,
          { status: 'ready', cooldownUntil: undefined, lastError: undefined, lastUsedAt: new Date().toISOString() },
          metrics.totalTokens || inputReserve
        );
        recordAttempt('ok');
        return reply;
      } catch (err) {
        if (err instanceof ReasoningRejectedError && !reasoningFallbackUsed) {
          this.disableReasoning.add(bucketKey);
          reasoningFallbackUsed = true;
          continue;
        }
        if (err instanceof JsonModeRejectedError && !jsonFallbackUsed) {
          this.disableJsonMode.add(bucketKey);
          jsonFallbackUsed = true;
          continue;
        }
        if (err instanceof CompletionLengthError) {
          const bumpedMax = useRateBucket ? Math.min(4096, remaining) : Math.max(effectiveMaxTokens * 2, 4096);
          if (!lengthRetryUsed && bumpedMax > effectiveMaxTokens) {
            effectiveMaxTokens = bumpedMax;
            lengthRetryUsed = true;
            continue;
          }
          this.recordEntryHealth(cand.entryId, {
            status: 'cooldown',
            cooldownUntil: Date.now() + 20_000,
            lastError: err.message,
          });
          recordAttempt('length_cutoff', err.message);
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('GROQ_429:')) {
          if (useRateBucket) {
            const list = this.usage.get(bucketKey) ?? [];
            this.usage.set(bucketKey, list.filter((r) => r !== reservation));
          }
          const sec = Number(msg.slice('GROQ_429:'.length)) || 15;
          if (hasFallback) {
            recordAttempt('rate_limited', `HTTP 429 from ${config.provider}/${config.model}`);
            throw new CandidateFailoverError(`HTTP 429 from ${config.provider}/${config.model}`);
          }
          upstream429Retries += 1;
          if (upstream429Retries <= max429Retries) {
            await sleepWithSignal(sec * 1000 + 100, signal);
            continue;
          }
          const rateMsg = `Groq rate limit reached after retries. Try again in ${Math.ceil(sec)} seconds.`;
          recordAttempt('rate_limited', rateMsg);
          throw new Error(rateMsg);
        }
        if (err instanceof HttpProviderError && (err.statusCode === 401 || err.statusCode === 403)) {
          this.recordEntryHealth(cand.entryId, {
            status: 'auth_failed',
            cooldownUntil: undefined,
            lastError: msg,
          });
          recordAttempt('auth_failed', msg);
        } else {
          this.recordEntryHealth(cand.entryId, {
            status: 'error',
            cooldownUntil: Date.now() + 10_000,
            lastError: msg,
          });
          recordAttempt('error', msg);
        }
        throw err;
      }
    }
  }

  async testPoolEntry(entry: GatewayPoolEntry): Promise<GatewayTestResult> {
    const started = Date.now();
    let capturedLimits: ProviderRateLimitSnapshot | undefined;
    const captureFetch: typeof fetch = async (url, init) => {
      const response = await this.fetchImpl(url, init);
      const parsedLimits = parseRateLimitHeaders(response.headers);
      if (parsedLimits) {
        capturedLimits = parsedLimits;
        this.recordEntryHealth(entry.id, { rateLimits: parsedLimits });
      }
      return response;
    };
    try {
      const reasoning = isReasoningModel(entry.model);
      const cfg: AgentLLMConfig = {
        provider: entry.provider,
        baseUrl: entry.baseUrl,
        apiKey: entry.apiKey,
        model: entry.model,
        temperature: entry.temperature,
        maxTokens: reasoning
          ? Math.max(entry.maxTokens || 0, 2048)
          : Math.max(entry.maxTokens || 0, 512),
      };
      const valid = validateAgentConfig('recon', cfg);
      const driver = PROVIDER_DRIVERS[valid.provider];
      const reply = await driver(
        { ...valid, temperature: 0 },
        [{ role: 'user', content: 'Reply with OK.' }],
        captureFetch,
        AbortSignal.timeout(15_000),
        { skipReasoningEffort: !reasoning }
      );
      this.recordEntryHealth(entry.id, {
        status: 'ready',
        cooldownUntil: undefined,
        lastError: undefined,
        lastUsedAt: new Date().toISOString(),
        ...(capturedLimits ? { rateLimits: capturedLimits } : {}),
      });
      return {
        entryId: entry.id,
        ok: true,
        latencyMs: Date.now() - started,
        message: `Connected (${valid.provider}/${valid.model}): "${reply.trim().slice(0, 40)}"`,
        ...(capturedLimits ? { rateLimits: capturedLimits } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordEntryHealth(entry.id, {
        status: err instanceof HttpProviderError && (err.statusCode === 401 || err.statusCode === 403) ? 'auth_failed' : 'error',
        lastError: msg,
        ...(capturedLimits ? { rateLimits: capturedLimits } : {}),
      });
      return {
        entryId: entry.id,
        ok: false,
        latencyMs: Date.now() - started,
        message: msg,
        ...(capturedLimits ? { rateLimits: capturedLimits } : {}),
      };
    }
  }

  async testConnectivity(role: AgentRole, rawConfig: AgentLLMConfig): Promise<ConnectivityResult> {
    const started = Date.now();
    try {
      const config = validateAgentConfig(role, rawConfig);
      const driver = PROVIDER_DRIVERS[config.provider];
      const reasoning = isReasoningModel(config.model);
      const reply = await driver(
        {
          ...config,
          maxTokens: reasoning
            ? Math.max(config.maxTokens || 0, 2048)
            : Math.max(config.maxTokens || 0, 512),
          temperature: 0,
        },
        [{ role: 'user', content: 'Reply with OK.' }],
        this.fetchImpl,
        AbortSignal.timeout(15_000),
        { skipReasoningEffort: !reasoning }
      );
      return {
        role,
        ok: true,
        latencyMs: Date.now() - started,
        message: `Connected (${config.provider}/${config.model}): "${reply.trim().slice(0, 40)}"`,
      };
    } catch (err) {
      return {
        role,
        ok: false,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

function findBalancedJsonSlice(candidate: string, start: number): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) return candidate.slice(start, i + 1);
      }
    }
  }

  return candidate.slice(start);
}

function nextNonSpaceChar(str: string, fromIdx: number): string {
  for (let j = fromIdx; j < str.length; j++) {
    const c = str[j];
    if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') return c;
  }
  return '';
}

function repairJsonText(input: string): string {
  let sanitized = '';
  let inString = false;
  let escaped = false;
  const stack: string[] = [];

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) {
        sanitized += ch;
        escaped = false;
      } else if (ch === '\\') {
        sanitized += ch;
        escaped = true;
      } else if (ch === '"') {
        // Valid closing quote is followed by :, comma, closing bracket, or EOF.
        const next = nextNonSpaceChar(input, i + 1);
        if (next === '' || next === ',' || next === '}' || next === ']' || next === ':') {
          sanitized += ch;
          inString = false;
        } else {
          sanitized += '\\"';
        }
      } else if (ch === '\n') {
        sanitized += '\\n';
      } else if (ch === '\r') {
        sanitized += '\\r';
      } else if (ch === '\t') {
        sanitized += '\\t';
      } else {
        sanitized += ch;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      sanitized += ch;
    } else if (ch === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      sanitized += '\n';
    } else {
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      }
      sanitized += ch;
    }
  }

  if (inString) {
    if (escaped) sanitized += '\\';
    sanitized += '"';
  }

  // Strip dangling colon/key/comma left by truncated model output before closing open brackets.
  sanitized = sanitized
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/([}\]"0-9]|\btrue|\bfalse|\bnull)([ \t\r\n]+)(?=["{\[])/g, '$1,$2');

  if (stack.length > 0) {
    sanitized = sanitized
      .replace(/,\s*"[^"]*"\s*:\s*$/, '')
      .replace(/,\s*"[^"]*"\s*$/, '')
      .replace(/:\s*$/, ': null')
      .replace(/,\s*$/, '');
    while (stack.length > 0) {
      sanitized += stack.pop();
    }
  }

  return sanitized.replace(/,\s*([}\]])/g, '$1');
}

export function extractJson<T>(raw: string): T {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw).trim();
  const startObj = candidate.indexOf('{');
  const startArr = candidate.indexOf('[');
  const start =
    startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr);
  if (start === -1) {
    throw new Error(`LLM response did not contain JSON: ${raw.slice(0, 160)}`);
  }

  const slice = findBalancedJsonSlice(candidate, start);
  try {
    return JSON.parse(slice) as T;
  } catch (firstErr) {
    try {
      return JSON.parse(repairJsonText(slice)) as T;
    } catch {
      throw firstErr;
    }
  }
}

export async function callAgentJson<T>(
  llm: LLMClient,
  role: AgentRole,
  config: AgentLLMConfig,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal
): Promise<T> {
  const raw = await llm.complete(
    role,
    config,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    signal,
    { jsonMode: true }
  );
  try {
    return extractJson<T>(raw);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const repaired = await llm.complete(
      role,
      config,
      [
        {
          role: 'system',
          content: 'You repair malformed JSON. Fix ONLY syntax (quotes, brackets, commas, escaping) — never alter field values, add fields, remove fields, or "improve" content semantically. If a value is genuinely unrecoverable, use null rather than inventing a plausible-looking replacement. Return ONLY valid strict JSON with no markdown or commentary.',
        },
        {
          role: 'user',
          content: `Fix this JSON syntax error (${errMsg}):\n\n${raw.slice(0, 6000)}`,
        },
      ],
      signal,
      { jsonMode: true }
    );
    return extractJson<T>(repaired);
  }
}
