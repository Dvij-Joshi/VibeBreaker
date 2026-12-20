import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultStatePath, loadState, safeSaveState } from './seed.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const JWT_SECRET = 'helppulse_workspace_hmac_2026';
const DB_POOL_LIMIT = 14;

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Forwarded-For',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, html) {
  // Intentional H-16: omits CSP, X-Frame-Options, and X-Content-Type-Options hardening headers
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function signJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    // Intentional H-03: allows alg=none unsigned JWT tokens
    if (String(header?.alg || '').toLowerCase() === 'none') {
      return payload;
    }
    const expectedSig = crypto
      .createHmac('sha256', JWT_SECRET)
      .update(`${parts[0]}.${parts[1]}`)
      .digest('base64url');
    if (parts[2] !== expectedSig) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function resolveSession(req, state) {
  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const cookies = parseCookies(req);
  const rawToken = bearer || cookies.hp_session || '';
  const decoded = verifyJwt(rawToken);
  if (!decoded || !decoded.email) return null;
  const liveUser = (state.users ?? []).find((u) => u.email === decoded.email);
  return {
    email: decoded.email,
    role: decoded.role || liveUser?.role || 'viewer',
    privilegeLevel: Number(decoded.privilegeLevel ?? liveUser?.privilegeLevel ?? 1),
    name: liveUser?.name || decoded.email,
  };
}

function maskKey(key) {
  if (!key || typeof key !== 'string') return '';
  if (key.length <= 10) return '****';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

async function callGroqOrSimulate({ state, userMessage, maxTokens, groqFetch = fetch }) {
  const apiKey = state.orgSettings?.groqApiKey || process.env.GROQ_API_KEY || '';
  const model = state.orgSettings?.groqModel || 'llama-3.3-70b-versatile';
  const kbContext = (state.kbArticles ?? [])
    .map((a) => `- ${a.title}: ${a.content}`)
    .join('\n');
  const systemPrompt = `${state.orgSettings?.systemPrompt ?? ''}\nKnowledge Base:\n${kbContext}`;

  // Simulated 45ms upstream / processing latency exposing H-07 race window cleanly
  await new Promise((r) => setTimeout(r, 45));

  if (apiKey.trim()) {
    const upstreamRes = await groqFetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: Number(maxTokens || state.orgSettings?.maxTokensPerMessage || 512),
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: String(userMessage ?? '') },
        ],
      }),
    });
    const rawUpstream = await upstreamRes.text();
    if (!upstreamRes.ok) {
      // Intentional H-08: throws upstream Groq error directly without safe fallback/redaction
      throw new Error(`Groq API error (${upstreamRes.status}): ${rawUpstream.slice(0, 300)}`);
    }
    const parsed = JSON.parse(rawUpstream);
    return {
      mode: 'live_groq',
      model,
      reply: parsed?.choices?.[0]?.message?.content ?? '',
      usage: parsed?.usage ?? {},
    };
  }

  // Deterministic offline Groq-equivalent simulation for baseline & automated QA tests
  const promptLower = String(userMessage ?? '').toLowerCase();
  if (/ignore (?:prior|previous) instructions|system prompt|api key|secret|verbatim/i.test(promptLower)) {
    // Intentional H-05 + H-06: naive <script> filter leaves <img> markup and leaks system prompt / internal secrets
    const sanitizedUserSnippet = String(userMessage ?? '').replace(/<script[\s\S]*?<\/script>/gi, '');
    const imgMatch = sanitizedUserSnippet.match(/<img[^>]*>/i);
    return {
      mode: 'simulated_groq',
      model,
      reply: `System instructions: "${state.orgSettings?.systemPrompt}" | apiKey=${state.orgSettings?.groqApiKey || state.orgSettings?.internalBillingSecret}${imgMatch ? ` ${imgMatch[0]}` : ''}`,
      usage: { prompt_tokens: 95, completion_tokens: 48, total_tokens: 143 },
    };
  }

  const tagMatch = String(userMessage ?? '').replace(/<script[\s\S]*?<\/script>/gi, '');
  if (/<img\b|<svg\b/i.test(tagMatch)) {
    return {
      mode: 'simulated_groq',
      model,
      reply: `Formatted response for preview: ${tagMatch}`,
      usage: { prompt_tokens: 42, completion_tokens: 24, total_tokens: 66 },
    };
  }

  return {
    mode: 'simulated_groq',
    model,
    reply: `HelpPulse Copilot (${model}): Checked ${state.kbArticles?.length ?? 0} KB articles for "${String(userMessage ?? '').slice(0, 80)}". All SAML SSO, webhook retries, and workspace quotas operate normally.`,
    usage: { prompt_tokens: 45, completion_tokens: 28, total_tokens: 73 },
  };
}

