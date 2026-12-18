import { createHash } from 'node:crypto';
import {
  AgentLLMConfig,
  DEFAULT_GROQ_LIMITS,
  AgentRole,
  AppSettings,
  ConnectivityResult,
  ModelListResult,
  ProviderType,
} from '../shared/types.js';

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
}

class JsonModeRejectedError extends Error {
  constructor(detail: string) {
    super(`Provider rejected json_object mode: ${detail.slice(0, 240)}`);
    this.name = 'JsonModeRejectedError';
  }
}

export interface LLMClient {
  observeRequests?(signal: AbortSignal, listener: RequestObserver): void;
  getPromptTokenBudget?(config: AgentLLMConfig): Promise<number | undefined>;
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

  const sendReq = async (withJsonFormat: boolean) => {
    const payload: Record<string, unknown> = {
      model: config.model.trim(),
      temperature: config.temperature ?? 0.2,
      max_tokens: config.maxTokens ?? 2048,
      messages,
    };
    if (withJsonFormat) {
      payload.response_format = { type: 'json_object' };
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

  let { res, text } = await sendReq(useJsonFormat);
  if (
    useJsonFormat &&
    res.status === 400 &&
    /response_format|json_object|json_validate_failed|output_parse_failed|failed_generation/i.test(text)
  ) {
    if (options?.noInlineJsonFallback) {
      throw new JsonModeRejectedError(text);
    }
    ({ res, text } = await sendReq(false));
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${config.provider}: ${text.slice(0, 240)}`);
  }
  const parsed = JSON.parse(text) as {
    choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
  };
  const content = parsed.choices?.[0]?.message?.content;
  if (!content) {
    const reason = parsed.choices?.[0]?.finish_reason;
    throw new Error(
      reason === 'length'
        ? `${config.provider} used the completion token limit before producing an answer. Increase Max Tokens or choose another chat model.`
        : `No text response from ${config.provider}/${config.model}${reason ? ` (finish reason: ${reason})` : ''}. Choose a text chat model.`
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
      max_tokens: config.maxTokens ?? 2048,
      messages: userMessages,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from anthropic: ${text.slice(0, 240)}`);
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

export class HttpLLMClient implements LLMClient {
  private readonly observers = new WeakMap<AbortSignal, RequestObserver>();

  observeRequests(signal: AbortSignal, listener: RequestObserver) {
    this.observers.set(signal, listener);
  }

  async getPromptTokenBudget(config: AgentLLMConfig): Promise<number | undefined> {
    if (config.provider !== 'groq') return undefined;
    const limits = (await this.readLimits()) ?? DEFAULT_GROQ_LIMITS;
    const outputReserve = Math.min(
      config.maxTokens ?? 2048,
      Math.max(256, Math.floor(limits.tokensPerMinute * 0.25))
    );
    return Math.max(600, Math.floor((limits.tokensPerMinute - outputReserve) * 0.85));
  }
  private readonly usage = new Map<string, { at: number; tokens: number }[]>();
  private readonly cooldown = new Map<string, number>();
  private readonly disableJsonMode = new Set<string>();

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly readLimits: () => Promise<typeof DEFAULT_GROQ_LIMITS | undefined> = async () =>
      DEFAULT_GROQ_LIMITS
  ) {}

  async complete(
    role: AgentRole,
    rawConfig: AgentLLMConfig,
    messages: LLMMessage[],
    signal?: AbortSignal,
    options?: CompleteOptions
  ): Promise<string> {
    const config = validateAgentConfig(role, rawConfig);
    const driver = PROVIDER_DRIVERS[config.provider];
    if (!driver) {
      throw new MissingAgentConfigError(role, `unsupported provider "${config.provider}"`);
    }
    const observe = signal && this.observers.get(signal);
    const modelLabel = `${config.provider}/${config.model}`;
    const send: typeof fetch = observe ? async (url, init) => {
      observe(role, 'model_request', modelLabel, 'Sent model request');
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (err) {
        observe(role, 'model_response', modelLabel, 'Request ended without a response');
        throw err;
      }
      const usage = response.ok ? (await response.clone().json().catch(() => null))?.usage : undefined;
      const total = usage?.total_tokens ?? (usage?.input_tokens + usage?.output_tokens +
        (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0));
      observe(role, 'model_response', modelLabel, `HTTP ${response.status}`,
        Number.isSafeInteger(total) && total >= 0 ? total : undefined);
      return response;
    } : this.fetchImpl;
    if (config.provider !== 'groq') return driver(config, messages, send, signal, options);

    const limits = (await this.readLimits()) ?? DEFAULT_GROQ_LIMITS;
    if (![limits.requestsPerMinute, limits.tokensPerMinute].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('Set positive whole numbers for the Groq usage limits in Settings.');
    }

    const model = config.model.trim();
    const keyHash = createHash('sha256').update(config.apiKey.trim()).digest('hex').slice(0, 12);
    const bucketKey = `${keyHash}:${model}`;

    const inputReserve = estimateTokens(JSON.stringify(messages));
    const requestedOutput = config.maxTokens ?? 2048;
    const remaining = limits.tokensPerMinute - inputReserve;
    if (remaining < Math.min(128, requestedOutput)) {
      throw new Error(
        `Local Groq budget for ${role}: prompt estimate (~${inputReserve} tokens) leaves insufficient room under ${limits.tokensPerMinute} tokensPerMinute. Increase Tokens per minute in Settings.`
      );
    }

    const maxTokens = Math.min(requestedOutput, remaining);
    const outputReserve = Math.min(maxTokens, Math.max(256, Math.floor(limits.tokensPerMinute * 0.25)));
    const reserveTokens = Math.min(limits.tokensPerMinute, inputReserve + outputReserve);

    const max429Retries = 4;
    const maxPacingWaits = 12;
    let upstream429Retries = 0;
    let pacingWaits = 0;
    let jsonFallbackUsed = false;

    while (true) {
      signal?.throwIfAborted();
      const now = Date.now();
      const retryAt = this.cooldown.get(bucketKey) ?? 0;
      if (retryAt > now) {
        const waitMs = retryAt - now;
        if (waitMs > 65_000) {
          throw new Error(`Groq requested a cooldown. Try again in ${Math.ceil(waitMs / 1000)} seconds.`);
        }
        if (pacingWaits >= maxPacingWaits) {
          throw new Error(
            `Shared Groq limit for ${model} exceeded after waiting. Increase Tokens per minute in Settings.`
          );
        }
        pacingWaits += 1;
        await sleepWithSignal(waitMs + 100, signal);
        continue;
      }

      const records = (this.usage.get(bucketKey) ?? []).filter((entry) => entry.at + 60_000 > Date.now());
      let reserved = records.reduce((total, entry) => total + entry.tokens, 0);
      let expired = 0;
      while (records.length - expired >= limits.requestsPerMinute || reserved + reserveTokens > limits.tokensPerMinute) {
        reserved -= records[expired++].tokens;
      }
      if (expired > 0) {
        if (pacingWaits >= maxPacingWaits) {
          throw new Error(
            `Shared Groq limit for ${model} exceeded after retries. Increase Tokens per minute in Settings.`
          );
        }
        pacingWaits += 1;
        const waitMs = Math.max(250, records[expired - 1].at + 60_050 - Date.now());
        this.usage.set(bucketKey, records);
        await sleepWithSignal(waitMs, signal);
        continue;
      }

      const reservation = { at: Date.now(), tokens: reserveTokens };
      records.push(reservation);
      this.usage.set(bucketKey, records);

      const useJsonForAttempt = Boolean(options?.jsonMode) && !this.disableJsonMode.has(bucketKey);

      try {
        const reply = await driver(
          { ...config, maxTokens },
          messages,
          async (url, init) => {
            const response = await send(url, init);
            if (response.status === 429) {
              const seconds = Math.min(65, Math.max(1, Number(response.headers.get('retry-after')) || 15));
              this.cooldown.set(bucketKey, Math.max(this.cooldown.get(bucketKey) ?? 0, Date.now() + seconds * 1000));
              throw new Error(`GROQ_429:${seconds}`);
            }
            if (response.status === 400 && useJsonForAttempt) {
              const preview = await response.clone().text().catch(() => '');
              if (/response_format|json_object|json_validate_failed|output_parse_failed|failed_generation/i.test(preview)) {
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
              if (Number.isSafeInteger(actual) && actual > 0) reservation.tokens = actual;
            }
            return response;
          },
          signal,
          { ...options, jsonMode: useJsonForAttempt, noInlineJsonFallback: true }
        );
        return reply;
      } catch (err) {
        if (err instanceof JsonModeRejectedError && !jsonFallbackUsed) {
          this.disableJsonMode.add(bucketKey);
          jsonFallbackUsed = true;
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('GROQ_429:')) {
          const list = this.usage.get(bucketKey) ?? [];
          this.usage.set(bucketKey, list.filter((r) => r !== reservation));
          const sec = Number(msg.slice('GROQ_429:'.length)) || 15;
          upstream429Retries += 1;
          if (upstream429Retries <= max429Retries) {
            await sleepWithSignal(sec * 1000 + 100, signal);
            continue;
          }
          throw new Error(`Groq rate limit reached after retries. Try again in ${Math.ceil(sec)} seconds.`);
        }
        throw err;
      }
    }
  }

  async testConnectivity(role: AgentRole, rawConfig: AgentLLMConfig): Promise<ConnectivityResult> {
    const started = Date.now();
    try {
      const config = validateAgentConfig(role, rawConfig);
      const reply = await this.complete(
        role,
        { ...config, maxTokens: Math.max(config.maxTokens || 0, 512), temperature: 0 },
        [{ role: 'user', content: 'Reply with OK.' }],
        AbortSignal.timeout(15_000)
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
