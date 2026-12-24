export type Agent = { n: string; t: string; d: string; err: string; x: number; y: number; sx: string; sy: string; sr: string; items: string[]; log: string[] };

// Hero graph: x/y are % positions; sx/sy/sr are where each node starts as a production error.
export const agents: Agent[] = [
  { n: "01", t: "Recon", d: "Maps your app's surface", err: "500 · /api/orders crashed", x: 8, y: 30, sx: "18vw", sy: "-34vh", sr: "-8deg",
    items: ["API endpoints", "Routes & forms", "Auth boundaries", "OpenAPI + browser discovery"], log: ["GET /openapi.json  200", "found 42 routes · 7 forms", "auth boundary: /admin/*"] },
  { n: "02", t: "Test Designer", d: "Turns the map into a plan", err: "/admin reachable without auth", x: 30, y: 70, sx: "40vw", sy: "-48vh", sr: "6deg",
    items: ["Scenarios by category", "Expected behavior", "Verification criteria"], log: ["drafted 64 test cases", "categories: api · browser · chaos"] },
  { n: "03", t: "Human Review", d: "You approve before anything runs", err: "Token leaked in localStorage", x: 50, y: 22, sx: "-30vw", sy: "8vh", sr: "-5deg",
    items: ["Inspect cases", "Remove scenarios", "Request revisions", "Approve plan"], log: ["awaiting approval…", "✓ 58 approved · 6 removed"] },
  { n: "04", t: "Executors", d: "API · Browser · Chaos", err: "payments-db timeout · 30s", x: 70, y: 70, sx: "-46vw", sy: "-40vh", sr: "9deg",
    items: ["API validation & load", "Isolated Chromium", "Bounded fault simulation"], log: ["api: 212 req · p95 180ms", "browser: cookie flags checked", "chaos: +400ms latency on redis"] },
  { n: "05", t: "Analyst", d: "Separates real bugs from noise", err: "CORS * on /api/user", x: 90, y: 30, sx: "-12vw", sy: "28vh", sr: "-10deg",
    items: ["Correlates metrics", "Flags false positives", "Root-cause hypotheses"], log: ["3 issues correlated", "2 marked infra noise"] },
  { n: "06", t: "Reporter", d: "Evidence you can act on", err: "No rate limit on /login", x: 50, y: 84, sx: "-4vw", sy: "-82vh", sr: "4deg",
    items: ["Severity & confidence", "Remediation", "Run-vs-run diff"], log: ["report.md · report.json · report.pdf", "regressions: 0 · fixed: 4"] },
];

export const noise = [
  ["Uncaught TypeError: cannot read 'user'", 6, 12], ["502 Bad Gateway", 74, 8], ["SQLSTATE[42601] syntax error", 58, 40],
  ["ECONNRESET redis:6379", 14, 62], ["Session cookie missing HttpOnly", 70, 52], ["PROD DOWN · 37 alerts", 36, 4],
  ["Unvalidated redirect → evil.example", 4, 86], ["Dependency CVE · severity high", 62, 84], ["Rate limit exceeded · 429", 82, 26],
  ["Stack trace exposed to client", 28, 46],
] as const;

export const proof = ["Bring your own models", "Built-in safety controls", "Evidence-based findings"];

export const problems = [
  { t: "Real traffic, not happy paths", d: "Vibe-coded apps pass manual clicks with one user, yet crash DB pools, fail under Slow 3G double-clicks, or skip auth on live sibling routes." },
  { t: "Browser-level visibility", d: "Storage, cookies, client flags and DOM sinks inspected inside isolated Chromium DevTools alongside Lighthouse checks." },
  { t: "Proof you can fix", d: "Reproducible HTTP traces, network latency charts, and concrete fixes kept apart from runner noise." },
];

