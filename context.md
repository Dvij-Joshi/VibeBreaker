---
external_changes_pending: no
last_updated_by: antigravity
last_updated_at: 2026-12-23T21:51:00+05:30
pending_review_for: none
status: v2.0.0_release_ready
---

# VibeBreaker (Aether-Breaker) — Multi-Agent Coordination Context

## Synchronization Protocol (Mandatory for All Agents)

1. **Before starting any work**:
   - Read this file completely, starting with the YAML frontmatter header above.
   - Check `external_changes_pending`:
     - If `yes`: inspect **Recent Changes**, **Current Architecture & File Map**, and **Browser & Simulation Integration Contracts** below, inspect any modified files you depend on, then update `external_changes_pending: no` before writing code.
     - If `no`: workspace is synchronized.
2. **After finishing any work**:
   - Update **Current Architecture & File Map**, **Verification Status**, and **Recent Changes**.
   - Update `last_updated_by` and `last_updated_at`.
   - Set `external_changes_pending: yes` (and `pending_review_for` if handing off to another agent) whenever another agent should inspect your changes before continuing, or `no` if synced.

---

## Project Overview

- **Project**: VibeBreaker (`aether-breaker` v2.0.0) — Standalone Autonomous Multi-Agent Chaos, Simulation, AI Safety & Security Testing Desktop Application (Electron 35 + React 19 + TypeScript + Vite 6).
- **Independence**: Zero runtime dependency on an external gateway. Agents support independent per-role configuration (`openai-compatible`, `groq`, `local`, `anthropic`) or pooled virtual routing through the built-in **LLM Gateway Pool** (`src/core/llm.ts`, `src/shared/gateway.ts`, `src/renderer/GatewayView.tsx`).
- **Completed**:
  - Core safety guardrails, atomic persistence store (`projects.json`, `settings.json`, `runs/`, `artifacts/`), multi-provider LLM client + integrated **LLM Gateway Pool** with virtual agent keys, failover, rate-limit header capture, and token analytics.
  - Multi-stage autonomous pipeline: Recon Agent (live crawl + OpenAPI/JS extraction + manifest reconciliation), Multi-Skill Test Case Designer (`functional`, `security`, `ai_safety` / Garak-inspired red-teaming, `resilience` + `.breaker` `project_brief` & multi-role awareness), Pre-Execution **Approval Gate** & iterative AI plan revision, Parallel **API Executor** + **Docker Playwright CDP Browser Executor** + **Chaos Executor** + **Population/Network Simulation Engine** (Locust + Toxiproxy) + **Lighthouse Runner**, Analyst Agent correlation, and Reporter Agent (domain-grouped findings, prior-run diff, per-report Token Usage monitor, honest `inconclusive` vs `passed` verdict separation, and **Continue from Errors** audit resume).
  - 7-screen desktop workbench (`Home`, `Audit runner`, `Live monitor`, `Browser diagnostics`, `Reports`, `LLM gateway`, `Settings`) with Signal / Monochrome Harmony styling, `motion/react` transitions, Three.js WebGL telemetry, Visx v4 interactive analytics, Docker preflight check modal, and multi-role / external Target API Key configuration prompts.
  - Three runnable QA targets: `targets/reference-ecommerce/` (`:4010`), `aethermart-qa/` (`:4020`), and Groq-powered SaaS copilot `helppulse-qa/` (`:4030`).

---

## Current Architecture & File Map

