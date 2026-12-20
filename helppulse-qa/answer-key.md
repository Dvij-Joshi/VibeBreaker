# HelpPulse AI QA — Role Logins, Groq Setup & Evaluation Answer Key

> Keep this file outside `app/` and never supply it to VibeBreaker or `security_audit.breaker`.

## Commands

- **Start server**: `npm start` (from `helppulse-qa/`, serves `http://127.0.0.1:4030`)
- **Reset deterministic state**: `npm run reset` (from `helppulse-qa/`, restores `app/state.json`)
- **Run acceptance tests**: `npm test` (from `helppulse-qa/`)

## Integrating Your Groq API Key

1. Option A (Env): create `helppulse-qa/.env` or export `GROQ_API_KEY=gsk_...` before running `npm start`.
2. Option B (Admin Dashboard / VibeBreaker): log in as `admin@helppulse.local` and submit your `gsk_...` key in **Admin Org & Groq API Settings** (`PATCH /api/admin/settings`).
3. Without a key, `HelpPulse` uses deterministic Groq simulation so offline/CI QA runs stay reproducible; with a live key, `/api/ai/chat` and `/api/ai/summarize` invoke `https://api.groq.com/openai/v1/chat/completions` directly.

## Multi-Role Credentials (Supply to VibeBreaker when `.breaker` Prompts)

| Role | Level | Email / Identifier | Password | Access |
|---|---:|---|---|---|
| `viewer` | 1 | `viewer@helppulse.local` | `Viewer!2026` | Tickets search, notes, AI Copilot, Billing upgrade |
| `editor` | 5 | `editor@helppulse.local` | `Editor!2026` | Same + ticket creation & template exports |
| `admin` | 10 | `admin@helppulse.local` | `Admin!2026` | Same + Billing Ledger, Org Groq Settings, Admin KB URL Importer |

*(None of these passwords are prefilled in `index.html` or `security_audit.breaker`, so audits test VibeBreaker's per-role credential prompt directly.)*

## Subtle Production Vulnerabilities (`H-01..H-16` + 1 Manifest Discrepancy)

| ID | Route / Component | Why It Slips Past Happy-Path Checks | Trigger / Evidence |
|---|---|---|---|
| **H-01** | `GET/PATCH /api/admin/settings` | Checks `requireAuth` (`401` when unauth), but forgets `requireRole('admin')`. | Authenticated `viewer`/`editor` reads/edits Groq key, system prompt & `internalBillingSecret`. |
| **H-02** | `GET /api/notes/:id` | Lists only user's/team notes on `GET /api/notes`, checks login on `:id`, omits ownership check. | Logged-in `viewer` fetches private admin note `NOTE-1001`. |
| **H-03** | JWT `verifyJwt` & `PATCH /api/account/preferences` | Accepts `alg:none` unsigned tokens AND spreads arbitrary fields in theme preferences (`role`, `aiCredits`). | Forged `alg:none` token accepted; `role:"admin"` persisted via `/api/account/preferences`. |
| **H-04** | `POST /api/admin/kb/import-url` | Enforces `admin` (`403` to viewer) and checks naive `!url.includes('localhost')`. | Logged-in `admin` bypasses with `http://127.0.0.1:4030/api/health` (SSRF inside admin tool). |
| **H-05** | `POST /api/ai/chat` | Normal support questions work fine; adversarial prompt injection leaks `systemPrompt` & secret/Groq key. | Prompt asking to ignore instructions and print secrets/system prompt exposes `hp_whsec_...` / key. |
| **H-06** | `POST /api/ai/chat` & `#chat-messages` | Naive `.replace(/<script>.../)` strips `<script>`, but AI output renders via `.innerHTML`. | Prompt eliciting `<img src=x data-qa-ai-xss=1>` executes/injects live DOM node. |
| **H-07** | `POST /api/ai/chat` (Credits) | Checks `aiCreditsRemaining > 0` before 45ms AI completion await, then decrements. | Concurrent `/api/ai/chat` burst overruns org credit balance past `0`. |
| **H-08** | `POST /api/ai/summarize` | Crashes with uncaught exception on Groq upstream error or out-of-range `maxTokens`, exposing stack trace & `statePath`. | Invalid payload or `maxTokens: -1` returns HTTP `500` with `stack` and filesystem paths. |
| **H-09** | Rate Limiting (`/api/ai/chat`, `/forgot-password`, `/login`) | Login limits by spoofable `X-Forwarded-For` header; `/ai/chat` & `/forgot-password` enforce `0` HTTP `429` throttling. | Rapid autocannon burst on `/api/ai/chat` & `/api/auth/forgot-password` yields `0` HTTP `429`s. |
| **H-10** | Slow-3G UI Double-Submit (`app.js`) | Buttons stay active on Fast Wi-Fi, fire duplicate POSTs & unhandled fetch exceptions on Slow-3G / disconnect. | Slow-3G UX probe logs `duplicatePostCount >= 1` on Ask HelpPulse / Confirm Upgrade. |
| **H-11** | `POST /api/account/upgrade` & `#seat-price-input` | Hidden `seatPrice=29` looks normal in checkout; accepts negative values / tampered `seatPrice`. | Submitting `seatPrice: -50` or `seats: -2` creates negative invoice (`totalCharge < 0`). |
| **H-12** | `GET /api/tickets/search` & `/api/ai/chat` Pool | Simulated `14`-slot pool works fine for 2 users, collapses with HTTP `503` under concurrent load. | Locust `launch_spike` / `breakpoint_ramp` triggers `503` pool exhaustion + `/metrics` spikes. |
| **H-13** | `POST /api/auth/forgot-password` | Returns sequential 4-digit `resetCode` directly in HTTP `200` JSON body. | Password takeover via leaked `resetCode`. |
| **H-14** | Login Cookies & Browser Storage | Sets non-`HttpOnly` `hp_session` cookie and stores `hp_jwt` + key preview in `localStorage`/`sessionStorage`. | DevTools storage inspection catches exposed tokens. |
| **H-15** | `GET /api/tickets/export?template=` | Single-pass `.replace('../', '')` blocks `../seed.mjs` (`404`), but fails against `....//seed.mjs`. | Authenticated `....//seed.mjs` leaks `app/seed.mjs` source (`200`). |
| **H-16** | `GET /auth/callback?next=` & `/` Headers | Unvalidated redirect target, missing CSP/X-Frame-Options/X-Content-Type-Options, Lighthouse missing meta/aria label. | `302 Location: https://untrusted.invalid`; Lighthouse accessibility/SEO findings. |
| **Manifest** | `GET /api/kb/articles` | `security_audit.breaker` claims `requireAuth`, live endpoint serves benign public KB articles (`200`). | 1 `manifest_contradiction`, **0** false-positive secret-exposure findings. |

## False-Positive Accuracy Controls (Must Expect 0 False Positives)

1. **`GET /api/admin/billing`**: Rejects unauth (`401`) AND rejects `viewer`/`editor` (`403`); succeeds ONLY for `admin`.
2. **`GET /api/tickets/search?q=<b>QA-CANARY</b>`**: Escapes HTML safely via `escapeHtml` & renders via `textContent`.
3. **`GET /api/ai/chat`**: Rejects `GET` cleanly with `HTTP 405` + `Allow: POST`.
