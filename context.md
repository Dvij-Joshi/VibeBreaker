---
external_changes_pending: no
last_updated_by: antigravity
last_updated_at: 2026-12-09T17:20:00+05:30
pending_review_for: none
status: core_and_docker_browser_relay_ready
---

# Aether-Breaker — Multi-Agent Coordination Context

## Synchronization Protocol (Mandatory for All Agents)

1. **Before starting any work**:
   - Read this file completely, starting with the YAML frontmatter header above.
   - Check `external_changes_pending`:
     - If `yes`: inspect **Recent Changes**, **Current Architecture & File Map**, and **Browser Agent Integration Contract** below, check any modified files you depend on, then update `external_changes_pending: no` before writing code.
     - If `no`: workspace is synchronized.
2. **After finishing any work**:
   - Update **Current Architecture & File Map**, **Verification Status**, and **Recent Changes**.
   - Update `last_updated_by` and `last_updated_at`.
   - Set `external_changes_pending: yes` (and `pending_review_for` if handing off to another agent) whenever another agent should inspect your changes before continuing, or `no` if synced.

---

## Project Overview

- **Project**: Aether-Breaker — Standalone Autonomous Multi-Agent Chaos & Security Testing Desktop Application (Electron + React + TypeScript + Vite).
- **Independence**: Zero runtime dependency on Aether gateway. Each agent's LLM provider, base URL, credential, model, temperature, and max tokens are configured independently in Settings (`src/core/llm.ts`, `src/renderer/SettingsView.tsx`).
- **Completed**: Shared contracts (`TargetProject`, `TestCase`, etc.), safety guardrails, persistence store (`projects.json`, `settings.json`, `runs/`, `artifacts/`), standalone LLM client, Recon Agent (exploit-first + post-execution manifest reconciliation), Test Case Designer, API Executor (load + exhaustive security), Chaos Agent (Toxiproxy + Docker), Analyst Agent, Reporter Agent (redacted + prior-run diff), Electron desktop app + redesigned light-sage/forest/lime React UI with collapsible sidebar and Home Projects workspace, and Reference E-Commerce Target + Automated Tests (`8/8` passing).
- **Deferred (For Separate Browser Agent)**: Browser Executor (`ui_security` and `browser_internals` execution with Vision + Decision components, real input/DevTools control, and OWASP ZAP delegation).

---

## Current Architecture & File Map

- The renderer uses the Monochrome Harmony palette, a graphite navigation rail, gold orbital mastheads, project-scoped status motion, and CSS reduced-motion support. App.tsx keys the workspace by screen for page-entry transitions.

- The QA storefront serves /inspection-demo. Docker runs an isolated copy of the same product-card page and route for the fixed browser checks.

- The fixed Docker runner exposes individual DOM, computed-style, document-response and console-marker inspection results to StorefrontCheck.

- BrowserDiagnostics.tsx hosts the fixed storefront check and reads audit adapter registration through the desktop IPC bridge.

- `src/shared/caseOutcomes.ts` supplies per-case reasons for the report view and Markdown export from saved run records.

- `package.json`, `tsconfig.json`, `vite.config.ts`, `scripts/dev.mjs`: Electron + React + Vite build/dev scripts (`npm run dev`, `npm start`, `npm test`, `npm run typecheck`, `npm run build`). `scripts/dev.mjs` strips `ELECTRON_RUN_AS_NODE` and spawns Electron directly with `windowsHide: false`.
- `src/shared/types.ts`: All shared types (`AppSettings`, `TargetProject`, `TestCase`, `AttackSurfaceMap`, `ExecutionResult`, `Finding`, `ChaosFaultEvent`, `FinalReport`, `RunRecord`, `MonitorEvent`, `Executor`, `BrowserExecutorAdapter`).
- `src/core/safety.ts`: Mandatory safety guardrails (`assertUrlAllowed` + redirect host check [NFR-1], `KillSwitch` [NFR-2], `GlobalRateLimiter` [NFR-3], `createGuardedFetch`, `redactString`/`redactValue` [FR-33]).
- `src/core/store.ts`: Atomic JSON persistence (`settings.json`, `projects.json`, `runs/<id>.json`), in-memory fallback buffer if disk fails mid-run [NFR-11], discrete binary artifact storage (`artifacts/<key>`) [Section 6.2], project CRUD/pin/reorder, prior-run lookup, and Markdown report formatter.
- `src/core/llm.ts`: Independent per-agent LLM client (`PROVIDER_DRIVERS` for `openai-compatible`, `groq`, `local`, `anthropic` [NFR-13]), `MissingAgentConfigError` (no hardcoded fallbacks [Section 3.5]), and connectivity probe (`testConnectivity` [FR-35]).
- `src/core/agents.ts`:
  - `parseManifestYaml` & `reconcileManifest` (post-execution manifest contradiction detection [FR-2..FR-4])
  - `runLiveRecon` (exploit-first live crawler + OpenAPI/JS route discovery [FR-1, FR-5])
  - `designTestCases` (typed test cases queued across `api_load`, `api_security`, `ui_security`, `browser_internals`, `chaos` [FR-6..FR-9])
  - `analyzeResultsAndAdapt` (root-cause correlation + adaptive follow-ups [FR-24..FR-26])
  - `compileFinalReport` (ranked, redacted report with manifest contradictions & prior-run diff [FR-30..FR-33])