export const deep = [
  { tag: "Browser inspection", t: "See your app through the browser's eyes.", items: ["Playwright + DevTools Protocol", "Cookie & storage inspection", "Lighthouse Core Web Vitals & CSP"], code: "cookie session  HttpOnly ✓  Secure ✓  SameSite=Lax" },
  { tag: "Real-environment load", t: "Simulate Fiber, 4G, Slow 3G & traffic spikes.", items: ["AI shopper journeys via Locust", "4-tier Toxiproxy throttling & packet drops", "Playwright Slow-3G double-submit detection"], code: "launch_spike · 150 VUs · Slow-3G p95 1.4s · DB pool 503" },
  { tag: "Developer control", t: "Automation without losing control.", items: ["Editable plans", "Per-scenario approval", "Full history"], code: "plan v3 · 58/64 approved · awaiting you" },
  { tag: "Blueprint verification", t: "Docs & features that match reality.", items: ["security_audit.breaker (YAML features & workflows)", "Expected vs observed boundaries", "Prompts for Cursor, Claude Code, Windsurf"], code: "/admin  expected: auth  observed: auth ✓" },
  { tag: "Bounded chaos", t: "What happens when dependencies fail?", items: ["Latency & outages via Toxiproxy", "Prometheus /metrics & container RAM telemetry", "Auto rollback"], code: "redis +400ms · 60s window · recovered ✓" },
  { tag: "Findings & history", t: "Sessions become improvements.", items: ["Severity + confidence", "Run-to-run diff", "Markdown · JSON · PDF"], code: "run #14 vs #13  fixed 4  new 0" },
];

export const safety = ["Target allowlist", "Emergency stop", "Request limits", "Dry-run mode", "Isolated browser", "Secrets redacted"];

export const providers = ["Groq", "Anthropic", "OpenAI-compatible", "Ollama", "vLLM"];

export const faq = [
  { q: "How do I test a vibe-coded website in a real environment before deploying?", a: "Run your app locally alongside VibeBreaker to test it under realistic traffic spikes (40 to 320 virtual users via Locust), real network conditions (Fiber, 4G, Slow 3G, and packet loss via Toxiproxy), isolated Chrome DevTools inspection, Lighthouse Core Web Vitals, and API authorization checks without touching production." },
  { q: "Does VibeBreaker simulate slow internet speeds and concurrent users?", a: "Yes. VibeBreaker pairs Toxiproxy network profiles (10ms Fiber, 100ms 4G, 400ms Slow 3G, and flaky drops) with Locust user journeys and a Playwright Slow-3G browser probe to catch duplicate checkout submits, race conditions, and database pool exhaustion before real users hit your site." },
  { q: "How do I fix security bugs in a vibe-coded website?", a: "Start your app locally and probe its live routes, cookies, localStorage, and API authorization boundaries instead of relying only on code reviews. VibeBreaker automates that workflow across six agents and gives you concrete HTTP traces and fixes you can paste back into Cursor, Claude Code, or Lovable." },
  { q: "Why do apps built with Cursor, Lovable, Bolt, or Replit fail at runtime?", a: "AI generators optimize one file or feature at a time, often leaving unauthenticated sibling routes, sequential IDOR bugs, tokens in localStorage, non-HttpOnly cookies, race conditions under load, or DOM XSS sinks that static checks never catch." },
  { q: "Does it upload my code or reports?", a: "No. Everything runs and is stored locally. It only talks to the targets and model providers you configure." },
  { q: "Do I need a security manifest?", a: "No, live discovery works out of the box on any URL. Attaching security_audit.breaker adds full awareness of unlinked APIs, product features, roles, and multi-step workflows so business logic can be tested too." },
  { q: "Why does browser testing use Docker?", a: "To keep automated sessions isolated from your own desktop browser." },
  { q: "Can it hit production by accident?", a: "It only tests hosts and ports on your allowlist, and redirects are checked against it." },
  { q: "Which models are supported?", a: "Groq, Anthropic, OpenAI-compatible endpoints, Ollama and vLLM (with a separate model per agent if you like)." },
  { q: "Is it a replacement for security tools?", a: "No. It complements established tools with one transparent multi-agent workflow." },
];

