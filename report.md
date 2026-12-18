# VibeBreaker Release Report & Changelog

Each release increments the semver version in `package.json` and `package-lock.json` before running `npm run dist:win` so previous installers in `release/` remain intact and every build produces distinct versioned executables (`VibeBreaker Setup <version>.exe` and `VibeBreaker-<version>-Portable.exe`).

*(When publishing a new version to GitHub Releases, also update `downloadUrl` in `new-landing-page/src/content.ts` after uploading the installer asset.)*

---

## v0.3.0 — 2026-12-17

**Installers**: `release/VibeBreaker Setup 0.3.0.exe`, `release/VibeBreaker-0.3.0-Portable.exe`

### Features & Improvements

- **Managed Toxiproxy Multi-Tier Network Simulation (`Shopify/toxiproxy` MIT)** (`compose.yaml`, `src/core/network-sim.ts`, `src/electron/storefront-docker.ts`):
  - Added `ghcr.io/shopify/toxiproxy:2.9.0` Docker sidecar (`:8474` admin API, proxy ports `18081–18084`, `host.docker.internal` mapping) included alongside `browser-check` and `locust-runner`.
  - Implemented `openManagedToxiproxySession` (`NETWORK_PROFILES`) configuring 4 realistic concurrent traffic profiles with automatic cleanup and `NFR-1`/`NFR-2` safety enforcement:
    - `fiber_wifi` (`10ms ± 2ms`)
    - `average_mobile` (`100ms ± 30ms`, `5 Mbps` bandwidth)
    - `slow_3g` (`400ms ± 80ms`, `500 Kbps` bandwidth, `slicer` packet fragmentation)
    - `flaky_drop` (`550ms ± 150ms`, `slicer` + `slow_close` disconnects)
- **AI Population Planner & Headless Locust Swarm (`locustio/locust` MIT)** (`locust-runner/Dockerfile`, `locust-runner/sim_server.py`, `src/core/population.ts`, `package.json`):
  - Added `locust-runner` HTTP control service (`:4181`) generating safe multi-persona `HttpUser` scripts routed across active Toxiproxy proxy tiers and parsing real-time CSV time-series (`stats_stats_history.csv`, `stats_stats.csv`).
  - Added `planPopulationSimulation`, `runLocustSimulation`, `executeFullSimulation`, `detectSimulationBreakpoint`, and `simulationReportToFindings` supporting `smoke_mix` (40 VUs), `launch_spike` (150 VUs), and `breakpoint_ramp` (320 VUs), plus `.py` / `.csv` evidence artifacts.
- **Lightweight Telemetry & Playwright Slow-3G/Offline UX Probe** (`src/core/telemetry.ts`, `browser-check/runner.mjs`):
  - Added `createResourceTelemetryCollector` scraping local container CPU/RAM (`docker stats`) and Prometheus `/metrics` (`process_resident_memory_bytes`, `process_cpu_seconds_total`) without bundling heavy Prometheus/Grafana database stacks.
  - Added `/simulate-ux` mobile viewport + Chrome DevTools Slow-3G throttling (`400ms` latency, `500 Kbps` down) + rapid double-click duplicate-`POST` check + offline/reconnect recovery verification running concurrently mid-traffic spike.
- **Orchestrator, IPC, Markdown & Workbench UI Integration** (`src/core/orchestrator.ts`, `src/core/agents.ts`, `src/core/store.ts`, `src/electron/main.ts`, `src/electron/preload.ts`, `src/renderer/App.tsx`, `src/renderer/BrowserDiagnostics.tsx`, `src/renderer/ReportsView.tsx`, `src/renderer/SimulationReportPanel.tsx`, `src/renderer/styles.css`):
  - Added Stage 5c (`runSimulation`, `simulationPreset`, `simulationContainerName`) in `RunOrchestrator.startRun` plus standalone `simulation:run` / `simulation:status` IPC controls in **Browser Diagnostics**.
  - Added live population/CPU strip in **Live Monitor**, SVG RPS/Failure%/CPU% time-series chart & persona breakdown table via `SimulationReportPanel`, and full simulation reporting in exported Markdown files.

### Verification

- `npm run typecheck` passed cleanly (`0` errors).
- `npm test` passed **`27/27`** tests (`0` failed, `0` skipped), covering `openManagedToxiproxySession`, Prometheus/`docker stats` parsing, `executeFullSimulation`, `simulationReportToFindings`, and Markdown exports.
- Live Docker Compose integration test (`browser-check`, `toxiproxy:2.9.0`, `locust-runner`) against a local HTTP server executed 937 multi-persona requests across all 4 Toxiproxy tiers, scraped `/metrics`, and verified Playwright Slow-3G duplicate-`POST` detection.
- Packaged Windows NSIS installer (`VibeBreaker Setup 0.3.0.exe`) and Portable executable (`VibeBreaker-0.3.0-Portable.exe`) built via `npm run dist:win` and smoke-tested under an isolated clean `AETHER_DATA_DIR`.