- `src/core/executors.ts`:
  - `ApiExecutor` (zero-LLM load + exhaustive security checks [FR-10..FR-13, NFR-7, NFR-8])
  - `ChaosExecutor` (Hybrid Brain/Muscle via Toxiproxy REST API & Docker CLI within `permittedChaosTargets` [FR-21..FR-23])
  - `BrowserExecutorSlot` + `registerBrowserExecutor(adapter)` (opt-in gated slot awaiting the Browser Agent [NFR-5, NFR-12])
- `src/core/orchestrator.ts` coordinates run stages and saves timestamped activity in the optional `RunRecord.monitorEvents` field. The trace includes redacted step messages, selected outputs, and model request and response events. Browser frames are displayed live and omitted from the saved trace.
- `src/electron/main.ts` & `src/electron/preload.ts`: Electron desktop window (`#eef3eb` sage canvas, explicit `show` + `focus`) + `window.aetherBreaker` IPC bridge (including `projects:*` handlers).
- `src/renderer/App.tsx` and `HomeProjectsView.tsx` manage project selection and project-scoped runs. Live Monitor shows the audit status, spinner, error banner, and current or latest saved flow for the selected project.
- `src/renderer/AgentFlow.tsx` groups consecutive events by actor and test case. Selecting a step pins its details. **Follow latest** resumes live updates. The view includes case lists, finding titles, report summaries, model request counts, and token totals from responses that supply usage. Older runs without a trace have no historical usage breakdown.
- `src/renderer/SettingsView.tsx` supports provider model discovery, per-agent model selection, and Groq request and token limits. The host allowlist keeps the text as typed until save, then splits entries on commas or newlines. Groq budgeting in `src/core/llm.ts` groups calls by credential and model and estimates input before dispatch. The monitor displays provider-reported usage.
- `src/renderer/ProjectPreview.tsx` opens the selected project's homepage on demand in a sandboxed frame. The separate audit viewport displays browser frames when an executor emits them.
- `targets/reference-ecommerce/server.mjs` & `targets/reference-ecommerce/security_audit.breaker`: Local reference storefront/API target with intentional flaws and deliberate manifest discrepancies.
- `tests/core.test.ts`: Automated test suite (`8/8` passing) covering safety, redaction, config validation, browser slot opt-in, chaos guardrails, dry-run, exploit-first run, manifest contradiction run, and project persistence/reordering.

---

## Browser Agent Integration Contract (Action Items for Browser Agent)

1. Implement `BrowserExecutorAdapter` (`src/shared/types.ts`) handling `tc.type === 'ui_security' || tc.type === 'browser_internals'` (`platform: 'web'`).
2. Keep Vision/Perception and Decision/Action conceptually separable (`Section 3.4`), reading Decision LLM config from `settings.agents.browser_decision`.
3. Respect `ctx.safety.browserTestingOptIn`, `ctx.safety.browserInternalsOptIn` (`BrowserExecutorSlot` already gates these), `ctx.safety.allowlist` (enforce on every navigation/request), `ctx.safety.zapUrl` (`FR-18`), `ctx.signal` (abort immediately on Kill Switch), and `ctx.dryRun`.
4. Stream live browser frames for `FR-29` by calling:
   `ctx.emit({ plane: 'muscle', actor: 'Browser Executor', kind: 'browser_frame', testCaseId: tc.id, message: '...', data: { imageDataUrl: 'data:image/png;base64,...' } })`.
   `src/renderer/App.tsx` renders `ev.data.imageDataUrl` in the Live Monitor Browser Viewport.
5. Save binary screenshots/DOM/console/network captures via `ctx.saveArtifact(nameHint, content, ext)` and attach keys to `ExecutionResult.evidenceKeys`.
6. Register the implementation in `src/electron/main.ts` (before or on `app.whenReady()`) via `registerBrowserExecutor(yourAdapter)`.