export const fixGuideSteps = [
  {
    n: "01",
    title: "Enforce server-side authentication across sibling endpoints",
    symptom: "Main collection routes return 401, while sibling paths like GET /api/orders/:id, /api/admin/audit-log, /api/internal/config, or POST /api/profile/update return 200 without auth.",
    fix: "Apply authentication and role middleware centrally at router registration, deny by default, and return 401/403 before executing any database lookup.",
    probe: "GET /api/internal/config → requireAdmin middleware missing (HTTP 200)",
  },
  {
    n: "02",
    title: "Close sequential IDOR / Broken Object-Level Authorization (BOLA)",
    symptom: "Incrementing /api/orders/1 to /api/orders/2 or swapping record IDs returns another customer's order history or private account data.",
    fix: "Scope every query strictly by verified session identity (WHERE id = ? AND user_id = req.user.id) instead of trusting client-supplied IDs.",
    probe: "GET /api/orders/1 vs /2 → sibling identifiers leaked across identities",
  },
  {
    n: "03",
    title: "Move auth tokens out of localStorage into HttpOnly cookies",
    symptom: "AI-generated frontends often persist JWTs or apiTokens in localStorage.authToken or JS-readable cookies without the HttpOnly flag.",
    fix: "Issue opaque or signed sessions via Set-Cookie with HttpOnly, SameSite=Lax (or Strict), and Secure flags so client scripts and DevTools XSS cannot steal tokens.",
    probe: "localStorage.authToken & non-HttpOnly cookie exposed to DOM",
  },
  {
    n: "04",
    title: "Stop trusting client cookies, feature flags, and checkout totals",
    symptom: "Setting role=admin, X-Role: admin, localStorage.adminTools='1', or submitting manipulated discountPercent/totalOverride payloads grants admin data or arbitrary prices.",
    fix: "Compute permissions, role entitlements, and final pricing purely server-side from verified database state on every request.",
    probe: "DevTools role & checkoutPromo tampering accepted with HTTP 200",
  },
  {
    n: "05",
    title: "Replace innerHTML sinks on #hash banners, forms, and reviews",
    symptom: "Search bars may be escaped while review feeds, URL #notice fragments, or support forms render raw HTML via innerHTML or unencoded server templates.",
    fix: "Render user input via textContent or framework auto-escaping, HTML-encode reflected server parameters, and deploy a strict Content-Security-Policy header.",
    probe: "URL #notice fragment & POST /api/reviews injected live DOM nodes",
  },
  {
    n: "06",
    title: "Contain file paths, sanitize 500 stack traces, and validate redirects",
    symptom: "Query params like ?file=../seed.mjs expose server source, unhandled errors dump stack traces, and /redirect?next=https://... forwards users off-origin.",
    fix: "Resolve and verify strict root-directory prefix containment before reading files, strip stack traces in responses, and restrict redirects to same-origin paths.",
    probe: "GET /api/receipt?file=../seed.mjs → source file read (HTTP 200)",
  },
  {
    n: "07",
    title: "Stress-test concurrency, DB pools, and Slow-3G double submits",
    symptom: "Apps built on SQLite, JSON stores, or unguarded fetch handlers accept negative transfers, oversell coupons under parallel requests, return 503 pool errors under traffic spikes, or fire duplicate POSTs on Slow 3G.",
    fix: "Add atomic mutex/transaction locking on inventory and wallet updates, reject negative/client-trusted totals server-side, rate-limit sensitive routes with HTTP 429, and disable submit buttons while requests are in flight.",
    probe: "Locust Launch Spike (150 VUs) + Slow-3G Toxiproxy → DB pool 503 & duplicate POST",
  },
  {
    n: "08",
    title: "Verify every fix live with VibeBreaker before deploying",
    symptom: "Manually clicking happy paths misses regression bugs when prompts rewrite backend or frontend handlers later.",
    fix: "Run VibeBreaker against your localhost build, review the generated test plan, export reproducible traces to paste into your AI editor, and re-run to confirm fixed findings.",
    probe: "run #2 vs #1 → Backend 0 · Browser 0 · Frontend 0",
  },
] as const;

export const landing = {
  eyebrow: "REAL-ENVIRONMENT QA & SECURITY TESTING",
  headline: "Find the cracks.",
  headlineEnd: "Before they find you.",
  description: "Test vibe-coded websites built with Cursor, Lovable, Bolt, or Replit against real traffic spikes, Slow 3G networks, Chrome DevTools tampering, and runtime vulnerabilities—locally on your machine.",
  introTitle: "Something slipped through.",
  introFixed: "Let’s put things in order.",
  architectureTitle: "Different minds.\nOne mission.",
  capabilitiesTitle: "Not just a finding.\nThe whole picture.",
  safetyTitle: "Your app.\nYour rules.",
  downloadTitle: "Break it here.\nNot out there.",
  github: "https://github.com/Dvij-Joshi/VibeBreaker",
  downloadUrl: "https://github.com/Dvij-Joshi/VibeBreaker/releases/download/Version_2.0.0/VibeBreaker.Setup.2.0.0.exe",
};
export const stages = ["Discover", "Design", "Approve", "Execute", "Understand", "Report"];
export const colophonRules = [
  ["An engineering field guide", "Paper-grey, charcoal ink and warm yellow. No gradients, glass, or decorative card grids."],
  ["Agents with character", "Each agent has its own geometric symbol. The workflow is a connected system, not a collection of boxes."],
  ["Motion with a purpose", "Errors become agents in the opening. As you scroll, the workflow follows the hand-off from discovery to reporting."],
  ["Always readable", "Real HTML, fluid typography and a complete, still page for visitors who prefer reduced motion."],
];