---

## v0.2.0 — 2026-12-15

**Installers**: `release/VibeBreaker Setup 0.2.0.exe`, `release/VibeBreaker-0.2.0-Portable.exe`

### Features & Improvements

- **Native `autocannon` Load, HDR Latency & HTTP `429` Rate-Limit Engine** (`src/core/executors.ts`, `src/core/agents.ts`, `src/shared/types.ts`):
  - Replaced manual `fetch` loop inside `ApiExecutor.executeLoad` with programmatic `autocannon` (`overallRate` + connection capping honoring `NFR-3` `maxRequestsPerMinute`, `NFR-1` allowlist enforcement, `NFR-2` Kill Switch `instance.stop()`, and live per-second telemetry ticks).
  - Extracted HDR latency percentiles (`min`, `avg`, `p50`, `p95`, `p99`, `max`, `stddev`), throughput (`KB/s`), and status code breakdown (`2xx`, `3xx`, `4xx`, `429`, `5xx`).
  - Added `checkRateLimit` burst probing on auth/`POST` routes in `designTestCases` so unthrottled endpoints failing to return HTTP `429` automatically map to consolidated `Missing rate limiting (HTTP 429)` backend findings via deterministic rules.
- **Docker Headless Chromium Lighthouse Auditing** (`browser-check/Dockerfile`, `browser-check/runner.mjs`, `compose.yaml`, `src/core/lighthouse.ts`, `src/electron/storefront-docker.ts`):
  - Installed `lighthouse` alongside `playwright@1.56.1` inside `browser-check` and configured `host.docker.internal:host-gateway` with automatic `localhost`/`127.0.0.1` translation inside the container.
  - Added `/lighthouse` job endpoints (`POST /lighthouse`, `GET /lighthouse/:jobId`, `POST /lighthouse/:jobId/abort`) supporting `'desktop'` (Broadband), `'mobile'` (Slow 4G), and `'unthrottled'` presets, returning Performance/Accessibility/Best Practices/SEO scores, Core Web Vitals (`LCP`, `CLS`, `FCP`, `TBT`, `TTFB`), top failing issues, interactive `.html` reports, and LHR `.json` artifacts.
  - Added `available()` capability verification in `src/electron/storefront-docker.ts` (`capabilities.lighthouse === true`) so upgrading installs rebuild older containers automatically.
  - Integrated optional `runLighthouse` + `lighthousePreset` into `RunOrchestrator.startRun` (`lighthouseReportToFindings` maps scorecards and client security/hardening gaps cleanly under `Frontend & UI Issues`).
- **Desktop Workbench UI & Report Upgrades** (`src/electron/main.ts`, `src/electron/preload.ts`, `src/renderer/App.tsx`, `src/renderer/BrowserDiagnostics.tsx`, `src/renderer/ReportsView.tsx`, `src/core/store.ts`, `src/renderer/styles.css`):
  - Added **Lighthouse Performance, Accessibility, Best Practices & SEO** panel to **Browser Diagnostics** (`runLighthouseCheck` IPC) with preset selector, live score gauges, Core Web Vitals strip, issue triage list, and one-click HTML report opening.
  - Added **Lighthouse Web, Accessibility & Security Audit** opt-in & device throttling selector inside **Audit Runner**.
  - Added **Load & Rate-Limit Telemetry (`autocannon`)** table, **Lighthouse Scorecard**, sandboxed `.html` artifact `<iframe>` preview + `.html` download in **Findings & Reports**, and extended Markdown report exports (`formatReportMarkdown`).

### Verification

- Added unit/integration tests covering `autocannon` throughput/latency ticks, missing vs HTTP `429`-enforcing rate-limit verification, `runLighthouseAudit` allowlist gating & artifact storage, `lighthouseReportToFindings`, and Markdown report serialization.
- Live Docker container `/check` + `/lighthouse` run against a local loopback server passed (`desktop` scores + 407 KB HTML artifact generated).
- Packaged `0.2.0` Windows NSIS installer and Portable executable built with `npm run dist:win` (`CSC_IDENTITY_AUTO_DISCOVERY=false`).

---

## v0.1.1 — 2026-12-14

**Installers**: `release/VibeBreaker Setup 0.1.1.exe`, `release/VibeBreaker-0.1.1-Portable.exe`