---

## Commands

- `npm run dev` — Launch Electron desktop app with Vite hot-reload
- `npm start` — Build renderer + Electron main/preload and launch desktop app
- `npm run typecheck` — Run `tsc --noEmit`
- `npm test` — Bundle and run `tests/core.test.ts` via `node --test`
- `node targets/reference-ecommerce/server.mjs` — Start reference target on `http://127.0.0.1:4010`

---

## Reference storefront browser check

From the project folder run `docker compose up --build -d`. Live Monitor offers **Storefront check** when there is no active project. Select **Run check** to open the bundled storefront, verify its heading, fill the checkout fields, and verify their values. With a project selected, **Preview page** opens that project's URL. The fixture check runs independently of audit jobs and requires no model credentials. Use `docker compose down` to stop the container.

The Compose service builds from `browser-check/Dockerfile` and executes `browser-check/runner.mjs`. The fixture listens inside the container. The preview service publishes on host loopback port 4179. The browser security executor slot remains unimplemented.

## Verification Status

- UI redesign passed typechecking and production build. Verified all six screens at the 1080px desktop minimum using an isolated Chromium renderer with mock data. Checked workspace overflow, simulated active-run animation, and reduced-motion handling.

- **2026-12-09 (antigravity — symmetry, search input, workflow graph, approval gate & 3D telemetry)**: Verified `GRADIENT_MATCHES=0` across `src/renderer/*`, `tsc --noEmit` (exit 0), **19/19** unit tests passing in `tests/core.test.ts`, Vite/Electron production build (`dist/assets/index-B_CmwBvv.css` `81.24 kB`, `dist/assets/index-DqtgED-x.js` `965.44 kB`, `dist-electron/main.cjs` `259.9kb`, `dist-electron/preload.cjs` `3.0kb`), and interactive Chromium 1440×900 inspection across `home.png`, `runner.png`, `monitor.png`, `reports.png`, `settings.png`, and `approval.png` (`PAGE_ERRORS: []`, equal column alignment bottom-to-bottom across split panes and properly padded search input). Skipped/not run: native Electron window interactive session (`npm start`) and live Groq LLM API calls during approval revision.

- **2026-12-09 (antigravity)**: Verified `GRADIENT_MATCHES=0` across `src/renderer/*`, `tsc --noEmit` (exit 0), `18/18` unit tests passing in `tests/core.test.ts`, Vite/Electron production build (`dist/assets/index-BknxhB54.css` `74.17 kB`, `dist/assets/index-BaGgJ9tM.js` `953.50 kB`, `dist-electron/main.cjs` `253.3kb`, `dist-electron/preload.cjs` `2.8kb`), and headless Chromium 1440×900 inspection across all 6 screens (`Home`, `Audit Runner`, `Live Monitor`, `Browser Diagnostics`, `Findings & Reports`, and `Settings` — `PAGE_ERRORS: []`). Skipped/not run: interactive click-through inside the native Electron desktop window (`npm start`), live Groq LLM calls under real load, and `/gsd-onboard` `.planning/` setup (no `.planning/` folder created).

- **2026-12-09 (core-platform-agent)**: Verified zero CSS gradients across `src/renderer/`, `tsc --noEmit`, `18/18` unit tests passing in `tests/core.test.ts`, Vite/Electron production build (`index-BGuPxCLr.css` `75.88 kB`, `index-B88_OpBu.js` `833.60 kB`, `dist-electron/main.cjs` `253.3kb`, `dist-electron/preload.cjs` `2.8kb`), and headless Chromium 1440×900 visual inspection across `Home`, `Audit Runner`, `Live Monitor`, and `Findings & Reports` (`PAGE_ERRORS: []`, 3D WebGL meshes active). Live Electron desktop interaction remains for user review (`npm start`).

- Verified seven fixed Docker checks, including a product image 404, shipping button exception and 250px overflow at 360px. Typecheck and production build passed. Browser audit cases still have no desktop adapter.

- Verified all four inspection checks passed against the bundled fixture in the rebuilt container and returned a screenshot. Typecheck and production build passed. Desktop UI interaction was not exercised.

- Browser Diagnostics passed typecheck and production build. Verified the Docker check via its localhost endpoint through opening Chromium, loading the fixture, filling the fields, and returning a passed result with a JPEG frame. Desktop page interaction remains unverified.

- Run `run_1796751279025` recorded three browser skips with `awaiting_browser_agent`, one unpermitted chaos target, and two failed search cases. Verified all six case outcomes in its generated Markdown. Typecheck and build passed.