// Terms text supplied verbatim by the owner; "## " lines are section headings, "- " lines are list items.
export const termsTitle = "Terms and Conditions — VibeKiller by Dvij";
export const termsUpdated = "Last Updated: December 10, 2026";
export const terms = `By downloading, installing, or running VibeKiller by Dvij (“VibeKiller”, “the Software”), you agree to be bound by these Terms and Conditions. If you do not agree, do not download or use the Software.
## 1. Authorized Use Only (Strict Scope & Host Allowlist)
VibeKiller is an autonomous security, browser inspection, and chaos engineering workbench designed exclusively for testing applications, APIs, and infrastructure that you own or have explicit written authorization to test (such as localhost, local Docker environments, or authorized staging servers).
You agree that you will NOT use VibeKiller to:
- Probe, fuzz, scrape, exploit, or inject latency/faults into any third-party website, API, or production system without prior written permission from the system owner.
- Bypass rate limits, access controls, or anti-bot mechanisms on systems you do not control.
- Conduct denial-of-service attacks, unauthorized data exfiltration, or any activity that violates applicable local, national, or international laws (including computer misuse and anti-hacking statutes).
You are solely responsible for verifying that every target URL configured in your host allowlist is authorized for active testing.
## 2. Nature of Automated Security & Chaos Testing
VibeKiller executes real HTTP requests, headless Chrome DevTools Protocol (CDP) actions (including cookie, localStorage, and DOM inspection/manipulation), and bounded fault-injection tests (such as Toxiproxy latency spikes and simulated service resets).
- Potential for Side Effects: Even when using Dry-Run planning, Human Approval Gates, or bounded fault caps, active testing can mutate test databases, trigger alerts, create test records, or temporarily degrade staging services.
- User Responsibility: You are responsible for backing up data, isolating test databases, and reviewing proposed test cases at the Approval Gate before execution.
## 3. Bring Your Own Model (BYOM) & Third-Party Providers
VibeKiller operates locally on your machine with zero proprietary cloud gateway dependency. When you configure third-party or local LLM providers (such as Groq, Anthropic, OpenAI-compatible endpoints, or Ollama):
- Your prompts, observed route schemas, redacted HTTP/DOM snippets, and agent traces may be transmitted directly to the endpoint you configure.
- You are responsible for complying with your chosen AI provider’s terms of service, rate limits, billing, and data-privacy policies, as well as securing your own API keys.
## 4. Local Artifacts, Redaction & Intellectual Property
- Your Outputs: You retain full ownership of all audit reports (.md, .json), security_audit.breaker manifests, and evidence logs generated by VibeKiller on your machine.
- Redaction Disclaimer: While VibeKiller includes automatic credential/token redaction patterns for generated exports, you are responsible for reviewing exported reports before sharing them externally to ensure no sensitive secrets, PII, or proprietary payloads remain.
- Software Ownership: All rights, title, and interest in VibeKiller’s source code, branding, UI, and documentation remain with Dvij (unless otherwise licensed under an accompanying open-source or commercial license).
## 5. No Security Guarantee (Disclaimer of Warranties)
VibeKiller is provided “AS IS” and “AS AVAILABLE”, without warranty of any kind, express or implied, including merchantability, fitness for a particular purpose, or non-infringement.
Passing a VibeKiller audit or achieving zero reported contradictions in security_audit.breaker does not guarantee that your application is free from vulnerabilities, zero-day exploits, or production outages.
Automated agents (including LLM-assisted Recon, Designer, Browser Decision, Analyst, and Reporter roles) may produce false positives, miss edge cases, or fail to execute certain browser flows.
## 6. Limitation of Liability
To the maximum extent permitted by law, Dvij and any contributors shall not be liable for any direct, indirect, incidental, consequential, or special damages—including loss of data, revenue, uptime, or reputational harm—arising from:
- Authorized or unauthorized use or misuse of VibeKiller against any target system;
- Service disruptions caused by chaos fault injection, load tests, or browser automation;
- Actions taken (or not taken) based on VibeKiller reports or remediation suggestions.
## 7. Updates & Termination
Features, default safety caps, and prompt pipelines may change in future releases. Your license to use VibeKiller terminates automatically if you breach Section 1 (Authorized Use Only), upon which you must cease all use and delete copies of the Software.
## 8. Acceptance
By clicking Download or launching VibeKiller by Dvij, you confirm that you have read these Terms and Conditions, hold proper authorization for every target you test, and accept full responsibility for your audit runs.`;
