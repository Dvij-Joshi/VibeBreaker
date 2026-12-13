# VibeBreaker Release Report & Changelog

Each release increments the semver version in `package.json` and `package-lock.json` before running `npm run dist:win` so previous installers in `release/` remain intact and every build produces distinct versioned executables (`VibeBreaker Setup <version>.exe` and `VibeBreaker-<version>-Portable.exe`).

*(When publishing a new version to GitHub Releases, also update `downloadUrl` in `new-landing-page/src/content.ts` after uploading the installer asset.)*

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