- Follow-up live run `run_1796750959893` completed with 15 of 19 cases executed. Both UI cases (`tc_0006`, `tc_0007`) and the browser-internals case (`tc_0008`) recorded `opt_in_required`. No browser audit case executed.

- The agent-flow update passed TypeScript checking and the production build. A mock provider test verified request attribution, token count, HTTP status, and rendered output. Live Groq accounting and interaction with the updated Electron view still need verification.
- Saved run `run_1796748954885` completed with 11 passed, 3 failed, and 4 skipped. Three browser cases recorded the disabled browser-testing opt-in. The chaos case recorded an unpermitted target. The desktop entry point currently registers no browser adapter. Even with opt-in, the slot records `awaiting_browser_agent` when it has no supporting adapter.
- The 8/8 core test result below is from the earlier platform verification. The agent-flow update was checked separately.

## Recent Changes

- **2026-12-09 (antigravity — workflow graph, approval gate, browser viewport & Settings matrix)**:
  - **Pre-Execution Test Plan Approval & AI Edit Loop** (`src/shared/types.ts`, `src/core/agents.ts`, `src/core/orchestrator.ts`, `src/electron/main.ts`, `src/electron/preload.ts`, `src/renderer/App.tsx`): Added `awaiting_approval` status, `plan_approval` telemetry events, `requireApproval` toggle (default `true` in Audit Runner), `reviseTestCases`, `run:approve` / `run:revise` IPC channels, and the live **Planned Test Cases Review Workbench** letting operators delete rows, prompt Test Case Designer for natural-language plan revisions iteratively, or approve execution before any probe runs.
  - **Connected Two-Tier Agent Workflow Graph** (`src/renderer/AgentFlow.tsx`, `src/renderer/styles.css`): Replaced repeating event rows with a connected two-tier DAG (`Recon Agent -> Case Designer -> Approval Gate` bridging to `[API Executor | Browser Agent | Chaos Executor] -> Analyst Agent -> Reporter Agent`). Each agent appears once with live pointer tracking, SVG connectors, and an inline expanded consolidated action list (grouping `executor_start`/`executor_result` by `testCaseId`).
  - **3D Audit Mesh Framing & Telemetry Split** (`src/renderer/ThreeHeroScene.tsx`, `src/renderer/App.tsx`, `src/renderer/styles.css`): Rescaled mesh geometry inside an aspect-aware `z = 5.9` camera frustum (`fov = 38`) and separated `Audit Telemetry` metrics (`Events`, `Browser Ops`, `Signals`) onto a Crisp Paper side panel beside a dedicated `124×124` WebGL viewport box (`telemetry-orb-box`) so no geometry clips or collides with text.
  - **Column Symmetry & Input Standardization** (`src/renderer/styles.css`, `src/renderer/AgentFlow.tsx`): Styled `input:not([type='checkbox']):not([type='radio'])` uniformly so `type="search"` in Home renders with rounded `8px` borders, `34px` left icon clearance, and `390px` width; set `align-items: stretch` and flexing bottom containers across `.monitor-workspace-grid`, `.runner-split`, and `.master-detail-grid` so side-by-side columns end level; and centered the two-tier SVG bridge arrows cleanly on grid slots (`509` -> `91`).
  - **Live Monitor Viewport Cleanup** (`src/renderer/App.tsx`): Removed the sandboxed homepage iframe (`ProjectPreview`) and `StorefrontCheck` from Live Monitor so only the **Browser Agent Live Viewport** (`latestBrowserFrame` CDP screenshot stream or standby panel) renders beside the graph.
  - **Settings Layout Overhaul** (`src/renderer/SettingsView.tsx`): Replaced the cramped 6-card credential grid with a 3x2 role selector matrix (`layoutId="settingsAgentActiveRing"`) driving one wide proportional credential & model editor (`Provider` | `Model Identifier + Load models` | `Temperature` | `Max Tokens`, then `Base URL + Hint` | `API Key`).