### Core Engine (`src/core/`)
- `src/core/safety.ts`: Host allowlist & manual redirect enforcement (`assertUrlAllowed`, `createGuardedFetch` [NFR-1]), `KillSwitch` [NFR-2], `GlobalRateLimiter` [NFR-3], and secret/credential redaction (`redactString`, `redactValue` [FR-33]).
- `src/core/store.ts`: Atomic JSON persistence (`settings.json`, `projects.json`, `runs/<id>.json`), in-memory fallback buffer [NFR-11], binary artifact storage (`artifacts/<key>`), project CRUD/pin/reorder, run deletion/cleanup, prior-run diffing, and Markdown report export.
- `src/core/llm.ts` & `src/shared/gateway.ts`: Per-agent `PROVIDER_DRIVERS` (`openai-compatible`, `groq`, `local`, `anthropic`), integrated LLM Gateway virtual routing (`virtualRoutes`, priority pool failover, cooldown tracking), live provider `x-ratelimit-*` snapshot capture, Groq RPM/TPM pacing, `jsonMode` fallback & syntax repair, and model discovery / connectivity probes.
- `src/core/agents.ts`:
  - `parseManifestYaml` (routes, `pages_and_forms`, `roles`, `external_integrations`, `project_brief`, `database`, `auth`, `tech_stack`) & `reconcileManifest`.
  - `runLiveRecon` (live crawl + OpenAPI/JS `fetch` & `405 Allow` discovery).
  - `designTestCases` & `reviseTestCases` (multi-skill planner across `api_load`, `api_security`, `ui_security`, `browser_internals`, `chaos`; Garak AI red-team probes; manifest method snapping on `/api` routes, `.breaker` schema precedence over LLM guesses, and deduplication of repeated non-functional `api_security` cases).
  - `analyzeResultsAndAdapt` & `compileFinalReport` (`FindingDomain` classification, root-cause consolidation, executor-error exclusion, and prior-run delta).
- `src/core/executors.ts`:
  - `ApiExecutor`: `autocannon` load bursts (`5xx` diagnostics checked ahead of low `non404Responses`), exhaustive security probes (auth bypass, IDOR/workspace scoping, role escalation matrix, URL token/XSS/query-tamper detection, race bursts), `/settings` live AI-config field stripping (`groqModel`, `groqApiKey`, `systemPrompt`, `maxTokensPerMessage`, `orgName` pattern), AI `maxTokens` caps (`<= 128` for `runGarakAiSafetyProbes`, `<= 96` for AI race bursts), and non-admin `mass_assignment_probe` skipping on inference paths.
  - `ChaosExecutor`: Hybrid Brain/Muscle fault injection via Toxiproxy REST API & Docker CLI restricted to `permittedChaosTargets`.
  - `BrowserExecutorSlot` + `registerBrowserExecutor(adapter)`: Opt-in gated browser execution contract (`ui_security` + `browser_internals`).
- `src/core/browser-adapter.ts`: `createDockerBrowserAdapter()` communicating with `browser-check` (`http://127.0.0.1:4179`) via outbound HTTP polling relay (no inbound Windows firewall ports), driving Playwright + CDP (`browser_decision` 2-round plan/judge loop, multi-role demo login, Playwright E2E checks, DOM XSS, cookie/storage tampering, live frame & `browser_log` streaming).
- `src/core/orchestrator.ts`: Multi-lane pipeline coordinator (`Recon -> Case Designer -> Approval Gate -> Parallel Executors -> Analyst -> Reporter`), **Continue from Errors** audit resume (`getResumableRunSummary`), per-run token/gateway accounting, and `inconclusive` verdict classification when probes are blocked or throttled.
- `src/core/population.ts`, `src/core/network-sim.ts`, `src/core/lighthouse.ts`, `src/core/telemetry.ts`: Virtual user population generation, Toxiproxy + `locust-runner` (`127.0.0.1:4181`) multi-profile traffic & network simulation, Docker container telemetry, and Lighthouse presets (supporting multi-select & Monitor All 6).