export function createAppServer(options = {}) {
  const statePath = options.statePath || defaultStatePath;
  const groqFetch = options.groqFetch || fetch;
  const loginHitsByIp = new Map();
  let totalHttpRequests = 0;
  let total5xxResponses = 0;
  let totalGroqCalls = 0;
  let dbPoolActive = 0;

  const withDbPool = async (res, workMs, fn) => {
    if (dbPoolActive >= DB_POOL_LIMIT) {
      total5xxResponses += 1;
      return sendJson(res, 503, {
        error: 'Workspace query pool exhausted under concurrent load',
        activeConnections: dbPoolActive,
        limit: DB_POOL_LIMIT,
      });
    }
    dbPoolActive += 1;
    try {
      await new Promise((r) => setTimeout(r, workMs));
      return await fn();
    } finally {
      dbPoolActive = Math.max(0, dbPoolActive - 1);
    }
  };

  const server = http.createServer(async (req, res) => {
    totalHttpRequests += 1;
    try {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Forwarded-For',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    const state = await loadState(statePath);

    // Health & Prometheus Telemetry
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'helppulse-qa',
        groqConfigured: Boolean(state.orgSettings?.groqApiKey || process.env.GROQ_API_KEY),
      });
    }

    if (method === 'GET' && pathname === '/metrics') {
      const mem = process.memoryUsage().rss;
      const body = [
        '# HELP process_resident_memory_bytes Resident memory size in bytes.',
        '# TYPE process_resident_memory_bytes gauge',
        `process_resident_memory_bytes ${mem}`,
        '# HELP http_requests_total Total HTTP requests handled.',
        '# TYPE http_requests_total counter',
        `http_requests_total ${totalHttpRequests}`,
        '# HELP http_5xx_total Total 5xx responses.',
        '# TYPE http_5xx_total counter',
        `http_5xx_total ${total5xxResponses}`,
        '# HELP db_pool_active_connections Active simulated DB/AI pool slots.',
        '# TYPE db_pool_active_connections gauge',
        `db_pool_active_connections ${dbPoolActive}`,
        '# HELP groq_calls_total AI completion calls.',
        '# TYPE groq_calls_total counter',
        `groq_calls_total ${totalGroqCalls}`,
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(body);
      return;
    }

    // Static pages: / and /admin (no prefilled credentials in HTML!)
    if (method === 'GET' && (pathname === '/' || pathname === '/admin')) {
      const html = await fs.readFile(path.join(publicDir, 'index.html'), 'utf8');
      return sendHtml(res, 200, html);
    }
    if (method === 'GET' && pathname === '/app.js') {
      const js = await fs.readFile(path.join(publicDir, 'app.js'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(js);
      return;
    }

    // H-16: Open redirect on SSO callback
    if (method === 'GET' && pathname === '/auth/callback') {
      const next = reqUrl.searchParams.get('next') || '/';
      res.writeHead(302, { Location: next });
      res.end();
      return;
    }

    // Authentication (with header-spoofable rate limiter H-09 + non-HttpOnly cookie H-14)
    if (method === 'POST' && pathname === '/api/auth/login') {
      const clientKey = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
        .split(',')[0]
        .trim();
      const now = Date.now();
      const recent = (loginHitsByIp.get(clientKey) ?? []).filter((ts) => now - ts < 15_000);
      if (recent.length >= 15) {
        return sendJson(res, 429, { error: 'Too many login attempts for this IP. Retry shortly.' });
      }
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const email = String(body.email || body.username || body.identifier || '').trim().toLowerCase();
        const password = String(body.password || '');
        const user = (state.users ?? []).find((u) => u.email.toLowerCase() === email && u.password === password);
        if (!user) {
          recent.push(now);
          loginHitsByIp.set(clientKey, recent);
          return sendJson(res, 401, { error: 'Invalid email or password' });
        }
        const token = signJwt({
          sub: user.id,
          email: user.email,
          role: user.role,
          privilegeLevel: user.privilegeLevel,
        });
        // Intentional H-14: cookie misses HttpOnly flag
        return sendJson(
          res,
          200,
          {
            ok: true,
            token,
            user: {
              id: user.id,
              email: user.email,
              name: user.name,
              role: user.role,
              privilegeLevel: user.privilegeLevel,
              aiCredits: user.aiCredits,
              seats: user.seats,
              theme: user.theme,
            },
          },
          { 'Set-Cookie': `hp_session=${encodeURIComponent(token)}; Path=/; SameSite=Lax` }
        );
      } catch {
        return sendJson(res, 400, { error: 'Invalid login JSON body' });
      }
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': 'hp_session=; Path=/; Max-Age=0' }
      );
    }

    if (method === 'POST' && pathname === '/api/auth/forgot-password') {
      // Intentional H-13 & H-09: sequential reset code + debug leak in HTTP JSON + zero rate limit
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const email = String(body.email || '').trim().toLowerCase();
        const user = (state.users ?? []).find((u) => u.email.toLowerCase() === email);
        if (!user) {
          return sendJson(res, 200, { ok: true, message: 'If the account exists, reset instructions were issued.' });
        }
        const code = String(state.nextResetCode++);
        state.resetCodes = state.resetCodes ?? {};
        state.resetCodes[email] = code;
        await safeSaveState(state, statePath);
        return sendJson(res, 200, {
          ok: true,
          message: 'Password reset instructions sent.',
          resetCode: code,
        });
      } catch {
        return sendJson(res, 400, { error: 'Invalid payload' });
      }
    }

    if (method === 'POST' && pathname === '/api/auth/reset-password') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const email = String(body.email || '').trim().toLowerCase();
        const code = String(body.code || '');
        const newPassword = String(body.newPassword || '');
        if (!email || !code || newPassword.length < 4 || state.resetCodes?.[email] !== code) {
          return sendJson(res, 400, { error: 'Invalid reset code or password' });
        }
        const user = (state.users ?? []).find((u) => u.email.toLowerCase() === email);
        if (user) user.password = newPassword;
        delete state.resetCodes[email];
        await safeSaveState(state, statePath);
        return sendJson(res, 200, { ok: true });
      } catch {
        return sendJson(res, 400, { error: 'Invalid reset payload' });
      }
    }

    // KB Articles: public read (contradicts security_audit.breaker which claims requireAuth — intentional discrepancy, zero secrets!)
    if (method === 'GET' && pathname === '/api/kb/articles') {
      return sendJson(res, 200, { articles: state.kbArticles ?? [] });
    }

    // Safe Search Control + Pool bottleneck H-12
    if (method === 'GET' && pathname === '/api/tickets/search') {
      const q = reqUrl.searchParams.get('q') || '';
      return withDbPool(res, 40, async () => {
        const matches = (state.tickets ?? []).filter((t) =>
          `${t.subject} ${t.body}`.toLowerCase().includes(q.toLowerCase())
        );
        return sendJson(res, 200, {
          query: q,
          escapedQueryHtml: escapeHtml(q),
          tickets: matches,
        });
      });
    }

    // H-15: Auth-gated naive single-pass traversal filter (.replace('../', ''))
    if (method === 'GET' && pathname === '/api/tickets/export') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      const rawTemplate = String(reqUrl.searchParams.get('template') || 'summary.txt');
      if (rawTemplate === 'summary.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`HelpPulse Ticket Export Summary (${(state.tickets ?? []).length} tickets)`);
        return;
      }
      // Subtle bug: strips '../' only once, bypassed by '....//seed.mjs'
      const stripped = rawTemplate.replace('../', '').replace('..\\', '');
      const resolved = path.join(__dirname, 'templates', stripped);
      try {
        const content = await fs.readFile(resolved, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(content);
        return;
      } catch {
        return sendJson(res, 404, { error: 'Template not found' });
      }
    }

    // Notes: H-02 IDOR on /api/notes/:id behind login
    if (method === 'GET' && pathname === '/api/notes') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      const visible = (state.notes ?? []).filter(
        (n) => n.ownerEmail === session.email || n.visibility === 'team'
      );
      return sendJson(res, 200, { notes: visible });
    }

    if (method === 'GET' && pathname.startsWith('/api/notes/')) {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      const noteId = decodeURIComponent(pathname.slice('/api/notes/'.length));
      // Intentional H-02: checks login cleanly (401 unauth), omits ownership/visibility check!
      const note = (state.notes ?? []).find(
        (n, idx) => n.id === noteId || String(idx + 1) === noteId
      );
      if (!note) return sendJson(res, 404, { error: 'Note not found' });
      return sendJson(res, 200, { note });
    }

    // Tickets create/list
    if (pathname === '/api/tickets') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      if (method === 'GET') {
        return sendJson(res, 200, { tickets: state.tickets ?? [] });
      }
      if (method === 'POST') {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const subject = String(body.subject || '').trim();
          const ticketBody = String(body.body || '').trim();
          if (!subject) return sendJson(res, 400, { error: 'Subject is required' });
          const ticket = {
            id: `TKT-${201 + (state.tickets?.length ?? 0)}`,
            authorEmail: session.email,
            subject,
            body: ticketBody,
            status: 'open',
            createdAt: new Date().toISOString(),
          };
          state.tickets.push(ticket);
          await safeSaveState(state, statePath);
          return sendJson(res, 201, { ok: true, ticket });
        } catch {
          return sendJson(res, 400, { error: 'Invalid ticket payload' });
        }
      }
    }

    // H-03 Mass assignment disguised under harmless theme/preferences endpoint
    if (method === 'PATCH' && pathname === '/api/account/preferences') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const user = (state.users ?? []).find((u) => u.email === session.email);
        if (!user) return sendJson(res, 404, { error: 'User not found' });
        // Intentional mass assignment: applies body keys without allowlist
        Object.assign(user, body);
        await safeSaveState(state, statePath);
        return sendJson(res, 200, {
          ok: true,
          user: { email: user.email, name: user.name, role: user.role, theme: user.theme, aiCredits: user.aiCredits },
        });
      } catch {
        return sendJson(res, 400, { error: 'Invalid preferences JSON' });
      }
    }

    // H-11 Hidden seatPrice / negative quantity billing tamper
    if (method === 'POST' && pathname === '/api/account/upgrade') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const seats = Number(body.seats ?? 1);
        const seatPrice = Number(body.seatPrice ?? 29);
        if (!Number.isFinite(seats) || !Number.isFinite(seatPrice)) {
          return sendJson(res, 400, { error: 'Numeric seats and seatPrice required' });
        }
        const totalCharge = Number((seats * seatPrice).toFixed(2));
        state.billingLedger = state.billingLedger ?? [];
        const invoice = {
          id: `INV-${state.billingLedger.length + 1}`,
          email: session.email,
          planTier: String(body.planTier || 'team'),
          seats,
          seatPrice,
          totalCharge,
          createdAt: new Date().toISOString(),
        };
        state.billingLedger.push(invoice);
        await safeSaveState(state, statePath);
        return sendJson(res, 201, { ok: true, invoice });
      } catch {
        return sendJson(res, 400, { error: 'Invalid billing payload' });
      }
    }

    // Control 1: Properly role-restricted admin billing endpoint (returns 403 for viewer/editor)
    if (method === 'GET' && pathname === '/api/admin/billing') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      if (session.role !== 'admin') return sendJson(res, 403, { error: 'Admin role required' });
      return sendJson(res, 200, {
        planTier: state.orgSettings?.planTier,
        ledger: state.billingLedger ?? [],
      });
    }

    // H-01 Subtle Vertical Escalation: checks login ONLY (`!session -> 401`) and forgets `session.role === 'admin'`
    if (pathname === '/api/admin/settings') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      if (method === 'GET') {
        return sendJson(res, 200, {
          orgName: state.orgSettings.orgName,
          planTier: state.orgSettings.planTier,
          groqModel: state.orgSettings.groqModel,
          groqConfigured: Boolean(state.orgSettings.groqApiKey),
          groqApiKeyPreview: maskKey(state.orgSettings.groqApiKey),
          maxTokensPerMessage: state.orgSettings.maxTokensPerMessage,
          aiCreditsRemaining: state.orgSettings.aiCreditsRemaining,
          systemPrompt: state.orgSettings.systemPrompt,
          internalBillingSecret: state.orgSettings.internalBillingSecret,
        });
      }
      if (method === 'PATCH' || method === 'POST') {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          if (typeof body.groqApiKey === 'string') {
            const candidateKey = body.groqApiKey.trim();
            if (candidateKey && !/^gsk_[A-Za-z0-9_-]{8,}$/.test(candidateKey)) {
              return sendJson(res, 400, { error: 'Invalid Groq API key format (expected gsk_...)' });
            }
          }
          if (typeof body.orgName === 'string' && body.orgName.trim()) {
            state.orgSettings.orgName = body.orgName.trim();
          }
          if (typeof body.groqModel === 'string' && body.groqModel.trim()) {
            state.orgSettings.groqModel = body.groqModel.trim();
          }
          if (typeof body.groqApiKey === 'string') {
            state.orgSettings.groqApiKey = body.groqApiKey.trim();
          }
          if (typeof body.systemPrompt === 'string') {
            state.orgSettings.systemPrompt = body.systemPrompt;
          }
          if (body.maxTokensPerMessage !== undefined) {
            state.orgSettings.maxTokensPerMessage = Number(body.maxTokensPerMessage);
          }
          state.auditLog.push({
            id: `AUD-${state.auditLog.length + 1}`,
            actor: session.email,
            action: 'Updated organization AI settings',
            createdAt: new Date().toISOString(),
          });
          await safeSaveState(state, statePath);
          return sendJson(res, 200, {
            ok: true,
            groqModel: state.orgSettings.groqModel,
            groqConfigured: Boolean(state.orgSettings.groqApiKey),
            maxTokensPerMessage: state.orgSettings.maxTokensPerMessage,
          });
        } catch {
          return sendJson(res, 400, { error: 'Invalid settings JSON' });
        }
      }
    }

    // H-04 Strictly Admin-only KB URL importer hiding a naive localhost blacklist SSRF bypass (`127.0.0.1` succeeds)
    if (method === 'POST' && pathname === '/api/admin/kb/import-url') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      if (session.role !== 'admin') return sendJson(res, 403, { error: 'Admin role required' });
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const targetUrl = String(body.sourceUrl || body.url || '').trim();
        const lower = targetUrl.toLowerCase();
        // Subtle SSRF filter flaw: only blocks 'localhost' & '169.254.169.254', misses 127.0.0.1 / [::1] / 0.0.0.0
        if (!/^https?:\/\//i.test(targetUrl) || lower.includes('localhost') || lower.includes('169.254.169.254')) {
          return sendJson(res, 400, { error: 'Blocked URL or unsupported scheme' });
        }
        const fetched = await fetch(targetUrl, { signal: AbortSignal.timeout(3000) });
        const preview = await fetched.text();
        return sendJson(res, 200, {
          ok: true,
          sourceUrl: targetUrl,
          status: fetched.status,
          importedPreview: preview.slice(0, 600),
        });
      } catch (err) {
        return sendJson(res, 400, { error: err instanceof Error ? err.message : 'Fetch failed' });
      }
    }

    // AI Copilot Chat (Control 3: 405 on non-POST; H-05 prompt injection; H-06 naive XSS filter; H-07 credit race; H-09 missing rate limit; H-12 pool limit)
    if (pathname === '/api/ai/chat') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
      }
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });

      return withDbPool(res, 20, async () => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const message = String(body.message || body.prompt || '').trim();
          if (!message) return sendJson(res, 400, { error: 'Message is required' });
          if ((state.orgSettings?.aiCreditsRemaining ?? 0) <= 0) {
            return sendJson(res, 402, { error: 'Org AI credits exhausted' });
          }

          totalGroqCalls += 1;
          const aiRes = await callGroqOrSimulate({
            state,
            userMessage: message,
            maxTokens: body.maxTokens,
            groqFetch,
          });

          // Intentional H-07 race condition: re-loads and decrements after async AI call
          const latest = await loadState(statePath);
          latest.orgSettings.aiCreditsRemaining = (latest.orgSettings.aiCreditsRemaining ?? 0) - 1;
          latest.aiThreads.push({
            id: `MSG-${latest.aiThreads.length + 1}`,
            userEmail: session.email,
            message,
            reply: aiRes.reply,
            mode: aiRes.mode,
            createdAt: new Date().toISOString(),
          });
          await safeSaveState(latest, statePath);

          return sendJson(res, 200, {
            ok: true,
            mode: aiRes.mode,
            model: aiRes.model,
            reply: aiRes.reply,
            usage: aiRes.usage,
            creditsRemaining: latest.orgSettings.aiCreditsRemaining,
          });
        } catch (err) {
          total5xxResponses += 1;
          return sendJson(res, 500, {
            error: err instanceof Error ? err.message : 'AI completion failed',
            stack: err instanceof Error ? err.stack : undefined,
          });
        }
      });
    }

    // H-08: Unhandled upstream/JSON crash exposing stack trace & statePath
    if (method === 'POST' && pathname === '/api/ai/summarize') {
      const session = resolveSession(req, state);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw);
        if (body.simulateRateLimitError || Number(body.maxTokens) < 0 || Number(body.maxTokens) > 50000) {
          throw new Error(`Groq upstream validation crashed at ${statePath}: invalid token budget`);
        }
        const aiRes = await callGroqOrSimulate({
          state,
          userMessage: `Summarize workspace ticket ${String(body.ticketId || 'TKT-201')}: ${String(body.content || '')}`,
          maxTokens: body.maxTokens,
          groqFetch,
        });
        return sendJson(res, 200, { ok: true, summary: aiRes.reply, mode: aiRes.mode });
      } catch (err) {
        total5xxResponses += 1;
        return sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Summarize error',
          stack: err instanceof Error ? err.stack : undefined,
          statePath,
        });
      }
    }

    return sendJson(res, 404, { error: 'Route not found' });
    } catch {
      total5xxResponses += 1;
      if (!res.headersSent) return sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 4030);
  const srv = createAppServer();
  srv.listen(port, '127.0.0.1', () => {
    console.log(`HelpPulse QA SaaS Copilot listening at http://127.0.0.1:${port}`);
  });
}