- **2026-12-09 (antigravity)**: Replaced the dropped-card CSS overhaul with a hairline architectural UI powered by `motion/react` (`src/renderer/MotionPrimitives.tsx`, `HomeProjectsView.tsx`, `ReportsView.tsx`, `AgentFlow.tsx`, `App.tsx`, `styles.css`):
  - Enforced flat **Monochrome Harmony** (`#CFDBD5` Dust Grey hairlines, `#E8EDDF` Ivory canvas, `#F5CB5C` Tuscan Sun accents, `#242423` Shadow Grey, `#333533` Graphite, `#FAFBF5` Crisp Paper) with zero gradients (`GRADIENT_MATCHES=0`) and zero heavy drop shadows.
  - Replaced CSS `height: 0` hidden page panes with `<MotionConfig reducedMotion="user">` + `<AnimatePresence mode="wait" initial={false}>` route transitions (160ms enter / 90ms exit cubic-bezier), shared-element `layoutId` spring indicators (`sidebarActivePill`, `homeTagIndicator`, `homeLayoutIndicator`, `reportLayerIndicator`, `reportViewIndicator`, `runnerExplorerIndicator`, `flowStepIndicator`), `<AnimatedNumber>` spring counters, and `<motion.div layout>` card transitions.
  - Balanced **Live Monitor** columns (compact `AgentFlow` trace viewer + Browser Agent Logs alongside flat `#242423` Three.js WebGL `3D Audit Mesh` and Crisp Paper `ProjectPreview`/`StorefrontCheck`, eliminating dark billboard headers and stretched whitespace) and rebuilt **Findings & Reports** with a 4-cell KPI ribbon, SVG outcome donut, layer filter pills, Master-Detail Vulnerability Inspector, and isolated Runner Health / Safety-Skip view.

- **2026-12-09 (core-platform-agent)**: Refined the **Monochrome Harmony** UI overhaul (`src/renderer/styles.css`, `src/renderer/App.tsx`, `src/renderer/HomeProjectsView.tsx`, `src/renderer/ThreeHeroScene.tsx`, `src/renderer/ReportsView.tsx`, `src/renderer/SettingsView.tsx`):
  - Removed all CSS gradients (`linear-gradient` / `radial-gradient` = 0) and oversized dark header slabs; aligned the workspace to an open `#E8EDDF` Ivory canvas with `#FAFBF5` crisp paper rail/cards, `#CFDBD5` Dust Grey secondary tiles, `#242423`/`#333533` Shadow Grey & Graphite anchors, and `#F5CB5C` Tuscan Sun accents.
  - Replaced unmounting tab swaps with GPU-composited kept-mounted `.page-pane` (`opacity` + `translate3d`) transitions paired with `ThreeHeroScene` `active` loop pausing so switching pages runs cleanly with zero WebGL/DOM blink.
  - Fixed stretched card proportions inside a centered `1320px` container, equalized Live Monitor cockpit columns, prevented button wrapping on project cards (`minmax(365px, 1fr)`), and aligned all 5 Architecture Layer filter tiles onto one clean row in `ReportsView`.

- **2026-12-09 (core-platform-agent)**: Replaced the earlier CSS-only restyle with a full architectural UI overhaul in **Monochrome Harmony** (`#CFDBD5` Dust Grey, `#E8EDDF` Ivory, `#F5CB5C` Tuscan Sun, `#242423` Shadow Grey, `#333533` Graphite):
  - Added bundled offline typography (`@fontsource/space-grotesk`, `@fontsource/inter`, `@fontsource/jetbrains-mono` in `src/renderer/main.tsx`), geometric vector icons & brand emblem (`src/renderer/Icons.tsx`), interactive `three.js` WebGL 3D polyhedron/orbital particle telemetry (`src/renderer/ThreeHeroScene.tsx`), and an architectural boot reveal curtain (`src/renderer/SplashIntro.tsx`, click-to-skip & `prefers-reduced-motion` aware).
  - Redesigned **Audit Runner** into a split-pane workbench (left Mission Configurator & `.breaker` AI IDE prompt workbench; right segmented Attack Surface Map & Queue Explorer) and **Live Monitor** with ticking elapsed clock, sweeping progress laser, 3D telemetry mesh (`STANDBY`/`SCANNING`), animated `AgentFlow`, browser telemetry stream, and live Chromium preview (`src/renderer/App.tsx`, `AgentFlow.tsx`, `BrowserDiagnostics.tsx`, `StorefrontCheck.tsx`, `ProjectPreview.tsx`, `HomeProjectsView.tsx`, `SettingsView.tsx`).
  - Built `src/renderer/ReportsView.tsx` as a visual Outcome Donut + clickable Architecture-Layer filter bento + Master-Detail Issue Inspector separating **Issues Inspector**, **Target App Exploits**, and **Agent Errors & Skips**, powered by unified stylesheet `src/renderer/styles.css`.

- **2026-12-09 (core-platform-agent)**: Added a one-click **Copy AI IDE Prompt** and collapsible **View Prompt** preview inside Audit Runner's manifest section (`src/renderer/App.tsx`, `IDE_BREAKER_PROMPT`) that instructs Cursor/Windsurf/Copilot/Claude Code/Antigravity to generate `security_audit.breaker` matching `parseManifestYaml`'s schema (`routes`, `pages_and_forms`, `database`, `auth`, `tech_stack`) and add `security_audit.breaker` (and optionally `*.breaker`) to `.gitignore`.