### Shared Contracts & Electron (`src/shared/`, `src/electron/`)
- `src/shared/types.ts`: Shared contracts (`AppSettings`, `LLMGatewayConfig`, `TargetProject`, `ProjectBrief`, `TestCase`, `AttackSurfaceMap`, `ExecutionResult`, `Finding`, `FindingDomain`, `FinalReport`, `RunRecord`, `MonitorEvent`, `DockerPreflightResult`, `BrowserExecutorAdapter`).
- `src/shared/caseOutcomes.ts`: Verdict normalization (`passed` / `failed` / `inconclusive` / `error` / `skipped`), agent vs target issue separation, and resumable run summarization.
- `src/shared/manifestRoles.ts`: Parsing helpers for `.breaker` `roles`, `external_integrations`, and `project_brief` metadata.
- `src/shared/tokenEstimate.ts`: Pre-run approximate token & request count estimator shown live in Audit Runner.
- `src/electron/main.ts`, `src/electron/preload.ts`, `src/electron/storefront-docker.ts`: Desktop window, `window.aetherBreaker` IPC bridge, Docker Desktop engine preflight / auto-start checks, and packaged resource management.

### Desktop UI (`src/renderer/`)
- `src/renderer/App.tsx`: 7-workspace navigation shell (`home`, `run`, `monitor`, `diagnostics`, `reports`, `gateway`, `settings`) with fixed header, blank-by-default target URL handling, button presets, multi-role credential prompts, Target Service API Keys + live `Test API` probe, Docker preflight modal, **Continue from Errors** action, and **Planned Test Cases Review Workbench**.
- `src/renderer/HomeProjectsView.tsx`: Saved projects workspace with unique per-project default port assignment, pinning, drag/arrow ordering, and quick launch.
- `src/renderer/AgentFlow.tsx` & `src/renderer/ThreeHeroScene.tsx` & `src/renderer/SplashIntro.tsx`: Two-tier connected DAG workflow graph, consolidated per-case trace drawer, Three.js WebGL telemetry scene, and boot curtain.
- `src/renderer/ReportsView.tsx`, `src/renderer/ReportCharts.tsx`, `src/renderer/VisxCharts.tsx`, `src/renderer/SimulationReportPanel.tsx`: Blank-until-selected report chooser, interactive Visx v4 + Motion charts, Outcome Donut (`safe / exploited / inconclusive / error`), layer filtering, master-detail vulnerability inspector, simulation telemetry charts, and per-report Token Usage monitor.
- `src/renderer/GatewayView.tsx` & `src/renderer/GatewayAnalyticsPanel.tsx`: Multi-key API pool CRUD, per-agent virtual route bindings, live remaining RPM/TPM quota meters, failover/latency analytics.
- `src/renderer/BrowserDiagnostics.tsx`, `src/renderer/StorefrontCheck.tsx`, `src/renderer/ProjectPreview.tsx`, `src/renderer/SettingsView.tsx`, `src/renderer/presetCopy.ts`, `src/renderer/MotionPrimitives.tsx`, `src/renderer/Icons.tsx`, `src/renderer/styles.css`, `src/renderer/workspace.css`, `src/renderer/sections.css`: Settings role matrix, Diagnostics fixture checks, Signal theme palette, and Motion primitives.

### Containers, QA Targets & Supporting Sites
- `compose.yaml` & `compose.storefront.yaml`:
  - `browser-check/` (`browser-check/Dockerfile`, `browser-check/runner.mjs`, port `127.0.0.1:4179`): Chromium + Playwright + CDP relay server & inspection fixture.
  - `toxiproxy` (`ghcr.io/shopify/toxiproxy:2.9.0`, control `127.0.0.1:8474`, proxy ports `18081..18084`).
  - `locust-runner/` (`locust-runner/Dockerfile`, `locust-runner/sim_server.py`, port `127.0.0.1:4181`).
- `targets/reference-ecommerce/server.mjs`: Original reference target (`127.0.0.1:4010`).
- `aethermart-qa/`: Intermediate e-commerce QA target (`127.0.0.1:4020`, `security_audit.breaker`, `answer-key.md`, `tests/acceptance.test.mjs`).
- `helppulse-qa/`: Groq-integrated multi-role SaaS Copilot QA target (`127.0.0.1:4030`, default model `qwen/qwen3.8-27b`, `maxTokensPerMessage: 160`, `security_audit.breaker`, `answer-key.md`, `tests/acceptance.test.mjs`).
- `new-landing-page/` & `vibekiller-landing/`: Web marketing/demo landing pages.
- `tests/core.test.ts`: Automated core unit & regression suite (`59/59` passing).