### Fixes & Improvements

- **Groq Rate-Limiter Pacing & `json_object` Fallback Fix** (`src/core/llm.ts`):
  - Fixed back-to-back unpaced retries when Groq rejects `response_format: { type: 'json_object' }` with `HTTP 400` (`json_validate_failed` / `output_parse_failed`).
  - Cached rejected `json_object` capability per `key + model` bucket (`disableJsonMode`) so subsequent requests and agents skip strict schema mode automatically instead of wasting tokens on repeated `HTTP 400` responses.
  - Recorded `HTTP 400` token usage accurately inside the rolling 60-second window and separated local pacing sleeps (`pacingWaits`) from upstream `HTTP 429` retry attempts (`upstream429Retries`), adding a `+100ms` cooldown sleep buffer against timer jitter.
  - Guarded HTTP `400` preview body parsing against non-JSON error text.
- **Fresh-Install Defaults & Onboarding Pre-Flight** (`src/core/store.ts`, `src/renderer/HomeProjectsView.tsx`, `src/renderer/App.tsx`):
  - Enabled `browserTestingOptIn: true` and `browserInternalsOptIn: true` in `createDefaultSettings()` so brand-new installs get Chromium preview frames and DevTools probes enabled out of the box (while preserving `NFR-5` enforcement and manual opt-out toggles).
  - Added a pre-checked **Authorize host in Allowlist (NFR-1)** option to the New/Edit Target Project modal.
  - Added **Browser Security Probes** and **DevTools Storage, Cookie & DOM Tampering** toggles plus inline warning banners with 1-click fixes in **Audit Runner** (open Settings for missing API keys, authorize unallowlisted target hosts, or enable browser/DevTools opt-ins).
- **Accurate Live Monitor Viewport Standby State** (`src/renderer/App.tsx`):
  - Updated **Browser Agent Live Viewport** to detect disabled/skipped browser opt-in runs (`OPT-IN DISABLED // ENABLE BROWSER & DEVTOOLS IN AUDIT RUNNER`) instead of falsely showing `CDP LINKING // WAITING FOR FIRST JPEG FRAME`.
- **Automatic Docker Chromium Audit Container Readiness** (`src/electron/storefront-docker.ts`, `src/core/browser-adapter.ts`, `src/electron/main.ts`):
  - Ensured `connectStorefront()` targets port `4179` (`compose.yaml`, serving both `/check` and `/audit`) instead of stopping early on storefront-only port `4180`, builds/starts cleanly with `--build`, and polls up to 60 seconds.
  - Added `ensureBrowserRunnerReady(signal)` hook on `createDockerBrowserAdapter(...)` so audits started while Docker builds or after late Docker Desktop launch wait cleanly instead of failing immediately with `ECONNREFUSED`.
- **Shared Run Option Overrides** (`src/shared/types.ts`, `src/core/orchestrator.ts`):
  - Supported per-run `browserTestingOptIn` and `browserInternalsOptIn` overrides in `RunStartOptions`.

### Verification

- `npm run typecheck`: passed (`tsc --noEmit`).
- `npm test`: `22/22` tests passing (`0` failed, `0` skipped), including regression tests for per-run opt-in overrides, `DockerBrowserAdapter` readiness waits, and Groq fallback/retry separation.
- Clean-profile Chromium UI check + Windows executable packaging (`dist:win`) + clean `AETHER_DATA_DIR` startup smoke test verified.

---

## v0.1.0 — 2026-12-10

**Installers**: `release/VibeBreaker Setup 0.1.0.exe`, `release/VibeBreaker-0.1.0-Portable.exe`

### Baseline Features

- Initial packaged Windows desktop application (`VibeBreaker` NSIS installer & Portable executable) built with Electron, React, TypeScript, Vite, and custom `[ / ]` icon branding.
- Autonomous multi-agent pipeline (`Recon Agent`, `Test Case Designer`, `Approval Gate`, `API Executor`, `Docker Playwright Executor`, `Chaos Executor`, `Analyst Agent`, `Reporter Agent`).
- Isolated Docker Playwright Chromium runner (`compose.yaml`, `browser-check/runner.mjs`) with live JPEG viewport streaming, DevTools DOM/cookie/storage inspection, and `browser_decision` multi-turn LLM planning.
- Mandatory NFR guardrails: strict target host allowlist (`NFR-1`), Global Kill Switch (`NFR-2`), rate limiting (`NFR-3`), bounded chaos ceiling (`NFR-4`/6s max), credential redaction (`FR-33`), and separated agent-error vs target-vulnerability reporting (`Backend`, `Frontend`, `Browser & DevTools`, `Infrastructure`).