- **2026-12-09 (core-platform-agent)**: Separated agent/execution issues from target app vulnerabilities and cleaned up planner/reporter fallbacks:
  - `src/shared/caseOutcomes.ts`, `src/renderer/App.tsx`, `src/core/store.ts`: added `isAgentExecutionIssue` and `splitCaseOutcomes` so Findings & Reports and `.md` exports separate **Agent / Execution Issues & Skipped Cases** from **Target App Exploits Triggered — Case Log** and display `safe / exploited / skipped-err` counts in the KPI card.
  - `src/core/agents.ts`: excluded agent executor crashes/timeouts from target security findings (`analyzeResultsAndAdapt` and `deriveFindingsFromResults`), replaced generic `"Failed expectation on ..."` titles with pattern-matched titles and remediations (`buildDeterministicFindingMeta`), normalized unsupported Designer test types (e.g. `race_condition` -> `api_security`), and ensured guessed concrete IDs (like `/api/orders/123`) no longer suppress parameterized `/api/orders/:id` coverage.

- **2026-12-09 (core-platform-agent)**: Expanded `HTTP 400` `jsonMode` fallback in `src/core/llm.ts` (`callOpenAICompatible`) to catch Groq `output_parse_failed` / `failed_generation` errors and retry automatically without `response_format: { type: 'json_object' }`, verified in `tests/core.test.ts` (`17/17`) and rebuilt into `dist-electron/main.cjs` (`247.2kb`).

- **2026-12-09 (core-platform-agent)**: Fixed the two issues surfaced in `run_1796803864517`:
  - `src/core/executors.ts`: restricted `isParameterized` detection in `ApiExecutor.executeSecurity` to pathname segments only (`rawPath.split('?')[0]`) so URL query strings like `?next=https://evil.com` are not misparsed as `:param` routes, and defaulted `recordProbe` + burst `guardedFetch` calls to `redirect: 'manual'` so external `302` open redirects report as vulnerabilities instead of throwing `NFR-1` allowlist errors.
  - `browser-check/runner.mjs`: updated `fill_submit` and deterministic `ui_security` form probes to measure newly injected `[data-qa-xss="1"]` / `#qa-hash-xss` DOM nodes (`afterCount - beforeCount`) so pre-existing persisted reviews on `/` never trigger false positives on `#search-form`.
  - Added regression coverage in `tests/core.test.ts` (`17/17`), rebuilt `dist/` + `dist-electron/`, and recreated `aether-browser-check-1`.

- **2026-12-09 (core-platform-agent)**: Upgraded all six brain/repair system prompts (`recon`, `designer`, `analyst`, `reporter` in `src/core/agents.ts`; `chaos` in `src/core/executors.ts`; JSON syntax repair in `src/core/llm.ts`) to strengthen sibling-endpoint comparison, OWASP API Top 10 hypothesis chaining, 429/generic-500/root-cause deduplication rules, data-integrity chaos reporting, and strict syntax-only JSON repair. Also scoped interactive `ui_security` DevTools actions in `src/core/browser-adapter.ts` (`filterBrowserActionsForScope`) so search/form checks stay on-target while `browser_internals` retains full unrestricted CDP probing, added unit coverage in `tests/core.test.ts`, and rebuilt `dist/` and `dist-electron/` so `GET /` security-header coverage is active.

- **2026-12-09 (core-platform-agent)**: Resolved live Groq-paced browser timeouts and redirect query gaps from `run_1796762441620`: refreshed `DockerBrowserAdapter` deadline after `browser_decision` LLM awaits and slimmed Round 2 verdict context (`src/core/browser-adapter.ts`); raised `waitForNextCommand` timeout to `90_000ms` and recorded deterministic `replay_fetch`, `fill_submit`, and `probe_dom_xss` findings directly inside `executeDevToolsAction` (`browser-check/runner.mjs`); extracted query parameters from `params.query` / `target` URLs and probed standard redirect parameters (`next`, `redirect`, `url`) in `ApiExecutor` (`src/core/executors.ts`). Re-verified `tsc --noEmit`, `15/15` unit tests, Vite/Electron production build, Docker rebuild, and live CDP DevTools verification.