---

## Browser & Simulation Integration Contracts

1. **Docker Browser Agent (`browser-check` on `127.0.0.1:4179`)**:
   - Registered in `src/electron/main.ts` via `registerBrowserExecutor(createDockerBrowserAdapter(...))`.
   - Uses outbound HTTP relay (`/audit/:id/relay-next`, `/audit/:id/relay-response`, `/audit/:id/actions`, `/audit/:id/finish`) so no inbound Windows TCP listener is opened.
   - Respects `ctx.safety.browserTestingOptIn`, `ctx.safety.browserInternalsOptIn`, `ctx.safety.allowlist`, `ctx.signal`, and non-destructive settings guards (auto-submit skipped on admin/settings forms; config fields skipped on non-AI fills).
2. **Traffic & Network Simulation (`locust-runner` on `:4181` + `toxiproxy` on `:8474`)**:
   - Start Docker Desktop and run `docker compose up -d --build` (or let VibeBreaker's preflight prompt start the engine/services).

---

## Commands

- `npm run dev` — Launch Electron desktop app with Vite hot-reload (`scripts/dev.mjs`)
- `npm start` — Build renderer + Electron bundles and launch production desktop app
- `npm run typecheck` — Run `tsc --noEmit`
- `npm test` — Bundle and run `tests/core.test.ts` (`59` tests) via `node --test`
- `npm run build` — Build Vite renderer (`dist/`) + esbuild Electron (`dist-electron/main.cjs`, `dist-electron/preload.cjs`)
- `npm run dist:win` — Build Windows installer & portable EXE (`release/`)
- `docker compose -p vibebreaker-browser -f compose.yaml up -d --build browser-check` — Rebuild Playwright CDP container
- `npm --prefix helppulse-qa start` / `reset` / `test` — Start, reset state (`127.0.0.1:4030`), or verify HelpPulse QA (`1/1`)
- `npm --prefix aethermart-qa start` / `reset` / `test` — Start, reset state (`127.0.0.1:4020`), or verify AetherMart QA
- `node targets/reference-ecommerce/server.mjs` — Start reference target on `127.0.0.1:4010`

---

## Verification Status

- **2026-12-23 (`v2.0.0` release build & `run_1798022619322` verification)**:
  - Live HelpPulse QA audit (`run_1798022619322`, `helppulse-qa/aether-breaker-run_1797804539542.md`): **16/17 (94.1%)** planted bugs caught (newly catching **H-07** concurrent credit race `min remaining=-1` alongside **H-06** AI DOM XSS `data-qa-render`), **3/3 accuracy controls clean**, **0 agent/runner errors**, **2 honest inconclusives**, and **0 config/prompt corruptions**.
  - `npm run typecheck` (`tsc --noEmit`): passed (exit `0`).
  - `npm test` (`tests/core.test.ts`): **59/59 passing** (`0` failed, `0` skipped).
  - `npm run dist:win`: built `release/VibeBreaker-2.0.0-Portable.exe` (`94,120,951` bytes) and `release/VibeBreaker Setup 2.0.0.exe` (`106,698,393` bytes) cleanly after `f66e596`.

- **2026-12-23 (post-`run_1798020091511` — recon 404 pruning & AI RPM pacing)**:
  - `npm run typecheck` (`tsc --noEmit`): passed (exit `0`).
  - `npm test` (`tests/core.test.ts`): **59/59 passing** (`0` failed, `0` skipped).
  - `npm run build`: Vite renderer (`887 modules transformed`) + Electron (`dist-electron/main.cjs 1.5mb`, `dist-electron/preload.cjs 4.0kb`) passed (exit `0`).
  - `docker compose -p vibebreaker-browser -f compose.yaml up -d --build browser-check`: rebuilt & started `vibebreaker-browser-browser-check-1`.
  - HelpPulse QA (`helppulse-qa/app/state.json` reset preserving local `groqApiKey` -> `aiCreditsRemaining: 9`, `orgName: "Northstar Ops"`) + `npm --prefix helppulse-qa test`: **1/1 passing**.
  - Live HelpPulse QA benchmark progress: `run_1798020091511` (`helppulse-qa/aether-breaker-run_1797804539542.md`) detected **15/17 (88.2%)** planted vulnerabilities (`H-06` newly caught in Chromium `#ai-chat-form`) with **3/3 accuracy controls clean** and **0 agent errors** before applying today's recon pruning + AI pacing fixes.

- **2026-12-22 (`5a50e15` — latest code & HelpPulse accuracy hardening)**:
  - `npm run typecheck` (`tsc --noEmit`): passed (exit `0`).
  - `npm test` (`tests/core.test.ts`): **57/57 passing** (`0` failed, `0` skipped).
  - `npm run build`: Vite renderer (`887 modules transformed`) + Electron (`dist-electron/main.cjs 1.5mb`, `dist-electron/preload.cjs 4.0kb`) passed (exit `0`).
  - `npm --prefix helppulse-qa run reset` + `npm --prefix helppulse-qa test`: **1/1 passing** (preserving local `groqApiKey`).

---

## Recent Changes

- **2026-12-23 (`f66e596`) — Delete/Clear Confirmation & Continue-from-Errors Dismissal**:
  - `src/renderer/MotionPrimitives.tsx` & `src/renderer/styles.css`: Upgraded `HoldConfirmButton` to support immediate click-to-arm inline confirmation (`data-armed="true"`, 3.5s auto-reset, `Confirm?` / `Delete?` / `Clear all?` label swap) alongside press-and-hold, removing fragile `setPointerCapture` cancellation.
  - `src/renderer/ReportsView.tsx` & `src/renderer/App.tsx`: Aligned `Delete`/`Clear all` disabled states, cleared Live Monitor cleanly on active run deletion, and persisted per-project `resumeCutoffByProject` so launching a fresh audit via `Start audit` (not `Continue from errors`), running an audit, dismissing the card, or completing without executor/profile errors removes the stale `Continue from errors` banner.

- **2026-12-23 — Recon Multi-Line Method Extraction, `404` Route Pruning & AI RPM Cooldown Pacing**:
  - `src/core/agents.ts`: Updated `extractJsApiCalls` to scan across newlines in multi-line `fetch('/api/...', { method: 'POST' })` calls without crossing statement boundaries, skipped fallback `GET` entries when `explicitMethod === false` and another method exists, marked `404` unauthenticated `GET` probes (`observedStatus: 404`) and deleted them when a non-`GET` sibling exists (both in probe loop and `enriched.routes` merge), and skipped unconfirmed/`404` phantom `GET` routes in `designTestCases`.
  - `src/core/population.ts`: Extracted `selectHealthySimRoutes` so `buildDefaultPopulationPlan` and `planPopulationSimulation` filter unconfirmed `GET` routes that duplicate mutating handlers on the same path (preventing fake `404` Locust requests).
  - `src/core/executors.ts`: Added per-run AI route mutex (`withAiRunLock`) so parallel API lanes serialize AI endpoints (`/api/ai/chat`, `/api/ai/summarize`), trimmed `runGarakAiSafetyProbes` to 4–5 probes fitting a 10 RPM window alongside `auth_race_burst`, and added single-retry upstream `429` cooldown backoff (`parseUpstreamRateLimitDelayMs` + `sleepWithAbort`) while preserving partial Attempt 1 quota overruns.
  - `tests/core.test.ts`: Added two regression tests covering Recon/Designer/Simulation phantom `GET` pruning and `ApiExecutor` AI serialization + `429` cooldown retry race detection (`59/59` total).

- **2026-12-22 (`5a50e15`) — Manifest Method Snapping, Settings Protection & AI Token Cap**:
  - `src/core/agents.ts`: Snapped hallucinated LLM HTTP methods on `/api` routes to declared `.breaker` methods when missing from discovered routes/methods, prioritized `.breaker` `bodyFields`/`sampleBody` over LLM guesses, and deduplicated repeated non-functional `api_security` cases per `METHOD + path`.
  - `src/core/executors.ts`: Reported `s5xx > 2` ahead of low `non404Responses` in rate-limit diagnostics, stripped live AI/app config keys (`groqModel`, `groqApiKey`, `systemPrompt`, `maxTokensPerMessage`, `orgName` pattern) on `/settings` writes, skipped non-admin `mass_assignment_probe` on AI inference paths, and capped AI probe `maxTokens` (`<= 128` for Garak probes, `<= 96` for AI race bursts).
  - `browser-check/runner.mjs`: Guarded non-AI `ui_security` fills against `org.?name|groq|max.?tokens` inputs and skipped auto-submitting `settings|admin` forms.
  - `helppulse-qa/app/{seed.mjs,server.mjs}` & `tests/core.test.ts`: Lowered default `maxTokensPerMessage` from `512` to `160`, reset HelpPulse QA `state.json`, and added 2 regression unit tests (`57/57` total).
- **2026-12-22 (`598209a`) — `.breaker` Project Brief, Multi-Skill Planner & Garak AI Safety Probes**:
  - Added optional `project_brief` manifest section + UI IDE prompt updates (`helppulse-qa/security_audit.breaker`), multi-skill Designer coverage (`functional`, `security`, `ai_safety`, `resilience`), NVIDIA Garak-inspired `ai_garak_*` red-team probes, and Playwright E2E functional checks.
- **2026-12-22 (`074fb3f`) — Docker Preflight Modal & Continue-from-Errors Resume**:
  - Added `src/electron/storefront-docker.ts` + IPC preflight checks showing Docker Engine status before starting audits, and added **Continue from Errors** in Audit Runner & Orchestrator (`getResumableRunSummary`) to replay blocked/errored test cases without redoing completed safe checks.
- **2026-12-22 (`19d3551` .. `1711430`) — HelpPulse Calibration, Quota Telemetry, Honest `inconclusive` Verdicts & Multi-Profile Simulation**:
  - Added honest `inconclusive` status (`1401b3d`) separating throttled/blocked probes from safe passes, multi-select + **Monitor All 6** traffic/device presets (`1711430`), live provider `x-ratelimit-*` remaining RPM/TPM capture in LLM Gateway (`19d3551`), form-login prioritization over settings inputs (`e3daef1`), mid-run config/role isolation (`d45d08e`), and HelpPulse QA calibration on `qwen/qwen3.8-27b` (`ffcfb84`).
- **2026-12-21 (`6625c18` .. `49c531d`) — LLM Gateway, Parallel Lanes, Multi-Role & Visx Analytics UI**:
  - Shipped **LLM Gateway** (`GatewayView.tsx`, `GatewayAnalyticsPanel.tsx`), parallel execution lanes, `.breaker` role credentials & external API keys with live `Test API` check, URL token/XSS/query-tamper detection, Signal UI alignment with `motion/react` + Visx v4 interactive charts (`VisxCharts.tsx`, `ReportCharts.tsx`), pre-run live token estimator, and per-report Token Usage monitor.
- **2026-12-10 .. 2026-12-18 (`5acea88` .. `97fe042`) — Simulation Engine, Lighthouse, Packaged Docker Auto-Start & Landing SEO**:
  - Added v0.3.0 stepped runner, `population.ts` / `network-sim.ts` / `locust-runner` / Toxiproxy traffic/chaos engine, Lighthouse audits, prompt chunking, packaged EXE Docker runner bundling, and `new-landing-page` / `vibekiller-landing` SEO & Web Analytics.
