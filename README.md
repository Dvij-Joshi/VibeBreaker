<div align="center">

<img src="build/icon.png" alt="VibeBreaker" width="72" height="72" />

<br />

`LOCAL-FIRST  ·  MULTI-AGENT SECURITY & CHAOS WORKBENCH`

# VibeBreaker

### Find the cracks. Before they find you.

**Code looks fine. Reality disagrees.**  
VibeBreaker attacks your running application locally across HTTP APIs, live Chrome DevTools, and bounded chaos faults — separating real exploitable vulnerabilities from runner noise.

<br />

[![Website](https://img.shields.io/badge/WEBSITE-vibebreaker.vercel.app-222831?style=flat-square&labelColor=FFD369)](https://vibebreaker.vercel.app)
[![Version](https://img.shields.io/badge/RELEASE-v0.1.1-222831?style=flat-square&labelColor=EEEEEE)](report.md)
[![Stack](https://img.shields.io/badge/DESKTOP-Electron%20%2B%20React%20%2B%20Docker-222831?style=flat-square&labelColor=EEEEEE)](#quick-start)
[![BYOM](https://img.shields.io/badge/MODELS-Bring%20Your%20Own%20LLM-222831?style=flat-square&labelColor=EEEEEE)](#bring-your-own-intelligence)

<br />

[Watch Explainer Video](release/vibebreaker_explainer_v3.mp4) &nbsp;·&nbsp; [Download Desktop](https://vibebreaker.vercel.app/download) &nbsp;·&nbsp; [Release Notes](report.md)

</div>

---

## 00 / Product Walkthrough

<div align="center">

<video src="release/vibebreaker_explainer_v3.mp4" controls muted playsinline width="100%"></video>

<sub><strong>2:57 Walkthrough</strong> — If your Markdown viewer does not render inline HTML5 video, <a href="release/vibebreaker_explainer_v3.mp4">open <code>release/vibebreaker_explainer_v3.mp4</code> directly</a>.</sub>

</div>

---

## 01 / The Blind Spots

AI coding tools let teams ship fast, yet fast-built apps often pass every static check while hiding runtime flaws:

| Runtime Crack | Why Static Checks Miss It | How VibeBreaker Proves It |
|---|---|---|
| **Broken Auth & IDOR** | Routes look guarded in handlers or docs, not enforced at runtime | Probes sibling endpoints, `405 Allow` headers, sequential IDs, and unauthenticated paths |
| **Client-Trusted Storage & Cookies** | UI badges and `localStorage` flags mask server trust | Modifies cookies, `localStorage`, and disabled/hidden controls inside Chrome DevTools |
| **DOM & Stored XSS** | Escaped search bars look safe while other sinks use `innerHTML` | Injects non-destructive canary nodes across `#hash` fragments, forms, and API payloads |
| **Noisy Security Reports** | Failed scanner steps blend with real app vulnerabilities | Separates **Agent / Runner Health** cleanly from verified **Backend**, **Browser**, and **Frontend** exploits |

---

## 02 / Six Agents. One Team.

Every handoff is visible in **Live Monitor**. Nothing fires against your target until you review and approve the plan.

```
[01 Recon] ──▶ [02 Test Designer] ──▶ [03 Approval Gate] ──▶ [04 Executors (API / CDP / Chaos)] ──▶ [05 Analyst] ──▶ [06 Reporter]
```

| Stage | Agent | Role | Output |
|---|---|---|---|
| `01` | **Recon Agent** | Crawls live routes, HTML forms, `405 Allow` headers, and auth boundaries | Attack surface map |
| `02` | **Test Case Designer** | Writes falsifiable checks across API, UI, DevTools internals, and chaos | Structured attack plan |
| `03` | **Approval Gate** | Pauses before execution so you can edit or revise cases in plain English | Approved run queue |
| `04` | **Swarm Executors** | Drives HTTP API probes, isolated Docker Chromium DevTools, and Toxiproxy faults | Live JPEG frames + HTTP traces |
| `05` | **Analyst Agent** | Correlates failures, strips `429` / runner noise, and runs targeted follow-ups | Triaged root causes |
| `06` | **Reporter Agent** | Ranks verified findings and optional manifest drift across layered tabs | Markdown & JSON dossiers |

---

## 03 / Safety Contracts (Built In, Not Bolted On)

- **Target Host Allowlist (`NFR-1`)** — Every HTTP probe, redirect, and browser relay call is blocked unless explicitly allowlisted.
- **Global Kill Switch (`NFR-2`)** — Aborts all active LLM calls, HTTP requests, Chromium jobs, and chaos faults immediately.
- **Rate Limiting (`NFR-3`)** — Global request cap plus per-key/model rolling-minute budgeting for Groq.
- **Dry-Run & Approval Gate** — Inspect and revise every generated test case before traffic leaves your machine.
- **Isolated Docker Chromium** — Browser & DevTools tampering runs inside a sandboxed Playwright container (`127.0.0.1:4179`), streaming live frames back to the desktop app.
- **Secret Redaction (`FR-33`)** — Strips API keys, cookies, and bearer tokens from saved logs, artifacts, and exported reports.

---

## 04 / Bring Your Own Intelligence

No SaaS gateway or vendor lock-in. Assign any provider independently per agent in **Settings & Guardrails**:

`Groq` &nbsp;·&nbsp; `Anthropic` &nbsp;·&nbsp; `OpenAI-Compatible` &nbsp;·&nbsp; `Ollama` &nbsp;·&nbsp; `vLLM`

---

## Quick Start

### Option A — Windows Desktop App

1. Download the installer from **[vibebreaker.vercel.app](https://vibebreaker.vercel.app/download)** (or build locally with `npm run dist:win`).
2. Start **Docker Desktop** (required for isolated Chromium DevTools execution and **Browser Diagnostics**).
3. Open **Settings**, configure your LLM provider(s) (or copy Recon's config to all 6 agents), and save.
4. Create a target project, verify or authorize its host in the allowlist, and click **Launch Audit Run**.

### Option B — Run From Source

**Requirements:** Node.js 20+, npm, and Docker Desktop (for Chromium browser & DevTools testing).

```bash
# 1. Install dependencies
npm install

# 2. Start the Electron + Vite development workbench
npm run dev

# 3. Run typecheck & unit tests
npm run typecheck
npm test

# 4. Build versioned Windows installer & portable executable into release/
npm run dist:win
```

---

## Project Structure

```text
├── src/
│   ├── core/            # Orchestrator, 6 agents, LLM client, API/Chaos executors, safety & store
│   ├── electron/        # Main process, preload IPC bridge, Docker Chromium lifecycle
│   ├── renderer/        # React UI (Home Projects, Audit Runner, Live Monitor, Diagnostics, Reports, Settings)
│   └── shared/          # Shared TypeScript contracts & case outcome helpers
├── browser-check/       # Isolated Playwright Docker container & DevTools action runner
├── new-landing-page/    # Product landing site & Terms/Download flow
├── build/               # Desktop app icons
├── tests/               # Core safety, orchestrator, LLM, and browser adapter test suite
├── compose.yaml         # Isolated Chromium runner container definition
└── report.md            # Version-by-version release & fix log
```

---

## Versioning & Changelog

Release fixes and versioned Windows installers are tracked in **[report.md](report.md)**.

<div align="center">

<br />

**Break it here. Not out there.**  
[vibebreaker.vercel.app](https://vibebreaker.vercel.app) &nbsp;·&nbsp; [Dvij-Joshi/VibeBreaker](https://github.com/Dvij-Joshi/VibeBreaker)

</div>