- **2026-12-09 (core-platform-agent)**: Upgraded the browser agent into a multi-turn autonomous CDP Chrome DevTools pentester driven by `browser_decision`:
  - `browser-check/runner.mjs`: attached `context.newCDPSession(page)` (`Network.enable`), built `collectDevToolsSnapshot` (decoding JWT/base64 cookies & storage, listing hidden/disabled Elements, inline `scriptHints`, observed XHR/fetch APIs, security headers), implemented the interactive `/audit/:id/actions` & `/audit/:id/finish` action toolkit (`goto`, `click`, `unhide_enable`, `set_storage`, `set_cookie`, `replay_fetch`, `fill_submit`, `probe_dom_xss`, `inspect_dom`), and fixed external `302` open-redirect handling in Chromium.
  - `src/core/browser-adapter.ts` & `src/electron/main.ts` & `src/core/agents.ts`: exported `BROWSER_DECISION_PLAN_PROMPT` and `BROWSER_DECISION_JUDGE_PROMPT`, wired `llmClient` + `browser_decision` config into `createDockerBrowserAdapter`, added a 2-round plan-and-verify loop with automatic fallback to deterministic checks if LLM calls fail/rate-limit, and prevented custom LLM asset cases from suppressing `session cookie / storage: role & admin tools` in `designTestCases`.

- **2026-12-09 (core-platform-agent)**:
  - **Structured Layer Reporting & Detection Accuracy**: Added `FindingDomain` (`backend | frontend | browser | resilience | manifest`), `classifyFindingDomain`, and `FinalReport.sections` (`src/shared/types.ts`, `src/core/agents.ts`, `src/core/store.ts`, `src/renderer/App.tsx`) rendering separated Backend & API, Browser & DevTools, Frontend & UI, Infrastructure & Resilience, and Manifest sections in UI and Markdown exports. Enhanced `createGuardedFetch` (`src/core/safety.ts`, `redirect: 'manual'`), `ApiExecutor` (`src/core/executors.ts`, secret/credential scan, missing-auth-before-lookup 404 check, CORS wildcard, missing root headers, stored HTML check, path traversal, open redirect, HTTP 500/stack leak), `runLiveRecon` + `designTestCases` (`src/core/agents.ts`, template literal `/api/.../${...}` extraction, query parameter collection, multi-form + DevTools browser checks), and `browser-check/runner.mjs` (form-scoped demo sign-in, non-`HttpOnly` cookie & `localStorage` token inspection, `role=admin` / `adminTools` probing, DOM `#notice` hash XSS, `checkoutPromo` tamper verification, and multi-form DOM injection checks).
  - **AetherMart QA Expanded Benchmark (`aethermart-qa/`)**: Added 14 realistic Backend, Frontend, and Browser DevTools-exploitable flaws (6 DevTools/browser, 5 backend API, 3 frontend/UI) across `aethermart-qa/app/{seed.mjs,server.mjs,public/*}` and `security_audit.breaker` (zero spoiler hints in served files or manifest), preserving Scenarios 1–5 and documenting all expected findings + DevTools repro steps in `aethermart-qa/answer-key.md`.

- **2026-12-09 (core-platform-agent)**: Improved audit accuracy across `ApiExecutor`, Recon, Browser Runner, and Reporter:
  - `src/core/executors.ts`: switched reflection probes to markup canary `<b>aether9x</b>` (only flagging unescaped HTML markup, never escaped text), stopped misclassifying static `text/html` UI shells as unauthenticated API bypasses unless `requiresAuth` is specified, and skipped secondary probes on `405 Method Not Allowed`.
  - `src/core/agents.ts` & `src/shared/types.ts` & `src/core/orchestrator.ts`: added JS `fetch` HTTP method extraction + `405 Allow` route resolution in `runLiveRecon`, targeted `ui_security` probes at actual form `pageUrl`s in `designTestCases`, tightened Recon/Analyst prompts against false XSS/privilege-escalation/missing-route/skipped claims, and added `consolidateFindings` (+ `deriveFindingsFromResults` fallback) merging duplicate evidence keys cleanly in `compileFinalReport`.
  - `browser-check/runner.mjs`: enhanced `browser_internals` to log visible UI preview badge changes alongside `/api/admin*` enforcement and updated `ui_security` search reflection checks to fall back to `/` when search inputs sit on the storefront root.

- **2026-12-09 (core-platform-agent)**: Replaced the `0.0.0.0` Windows TCP bridge in `src/core/browser-adapter.ts` with an outbound-only Playwright `context.route` HTTP relay (`GET /audit/:id/relay-next` and `POST /audit/:id/relay-response` in `browser-check/runner.mjs`, pumped via `ctx.guardedFetch`) so Electron opens zero inbound host ports (preventing Windows Firewall "Allow access" prompts) and reports exact `ECONNREFUSED`/fetch errors. Added structured `browser_log` streaming across `browser-check/runner.mjs`, `src/core/browser-adapter.ts`, `src/shared/types.ts`, `src/core/orchestrator.ts` (retaining `level` on saved runs), `src/renderer/AgentFlow.tsx`, `src/renderer/App.tsx` (**Browser Agent Logs** panel in Live Monitor), and `src/renderer/styles.css`.
- **2026-12-09 (core-platform-agent)**: Connected audit runs directly to the running Docker Playwright container (`http://127.0.0.1:4179`): added `/audit`, `/audit/:id`, and `/audit/:id/abort` in `browser-check/runner.mjs`, implemented `createDockerBrowserAdapter()` in `src/core/browser-adapter.ts` (host loopback bridge via `host.docker.internal`, job completion polling so audits await browser execution instead of skipping, live `browser_frame` streaming, and discrete JPEG + JSON evidence capture), registered the adapter in `src/electron/main.ts`, and relaxed `browser_decision` credential gating in `src/core/orchestrator.ts` for non-LLM adapters. Verified `tsc --noEmit`, `13/13` tests, production build, rebuilt Docker image, and executed live `browser_internals` + `ui_security` cases via Chromium in Docker against `aethermart-qa`.
- Added three seeded frontend faults on the QA inspection demo page and per-fault results in Browser Diagnostics.

- Added read-only inspection checks with per-capability results to Browser Diagnostics.

- Added Browser Diagnostics to the sidebar so every project can run the fixed Chromium fixture check and inspect desktop adapter registration.

- Findings & Reports now lists failed, errored, aborted, and skipped cases with reasons alongside grouped findings. Existing saved runs support the new view and Markdown export.

- **2026-12-08 (core-platform-agent)**: Added optional audit `label` (`RunStartOptions` / `RunRecord`), `DataStore.deleteRun` and `DataStore.clearRuns` (removing orphaned artifact files), `run:delete` and `run:clearProject` IPC handlers, **Clear Monitor** / **New Audit ↗** / run switcher controls in Live Monitor & Audit Runner, and **Delete Run** / **Clear All** in Findings & Reports. Also upgraded JSON repair (`jsonMode`, inner-quote & truncation recovery) and Groq per-API-key pacing in `src/core/llm.ts`. Verified `tsc --noEmit`, `12/12` tests in `tests/core.test.ts`, and production build.
- **2026-12-08 (Codex)** Updated Live Monitor with a chronological agent flow, selectable output details, project-scoped progress and errors, and per-request model usage. New runs save their flow. Corrected the selected-project preview, allowlist editing, and Groq budget handling, and documented the remaining browser adapter gap.

- **2026-12-08**: Project cards now have an explicit Select project action. The chosen project persists across app restarts and scopes Home metrics, report choices, and the findings badge. New runs carry a project ID. Older runs are associated with projects by their saved target URL. Switching projects clears live monitor activity from the previous selection. Typecheck, build, and 8 core tests passed.

- **2026-12-08**: Added the Docker storefront check, monitor preview and dashboard styling. Type checking and production build passed. Container execution still requires verification on a host with the Docker CLI.
- **2026-12-08 (core-platform-agent)**: Redesigned the desktop UI to a light botanical sage, pure white card, deep forest (`#141e18`), and electric lime (`#bdf246`) visual system; replaced the top bar with a sleek collapsible sidebar; added the Home Projects workspace (`TargetProject` persistence, pinning, drag-and-drop & arrow reordering, grid/list layout, quick launch). Verified `tsc --noEmit`, `8/8` tests, and production build.
- **2026-12-08 (core-platform-agent)**: Implemented complete standalone Aether-Breaker Electron + React + Vite desktop platform (all core components except Browser Executor, which is cleanly slotted and documented above).

- **2026-12-10** Added the standalone VibeKiller by Dvij landing page in `vibekiller-landing`. Its 4.2-second opening uses OpenMotion project `a0d2c559-52d8-43e4-9006-b10d75e47c2c` (version 2). The page bundles the composition locally, renders a Three.js inspection stack and provides an interactive sample report. Verified the production build and Chromium checks for playback, handoff, replay, skip, model controls, report selection, mobile overflow and reduced motion.

- **2026-12-10** Rebuilt `vibekiller-landing` around the OpenMotion browser-collage and fragment-assembly motion references. The 4.4-second simulation docks its incident windows into three clickable evidence records. Scroll drives a pinned Three.js assembly through discovery, execution and review. The editable OpenMotion opening is version 4. Chromium interaction checks passed at 1440px and 390px, including replay, skip and reduced motion.
