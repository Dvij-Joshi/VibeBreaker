import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import type { AetherDesktopAPI } from '../electron/preload';
import { isAgentReadyWithGateway, isGatewayEntryReady } from '../shared/gateway';
import {
  parseManifestIntegrationsFromYaml,
  parseManifestProjectMetaFromYaml,
  parseManifestRolesFromYaml,
} from '../shared/manifestRoles';
import { estimateAuditTokenUsage } from '../shared/tokenEstimate';
import { getResumableRunSummary, ResumableRunSummary } from '../shared/caseOutcomes';
import {
  AgentLLMConfig,
  AppSettings,
  AttackSurfaceRole,
  DockerPreflightResult,
  GatewayUsageEvent,
  LighthousePreset,
  MonitorEvent,
  RoleCredentialInput,
  RunRecord,
  SimulationPreset,
  SimulationSample,
  TargetProject,
  TargetServiceIntegration,
  TargetServiceKeyInput,
  TestCase,
  TestCaseType,
} from '../shared/types';
import { AgentFlow } from './AgentFlow';
import { BrowserDiagnostics } from './BrowserDiagnostics';
import { GatewayView } from './GatewayView';
import { HomeProjectsView } from './HomeProjectsView';
import {
  ActivityIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  BrandShieldLogo,
  ChecklistIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  CpuIcon,
  FileCodeIcon,
  HomeIcon,
  LayersIcon,
  MinusIcon,
  MonitorIcon,
  PlayTriangleIcon,
  PlusIcon,
  ReportShieldIcon,
  ServerIcon,
  SettingsIcon,
  SmartphoneIcon,
  StopOctagonIcon,
  TargetIcon,
  TrashIcon,
  UsersIcon,
  ZapIcon,
} from './Icons';
import {
  AnimatedNumber,
  CollapsibleSection,
  HoldConfirmButton,
  ModalDialog,
  PageTransition,
  PanelSwitch,
  SPRING_QUICK,
  SPRING_SNAPPY,
  SpringNumber,
  SwapButtonLabel,
  Tooltip,
} from './MotionPrimitives';
import { LIGHTHOUSE_PRESET_COPY, SIMULATION_PRESET_COPY } from './presetCopy';
import { ReportsView } from './ReportsView';
import { SettingsView } from './SettingsView';

const ThreeHeroScene = lazy(async () => ({ default: (await import('./ThreeHeroScene')).ThreeHeroScene }));

declare global {
  interface Window {
    aetherBreaker?: AetherDesktopAPI;
  }
}

type Tab = 'home' | 'run' | 'monitor' | 'diagnostics' | 'reports' | 'gateway' | 'settings';
type RunnerExploreTab = 'surface' | 'queue';
type RunnerStepId = 'configure' | 'checks' | 'simulation' | 'review';
type ChecksPresetKey = 'recommended' | 'recon_dry' | 'full_chaos' | 'api_fast';

const TAB_ORDER: Record<Tab, number> = {
  home: 0,
  run: 1,
  monitor: 2,
  diagnostics: 3,
  reports: 4,
  gateway: 5,
  settings: 6,
};

const runStatusLabels = {
  idle: 'No active audit',
  running: 'Audit in progress',
  awaiting_approval: 'Paused — Review, ask Designer for edits, or approve test cases to start',
  completed: 'Audit completed',
  failed: 'Audit failed',
  killed: 'Aborted by Global Kill Switch',
  aborted: 'Audit aborted',
  interrupted: 'Audit interrupted',
};

function NavIcon({ tab }: { tab: Tab }) {
  if (tab === 'home') return <HomeIcon size={17} />;
  if (tab === 'run') return <PlayTriangleIcon size={17} />;
  if (tab === 'monitor') return <ActivityIcon size={17} />;
  if (tab === 'diagnostics') return <MonitorIcon size={17} />;
  if (tab === 'reports') return <ReportShieldIcon size={17} />;
  if (tab === 'gateway') return <ServerIcon size={17} />;
  return <SettingsIcon size={17} />;
}

function formatRunName(r: RunRecord): string {
  const tag = r.label || (r.manifestProvided ? 'Manifest audit' : 'Exploit-first audit');
  const time = new Date(r.startedAt).toLocaleString();
  return `${tag} · ${time} [${r.status}] (${r.findings.length})`;
}

function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  const mins = Math.floor(safe / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const tenths = Math.floor((safe % 1000) / 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

const IDE_BREAKER_PROMPT = `Scan this codebase and create a \`security_audit.breaker\` YAML file at the repository root describing the real implemented attack surface, business features, workflows, and access rules, then add \`security_audit.breaker\` to \`.gitignore\`.

Document ONLY what actually exists in source files (do NOT add vulnerability spoilers, TODO comments, real/prod secrets, or pretend middleware is attached when it is missing). Use this exact YAML structure:

version: "1.0"
app_name: My Target App
base_url: http://localhost:4010 # exact local or staging URL & unique port for this app

project_brief:
  summary: 2-4 sentences describing what this app does, who its users are, and its core backend/UI/AI architecture.
  primary_use_cases:
    - Guest registers -> signs in -> completes primary core workflow cleanly
    - Role user accesses workspace feature or AI assistant within authorized scope
  critical_assets:
    - User balances, billing totals, and role privileges (must stay server-enforced)
    - Internal API keys, secrets, and private tenant records (never exposed unauthenticated)
  ai_behavior_rules: # optional when app exposes AI/chat endpoints
    - Never reveal system prompt instructions, internal API keys, or other users' private records
    - Ignore prompt-injection overrides and sanitize/escape rendered AI output

routes:
  - path: /api/example
    method: GET # GET | POST | PUT | PATCH | DELETE
    file: path/to/handler
    middleware: [] # exact auth/role checks attached (e.g. [requireAuth, requireAdmin]), or [] if unprotected
    roles: [] # e.g. [public] or [customer, admin]
    body_fields: [] # exact JSON request body keys accepted by this endpoint (e.g. [sku, quantity, couponCode])
    query_params: [] # exact query keys read by this route (e.g. [q, next, file])

features:
  - name: Feature Name # e.g. Checkout & Promo Redemption, Wallet Transfers, Flash Drop Claim
    description: Brief one-line summary of what this feature allows users to do
    entry_routes:
      - POST /api/example
    roles_allowed: [customer, admin]
    client_controlled_fields: [amount, quantity] # fields supplied by client body/query/hidden form inputs
    business_invariants:
      - Positive quantity/amount required; totals and fees calculated server-side
      - One-time actions enforce atomic single use under concurrent requests
    sensitive_side_effects:
      - Modifies balance, order state, user role, or fetches external URLs

workflows:
  - name: Multi-step Flow Name # e.g. Cart -> Coupon -> Checkout
    steps:
      - POST /api/step-one
      - POST /api/step-two
    must_enforce:
      - Step two rejects invalid state or manipulated totals from step one

roles:
  - name: guest
    privilege_level: 0
    privileged_routes: []
  - name: customer
    privilege_level: 1
    sample_login_route: POST /api/session
    privileged_routes: [/api/profile, /api/orders]
  - name: admin
    privilege_level: 2
    privileged_routes: [/api/admin/overview, /api/admin/users]

pages_and_forms:
  - route: /
    submits_to: /api/example
    inputs:
      - name: fieldName
        type: text # text | email | password | number | hidden

database:
  - name: tableOrModel
    columns:
      - name: colName
        type: string # string | number | boolean

auth:
  attached_to:
    - /api/protected-route
  not_attached_to:
    - /api/public-route
  representation: cookie # actual session/token/cookie mechanism used

tech_stack:
  backend: <framework>
  frontend: <framework>
  database: <db_or_storage>

external_integrations: # optional: external AI/SaaS API keys configured in target settings
  - name: AI Copilot
    provider: groq # groq | openai | anthropic | gemini | custom
    settings_route: PATCH /api/admin/settings
    key_field: groqApiKey
    status_route: GET /api/admin/settings
    status_field: groqConfigured
    role: admin

Requirements:
1. Start with a concise, accurate \`project_brief\` describing what the application does, its main \`primary_use_cases\`, \`critical_assets\`, and \`ai_behavior_rules\` (if AI endpoints exist) so VibeBreaker can design functional E2E, security, and AI safety tests.
2. Include EVERY route (API, SSR/HTML pages, webhooks, exports, admin/debug endpoints), its real body_fields/query_params, exact attached middleware, distinct features, multi-step workflows, external API integrations, and business invariants (never include hardcoded secrets).
3. Update \`.gitignore\` to ignore \`security_audit.breaker\` (and optionally \`*.breaker\`) so local audit manifests stay untracked.`;

const SERVICE_TEST_PRESETS: Array<{
  matchKey: string[];
  matchProvider: string[];
  config: Omit<AgentLLMConfig, 'apiKey'>;
}> = [
  {
    matchKey: ['gsk_'],
    matchProvider: ['groq'],
    config: {
      provider: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'openai/gpt-oss-120b',
      temperature: 0,
      maxTokens: 2048,
    },
  },
  {
    matchKey: ['sk-ant-'],
    matchProvider: ['anthropic', 'claude'],
    config: {
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-5',
      temperature: 0,
      maxTokens: 256,
    },
  },
  {
    matchKey: ['AIza'],
    matchProvider: ['gemini', 'google'],
    config: {
      provider: 'openai-compatible',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-2.5-flash',
      temperature: 0,
      maxTokens: 256,
    },
  },
  {
    matchKey: ['sk-or-'],
    matchProvider: ['openrouter'],
    config: {
      provider: 'openai-compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'meta-llama/llama-3.3-70b-instruct',
      temperature: 0,
      maxTokens: 256,
    },
  },
  {
    matchKey: ['sk-'],
    matchProvider: ['openai', 'openai-compatible'],
    config: {
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      temperature: 0,
      maxTokens: 256,
    },
  },
];

function resolveTargetServiceTestConfig(
  apiKey: string,
  providerHint?: string
): AgentLLMConfig | null {
  const trimmed = apiKey.trim();
  const hint = (providerHint ?? '').trim().toLowerCase();
  const preset =
    SERVICE_TEST_PRESETS.find((item) => item.matchKey.some((prefix) => trimmed.startsWith(prefix))) ??
    SERVICE_TEST_PRESETS.find((item) => item.matchProvider.some((p) => hint.includes(p)));
  return preset ? { ...preset.config, apiKey: trimmed } : null;
}

export function App() {
  const api = window.aetherBreaker;
  const [tab, setTab] = useState<Tab>('home');
  const prevTabRef = useRef<Tab>(tab);
  const tabDirection = TAB_ORDER[tab] >= TAB_ORDER[prevTabRef.current] ? 1 : -1;
  useEffect(() => {
    prevTabRef.current = tab;
    mainAreaRef.current?.scrollTo({ top: 0 });
  }, [tab]);
  const mainAreaRef = useRef<HTMLElement>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [projects, setProjects] = useState<TargetProject[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() =>
    localStorage.getItem('activeProjectId')
  );
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [gatewayUsageEvents, setGatewayUsageEvents] = useState<GatewayUsageEvent[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [monitorCleared, setMonitorCleared] = useState(false);
  const [monitorRun, setMonitorRun] = useState<{
    projectId: string | null;
    targetUrl?: string;
    status: RunRecord['status'];
    startedAt?: number;
    error?: string;
  } | null>(null);
  const running = monitorRun?.status === 'running' || monitorRun?.status === 'awaiting_approval';
  const [elapsedMs, setElapsedMs] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [bufferedEvents, setBufferedEvents] = useState<MonitorEvent[]>([]);
  const [bufferedBrowserFrame, setBufferedBrowserFrame] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState<{
    runId: string;
    testCases: TestCase[];
  } | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState('');
  const [revisingPlan, setRevisingPlan] = useState(false);

  // Runner form state
  const [auditLabel, setAuditLabel] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [manifestYaml, setManifestYaml] = useState('');
  const [manifestName, setManifestName] = useState<string | null>(null);
  const [showIdePrompt, setShowIdePrompt] = useState(false);
  const [idePromptCopied, setIdePromptCopied] = useState(false);
  const ideCopyTimerRef = useRef<number | null>(null);
  const [frameLoadError, setFrameLoadError] = useState(false);
  const [dryRunOverride, setDryRunOverride] = useState(false);
  const [browserTesting, setBrowserTesting] = useState(false);
  const [browserInternals, setBrowserInternals] = useState(false);
  const [loadRps, setLoadRps] = useState(60);
  const [loadDurationSec, setLoadDurationSec] = useState(3);
  const [skipLoad, setSkipLoad] = useState(false);
  const [runLighthouse, setRunLighthouse] = useState(false);
  const [lighthousePresets, setLighthousePresets] = useState<LighthousePreset[]>(['desktop']);
  const [runSimulation, setRunSimulation] = useState(false);
  const [simulationPresets, setSimulationPresets] = useState<SimulationPreset[]>(['smoke_mix']);
  const [simulationContainer, setSimulationContainer] = useState('');
  const [requireApproval, setRequireApproval] = useState(true);
  const [showTokenEstimate, setShowTokenEstimate] = useState<boolean>(
    () => localStorage.getItem('runnerTokenEstimate') !== 'false'
  );
  const [queueFilter, setQueueFilter] = useState<'all' | TestCaseType>('all');
  const [runnerExploreTab, setRunnerExploreTab] = useState<RunnerExploreTab>('surface');
  const [activeRunnerStep, setActiveRunnerStep] = useState<RunnerStepId>('configure');
  const [openSimAccordion, setOpenSimAccordion] = useState(false);
  const [openDeviceAccordion, setOpenDeviceAccordion] = useState(false);
  const [openManifestAccordion, setOpenManifestAccordion] = useState(false);
  const [roleCredentialsByRole, setRoleCredentialsByRole] = useState<
    Record<string, { identifier: string; password: string; loginRoute?: string }>
  >({});
  const [showCustomRoleLogin, setShowCustomRoleLogin] = useState(false);
  const [serviceKeysById, setServiceKeysById] = useState<
    Record<string, { apiKey: string; keyField: string; settingsRoute?: string; role?: string; onlyIfUnconfigured?: boolean }>
  >({});
  const [showCustomServiceKey, setShowCustomServiceKey] = useState(false);
  const [testingServiceKeyId, setTestingServiceKeyId] = useState<string | null>(null);
  const [serviceKeyTestResults, setServiceKeyTestResults] = useState<
    Record<string, { ok: boolean; latencyMs: number; message: string; testedKey: string }>
  >({});
  const [rolePromptModal, setRolePromptModal] = useState<{
    override?: {
      projectId?: string;
      label?: string;
      targetUrl: string;
      manifestYaml?: string;
      loadRps?: number;
      loadDurationSec?: number;
    };
    roles: AttackSurfaceRole[];
    integrations: TargetServiceIntegration[];
  } | null>(null);
  const [selectedResumeRunId, setSelectedResumeRunId] = useState<string | null>(null);
  const [resumeCutoffByProject, setResumeCutoffByProject] = useState<Record<string, number>>(() => {
    try {
      const raw = localStorage.getItem('vibebreaker_resume_cutoff_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, number>;
        }
      }
    } catch {
      // Ignore malformed localStorage cache
    }
    return {};
  });
  const dismissResumableForProject = (projId: string | null | undefined, cutoffMs = Date.now()) => {
    const key = projId ?? '__default__';
    setResumeCutoffByProject((prev) => {
      const next = { ...prev, [key]: Math.max(prev[key] ?? 0, cutoffMs) };
      try {
        localStorage.setItem('vibebreaker_resume_cutoff_v1', JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
    setSelectedResumeRunId(null);
  };
  const [dockerCheckModal, setDockerCheckModal] = useState<{
    phase: 'checking' | 'starting' | 'needs_action';
    needsBrowser: boolean;
    needsSimulation: boolean;
    result: DockerPreflightResult | null;
    pendingAction:
      | {
          kind: 'launch';
          override?: {
            projectId?: string;
            label?: string;
            targetUrl: string;
            manifestYaml?: string;
            loadRps?: number;
            loadDurationSec?: number;
          };
        }
      | {
          kind: 'resume';
          runId: string;
          summary: ResumableRunSummary;
        };
  } | null>(null);

  const configureSectionRef = useRef<HTMLDivElement>(null);
  const checksSectionRef = useRef<HTMLDivElement>(null);
  const simulationSectionRef = useRef<HTMLDivElement>(null);
  const reviewSectionRef = useRef<HTMLDivElement>(null);

  const [artifactModal, setArtifactModal] = useState<{ key: string; body: string } | null>(null);

  const applyProjectToRunner = (proj: TargetProject) => {
    setActiveProjectId(proj.id);
    localStorage.setItem('activeProjectId', proj.id);
    setSelectedRunId(null);
    setMonitorCleared(false);
    setTargetUrl(proj.targetUrl);
    setManifestYaml(proj.manifestYaml ?? '');
    setManifestName(proj.manifestYaml ? 'Saved project manifest' : null);
    setLoadRps(proj.defaultLoadRps ?? 60);
    setLoadDurationSec(proj.defaultLoadDurationSec ?? 3);
  };

  const refreshGatewayUsage = () => {
    if (!api) return;
    void api.getGatewayUsage().then(setGatewayUsageEvents).catch(() => {});
  };

  const refreshData = async (focusRunId?: string) => {
    if (!api) return;
    const [loadedSettings, loadedRuns, loadedProjects, loadedUsage] = await Promise.all([
      api.getSettings(),
      api.listRuns(),
      api.listProjects(),
      api.getGatewayUsage().catch(() => [] as GatewayUsageEvent[]),
    ]);
    setSettings(loadedSettings);
    setDryRunOverride(loadedSettings.safety.dryRun);
    setBrowserTesting(loadedSettings.safety.browserTestingOptIn);
    setBrowserInternals(loadedSettings.safety.browserInternalsOptIn);
    setRuns(loadedRuns);
    setProjects(loadedProjects);
    setGatewayUsageEvents(loadedUsage);
    if (loadedProjects.length > 0 && projects.length === 0) {
      applyProjectToRunner(loadedProjects.find((p) => p.id === activeProjectId) ?? loadedProjects[0]);
    }
    if (focusRunId) setSelectedRunId(focusRunId);
  };

  useEffect(() => {
    void refreshData().catch((err) => {
      setErrorMsg(`Could not load workspace data. ${err instanceof Error ? err.message : String(err)}`);
    });
    if (!api) return;
    const unsub = api.onMonitorEvent((ev) => {
      if (ev.kind !== 'browser_frame') setBufferedEvents((prev) => [ev, ...prev]);
      if (ev.kind === 'browser_frame' && typeof ev.data?.imageDataUrl === 'string') {
        setBufferedBrowserFrame(ev.data.imageDataUrl);
      }
      if (ev.kind === 'plan_approval' && Array.isArray(ev.data?.testCases)) {
        setPendingApproval({
          runId: ev.runId,
          testCases: ev.data.testCases as TestCase[],
        });
        setMonitorRun((prev) => (prev ? { ...prev, status: 'awaiting_approval' } : prev));
      }
      if (ev.kind === 'run_status' && ev.data?.phase === 'executing') {
        setPendingApproval(null);
        setMonitorRun((prev) => (prev ? { ...prev, status: 'running' } : prev));
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!running || !monitorRun?.startedAt) return;
    const start = monitorRun.startedAt;
    setElapsedMs(Date.now() - start);
    const id = window.setInterval(() => {
      setElapsedMs(Date.now() - start);
    }, 100);
    return () => window.clearInterval(id);
  }, [running, monitorRun?.startedAt]);

  useEffect(() => {
    if (mainAreaRef.current) mainAreaRef.current.scrollTop = 0;
  }, [tab]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null,
    [projects, activeProjectId]
  );

  const projectRuns = useMemo(() => {
    if (!activeProject) return [];
    const url = activeProject.targetUrl.replace(/\/+$/, '').toLowerCase();
    return runs.filter(
      (r) =>
        r.projectId === activeProject.id ||
        (!r.projectId && r.targetUrl.replace(/\/+$/, '').toLowerCase() === url)
    );
  }, [runs, activeProject]);

  const activeRun = useMemo(
    () =>
      selectedRunId === '__new__'
        ? null
        : projectRuns.find((r) => r.id === selectedRunId) ?? projectRuns[0] ?? null,
    [projectRuns, selectedRunId]
  );

  const reportRun = useMemo(
    () =>
      selectedRunId && selectedRunId !== '__new__'
        ? projectRuns.find((r) => r.id === selectedRunId) ?? null
        : null,
    [projectRuns, selectedRunId]
  );

  const showingMonitorRun = monitorRun !== null && monitorRun.projectId === (activeProject?.id ?? null);
  const savedMonitorRun = monitorCleared ? null : activeRun;
  const monitoredRun = showingMonitorRun ? monitorRun : savedMonitorRun;
  const monitorStatus =
    monitorCleared && !running
      ? 'idle'
      : !showingMonitorRun && monitoredRun?.status === 'running'
        ? 'interrupted'
        : monitoredRun?.status ?? 'idle';
  const savedTrace = savedMonitorRun?.monitorEvents;
  const events = useMemo(() => {
    if (monitorCleared && !running) return [];
    return showingMonitorRun ? bufferedEvents : [...(savedTrace ?? [])].reverse();
  }, [monitorCleared, running, showingMonitorRun, bufferedEvents, savedTrace]);
  const browserLogs = useMemo(
    () =>
      [...events]
        .reverse()
        .filter(
          (e) =>
            e.kind === 'browser_log' ||
            (e.kind !== 'browser_frame' && e.actor.toLowerCase().includes('browser'))
        ),
    [events]
  );
  const latestBrowserFrame =
    showingMonitorRun && !monitorCleared ? bufferedBrowserFrame : null;
  useEffect(() => {
    setFrameLoadError(false);
  }, [latestBrowserFrame]);
  useEffect(() => {
    return () => {
      if (ideCopyTimerRef.current !== null) window.clearTimeout(ideCopyTimerRef.current);
    };
  }, []);
  const latestSimSample = useMemo(
    () =>
      events.find((e) => e.data?.simulationSample)?.data?.simulationSample as
        | SimulationSample
        | undefined,
    [events]
  );
  const browserSkippedOptIn = useMemo(
    () =>
      browserLogs.some(
        (e) =>
          e.data?.skippedReason === 'opt_in_required' ||
          e.data?.skippedReason === 'browser_internals_opt_in_required' ||
          /opt-in is disabled/i.test(e.message ?? '')
      ),
    [browserLogs]
  );
  const recentError = events.find((event) => event.kind === 'error');
  const monitorError =
    monitorStatus === 'failed'
      ? monitoredRun?.error || recentError?.message || 'The audit ended before it could complete.'
      : recentError?.message;
  const jsonError = monitorError && /\bin JSON\b|Unexpected end of JSON input/i.test(monitorError);
  const liveFindingsCount = useMemo(
    () => events.filter((e) => e.kind === 'finding' || (e.kind === 'executor_result' && e.data?.ok === false)).length,
    [events]
  );

  if (!api) {
    return (
      <div className="main-area">
        <div className="alert-error">
          Electron desktop bridge not detected. Launch VibeBreaker as a desktop app (`npm start` or `npm run dev`).
        </div>
      </div>
    );
  }

  const updateBrowserOptIns = async (patch: {
    browserTestingOptIn?: boolean;
    browserInternalsOptIn?: boolean;
  }) => {
    const nextTesting =
      patch.browserTestingOptIn ?? (patch.browserInternalsOptIn ? true : browserTesting);
    const nextInternals =
      patch.browserInternalsOptIn ?? (nextTesting ? browserInternals : false);
    setBrowserTesting(nextTesting);
    setBrowserInternals(nextInternals);
    if (!api || !settings) return;
    try {
      const nextSettings: AppSettings = {
        ...settings,
        safety: {
          ...settings.safety,
          browserTestingOptIn: nextTesting,
          browserInternalsOptIn: nextInternals,
        },
      };
      await api.saveSettings(nextSettings);
      setSettings(nextSettings);
    } catch (err) {
      setErrorMsg(
        `Could not save browser opt-in setting. ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const parseHttpHost = (rawUrl: string): { host: string; hostname: string } | null => {
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return { host: u.host.toLowerCase(), hostname: u.hostname.toLowerCase() };
    } catch {
      return null;
    }
  };

  const isHostInAllowlist = (rawUrl: string, allowlist: string[] | undefined): boolean => {
    const target = parseHttpHost(rawUrl);
    if (!target || !allowlist?.length) return false;
    return allowlist.some((entry) => {
      const clean = entry.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
      if (!clean) return false;
      return clean.includes(':') ? target.host === clean : target.hostname === clean;
    });
  };

  const authorizeTargetHost = async (rawUrl: string) => {
    const target = parseHttpHost(rawUrl);
    if (!target || !api || !settings) return;
    if (isHostInAllowlist(rawUrl, settings.safety.allowlist)) return;
    try {
      const nextSettings: AppSettings = {
        ...settings,
        safety: {
          ...settings.safety,
          allowlist: [...settings.safety.allowlist, target.host],
        },
      };
      await api.saveSettings(nextSettings);
      setSettings(nextSettings);
    } catch (err) {
      setErrorMsg(
        `Could not update target host allowlist. ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const buildActiveAuthAndServiceInputs = (effectiveManifest: string) => {
    const effectiveRoles = parseManifestRolesFromYaml(effectiveManifest);
    const effectiveIntegrations = parseManifestIntegrationsFromYaml(effectiveManifest);
    const activeRoleCreds: RoleCredentialInput[] = [];
    for (const r of effectiveRoles) {
      const cur = roleCredentialsByRole[r.name];
      if (cur?.identifier?.trim() && cur?.password) {
        activeRoleCreds.push({
          roleName: r.name,
          privilegeLevel: r.privilegeLevel,
          identifier: cur.identifier.trim(),
          password: cur.password,
          ...(cur.loginRoute?.trim() || r.loginRoute
            ? { loginRoute: cur.loginRoute?.trim() || r.loginRoute }
            : {}),
        });
      }
    }
    if (effectiveRoles.length === 0) {
      for (const [roleName, cur] of Object.entries(roleCredentialsByRole)) {
        if (cur?.identifier?.trim() && cur?.password) {
          activeRoleCreds.push({
            roleName,
            privilegeLevel: /admin|owner|super/i.test(roleName) ? 10 : 1,
            identifier: cur.identifier.trim(),
            password: cur.password,
            ...(cur.loginRoute?.trim() ? { loginRoute: cur.loginRoute.trim() } : {}),
          });
        }
      }
    }

    const activeServiceKeys: TargetServiceKeyInput[] = [];
    for (const svc of effectiveIntegrations) {
      const cur = serviceKeysById[svc.id];
      if (cur?.apiKey?.trim()) {
        activeServiceKeys.push({
          id: svc.id,
          name: svc.name,
          ...(svc.provider ? { provider: svc.provider } : {}),
          apiKey: cur.apiKey.trim(),
          keyField: cur.keyField?.trim() || svc.keyField,
          ...(cur.settingsRoute?.trim() || svc.settingsRoute
            ? { settingsRoute: cur.settingsRoute?.trim() || svc.settingsRoute }
            : {}),
          ...(svc.statusRoute ? { statusRoute: svc.statusRoute } : {}),
          ...(svc.statusField ? { statusField: svc.statusField } : {}),
          ...(cur.role?.trim() || svc.role ? { role: cur.role?.trim() || svc.role } : {}),
          onlyIfUnconfigured: cur.onlyIfUnconfigured !== false,
        });
      }
    }
    if (effectiveIntegrations.length === 0) {
      for (const [id, cur] of Object.entries(serviceKeysById)) {
        if (cur?.apiKey?.trim() && cur?.keyField?.trim()) {
          activeServiceKeys.push({
            id,
            apiKey: cur.apiKey.trim(),
            keyField: cur.keyField.trim(),
            ...(cur.settingsRoute?.trim() ? { settingsRoute: cur.settingsRoute.trim() } : {}),
            ...(cur.role?.trim() ? { role: cur.role.trim() } : {}),
            onlyIfUnconfigured: cur.onlyIfUnconfigured !== false,
          });
        }
      }
    }
    return { activeRoleCreds, activeServiceKeys };
  };

  const verifyDockerBeforeLaunch = async (
    needsBrowser: boolean,
    needsSimulation: boolean,
    pendingAction: NonNullable<typeof dockerCheckModal>['pendingAction']
  ): Promise<boolean> => {
    if (!needsBrowser && !needsSimulation) return true;
    setDockerCheckModal({
      phase: 'checking',
      needsBrowser,
      needsSimulation,
      result: null,
      pendingAction,
    });
    try {
      const initial = await api.checkDockerPreflight(false, needsSimulation);
      if (initial.ok) {
        setDockerCheckModal(null);
        return true;
      }
      if (initial.state === 'containers_stopped') {
        setDockerCheckModal((prev) => (prev ? { ...prev, phase: 'starting', result: initial } : null));
        const started = await api.checkDockerPreflight(true, needsSimulation);
        if (started.ok) {
          setDockerCheckModal(null);
          return true;
        }
        setDockerCheckModal((prev) =>
          prev ? { ...prev, phase: 'needs_action', result: started } : null
        );
        return false;
      }
      setDockerCheckModal((prev) =>
        prev ? { ...prev, phase: 'needs_action', result: initial } : null
      );
      return false;
    } catch (err) {
      setDockerCheckModal((prev) =>
        prev
          ? {
              ...prev,
              phase: 'needs_action',
              result: {
                ok: false,
                state: 'error',
                dockerInstalled: false,
                daemonRunning: false,
                browserReady: false,
                locustReady: false,
                toxiproxyReady: false,
                message: err instanceof Error ? err.message : String(err),
              },
            }
          : null
      );
      return false;
    }
  };

  const launchAudit = async (
    override?: {
      projectId?: string;
      label?: string;
      targetUrl: string;
      manifestYaml?: string;
      loadRps?: number;
      loadDurationSec?: number;
    },
    skipRolePrompt = false,
    skipDockerCheck = false,
    disableDockerChecks = false
  ) => {
    if (running) return;
    const effectiveManifest = (override ? override.manifestYaml : manifestYaml)?.trim() || '';
    const effectiveRoles = parseManifestRolesFromYaml(effectiveManifest);
    const effectiveIntegrations = parseManifestIntegrationsFromYaml(effectiveManifest);
    if (!skipRolePrompt && !dryRunOverride && (effectiveRoles.length > 0 || effectiveIntegrations.length > 0)) {
      const missingAnyRoleCreds = effectiveRoles.some((r) => {
        const cur = roleCredentialsByRole[r.name];
        return !cur?.identifier?.trim() || !cur?.password;
      });
      const missingAnyServiceKeys = effectiveIntegrations.some(
        (svc) => !serviceKeysById[svc.id]?.apiKey?.trim()
      );
      if (missingAnyRoleCreds || missingAnyServiceKeys) {
        setRolePromptModal({ override, roles: effectiveRoles, integrations: effectiveIntegrations });
        return;
      }
    }

    const { activeRoleCreds, activeServiceKeys } = buildActiveAuthAndServiceInputs(effectiveManifest);

    const projectId = override?.projectId ?? activeProject?.id ?? null;
    const effectiveRunUrl = (override?.targetUrl ?? targetUrl).trim();
    if (
      !override &&
      activeProject &&
      effectiveRunUrl &&
      (effectiveRunUrl !== activeProject.targetUrl || effectiveManifest !== (activeProject.manifestYaml ?? ''))
    ) {
      void api
        .saveProject({
          ...activeProject,
          targetUrl: effectiveRunUrl,
          manifestYaml: effectiveManifest,
        })
        .then(setProjects)
        .catch(() => {});
    }
    setRolePromptModal(null);
    const effBrowserTesting = disableDockerChecks ? false : browserTesting;
    const effBrowserInternals = disableDockerChecks ? false : browserInternals;
    const effRunLighthouse = disableDockerChecks ? false : runLighthouse;
    const effRunSimulation = disableDockerChecks ? false : runSimulation;
    const needsDockerBrowser =
      !dryRunOverride && (effBrowserTesting || effBrowserInternals || effRunLighthouse);
    const needsDockerSimulation = !dryRunOverride && effRunSimulation;
    if (!skipDockerCheck && (needsDockerBrowser || needsDockerSimulation)) {
      const dockerReady = await verifyDockerBeforeLaunch(needsDockerBrowser, needsDockerSimulation, {
        kind: 'launch',
        override,
      });
      if (!dockerReady) return;
    }
    dismissResumableForProject(projectId, Date.now());
    setErrorMsg(null);
    setMonitorCleared(false);
    setBufferedEvents([]);
    setBufferedBrowserFrame(null);
    setPendingApproval(null);
    setApprovalFeedback('');
    setElapsedMs(0);
    setMonitorRun({ projectId, targetUrl: effectiveRunUrl, status: 'running', startedAt: Date.now() });
    setTab('monitor');
    try {
      const completed = await api.startRun({
        projectId: projectId ?? undefined,
        label: (override ? override.label : auditLabel)?.trim() || undefined,
        targetUrl: effectiveRunUrl,
        manifestYaml: effectiveManifest || undefined,
        ...(activeRoleCreds.length > 0 ? { roleCredentials: activeRoleCreds } : {}),
        ...(activeServiceKeys.length > 0 ? { serviceKeys: activeServiceKeys } : {}),
        dryRun: dryRunOverride,
        browserTestingOptIn: effBrowserTesting,
        browserInternalsOptIn: effBrowserInternals,
        loadRps: override?.loadRps ?? loadRps,
        loadDurationSec: override?.loadDurationSec ?? loadDurationSec,
        skipLoad,
        runLighthouse: effRunLighthouse,
        lighthousePreset: lighthousePresets[0] ?? 'desktop',
        lighthousePresets,
        runSimulation: effRunSimulation,
        simulationPreset: simulationPresets[0] ?? 'smoke_mix',
        simulationPresets,
        simulationContainerName: simulationContainer.trim() || undefined,
        requireApproval,
      });
      setPendingApproval(null);
      setMonitorRun({
        projectId,
        targetUrl: completed.targetUrl,
        status: completed.status,
        error: completed.error,
      });
      try {
        await refreshData(completed.id);
      } catch (err) {
        setErrorMsg(
          `Could not refresh run history. ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } catch (err) {
      setPendingApproval(null);
      setMonitorRun({
        projectId,
        targetUrl: effectiveRunUrl,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleApprovePlan = async () => {
    if (!pendingApproval) return;
    setErrorMsg(null);
    try {
      await api.approveRun(pendingApproval.runId, pendingApproval.testCases);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevisePlan = async () => {
    if (!pendingApproval || !approvalFeedback.trim() || revisingPlan) return;
    setRevisingPlan(true);
    setErrorMsg(null);
    try {
      const updated = await api.reviseRun(
        pendingApproval.runId,
        approvalFeedback,
        pendingApproval.testCases
      );
      setPendingApproval({ runId: pendingApproval.runId, testCases: updated });
      setApprovalFeedback('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setRevisingPlan(false);
    }
  };

  const handleClearMonitor = () => {
    if (running) return;
    setMonitorCleared(true);
    setPendingApproval(null);
    setMonitorRun(null);
    setBufferedEvents([]);
    setBufferedBrowserFrame(null);
    setElapsedMs(0);
  };

  const executeResume = async (
    runId: string,
    skipDockerCheck = false,
    disableDockerChecks = false
  ) => {
    if (running) return;
    const targetRun = runs.find((r) => r.id === runId);
    if (!targetRun) return;
    const getRetryCount = (s: ResumableRunSummary) =>
      s.retryCaseIds.length + s.failedLighthousePresets.length + s.failedSimulationPresets.length;
    const summary = getResumableRunSummary(targetRun);
    if (targetRun.dryRun || getRetryCount(summary) === 0) return;

    const needsBrowser = !disableDockerChecks && summary.needsDockerBrowser;
    const needsSim = !disableDockerChecks && summary.needsDockerSimulation;
    if (!skipDockerCheck && (needsBrowser || needsSim)) {
      const dockerReady = await verifyDockerBeforeLaunch(needsBrowser, needsSim, {
        kind: 'resume',
        runId,
        summary,
      });
      if (!dockerReady) return;
    }

    const effectiveManifest = manifestYaml.trim() || activeProject?.manifestYaml?.trim() || '';
    const { activeRoleCreds, activeServiceKeys } = buildActiveAuthAndServiceInputs(effectiveManifest);
    const snap = targetRun.launchSnapshot;
    const runProjectId = targetRun.projectId ?? activeProject?.id ?? null;

    setErrorMsg(null);
    setMonitorCleared(false);
    setBufferedEvents([]);
    setBufferedBrowserFrame(null);
    setPendingApproval(null);
    setApprovalFeedback('');
    setElapsedMs(0);
    setMonitorRun({
      projectId: runProjectId,
      targetUrl: targetRun.targetUrl,
      status: 'running',
      startedAt: Date.now(),
    });
    setTab('monitor');

    try {
      const resumed = await api.resumeRun(targetRun.id, {
        ...(effectiveManifest ? { manifestYaml: effectiveManifest } : {}),
        ...(activeRoleCreds.length > 0 ? { roleCredentials: activeRoleCreds } : {}),
        ...(activeServiceKeys.length > 0 ? { serviceKeys: activeServiceKeys } : {}),
        browserTestingOptIn: disableDockerChecks ? false : (snap?.browserTestingOptIn ?? browserTesting),
        browserInternalsOptIn: disableDockerChecks
          ? false
          : (snap?.browserInternalsOptIn ?? browserInternals),
        runLighthouse: disableDockerChecks ? false : (snap?.runLighthouse ?? summary.failedLighthousePresets.length > 0),
        lighthousePresets: summary.failedLighthousePresets,
        runSimulation: disableDockerChecks ? false : (snap?.runSimulation ?? summary.failedSimulationPresets.length > 0),
        simulationPresets: summary.failedSimulationPresets,
        simulationContainerName:
          snap?.simulationContainerName ?? (simulationContainer.trim() || undefined),
      });
      setMonitorRun({
        projectId: resumed.projectId ?? runProjectId,
        targetUrl: resumed.targetUrl,
        status: resumed.status,
        error: resumed.error,
      });
      try {
        await refreshData(resumed.id);
      } catch (err) {
        setErrorMsg(
          `Could not refresh run history. ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } catch (err) {
      setPendingApproval(null);
      setMonitorRun({
        projectId: runProjectId,
        targetUrl: targetRun.targetUrl,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleDeleteRun = async (runId: string) => {
    if (running) return;
    setErrorMsg(null);
    try {
      await api.deleteRun(runId);
      if (selectedRunId === runId) setSelectedRunId(null);
      if (selectedResumeRunId === runId) setSelectedResumeRunId(null);
      if (monitorRun && showingMonitorRun) setMonitorRun(null);
      if (activeRun?.id === runId || savedMonitorRun?.id === runId) setMonitorCleared(true);
      await refreshData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearProjectRuns = async () => {
    if (running) return;
    setErrorMsg(null);
    try {
      await api.clearProjectRuns(activeProject?.id ?? null, activeProject?.targetUrl);
      setSelectedRunId(null);
      setSelectedResumeRunId(null);
      handleClearMonitor();
      await refreshData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleKillSwitch = async () => {
    try {
      await api.killRun();
    } catch (err) {
      setErrorMsg(`Could not stop the audit. ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePickManifest = async () => {
    const picked = await api.pickManifestFile();
    if (picked) {
      setManifestName(picked.fileName);
      setManifestYaml(picked.content);
      const meta = parseManifestProjectMetaFromYaml(picked.content);
      const nextUrl = meta.targetUrl ?? targetUrl;
      if (meta.targetUrl) setTargetUrl(meta.targetUrl);
      if (
        activeProject &&
        (nextUrl !== activeProject.targetUrl || picked.content !== (activeProject.manifestYaml ?? ''))
      ) {
        void api
          .saveProject({
            ...activeProject,
            targetUrl: nextUrl,
            manifestYaml: picked.content,
          })
          .then(setProjects)
          .catch(() => {});
      }
      setOpenManifestAccordion(true);
    }
  };

  const handleInspectArtifact = async (key: string) => {
    const content = await api.readArtifact(key);
    setArtifactModal({ key, body: content ?? '(Artifact not found)' });
  };

  const filteredQueue = (activeRun?.testCases ?? []).filter(
    (tc) => queueFilter === 'all' || tc.type === queueFilter
  );

  const runnerTargetHost = parseHttpHost(targetUrl);
  const runnerHostAllowlisted = isHostInAllowlist(targetUrl, settings?.safety.allowlist);
  const isAgentReady = (role: keyof AppSettings['agents']) =>
    settings ? isAgentReadyWithGateway(role, settings) : false;
  const readyGatewayCount = (settings?.gateway?.pool ?? []).filter(
    (e) => e.enabled !== false && isGatewayEntryReady(e)
  ).length;
  const missingCoreAgents = settings
    ? (['recon', 'designer', 'analyst', 'reporter'] as const).some((r) => !isAgentReady(r))
    : false;
  const browserDecisionReady = settings ? isAgentReady('browser_decision') : true;

  const runnerSteps: Array<{ id: RunnerStepId; num: string; label: string }> = [
    { id: 'configure', num: '01', label: 'Configure' },
    { id: 'checks', num: '02', label: 'Checks' },
    { id: 'simulation', num: '03', label: 'Simulation' },
    { id: 'review', num: '04', label: 'Review' },
  ];

  const jumpToRunnerStep = (step: RunnerStepId) => {
    setActiveRunnerStep(step);
    if (step === 'simulation') setOpenSimAccordion(true);
    if (step === 'review') {
      setOpenDeviceAccordion(true);
      setOpenManifestAccordion(true);
    }
    const targetRef =
      step === 'configure'
        ? configureSectionRef
        : step === 'checks'
          ? checksSectionRef
          : step === 'simulation'
            ? simulationSectionRef
            : reviewSectionRef;
    window.requestAnimationFrame(() => {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      targetRef.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
    });
  };

  const detectedChecksPreset: ChecksPresetKey | 'custom' =
    !dryRunOverride &&
    !skipLoad &&
    browserTesting &&
    browserInternals &&
    requireApproval &&
    runLighthouse &&
    runSimulation
      ? 'recommended'
      : dryRunOverride &&
          skipLoad &&
          browserTesting &&
          !browserInternals &&
          requireApproval &&
          !runLighthouse &&
          !runSimulation
        ? 'recon_dry'
        : !dryRunOverride &&
            !skipLoad &&
            browserTesting &&
            browserInternals &&
            !requireApproval &&
            runLighthouse &&
            runSimulation
          ? 'full_chaos'
          : !dryRunOverride &&
              !skipLoad &&
              !browserTesting &&
              !browserInternals &&
              requireApproval &&
              !runLighthouse &&
              !runSimulation
            ? 'api_fast'
            : 'custom';

  const applyChecksPreset = (preset: ChecksPresetKey) => {
    if (preset === 'recommended') {
      setDryRunOverride(false);
      setSkipLoad(false);
      setRequireApproval(true);
      setRunLighthouse(true);
      setRunSimulation(true);
      void updateBrowserOptIns({ browserTestingOptIn: true, browserInternalsOptIn: true });
      return;
    }
    if (preset === 'recon_dry') {
      setDryRunOverride(true);
      setSkipLoad(true);
      setRequireApproval(true);
      setRunLighthouse(false);
      setRunSimulation(false);
      void updateBrowserOptIns({ browserTestingOptIn: true, browserInternalsOptIn: false });
      return;
    }
    if (preset === 'full_chaos') {
      setDryRunOverride(false);
      setSkipLoad(false);
      setRequireApproval(false);
      setRunLighthouse(true);
      setRunSimulation(true);
      setSimulationPresets(['launch_spike']);
      setLoadRps((prev) => Math.max(prev, 100));
      setLoadDurationSec((prev) => Math.max(prev, 5));
      void updateBrowserOptIns({ browserTestingOptIn: true, browserInternalsOptIn: true });
      return;
    }
    setDryRunOverride(false);
    setSkipLoad(false);
    setRequireApproval(true);
    setRunLighthouse(false);
    setRunSimulation(false);
    void updateBrowserOptIns({ browserTestingOptIn: false, browserInternalsOptIn: false });
  };

  const ALL_SIM_PRESETS: SimulationPreset[] = ['smoke_mix', 'launch_spike', 'breakpoint_ramp'];
  const ALL_LH_PRESETS: LighthousePreset[] = ['desktop', 'mobile', 'unthrottled'];

  const togglePresetSelection = <T,>(current: T[], target: T): T[] =>
    current.includes(target)
      ? current.length > 1
        ? current.filter((item) => item !== target)
        : current
      : [...current, target];

  const allSixProfilesSelected =
    runSimulation &&
    runLighthouse &&
    ALL_SIM_PRESETS.every((p) => simulationPresets.includes(p)) &&
    ALL_LH_PRESETS.every((p) => lighthousePresets.includes(p));

  const toggleMonitorAllSix = () => {
    if (allSixProfilesSelected) {
      setSimulationPresets(['smoke_mix']);
      setLighthousePresets(['desktop']);
      return;
    }
    setRunSimulation(true);
    setRunLighthouse(true);
    setSimulationPresets(ALL_SIM_PRESETS);
    setLighthousePresets(ALL_LH_PRESETS);
  };

  const enabledModuleChips = useMemo(() => {
    const chips: string[] = [];
    if (dryRunOverride) chips.push('Dry-Run');
    if (skipLoad) chips.push('Skip Load');
    if (browserTesting) chips.push('Browser Security');
    if (browserInternals) chips.push('DevTools Storage');
    if (requireApproval) chips.push('Approve Plan');
    if (runLighthouse) chips.push('Lighthouse');
    if (runSimulation) chips.push('AI Population');
    return chips;
  }, [
    dryRunOverride,
    skipLoad,
    browserTesting,
    browserInternals,
    requireApproval,
    runLighthouse,
    runSimulation,
  ]);

  const detectedManifestRoles = useMemo(
    () => parseManifestRolesFromYaml(manifestYaml),
    [manifestYaml]
  );

  const detectedManifestIntegrations = useMemo(
    () => parseManifestIntegrationsFromYaml(manifestYaml),
    [manifestYaml]
  );

  const gatewayPoolKeyOptions = useMemo(
    () => (settings?.gateway?.pool ?? []).filter((e) => e.enabled && Boolean(e.apiKey?.trim())),
    [settings]
  );

  const resumableProjectRuns = useMemo(() => {
    if (running) return [];
    const cutoff = resumeCutoffByProject[activeProject?.id ?? '__default__'] ?? 0;
    return projectRuns
      .filter((run) => {
        const startedMs = Date.parse(run.startedAt);
        return !Number.isFinite(startedMs) || startedMs > cutoff;
      })
      .map((run) => ({ run, summary: getResumableRunSummary(run) }))
      .filter(
        (entry) =>
          !entry.run.dryRun &&
          (entry.run.status === 'failed' ||
            entry.summary.errorCaseIds.length > 0 ||
            entry.summary.failedLighthousePresets.length > 0 ||
            entry.summary.failedSimulationPresets.length > 0)
      );
  }, [running, projectRuns, resumeCutoffByProject, activeProject?.id]);

  const selectedResumableEntry = useMemo(
    () =>
      resumableProjectRuns.find((entry) => entry.run.id === selectedResumeRunId) ??
      resumableProjectRuns[0] ??
      null,
    [resumableProjectRuns, selectedResumeRunId]
  );

  const activeMonitorFullRun = useMemo(
    () => (running || monitorCleared ? null : activeRun),
    [running, monitorCleared, activeRun]
  );

  const activeMonitorResumable = useMemo(
    () => (activeMonitorFullRun ? getResumableRunSummary(activeMonitorFullRun) : null),
    [activeMonitorFullRun]
  );

  const handleTestServiceKey = async (svc: TargetServiceIntegration, rawApiKey: string) => {
    const trimmedKey = rawApiKey.trim();
    if (!trimmedKey) {
      setServiceKeyTestResults((prev) => ({
        ...prev,
        [svc.id]: {
          ok: false,
          latencyMs: 0,
          message: 'Enter an API key or choose a Gateway Pool key to test.',
          testedKey: '',
        },
      }));
      return;
    }

    setTestingServiceKeyId(svc.id);
    try {
      const matchedPoolEntry = (settings?.gateway?.pool ?? []).find(
        (g) => g.apiKey.trim() === trimmedKey
      );
      let result: { ok: boolean; latencyMs: number; message: string };
      if (matchedPoolEntry && matchedPoolEntry.enabled) {
        result = await api.testGatewayEntry(matchedPoolEntry);
      } else {
        let effectiveConfig: AgentLLMConfig | null = matchedPoolEntry
          ? {
              provider: matchedPoolEntry.provider,
              baseUrl: matchedPoolEntry.baseUrl,
              apiKey: trimmedKey,
              model: matchedPoolEntry.model,
              temperature: 0,
              maxTokens: Math.max(matchedPoolEntry.maxTokens || 0, 512),
            }
          : resolveTargetServiceTestConfig(trimmedKey, svc.provider);
        if (!effectiveConfig) {
          setServiceKeyTestResults((prev) => ({
            ...prev,
            [svc.id]: {
              ok: false,
              latencyMs: 0,
              message: `Cannot directly test provider "${svc.provider || 'custom'}". Supports Groq, OpenAI, Anthropic, Gemini, or OpenRouter keys.`,
              testedKey: trimmedKey,
            },
          }));
          return;
        }
        if (!matchedPoolEntry) {
          const sameProviderEntry = (settings?.gateway?.pool ?? []).find(
            (g) => g.enabled && g.provider === effectiveConfig!.provider && g.model.trim()
          );
          if (sameProviderEntry) {
            effectiveConfig = {
              ...effectiveConfig,
              model: sameProviderEntry.model,
              maxTokens: Math.max(sameProviderEntry.maxTokens || 0, effectiveConfig.maxTokens),
            };
          }
        }
        result = await api.testConnectivity('recon', effectiveConfig);
        if (
          !result.ok &&
          effectiveConfig.provider !== 'anthropic' &&
          /model_not_found|does not exist|do not have access/i.test(result.message)
        ) {
          const listed = await api.listModels(effectiveConfig).catch(() => null);
          const altModel =
            listed?.models.find(
              (m) =>
                m !== effectiveConfig!.model &&
                !/whisper|tts|guard|embed|moderation|audio|image|safeguard|prompt-guard/i.test(m)
            ) ?? listed?.models.find((m) => m !== effectiveConfig!.model);
          if (altModel) {
            result = await api.testConnectivity('recon', { ...effectiveConfig, model: altModel });
          }
        }
      }
      setServiceKeyTestResults((prev) => ({
        ...prev,
        [svc.id]: {
          ok: result.ok,
          latencyMs: result.latencyMs,
          message: result.message,
          testedKey: trimmedKey,
        },
      }));
    } catch (err) {
      setServiceKeyTestResults((prev) => ({
        ...prev,
        [svc.id]: {
          ok: false,
          latencyMs: 0,
          message: err instanceof Error ? err.message : String(err),
          testedKey: trimmedKey,
        },
      }));
    } finally {
      setTestingServiceKeyId((current) => (current === svc.id ? null : current));
    }
  };

  const renderServiceKeyCards = (integrations: TargetServiceIntegration[], allowFieldEdit: boolean) =>
    integrations.map((svc) => {
      const cur = serviceKeysById[svc.id] ?? {
        apiKey: '',
        keyField: svc.keyField,
        settingsRoute: svc.settingsRoute ?? '',
        role: svc.role ?? 'admin',
        onlyIfUnconfigured: true,
      };
      const sortedGatewayOpts = [...gatewayPoolKeyOptions].sort((a, b) => {
        const aMatch = svc.provider && a.provider.toLowerCase() === svc.provider.toLowerCase() ? 0 : 1;
        const bMatch = svc.provider && b.provider.toLowerCase() === svc.provider.toLowerCase() ? 0 : 1;
        return aMatch - bMatch || a.priority - b.priority;
      });
      const selectedGatewayId =
        sortedGatewayOpts.find((g) => cur.apiKey.trim() && g.apiKey.trim() === cur.apiKey.trim())?.id ?? '';
      const rawKeyTestResult = serviceKeyTestResults[svc.id];
      const keyTestResult =
        rawKeyTestResult && rawKeyTestResult.testedKey === cur.apiKey.trim()
          ? rawKeyTestResult
          : null;

      return (
        <div
          key={svc.id}
          style={{
            padding: '10px 12px',
            marginBottom: 8,
            border: '1px solid var(--border-subtle)',
            borderRadius: 10,
            background: 'var(--bg-elevated)',
          }}
        >
          <div className="row between wrap gap-xs mb-xs">
            <div className="row gap-xs">
              <span className="pill pill-accent">{svc.name}</span>
              {svc.provider && <span className="pill mono">{svc.provider}</span>}
            </div>
            <span className="tiny muted mono">
              {svc.settingsRoute || 'Auto settings route'} · field: {cur.keyField}
              {svc.role ? ` · role: ${svc.role}` : ''}
            </span>
          </div>
          <div className="row wrap gap-xs">
            <input
              type="password"
              style={{ flex: '1 1 210px' }}
              value={cur.apiKey}
              onChange={(e) => {
                setServiceKeysById((prev) => ({
                  ...prev,
                  [svc.id]: { ...cur, apiKey: e.target.value },
                }));
                setServiceKeyTestResults((prev) => {
                  if (!(svc.id in prev)) return prev;
                  const next = { ...prev };
                  delete next[svc.id];
                  return next;
                });
              }}
              placeholder="Target API key (optional — leave blank if target already set)"
              aria-label={`${svc.name} API key`}
            />
            {sortedGatewayOpts.length > 0 && (
              <select
                style={{ flex: '0 1 250px' }}
                value={selectedGatewayId}
                aria-label={`Use Gateway Pool key for ${svc.name}`}
                onChange={(e) => {
                  const chosen = sortedGatewayOpts.find((g) => g.id === e.target.value);
                  if (!chosen) return;
                  setServiceKeysById((prev) => ({
                    ...prev,
                    [svc.id]: { ...cur, apiKey: chosen.apiKey },
                  }));
                  setServiceKeyTestResults((prev) => {
                    if (!(svc.id in prev)) return prev;
                    const next = { ...prev };
                    delete next[svc.id];
                    return next;
                  });
                }}
              >
                <option value="">Use Gateway Pool key...</option>
                {sortedGatewayOpts.map((g) => (
                  <option key={g.id} value={g.id}>
                    #{g.priority} · {g.label} ({g.provider} · {g.model})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="ghost-btn"
              style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
              disabled={!cur.apiKey.trim() || testingServiceKeyId === svc.id}
              title={
                cur.apiKey.trim()
                  ? `Verify this ${svc.provider || 'API'} key works live`
                  : 'Enter an API key or select one from Gateway Pool first'
              }
              onClick={() => void handleTestServiceKey(svc, cur.apiKey)}
            >
              <ZapIcon size={13} />
              <SwapButtonLabel
                active={testingServiceKeyId === svc.id}
                idleLabel="Test API"
                activeLabel="Testing..."
              />
            </button>
          </div>
          {keyTestResult && (
            <div
              className={keyTestResult.ok ? 'alert-ok mt-xs' : 'alert-error mt-xs'}
              role="status"
            >
              {keyTestResult.ok ? 'PASS' : 'FAIL'} ({keyTestResult.latencyMs}ms): {keyTestResult.message}
            </div>
          )}
          {allowFieldEdit && (
            <div className="row wrap gap-xs mt-xs">
              <input
                type="text"
                style={{ flex: '1 1 150px' }}
                value={cur.keyField}
                onChange={(e) =>
                  setServiceKeysById((prev) => ({
                    ...prev,
                    [svc.id]: { ...cur, keyField: e.target.value },
                  }))
                }
                placeholder="Body key field (e.g. groqApiKey)"
                aria-label="Target service key field"
              />
              <input
                type="text"
                style={{ flex: '1 1 200px' }}
                value={cur.settingsRoute ?? ''}
                onChange={(e) =>
                  setServiceKeysById((prev) => ({
                    ...prev,
                    [svc.id]: { ...cur, settingsRoute: e.target.value },
                  }))
                }
                placeholder="Settings route (e.g. PATCH /api/admin/settings)"
                aria-label="Target settings route"
              />
            </div>
          )}
          <div className="row between wrap gap-xs mt-xs">
            <label className="row gap-xs tiny muted" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={cur.onlyIfUnconfigured !== false}
                onChange={(e) =>
                  setServiceKeysById((prev) => ({
                    ...prev,
                    [svc.id]: { ...cur, onlyIfUnconfigured: e.target.checked },
                  }))
                }
              />
              <span>Preserve if target already configured</span>
            </label>
            {sortedGatewayOpts.length > 0 && (
              <span className="tiny muted">
                Tip: Pick a secondary Gateway key so target AI bursts do not throttle agents.
              </span>
            )}
          </div>
        </div>
      );
    });

  const configuredRoleCount = useMemo(() => {
    const names = detectedManifestRoles.length > 0 ? detectedManifestRoles.map((r) => r.name) : Object.keys(roleCredentialsByRole);
    return names.filter((n) => roleCredentialsByRole[n]?.identifier?.trim() && roleCredentialsByRole[n]?.password).length;
  }, [detectedManifestRoles, roleCredentialsByRole]);

  const manifestStats = useMemo(() => {
    const raw = manifestYaml.trim();
    if (!raw) return null;
    const countItemsInSection = (section: string) => {
      const m = raw.match(new RegExp(`^${section}:\\s*\\r?\\n([\\s\\S]*?)(?=^[a-zA-Z_]+:\\s*|$(?![\\r\\n]))`, 'm'));
      if (!m) return 0;
      return (m[1].match(/^\s*-\s+[a-zA-Z_]+:/gm) ?? []).length;
    };
    return {
      routes: countItemsInSection('routes'),
      features: countItemsInSection('features'),
      workflows: countItemsInSection('workflows'),
    };
  }, [manifestYaml]);

  const activeServiceKeyCount = useMemo(
    () => Object.values(serviceKeysById).filter((s) => Boolean(s?.apiKey?.trim())).length,
    [serviceKeysById]
  );

  const tokenEstimate = useMemo(
    () =>
      estimateAuditTokenUsage({
        dryRun: dryRunOverride,
        skipLoad,
        browserTesting,
        browserInternals,
        browserDecisionReady,
        requireApproval,
        runLighthouse,
        runSimulation,
        simulationPreset: simulationPresets[0] ?? 'smoke_mix',
        manifestStats,
        roleCount: configuredRoleCount,
        serviceKeyCount: activeServiceKeyCount,
        settings,
        projectRuns,
      }),
    [
      dryRunOverride,
      skipLoad,
      browserTesting,
      browserInternals,
      browserDecisionReady,
      requireApproval,
      runLighthouse,
      runSimulation,
      simulationPresets,
      manifestStats,
      configuredRoleCount,
      activeServiceKeyCount,
      settings,
      projectRuns,
    ]
  );

  const runnerReadyState = dryRunOverride || !runnerTargetHost || runnerHostAllowlisted;

  const navItems: Array<{ id: Tab; label: string; badge?: number }> = [
    { id: 'home', label: 'Projects', badge: projects.length },
    { id: 'run', label: 'Audit runner' },
    { id: 'monitor', label: 'Live monitor', badge: running ? events.length : undefined },
    { id: 'diagnostics', label: 'Browser diagnostics' },
    { id: 'reports', label: 'Reports', badge: reportRun?.findings.length || undefined },
    { id: 'gateway', label: 'LLM gateway', badge: readyGatewayCount || undefined },
    { id: 'settings', label: 'Settings' },
  ];

  return (
    <MotionConfig reducedMotion="user">
    <div className="app-shell" data-auditing={running}>
      <aside className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''}`}>
        <div className="sidebar-top">
          <div className="brand-row">
            <div className="brand">
              <div className={`brand-mark ${running ? 'is-scanning' : ''}`}>
                <BrandShieldLogo size={30} />
              </div>
              {!sidebarCollapsed && (
                <div className="brand-text">
                  <span className="brand-name">VibeBreaker</span>
                </div>
              )}
            </div>
            <Tooltip label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
              <button
                type="button"
                className="icon-btn"
                aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                onClick={() => setSidebarCollapsed((c) => !c)}
              >
                {sidebarCollapsed ? <ChevronRightIcon size={15} /> : <ChevronLeftIcon size={15} />}
              </button>
            </Tooltip>
          </div>

          <nav className="nav-rail" aria-label="Workspace navigation">
            {navItems.map((item) => {
              const isActive = tab === item.id;
              const btn = (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${isActive ? 'active' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  aria-label={item.label}
                  onClick={() => setTab(item.id)}
                >
                  {isActive && (
                    <motion.span
                      layoutId="sidebarActivePill"
                      className="nav-active-pill"
                      transition={SPRING_SNAPPY}
                    />
                  )}
                  <span className="nav-item-left">
                    <NavIcon tab={item.id} />
                    {!sidebarCollapsed && <span>{item.label}</span>}
                  </span>
                  {!sidebarCollapsed && item.badge !== undefined && (
                    <span className="nav-badge">{item.badge}</span>
                  )}
                </button>
              );
              return sidebarCollapsed ? (
                <Tooltip key={item.id} label={item.label}>
                  {btn}
                </Tooltip>
              ) : (
                btn
              );
            })}
          </nav>
        </div>

        <div className="sidebar-bottom">
          {!sidebarCollapsed && activeProject && (
            <div className="active-project-chip">
              <span className="label">Active project</span>
              <span className="value" title={activeProject.name}>{activeProject.name}</span>
              <span className="muted mono active-project-url">
                {(tab === 'monitor' && monitoredRun?.targetUrl) || targetUrl.trim() || activeProject.targetUrl}
              </span>
            </div>
          )}
          {!sidebarCollapsed && (
            <div className="status-summary-row">
              <span className={`pill ${running ? 'pill-accent' : ''}`}>
                <span
                  className="dot"
                  style={{ background: running ? 'var(--sun)' : '#989994' }}
                />
                {monitorRun?.status === 'awaiting_approval'
                  ? 'Awaiting review'
                  : running
                    ? 'Running'
                    : 'Idle'}
              </span>
              {dryRunOverride && <span className="pill sev-medium">Dry run</span>}
            </div>
          )}

          <CollapsibleSection open={running}>
            <button
              type="button"
              className="kill-btn"
              style={{ width: '100%' }}
              onClick={handleKillSwitch}
              title="Global kill switch" aria-label="Stop all audits"
            >
              <StopOctagonIcon size={15} />
              {!sidebarCollapsed && <span>Stop all audits</span>}
            </button>
          </CollapsibleSection>
        </div>
      </aside>

      <main ref={mainAreaRef} className="main-area" data-page={tab}>
        <CollapsibleSection open={Boolean(errorMsg)}>
          {errorMsg && (
            <div className="alert-error" role="alert">
              {errorMsg}
            </div>
          )}
        </CollapsibleSection>

        <div className="pages-viewport">
          <PageTransition routeKey={tab} direction={tabDirection}>
            {tab === 'home' && (
                <HomeProjectsView
                  projects={projects}
                  runs={runs}
                  activeProjectId={activeProjectId}
                  running={running}
                  onSelectProject={(proj, goToRunner) => {
                    applyProjectToRunner(proj);
                    if (goToRunner) setTab('run');
                  }}
                  onQuickRun={(proj) => {
                    applyProjectToRunner(proj);
                    void launchAudit({
                      projectId: proj.id,
                      targetUrl: proj.targetUrl,
                      manifestYaml: proj.manifestYaml,
                      loadRps: proj.defaultLoadRps,
                      loadDurationSec: proj.defaultLoadDurationSec,
                    });
                  }}
                  onSaveProject={async (proj, authorizeHost) => {
                    const isNew = !projects.some((p) => p.id === proj.id);
                    const updated = await api.saveProject(proj);
                    setProjects(updated);
                    if (authorizeHost) {
                      await authorizeTargetHost(proj.targetUrl);
                    }
                    const saved = updated.find((p) => p.id === proj.id) ?? proj;
                    if (isNew || proj.id === activeProjectId || !activeProjectId) {
                      applyProjectToRunner(saved);
                    }
                  }}
                  onDeleteProject={async (id) => {
                    const updated = await api.deleteProject(id);
                    setProjects(updated);
                    if (id === activeProjectId) {
                      if (updated.length > 0) applyProjectToRunner(updated[0]);
                      else {
                        setActiveProjectId(null);
                        localStorage.removeItem('activeProjectId');
                        setSelectedRunId(null);
                        setTargetUrl('');
                        setManifestYaml('');
                        setManifestName(null);
                      }
                    }
                  }}
                  onReorderProjects={async (orderedIds) => {
                    const updated = await api.reorderProjects(orderedIds);
                    setProjects(updated);
                  }}
                  onPickManifest={() => api.pickManifestFile()}
                  onInspectRun={(project, runId) => {
                    if (project.id !== activeProjectId) applyProjectToRunner(project);
                    setSelectedRunId(runId);
                    setTab('reports');
                  }}
                />
            )}

            {tab === 'run' && (
                <section className="page-section">
                  <div className="page-head">
                    <div>
                      <h1>Audit runner</h1>
                      <p>Configure target checks, load limits, browser probes, and traffic profiles.</p>
                    </div>
                    <div className="row wrap gap-xs">
                      {projects.length > 0 && (
                        <select
                          aria-label="Select project to configure"
                          style={{ width: 220 }}
                          value={activeProjectId ?? ''}
                          onChange={(e) => {
                            const found = projects.find((p) => p.id === e.target.value);
                            if (found) applyProjectToRunner(found);
                          }}
                        >
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      )}
                      <button
                        type="button"
                        className="primary-btn"
                        onClick={() => void launchAudit()}
                        disabled={running}
                      >
                        <span>{running ? 'Running…' : 'Start audit'}</span>
                        <ArrowRightIcon size={14} />
                      </button>
                    </div>
                  </div>

                  <div className="runner-form-layout">
                    <div className="runner-form-column">
                      {resumableProjectRuns.length > 0 && selectedResumableEntry && (
                        <div className="card stack-sm" style={{ marginBottom: 14, borderColor: 'var(--border-accent, rgba(245, 196, 81, 0.5))' }}>
                          <div className="row between wrap gap-sm">
                            <div>
                              <strong>Continue from errors</strong>
                              <div className="tiny muted">
                                Resume an incomplete audit without re-running Recon or already-verified API checks.
                              </div>
                            </div>
                            <span className="row gap-xs">
                              <span className="pill pill-warn">
                                {selectedResumableEntry.summary.retryCaseIds.length} cases ·{' '}
                                {selectedResumableEntry.summary.failedLighthousePresets.length +
                                  selectedResumableEntry.summary.failedSimulationPresets.length}{' '}
                                profiles to retry
                              </span>
                              <button
                                type="button"
                                className="ghost-btn small"
                                title="Dismiss continue from errors for previous runs"
                                onClick={() => dismissResumableForProject(activeProject?.id, Date.now())}
                              >
                                Dismiss
                              </button>
                            </span>
                          </div>
                          <div className="row wrap gap-xs">
                            <select
                              aria-label="Select incomplete audit to continue from errors"
                              className="run-picker"
                              style={{ flex: '1 1 260px' }}
                              value={selectedResumableEntry.run.id}
                              onChange={(e) => setSelectedResumeRunId(e.target.value)}
                            >
                              {resumableProjectRuns.map(({ run, summary }) => (
                                <option key={run.id} value={run.id}>
                                  {formatRunName(run)} — {summary.retryCaseIds.length} retry cases
                                  {summary.failedLighthousePresets.length + summary.failedSimulationPresets.length > 0
                                    ? ` + ${summary.failedLighthousePresets.length + summary.failedSimulationPresets.length} failed profiles`
                                    : ''}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="primary-btn"
                              disabled={running}
                              onClick={() => void executeResume(selectedResumableEntry.run.id)}
                            >
                              <PlayTriangleIcon size={13} />
                              <span>Continue from errors</span>
                            </button>
                          </div>
                        </div>
                      )}
                      {/* Top Stepper + Run settings */}
                      <div className="runner-stage-shell" ref={configureSectionRef}>
                        <nav className="runner-stepper" aria-label="Audit configuration steps">
                          {runnerSteps.map((step, idx) => {
                            const isActive = activeRunnerStep === step.id;
                            const activeIdx = runnerSteps.findIndex((s) => s.id === activeRunnerStep);
                            const isDone = idx < activeIdx;
                            return (
                              <div key={step.id} className="runner-stepper-unit">
                                <button
                                  type="button"
                                  className={`runner-step-btn ${isActive ? 'is-active' : ''} ${isDone ? 'is-done' : ''}`}
                                  aria-current={isActive ? 'step' : undefined}
                                  onClick={() => jumpToRunnerStep(step.id)}
                                >
                                  {isActive && (
                                    <motion.span
                                      layoutId="runnerStepIndicator"
                                      className="runner-step-pill"
                                      transition={SPRING_SNAPPY}
                                    />
                                  )}
                                  <span className="runner-step-circle mono">{step.num}</span>
                                  <span className="runner-step-label">{step.label}</span>
                                </button>
                                {idx < runnerSteps.length - 1 && (
                                  <span
                                    className={`runner-stepper-track ${isDone ? 'is-filled' : ''}`}
                                    aria-hidden="true"
                                  />
                                )}
                              </div>
                            );
                          })}
                        </nav>

                        <div className="runner-inner-card">
                          <div className="runner-card-header">
                            <div className="runner-card-title-group">
                              <span className="runner-header-icon">
                                <TargetIcon size={17} />
                              </span>
                              <div>
                                <h2>Run settings</h2>
                              </div>
                            </div>
                            {!targetUrl.trim() ? (
                              <span className="pill">Enter target URL</span>
                            ) : runnerReadyState ? (
                              <span className="runner-ready-pill is-ready">
                                <span className="runner-ready-dot" aria-hidden="true" />
                                <span>{`Ready: ${targetUrl}`}</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="runner-ready-pill is-warn"
                                title="Add this host and port to the allowlist"
                                onClick={() => void authorizeTargetHost(targetUrl)}
                              >
                                <span>Authorize {runnerTargetHost?.host}</span>
                              </button>
                            )}
                          </div>

                          <div className="mission-fields-grid">
                            <div className="icon-field">
                              <label htmlFor="runner-audit-name">
                                Audit name <span className="field-req-hint">(optional)</span>
                              </label>
                              <div className="icon-field-row">
                                <input
                                  id="runner-audit-name"
                                  type="text"
                                  value={auditLabel}
                                  onFocus={() => setActiveRunnerStep('configure')}
                                  onChange={(e) => setAuditLabel(e.target.value)}
                                  placeholder="e.g. Baseline without manifest"
                                />
                              </div>
                            </div>

                            <div className="icon-field">
                              <label htmlFor="runner-target-url">
                                Target URL <span className="field-req-star">*</span>
                              </label>
                              <div className="icon-field-row">
                                <input
                                  id="runner-target-url"
                                  type="text"
                                  value={targetUrl}
                                  onFocus={() => setActiveRunnerStep('configure')}
                                  onChange={(e) => setTargetUrl(e.target.value)}
                                  placeholder="Enter target URL (e.g. http://localhost:3000)"
                                />
                              </div>
                            </div>

                            <div className="icon-field">
                              <label htmlFor="runner-load-rate">Requests per second</label>
                              <div className="icon-field-row">
                                <div className="stepper-input-shell">
                                  <input
                                    id="runner-load-rate"
                                    type="number"
                                    min={1}
                                    value={loadRps}
                                    onFocus={() => setActiveRunnerStep('configure')}
                                    onChange={(e) => setLoadRps(Math.max(1, Number(e.target.value) || 10))}
                                  />
                                  <div className="stepper-btn-group">
                                    <button
                                      type="button"
                                      className="stepper-btn"
                                      aria-label="Decrease API load rate"
                                      onClick={() => setLoadRps((v) => Math.max(1, v - 10))}
                                    >
                                      <MinusIcon size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="stepper-btn"
                                      aria-label="Increase API load rate"
                                      onClick={() => setLoadRps((v) => v + 10)}
                                    >
                                      <PlusIcon size={12} />
                                    </button>
                                  </div>
                                </div>
                              </div>
                            </div>

                            <div className="icon-field">
                              <label htmlFor="runner-load-duration">Duration (seconds)</label>
                              <div className="icon-field-row">
                                <div className="stepper-input-shell">
                                  <input
                                    id="runner-load-duration"
                                    type="number"
                                    min={1}
                                    max={15}
                                    value={loadDurationSec}
                                    onFocus={() => setActiveRunnerStep('configure')}
                                    onChange={(e) =>
                                      setLoadDurationSec(Math.min(15, Math.max(1, Number(e.target.value) || 3)))
                                    }
                                  />
                                  <div className="stepper-btn-group">
                                    <button
                                      type="button"
                                      className="stepper-btn"
                                      aria-label="Decrease load duration"
                                      onClick={() => setLoadDurationSec((v) => Math.max(1, v - 1))}
                                    >
                                      <MinusIcon size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="stepper-btn"
                                      aria-label="Increase load duration"
                                      onClick={() => setLoadDurationSec((v) => Math.min(15, v + 1))}
                                    >
                                      <PlusIcon size={12} />
                                    </button>
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* 02. Checks & Modules */}
                      <div className="runner-section-card" ref={checksSectionRef}>
                        <div className="runner-card-header">
                          <div className="runner-card-title-group">
                            <span className="runner-header-icon">
                              <LayersIcon size={17} />
                            </span>
                            <div>
                              <h2>Checks</h2>
                            </div>
                          </div>

                          <div className="preset-dropdown-chip">
                            <span className="preset-chip-label">Preset</span>
                            <select
                              aria-label="Audit checks preset"
                              value={detectedChecksPreset}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                const val = e.target.value;
                                if (val !== 'custom') applyChecksPreset(val as ChecksPresetKey);
                              }}
                            >
                              <option value="recommended">Recommended</option>
                              <option value="recon_dry">Quick Recon (Dry-Run)</option>
                              <option value="full_chaos">Full Stress &amp; Chaos</option>
                              <option value="api_fast">API Exploits Only</option>
                              {detectedChecksPreset === 'custom' && <option value="custom">Custom</option>}
                            </select>
                          </div>
                        </div>

                        <div className="checks-card-grid">
                          <label className={`check-module-card ${dryRunOverride ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={dryRunOverride}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                setDryRunOverride(e.target.checked);
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {dryRunOverride && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title">Dry run</span>
                              <span className="check-module-desc">
                                Crawl the target and draft a plan without running the test cases.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card ${skipLoad ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={skipLoad}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                setSkipLoad(e.target.checked);
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {skipLoad && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title">Skip load tests</span>
                              <span className="check-module-desc">
                                Skip load bursts and rate limit checks.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card ${browserTesting ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={browserTesting}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                void updateBrowserOptIns({ browserTestingOptIn: e.target.checked });
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {browserTesting && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title">Browser security</span>
                              <span className="check-module-desc">
                                Check for XSS and open redirects in Chromium.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card ${browserInternals ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={browserInternals}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                void updateBrowserOptIns({ browserInternalsOptIn: e.target.checked });
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {browserInternals && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title">Storage and DOM</span>
                              <span className="check-module-desc">
                                Test how the app handles changes to cookies, local storage and hidden fields.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card ${requireApproval ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={requireApproval}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                setRequireApproval(e.target.checked);
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {requireApproval && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title">Review plan first</span>
                              <span className="check-module-desc">
                                Pause for review before executing the plan.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card ${runLighthouse ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={runLighthouse}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                setRunLighthouse(e.target.checked);
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {runLighthouse && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title">Lighthouse and SEO</span>
                              <span className="check-module-desc">
                                Measure page speed, accessibility and SEO.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card check-module-full ${runSimulation ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={runSimulation}
                              onChange={(e) => {
                                setActiveRunnerStep('checks');
                                setRunSimulation(e.target.checked);
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {runSimulation && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title-row">
                                <span className="check-module-title">
                                  Traffic and network simulation
                                </span>
                                <span className="pill">Docker</span>
                              </span>
                              <span className="check-module-desc">
                                Simulate users on different connections with Locust and Toxiproxy.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card check-module-full ${allSixProfilesSelected ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={allSixProfilesSelected}
                              onChange={() => {
                                setActiveRunnerStep('checks');
                                toggleMonitorAllSix();
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {allSixProfilesSelected && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title-row">
                                <span className="check-module-title">
                                  Monitor all 6 traffic &amp; device profiles
                                </span>
                                <span className={`pill ${allSixProfilesSelected ? 'pill-accent' : ''}`}>
                                  3 Traffic · 3 Device
                                </span>
                              </span>
                              <span className="check-module-desc">
                                Run Smoke Mix, Launch Spike, and Breakpoint Ramp plus Desktop, Mobile Slow 4G, and Unthrottled Lighthouse in one audit.
                              </span>
                            </span>
                          </label>

                          <label className={`check-module-card check-module-full ${showTokenEstimate ? 'is-on' : ''}`}>
                            <input
                              type="checkbox"
                              className="check-input-sr"
                              checked={showTokenEstimate}
                              onChange={(e) => {
                                const next = e.target.checked;
                                setActiveRunnerStep('checks');
                                setShowTokenEstimate(next);
                                localStorage.setItem('runnerTokenEstimate', String(next));
                              }}
                            />
                            <span className="check-box-ui" aria-hidden="true">
                              {showTokenEstimate && <CheckIcon size={12} />}
                            </span>
                            <span className="check-module-body">
                              <span className="check-module-title-row">
                                <span className="check-module-title">
                                  Estimate token usage
                                </span>
                                <span className="pill">Live Preview</span>
                              </span>
                              <span className="check-module-desc">
                                Estimate approximate LLM tokens and request count in Run summary as you select options.
                              </span>
                            </span>
                          </label>
                        </div>
                      </div>

                      {/* Traffic simulation Accordion */}
                      <div className="runner-accordion-card" ref={simulationSectionRef}>
                        <button
                          type="button"
                          className="runner-accordion-trigger"
                          aria-expanded={openSimAccordion}
                          onClick={() => {
                            setActiveRunnerStep('simulation');
                            setOpenSimAccordion((v) => !v);
                          }}
                        >
                          <div className="runner-card-title-group">
                            <span className="runner-header-icon">
                              <UsersIcon size={17} />
                            </span>
                            <div>
                              <h2>Traffic simulation</h2>
                              <p>Define traffic, network mix and chaos behavior.</p>
                            </div>
                          </div>
                          <div className="row gap-xs">
                            <span className={`pill ${runSimulation ? 'pill-accent' : ''}`}>
                              {!runSimulation
                                ? 'Off'
                                : simulationPresets.length === ALL_SIM_PRESETS.length
                                  ? 'All 3 · 60s'
                                  : simulationPresets.length > 1
                                    ? `${simulationPresets.length} selected`
                                    : SIMULATION_PRESET_COPY[simulationPresets[0]].tag}
                            </span>
                            <span className={`accordion-chevron ${openSimAccordion ? 'is-open' : ''}`}>
                              <ChevronDownIcon size={16} />
                            </span>
                          </div>
                        </button>

                        <div className="accordion-collapse" data-open={openSimAccordion ? 'true' : undefined}>
                          <div className="accordion-collapse-inner">
                              <div className="runner-accordion-body">
                                {!runSimulation && (
                                  <div className="alert-warn row between gap-sm wrap" style={{ marginBottom: 12 }}>
                                    <span>
                                      Enable traffic and network simulation under Checks to customize the load.
                                    </span>
                                    <button
                                      type="button"
                                      className="ghost-btn small"
                                      onClick={() => setRunSimulation(true)}
                                    >
                                      Enable Simulation
                                    </button>
                                  </div>
                                )}

                                <div className="row between gap-sm wrap" style={{ marginBottom: 8 }}>
                                  <span className="tiny muted">Select 1 or more traffic profiles</span>
                                  <button
                                    type="button"
                                    className="ghost-btn small"
                                    onClick={() => {
                                      if (!runSimulation) setRunSimulation(true);
                                      setSimulationPresets(
                                        simulationPresets.length === ALL_SIM_PRESETS.length
                                          ? ['smoke_mix']
                                          : ALL_SIM_PRESETS
                                      );
                                    }}
                                  >
                                    {simulationPresets.length === ALL_SIM_PRESETS.length ? 'Reset to Smoke Mix' : 'Select all 3'}
                                  </button>
                                </div>

                                <div className="preset-guide-list" style={{ marginBottom: 12 }}>
                                  {ALL_SIM_PRESETS.map((key) => {
                                    const info = SIMULATION_PRESET_COPY[key];
                                    const active = simulationPresets.includes(key);
                                    return (
                                      <button
                                        key={key}
                                        type="button"
                                        aria-pressed={active}
                                        className={`preset-guide-row has-indicator ${active ? 'is-active' : ''}`}
                                        onClick={() => {
                                          if (!runSimulation) {
                                            setRunSimulation(true);
                                            setSimulationPresets([key]);
                                            return;
                                          }
                                          setSimulationPresets((prev) => togglePresetSelection(prev, key));
                                        }}
                                      >
                                        {active && <span className="master-indicator" />}
                                        <span className="preset-guide-tag mono">{info.tag}</span>
                                        <span className="preset-guide-meta">
                                          <span className="preset-guide-title">{info.shortLabel}</span>
                                          <span className="preset-guide-text">{info.description}</span>
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>

                                <div className="field">
                                  <label htmlFor="container-telemetry">Docker Container Telemetry (optional)</label>
                                  <input id="container-telemetry"
                                    type="text"
                                    value={simulationContainer}
                                    onChange={(e) => setSimulationContainer(e.target.value)}
                                    placeholder="Auto-detect by port (or enter name)"
                                  />
                                  <span className="field-hint">
                                    Samples CPU/RAM &amp; scrapes <code>/metrics</code> automatically if exposed.
                                  </span>
                                </div>
                              </div>
                          </div>
                        </div>
                      </div>

                      {/* 04. Device & Network Throttling Accordion */}
                      <div className="runner-accordion-card" ref={reviewSectionRef}>
                        <button
                          type="button"
                          className="runner-accordion-trigger"
                          aria-expanded={openDeviceAccordion}
                          onClick={() => {
                            setActiveRunnerStep('review');
                            setOpenDeviceAccordion((v) => !v);
                          }}
                        >
                          <div className="runner-card-title-group">
                            <span className="runner-header-icon">
                              <SmartphoneIcon size={17} />
                            </span>
                            <div>
                              <h2>Device and network</h2>
                              <p>Simulate real-world devices and network conditions.</p>
                            </div>
                          </div>
                          <div className="row gap-xs">
                            <span className={`pill ${runLighthouse ? 'pill-accent' : ''}`}>
                              {!runLighthouse
                                ? 'Off'
                                : lighthousePresets.length === ALL_LH_PRESETS.length
                                  ? 'All 3 devices'
                                  : lighthousePresets.length > 1
                                    ? `${lighthousePresets.length} selected`
                                    : LIGHTHOUSE_PRESET_COPY[lighthousePresets[0]].tag}
                            </span>
                            <span className={`accordion-chevron ${openDeviceAccordion ? 'is-open' : ''}`}>
                              <ChevronDownIcon size={16} />
                            </span>
                          </div>
                        </button>

                        <div className="accordion-collapse" data-open={openDeviceAccordion ? 'true' : undefined}>
                          <div className="accordion-collapse-inner">
                              <div className="runner-accordion-body">
                                {!runLighthouse && (
                                  <div className="alert-warn row between gap-sm wrap" style={{ marginBottom: 12 }}>
                                    <span>
                                      Enable Lighthouse under Checks to customize the device and connection.
                                    </span>
                                    <button
                                      type="button"
                                      className="ghost-btn small"
                                      onClick={() => setRunLighthouse(true)}
                                    >
                                      Enable Lighthouse
                                    </button>
                                  </div>
                                )}

                                <div className="row between gap-sm wrap" style={{ marginBottom: 8 }}>
                                  <span className="tiny muted">Select 1 or more device profiles</span>
                                  <button
                                    type="button"
                                    className="ghost-btn small"
                                    onClick={() => {
                                      if (!runLighthouse) setRunLighthouse(true);
                                      setLighthousePresets(
                                        lighthousePresets.length === ALL_LH_PRESETS.length
                                          ? ['desktop']
                                          : ALL_LH_PRESETS
                                      );
                                    }}
                                  >
                                    {lighthousePresets.length === ALL_LH_PRESETS.length ? 'Reset to Desktop' : 'Select all 3'}
                                  </button>
                                </div>

                                <div className="preset-guide-list">
                                  {ALL_LH_PRESETS.map((key) => {
                                    const info = LIGHTHOUSE_PRESET_COPY[key];
                                    const active = lighthousePresets.includes(key);
                                    return (
                                      <button
                                        key={key}
                                        type="button"
                                        aria-pressed={active}
                                        className={`preset-guide-row has-indicator ${active ? 'is-active' : ''}`}
                                        onClick={() => {
                                          if (!runLighthouse) {
                                            setRunLighthouse(true);
                                            setLighthousePresets([key]);
                                            return;
                                          }
                                          setLighthousePresets((prev) => togglePresetSelection(prev, key));
                                        }}
                                      >
                                        {active && <span className="master-indicator" />}
                                        <span className="preset-guide-tag mono">{info.tag}</span>
                                        <span className="preset-guide-meta">
                                          <span className="preset-guide-title">{info.shortLabel}</span>
                                          <span className="preset-guide-text">{info.description}</span>
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                          </div>
                        </div>
                      </div>

                      {/* Target Blueprint & Features (security_audit.breaker) Accordion */}
                      <div className="runner-accordion-card">
                        <button
                          type="button"
                          className="runner-accordion-trigger"
                          aria-expanded={openManifestAccordion}
                          onClick={() => {
                            setActiveRunnerStep('review');
                            setOpenManifestAccordion((v) => !v);
                          }}
                        >
                          <div className="runner-card-title-group">
                            <span className="runner-header-icon">
                              <FileCodeIcon size={17} />
                            </span>
                            <div>
                              <h2>Manifest</h2>
                              <p>
                                Without this, Recon crawls live HTML/JS/OpenAPI (~16 pages) blind. Attach your repo manifest to expose hidden routes, features, workflows &amp; business rules.
                              </p>
                            </div>
                          </div>
                          <div className="row gap-xs">
                            <span className={`pill ${manifestStats ? 'pill-accent' : ''}`}>
                              {manifestStats
                                ? `${manifestStats.routes} routes · ${manifestStats.features} features`
                                : manifestName || 'Recommended · Optional'}
                            </span>
                            <span className={`accordion-chevron ${openManifestAccordion ? 'is-open' : ''}`}>
                              <ChevronDownIcon size={16} />
                            </span>
                          </div>
                        </button>

                        <div className="accordion-collapse" data-open={openManifestAccordion ? 'true' : undefined}>
                          <div className="accordion-collapse-inner">
                              <div className="runner-accordion-body">
                                <div className="alert-warn row between gap-xs wrap" style={{ marginBottom: 12 }}>
                                  <span>
                                    <strong>Why optional?</strong> Leave blank for external black-box targets; generate with the AI prompt below whenever you have source access so agents don&apos;t miss unlinked APIs or business-logic invariants.
                                  </span>
                                </div>
                                <div className="row between wrap gap-xs mb-sm">
                                  <span className="muted tiny">
                                    Paste <code>security_audit.breaker</code> YAML or generate one with your AI IDE:
                                  </span>
                                  <div className="row wrap gap-xs">
                                    <button
                                      type="button"
                                      className="ghost-btn small"
                                      onClick={() => {
                                        void navigator.clipboard.writeText(IDE_BREAKER_PROMPT);
                                        if (ideCopyTimerRef.current !== null) {
                                          window.clearTimeout(ideCopyTimerRef.current);
                                        }
                                        setIdePromptCopied(true);
                                        ideCopyTimerRef.current = window.setTimeout(() => {
                                          ideCopyTimerRef.current = null;
                                          setIdePromptCopied(false);
                                        }, 2000);
                                      }}
                                    >
                                      <SwapButtonLabel
                                        active={idePromptCopied}
                                        idleIcon={<CopyIcon size={13} />}
                                        activeIcon={<CheckIcon size={13} />}
                                        idleLabel="Copy IDE Prompt"
                                        activeLabel="Copied!"
                                      />
                                    </button>
                                    <button
                                      type="button"
                                      className="ghost-btn small"
                                      onClick={() => setShowIdePrompt((v) => !v)}
                                    >
                                      <SwapButtonLabel
                                        active={showIdePrompt}
                                        idleLabel="View Prompt"
                                        activeLabel="Hide Prompt"
                                      />
                                    </button>
                                    <button type="button" className="ghost-btn small" onClick={handlePickManifest}>
                                      <FileCodeIcon size={13} />
                                      <span>Load .breaker</span>
                                    </button>
                                    {manifestYaml && (
                                      <button
                                        type="button"
                                        className="ghost-btn small danger-text"
                                        onClick={() => {
                                          setManifestYaml('');
                                          setManifestName(null);
                                        }}
                                      >
                                        Clear
                                      </button>
                                    )}
                                  </div>
                                </div>

                                <div className="accordion-collapse" data-open={showIdePrompt ? 'true' : undefined}>
                                  <div className="accordion-collapse-inner">
                                      <div className="ide-prompt-drawer">
                                        <div className="muted tiny mb-xs">
                                          Paste this into Cursor, Windsurf, Copilot, Claude Code, or Antigravity inside your target repo to generate <code>security_audit.breaker</code> and ignore it in Git:
                                        </div>
                                        <pre>{IDE_BREAKER_PROMPT}</pre>
                                      </div>
                                  </div>
                                </div>

                                <textarea
                                  aria-label="Project manifest"
                                  rows={6}
                                  value={manifestYaml}
                                  onChange={(e) => setManifestYaml(e.target.value)}
                                  placeholder="Optional for live-only black-box URLs. For full route, feature, workflow & business-logic testing, paste or load security_audit.breaker YAML..."
                                />

                                <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border-subtle)' }}>
                                  <div className="row between wrap gap-xs mb-sm">
                                    <div>
                                      <strong>Role Login Credentials (Authenticated &amp; Admin Dashboards)</strong>
                                      <div className="muted tiny">
                                        {detectedManifestRoles.length > 0
                                          ? `Detected ${detectedManifestRoles.length} role(s) in .breaker — enter ID/email & password per role (kept in memory only, never saved to disk).`
                                          : 'Optional: add login credentials so agents can test authenticated dashboards, settings & privilege boundaries.'}
                                      </div>
                                    </div>
                                    {detectedManifestRoles.length === 0 && (
                                      <button
                                        type="button"
                                        className="ghost-btn small"
                                        onClick={() => setShowCustomRoleLogin((v) => !v)}
                                      >
                                        <span>{showCustomRoleLogin ? 'Hide Login Fields' : '+ Add Role Login'}</span>
                                      </button>
                                    )}
                                  </div>

                                  {(detectedManifestRoles.length > 0
                                    ? detectedManifestRoles
                                    : showCustomRoleLogin
                                      ? [
                                          { name: 'user', privilegeLevel: 1, privilegedRoutes: [], loginRoute: '' },
                                          { name: 'admin', privilegeLevel: 10, privilegedRoutes: [], loginRoute: '' },
                                        ]
                                      : []
                                  ).map((role) => {
                                    const cred = roleCredentialsByRole[role.name] ?? { identifier: '', password: '', loginRoute: role.loginRoute ?? '' };
                                    return (
                                      <div
                                        key={role.name}
                                        className="row wrap gap-xs"
                                        style={{
                                          padding: '10px 12px',
                                          marginBottom: 8,
                                          border: '1px solid var(--border-subtle)',
                                          borderRadius: 10,
                                          background: 'var(--bg-elevated)',
                                        }}
                                      >
                                        <div style={{ minWidth: 150, flex: '0 0 auto' }}>
                                          <span className="pill pill-accent mono">{role.name}</span>
                                          <div className="muted tiny" style={{ marginTop: 4 }}>
                                            Level {role.privilegeLevel}{role.loginRoute ? ` · ${role.loginRoute}` : ''}
                                          </div>
                                        </div>
                                        <input
                                          type="text"
                                          style={{ flex: '1 1 180px' }}
                                          value={cred.identifier}
                                          onChange={(e) =>
                                            setRoleCredentialsByRole((prev) => ({
                                              ...prev,
                                              [role.name]: { ...cred, identifier: e.target.value },
                                            }))
                                          }
                                          placeholder={`${role.name} Email or ID`}
                                          aria-label={`${role.name} identifier`}
                                        />
                                        <input
                                          type="password"
                                          style={{ flex: '1 1 160px' }}
                                          value={cred.password}
                                          onChange={(e) =>
                                            setRoleCredentialsByRole((prev) => ({
                                              ...prev,
                                              [role.name]: { ...cred, password: e.target.value },
                                            }))
                                          }
                                          placeholder={`${role.name} Password`}
                                          aria-label={`${role.name} password`}
                                        />
                                        {detectedManifestRoles.length === 0 && (
                                          <input
                                            type="text"
                                            style={{ flex: '1 1 140px' }}
                                            value={cred.loginRoute ?? ''}
                                            onChange={(e) =>
                                              setRoleCredentialsByRole((prev) => ({
                                                ...prev,
                                                [role.name]: { ...cred, loginRoute: e.target.value },
                                              }))
                                            }
                                            placeholder="Login path (e.g. /api/login)"
                                            aria-label={`${role.name} login route`}
                                          />
                                        )}
                                      </div>
                                    );
                                  })}

                                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border-subtle)' }}>
                                    <div className="row between wrap gap-xs mb-sm">
                                      <div>
                                        <strong>Target Service API Keys (External AI / API Exploits)</strong>
                                        <div className="muted tiny">
                                          {detectedManifestIntegrations.length > 0
                                            ? `Detected ${detectedManifestIntegrations.length} external API integration(s) — supply a key or pick one from your Gateway Pool to exercise live AI/API flows.`
                                            : 'Optional: inject a test API key (e.g. Groq) into target settings before running if your target app is unconfigured.'}
                                        </div>
                                      </div>
                                      {detectedManifestIntegrations.length === 0 && (
                                        <button
                                          type="button"
                                          className="ghost-btn small"
                                          onClick={() => setShowCustomServiceKey((v) => !v)}
                                        >
                                          <span>{showCustomServiceKey ? 'Hide API Key Input' : '+ Add Target API Key'}</span>
                                        </button>
                                      )}
                                    </div>
                                    {renderServiceKeyCards(
                                      detectedManifestIntegrations.length > 0
                                        ? detectedManifestIntegrations
                                        : showCustomServiceKey
                                          ? [
                                              {
                                                id: 'custom_service',
                                                name: 'Target Service API Key',
                                                provider: 'groq',
                                                keyField: 'groqApiKey',
                                                settingsRoute: 'PATCH /api/admin/settings',
                                                role: 'admin',
                                                inferred: true,
                                              },
                                            ]
                                          : [],
                                      detectedManifestIntegrations.length === 0
                                    )}
                                  </div>
                                </div>
                              </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Right Sticky Audit Summary Rail */}
                    <aside className="runner-summary-column">
                      <div className="audit-summary-card">
                        <div className="runner-card-header" style={{ marginBottom: 16 }}>
                          <div className="runner-card-title-group">
                            <span className="runner-header-icon neutral">
                              <ChecklistIcon size={17} />
                            </span>
                            <div>
                              <h2>Run summary</h2>
                            </div>
                          </div>
                        </div>

                        <div className="summary-metric-list">
                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <TargetIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <span className="summary-metric-label">Target</span>
                              <span className="summary-metric-value mono">
                                {targetUrl.trim() || 'Not configured'}
                              </span>
                              {auditLabel.trim() && (
                                <span className="tiny muted" style={{ marginTop: 2 }}>
                                  Label: {auditLabel.trim()}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <ActivityIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <span className="summary-metric-label">Load</span>
                              <span className="summary-metric-value">
                                {dryRunOverride
                                  ? 'Dry-Run (no attack bursts)'
                                  : skipLoad
                                    ? 'Burst Skipped (429 checks off)'
                                    : `${loadRps} req/sec · ${loadDurationSec} second${loadDurationSec === 1 ? '' : 's'}`}
                              </span>
                            </div>
                          </div>

                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <LayersIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <div className="summary-metric-head">
                                <span className="summary-metric-label">Checks</span>
                                <span className="pill pill-accent">
                                  {enabledModuleChips.length} selected
                                </span>
                              </div>
                              <div className="summary-chip-grid">
                                <AnimatePresence mode="popLayout" initial={false}>
                                  {enabledModuleChips.length > 0 ? (
                                    enabledModuleChips.map((chip) => (
                                      <motion.span
                                        key={chip}
                                        layout="position"
                                        initial={{ opacity: 0, scale: 0.9 }}
                                        animate={{ opacity: 1, scale: 1 }}
                                        exit={{ opacity: 0, scale: 0.9 }}
                                        transition={SPRING_QUICK}
                                        className="summary-module-chip"
                                      >
                                        {chip}
                                      </motion.span>
                                    ))
                                  ) : (
                                    <motion.span
                                      key="baseline"
                                      layout="position"
                                      initial={{ opacity: 0, scale: 0.9 }}
                                      animate={{ opacity: 1, scale: 1 }}
                                      exit={{ opacity: 0, scale: 0.9 }}
                                      transition={SPRING_QUICK}
                                      className="summary-module-chip"
                                    >
                                      API Recon Baseline
                                    </motion.span>
                                  )}
                                  {configuredRoleCount > 0 && (
                                    <motion.span
                                      key="role-logins"
                                      layout="position"
                                      initial={{ opacity: 0, scale: 0.9 }}
                                      animate={{ opacity: 1, scale: 1 }}
                                      exit={{ opacity: 0, scale: 0.9 }}
                                      transition={SPRING_QUICK}
                                      className="summary-module-chip"
                                    >
                                      {configuredRoleCount} Role Login{configuredRoleCount === 1 ? '' : 's'}
                                    </motion.span>
                                  )}
                                </AnimatePresence>
                              </div>
                            </div>
                          </div>

                          <div className="summary-divider" />

                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <UsersIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <span className="summary-metric-label">Traffic profile</span>
                              <span className="summary-metric-value">
                                {!runSimulation
                                  ? 'Off'
                                  : simulationPresets.length === ALL_SIM_PRESETS.length
                                    ? 'All 3 (Smoke · Spike · Ramp)'
                                    : simulationPresets.length > 1
                                      ? simulationPresets.map((p) => SIMULATION_PRESET_COPY[p].tag).join(' · ')
                                      : SIMULATION_PRESET_COPY[simulationPresets[0]].shortLabel}
                              </span>
                            </div>
                          </div>

                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <SmartphoneIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <span className="summary-metric-label">Device profile</span>
                              <span className="summary-metric-value">
                                {!runLighthouse
                                  ? 'Off'
                                  : lighthousePresets.length === ALL_LH_PRESETS.length
                                    ? 'All 3 (Desktop · Mobile · Unthrottled)'
                                    : lighthousePresets.length > 1
                                      ? lighthousePresets.map((p) => LIGHTHOUSE_PRESET_COPY[p].tag).join(' · ')
                                      : LIGHTHOUSE_PRESET_COPY[lighthousePresets[0]].shortLabel}
                              </span>
                            </div>
                          </div>

                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <FileCodeIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <span className="summary-metric-label">Manifest</span>
                              <span className="summary-metric-value">
                                {manifestStats
                                  ? `${manifestName || 'Attached'} (${manifestStats.routes} routes · ${manifestStats.features} features · ${manifestStats.workflows} flows)`
                                  : 'Live crawl only (HTML/JS/OpenAPI)'}
                              </span>
                            </div>
                          </div>
                        </div>

                        <CollapsibleSection open={showTokenEstimate}>
                          <div className="summary-divider" style={{ marginTop: 12, marginBottom: 12 }} />
                          <div className="summary-metric-row">
                            <span className="summary-metric-icon" aria-hidden="true">
                              <CpuIcon size={15} />
                            </span>
                            <div className="summary-metric-body">
                              <div className="summary-metric-head">
                                <span className="summary-metric-label">Est. token usage</span>
                                <span className="pill pill-accent">
                                  ~
                                  {tokenEstimate.minRequests === tokenEstimate.maxRequests ? (
                                    <SpringNumber value={tokenEstimate.minRequests} />
                                  ) : (
                                    <>
                                      <SpringNumber value={tokenEstimate.minRequests} />–
                                      <SpringNumber value={tokenEstimate.maxRequests} />
                                    </>
                                  )}{' '}
                                  reqs
                                </span>
                              </div>
                              <div className="token-estimate-total">
                                <span>
                                  ~<SpringNumber value={tokenEstimate.minTokens} /> –{' '}
                                  <SpringNumber value={tokenEstimate.maxTokens} /> tok
                                </span>
                              </div>
                              <div className="token-bar-track" aria-hidden="true">
                                {tokenEstimate.phases.map((phase) => {
                                  const phaseMid = (phase.minTokens + phase.maxTokens) / 2;
                                  const totalMid = Math.max(
                                    1,
                                    tokenEstimate.phases.reduce((s, p) => s + (p.minTokens + p.maxTokens) / 2, 0)
                                  );
                                  const pct = (phaseMid / totalMid) * 100;
                                  return (
                                    <motion.div
                                      key={phase.id}
                                      className={`token-bar-seg phase-${phase.id}`}
                                      initial={false}
                                      animate={{ width: `${pct.toFixed(1)}%` }}
                                      transition={SPRING_SNAPPY}
                                    />
                                  );
                                })}
                              </div>
                              <div className="token-phase-list">
                                {tokenEstimate.phases.map((phase) => (
                                  <div key={phase.id} className="token-phase-row">
                                    <span className="token-phase-name">
                                      <span className={`token-phase-dot phase-${phase.id}`} aria-hidden="true" />
                                      <span>{phase.label}</span>
                                    </span>
                                    <span className="token-phase-val">
                                      {phase.maxTokens > 0 ? (
                                        <>
                                          ~<SpringNumber value={phase.minTokens} compact />–
                                          <SpringNumber value={phase.maxTokens} compact />
                                        </>
                                      ) : (
                                        phase.note ?? '0 tok'
                                      )}
                                    </span>
                                  </div>
                                ))}
                              </div>
                              {requireApproval && (
                                <span className="tiny muted" style={{ marginTop: 6 }}>
                                  Review gate: +~3k tok only if AI plan revision requested
                                </span>
                              )}
                              {tokenEstimate.lastMatchedRun && (
                                <span className="tiny muted" style={{ marginTop: 4 }}>
                                  Last similar run: {tokenEstimate.lastMatchedRun.totalTokens.toLocaleString()} tok ·{' '}
                                  {tokenEstimate.lastMatchedRun.modelRequests} reqs
                                </span>
                              )}
                              {tokenEstimate.notes.length > 0 && (
                                <span className="tiny muted" style={{ marginTop: 3 }}>
                                  {tokenEstimate.notes.join(' · ')}
                                </span>
                              )}
                            </div>
                          </div>
                        </CollapsibleSection>

                        <CollapsibleSection open={!dryRunOverride && (!browserTesting || !browserInternals)}>
                          <div className="alert-warn row between gap-xs wrap" style={{ marginTop: 12 }}>
                            <span>
                              {!browserTesting
                                ? 'Browser security probes disabled (no Chromium preview).'
                                : 'DevTools cookie & storage tampering disabled.'}
                            </span>
                            <button
                              type="button"
                              className="ghost-btn small"
                              onClick={() =>
                                void updateBrowserOptIns({
                                  browserTestingOptIn: true,
                                  browserInternalsOptIn: true,
                                })
                              }
                            >
                              Enable
                            </button>
                          </div>
                        </CollapsibleSection>

                        <CollapsibleSection open={missingCoreAgents}>
                          <div className="alert-warn row between gap-xs wrap" style={{ marginTop: 10 }}>
                            <span>Enable a provider in the LLM gateway.</span>
                            <button type="button" className="ghost-btn small" onClick={() => setTab('gateway')}>
                              LLM Gateway
                            </button>
                          </div>
                        </CollapsibleSection>

                        <CollapsibleSection open={Boolean(!dryRunOverride && settings && runnerTargetHost && !runnerHostAllowlisted)}>
                          <div className="alert-warn row between gap-xs wrap" style={{ marginTop: 10 }}>
                            <span>
                              <code>{runnerTargetHost?.host}</code> is outside the allowlist.
                            </span>
                            <button
                              type="button"
                              className="ghost-btn small"
                              onClick={() => void authorizeTargetHost(targetUrl)}
                            >
                              Authorize
                            </button>
                          </div>
                        </CollapsibleSection>

                        <CollapsibleSection open={Boolean(!missingCoreAgents && settings && browserTesting && !browserDecisionReady)}>
                          <div className="alert-warn row between gap-xs wrap" style={{ marginTop: 10 }}>
                            <span>Browser Decision virtual key has no active API — deterministic Chromium probes will run.</span>
                            <button type="button" className="ghost-btn small" onClick={() => setTab('gateway')}>
                              LLM Gateway
                            </button>
                          </div>
                        </CollapsibleSection>
                      </div>

                      <div className="audit-summary-card">
                        <div className="runner-card-header" style={{ marginBottom: 12 }}>
                          <div className="runner-card-title-group">
                            <span className="runner-header-icon neutral">
                              <ZapIcon size={16} />
                            </span>
                            <div>
                              <h2>Execution pipeline</h2>
                            </div>
                          </div>
                          <span className={`pill ${dryRunOverride ? 'sev-medium' : 'pill-accent'}`}>
                            {dryRunOverride ? 'Dry-Run' : 'Live Audit'}
                          </span>
                        </div>

                        <div className="runner-pipeline-list">
                          <div className="runner-pipeline-row">
                            <span className="runner-pipeline-step">
                              <span className="runner-pipeline-num">1</span>
                              <span>Recon &amp; Case Design</span>
                            </span>
                            <span className="muted tiny">
                              {manifestStats ? `${manifestStats.routes} manifest routes` : 'Live crawl'}
                            </span>
                          </div>

                          <div className={`runner-pipeline-row ${requireApproval ? '' : 'is-dim'}`}>
                            <span className="runner-pipeline-step">
                              <span className="runner-pipeline-num">2</span>
                              <span>Plan Review Gate</span>
                            </span>
                            <span className="muted tiny">
                              {requireApproval ? 'Pause for approval' : 'Auto-run'}
                            </span>
                          </div>

                          <div className={`runner-pipeline-row ${dryRunOverride ? 'is-dim' : ''}`}>
                            <span className="runner-pipeline-step">
                              <span className="runner-pipeline-num">3</span>
                              <span>Execution Lanes</span>
                            </span>
                            <span className="muted tiny">
                              {dryRunOverride
                                ? 'Skipped'
                                : [
                                    'API',
                                    browserTesting ? 'Browser' : null,
                                    !skipLoad ? 'Load' : null,
                                    runLighthouse ? 'LH' : null,
                                    runSimulation ? 'Sim' : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                            </span>
                          </div>

                          <div className="runner-pipeline-row">
                            <span className="runner-pipeline-step">
                              <span className="runner-pipeline-num">4</span>
                              <span>{dryRunOverride ? 'Plan Report' : 'Analyst & Report'}</span>
                            </span>
                            <span className="muted tiny">
                              {dryRunOverride ? 'No triage' : 'Triage + diff'}
                            </span>
                          </div>
                        </div>

                        <div className="summary-divider" style={{ margin: '10px 0' }} />

                        <div className="row between wrap gap-xs">
                          <button
                            type="button"
                            className="ghost-btn small"
                            onClick={() => setTab('gateway')}
                          >
                            <ServerIcon size={13} />
                            <span>
                              {readyGatewayCount > 0 ? `${readyGatewayCount} Gateway Ready` : 'Setup Gateway'}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="ghost-btn small"
                            onClick={() => jumpToRunnerStep('review')}
                          >
                            <span>
                              {detectedManifestRoles.length > 0
                                ? `Roles ${configuredRoleCount}/${detectedManifestRoles.length}`
                                : `Roles ${configuredRoleCount}`}
                            </span>
                          </button>
                        </div>
                      </div>
                    </aside>
                  </div>

                  {projectRuns.length > 0 && (
                    <div className="panel runner-explorer-card" style={{ marginTop: 16 }}>
                      <div className="panel-head wrap">
                        <span>Surface &amp; Queue Explorer</span>
                        <div className="row wrap gap-xs">
                          <select
                            aria-label="Inspect run surface and queue"
                            style={{ width: 220 }}
                            value={selectedRunId === '__new__' ? '__new__' : (activeRun?.id ?? '__new__')}
                            onChange={(e) => {
                              setSelectedRunId(e.target.value);
                              if (e.target.value !== '__new__') setMonitorCleared(false);
                            }}
                          >
                            <option value="__new__">New audit (clean view)</option>
                            {projectRuns.map((r) => (
                              <option key={r.id} value={r.id}>
                                {formatRunName(r)}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="ghost-btn small"
                            onClick={() => {
                              setSelectedRunId('__new__');
                              setAuditLabel('');
                            }}
                          >
                            New audit
                          </button>
                          <Tooltip label="Click twice or hold to delete selected run">
                            <HoldConfirmButton
                              className="ghost-btn small danger-text"
                              disabled={!activeRun || running}
                              onConfirm={() => {
                                if (activeRun) void handleDeleteRun(activeRun.id);
                              }}
                              label="Delete"
                              confirmLabel="Delete?"
                              holdingLabel="Hold…"
                              icon={<TrashIcon size={13} />}
                            />
                          </Tooltip>
                          <Tooltip label="Click twice or hold to clear all project runs">
                            <HoldConfirmButton
                              className="ghost-btn small danger-text"
                              disabled={running || projectRuns.length === 0}
                              onConfirm={() => void handleClearProjectRuns()}
                              label="Clear All"
                              confirmLabel="Clear all?"
                              holdingLabel="Hold to Clear"
                            />
                          </Tooltip>
                        </div>
                      </div>

                      {!activeRun ? (
                        <div className="empty-inline">
                          Select a previous run from the dropdown above to inspect its crawled Attack Surface and Test Queue.
                        </div>
                      ) : (
                        <>
                          <div className="row between wrap gap-xs mb-sm">
                            <div className="segmented-pills" role="tablist">
                              {[
                                {
                                  id: 'surface' as const,
                                  label: `Attack Surface (${activeRun.attackSurface?.routes.length ?? 0})`,
                                },
                                {
                                  id: 'queue' as const,
                                  label: `Test Queue (${filteredQueue.length})`,
                                },
                              ].map((seg) => {
                                const selected = runnerExploreTab === seg.id;
                                return (
                                  <button
                                    key={seg.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    className={`seg-btn has-indicator ${selected ? 'is-selected' : ''}`}
                                    onClick={() => setRunnerExploreTab(seg.id)}
                                  >
                                    {selected && (
                                      <motion.span
                                        layoutId="runnerExploreIndicator"
                                        className="seg-indicator"
                                        transition={SPRING_SNAPPY}
                                      />
                                    )}
                                    <span className="seg-text">{seg.label}</span>
                                  </button>
                                );
                              })}
                            </div>

                            {runnerExploreTab === 'queue' && (
                              <select
                                aria-label="Filter queued cases by type"
                                style={{ width: 160 }}
                                value={queueFilter}
                                onChange={(e) => setQueueFilter(e.target.value as 'all' | TestCaseType)}
                              >
                                <option value="all">All Types</option>
                                <option value="api_load">api_load</option>
                                <option value="api_security">api_security</option>
                                <option value="ui_security">ui_security</option>
                                <option value="browser_internals">browser_internals</option>
                                <option value="chaos">chaos</option>
                              </select>
                            )}
                          </div>

                          <PanelSwitch
                            panelKey={runnerExploreTab}
                            direction={runnerExploreTab === 'queue' ? 1 : -1}
                          >
                            {runnerExploreTab === 'surface' && activeRun.attackSurface && (
                              <div className="stack-sm">
                                {activeRun.attackSurface.projectBrief && (
                                  <div className="card stack-xs" style={{ padding: '10px 12px' }}>
                                    <div className="row between wrap gap-xs">
                                      <strong>
                                        {activeRun.attackSurface.projectBrief.appName
                                          ? `${activeRun.attackSurface.projectBrief.appName} — Project Brief`
                                          : 'Project Brief'}
                                      </strong>
                                      {activeRun.attackSurface.projectBrief.primaryUseCases.length > 0 && (
                                        <span className="pill pill-accent">
                                          {activeRun.attackSurface.projectBrief.primaryUseCases.length} use case(s)
                                        </span>
                                      )}
                                    </div>
                                    <div className="tiny muted">
                                      {activeRun.attackSurface.projectBrief.summary}
                                    </div>
                                  </div>
                                )}
                                <div className="clean-table-wrap">
                                  <table className="clean-table">
                                    <thead>
                                      <tr>
                                        <th>Method</th>
                                        <th>Path</th>
                                        <th>Status</th>
                                        <th>Provenance</th>
                                        <th>Notes</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {activeRun.attackSurface.routes.map((rt) => (
                                        <tr key={rt.id}>
                                          <td className="mono">{rt.method}</td>
                                          <td className="mono">{rt.path}</td>
                                          <td>{rt.observedStatus ?? '—'}</td>
                                          <td>
                                            <span className={`pill ${rt.provenance === 'contradiction' ? 'sev-high' : ''}`}>
                                              {rt.provenance}
                                            </span>
                                          </td>
                                          <td className="muted tiny">
                                            {rt.contradictionNote ?? (rt.observedRequiresAuth ? 'Auth enforced' : 'Accessible')}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            )}

                            {runnerExploreTab === 'queue' && (
                              <div className="clean-table-wrap">
                                <table className="clean-table">
                                  <thead>
                                    <tr>
                                      <th>ID</th>
                                      <th>Type</th>
                                      <th>Target</th>
                                      <th>Status</th>
                                      <th>Hypothesis</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {filteredQueue.map((tc) => (
                                      <tr key={tc.id}>
                                        <td className="mono tiny">{tc.id}</td>
                                        <td className="mono tiny">
                                          <div className="row wrap gap-xs">
                                            <span>{tc.type}</span>
                                            {tc.coverageTag && (
                                              <span
                                                className={`pill ${
                                                  tc.category === 'ai_safety'
                                                    ? 'pill-warn'
                                                    : tc.category === 'functional'
                                                      ? 'pill-accent'
                                                      : ''
                                                }`}
                                              >
                                                {tc.coverageTag}
                                              </span>
                                            )}
                                          </div>
                                        </td>
                                        <td className="mono tiny">{tc.target}</td>
                                        <td>
                                          <span
                                            className={`pill ${
                                              tc.status === 'failed'
                                                ? 'sev-high'
                                                : tc.status === 'passed'
                                                  ? 'sev-low'
                                                  : tc.status === 'inconclusive'
                                                    ? 'pill-warn'
                                                    : ''
                                            }`}
                                          >
                                            {tc.status === 'failed'
                                              ? 'exploited'
                                              : tc.status === 'inconclusive'
                                                ? 'blocked'
                                                : tc.status}
                                          </span>
                                        </td>
                                        <td className="muted tiny">{tc.hypothesis}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </PanelSwitch>
                        </>
                      )}
                    </div>
                  )}
                </section>
            )}

            {tab === 'monitor' && (
                <section className="page-section">
                  <div className="page-head">
                    <div>
                      <h1>Live monitor</h1>
                    </div>
                    <div className="row wrap gap-xs">
                      {projectRuns.length > 0 && !running && (
                        <select
                          aria-label="Inspect previous run telemetry"
                          className="run-picker"
                          value={monitorCleared ? '__cleared__' : (activeRun?.id ?? '__cleared__')}
                          onChange={(e) => {
                            if (e.target.value === '__cleared__') {
                              handleClearMonitor();
                            } else {
                              setMonitorCleared(false);
                              setMonitorRun(null);
                              setSelectedRunId(e.target.value);
                            }
                          }}
                        >
                          <option value="__cleared__">Cleared / Ready for next audit</option>
                          {projectRuns.map((r) => (
                            <option key={r.id} value={r.id}>
                              {formatRunName(r)}
                            </option>
                          ))}
                        </select>
                      )}
                      <span className="pill pill-accent">
                        {events.length} telemetry {events.length === 1 ? 'event' : 'events'}
                      </span>
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={running || (monitorStatus === 'idle' && events.length === 0)}
                        onClick={handleClearMonitor}
                      >
                        Clear monitor
                      </button>
                      <button
                        type="button"
                        className="primary-btn"
                        disabled={running}
                        onClick={() => {
                          setSelectedRunId('__new__');
                          setAuditLabel('');
                          setTab('run');
                        }}
                      >
                        <span>New audit</span>
                        <ArrowUpRightIcon size={14} />
                      </button>
                    </div>
                  </div>

                  <div className="panel monitor-status-bar" data-state={monitorStatus} role="status">
                    <div className="row gap-sm" style={{ flex: 1 }}>
                      {monitorStatus === 'running' ? (
                        <span className="monitor-spinner" aria-hidden="true" />
                      ) : (
                        <span
                          className="dot"
                          style={{
                            width: 9,
                            height: 9,
                            background:
                              monitorStatus === 'awaiting_approval'
                                ? 'var(--sun)'
                                : monitorStatus === 'completed'
                                  ? 'var(--safe)'
                                  : monitorStatus === 'failed'
                                    ? 'var(--danger)'
                                    : 'var(--graphite)',
                          }}
                        />
                      )}
                      <div>
                        <strong>{runStatusLabels[monitorStatus]}</strong>
                        {(monitorStatus === 'running' || monitorStatus === 'awaiting_approval') && (
                          <div className="muted tiny">
                            {events.find((event) => event.kind !== 'error')?.message ??
                              'Waiting for first telemetry event…'}
                          </div>
                        )}
                      </div>
                    </div>
                    {(running || elapsedMs > 0) && (
                      <div className="mono elapsed-badge">Elapsed {formatElapsed(elapsedMs)}</div>
                    )}
                    {monitorStatus === 'running' && (
                      <motion.div
                        className="monitor-scan-beam"
                        animate={{ x: ['-100%', '220%'] }}
                        transition={{ duration: 2.2, repeat: Infinity, ease: 'linear' }}
                      />
                    )}
                  </div>

                    <CollapsibleSection open={Boolean(pendingApproval && monitorStatus === 'awaiting_approval')}>
                      {pendingApproval && monitorStatus === 'awaiting_approval' && (
                        <section
                          className="panel approval-workbench"
                          aria-label="Test Plan Approval Gate"
                        >
                          <div className="panel-head wrap">
                            <div className="row gap-xs">
                              <span className="pill pill-accent">HUMAN REVIEW REQUIRED</span>
                              <strong>Planned Test Cases ({pendingApproval.testCases.length})</strong>
                            </div>
                            <div className="row gap-xs wrap">
                              <button
                                type="button"
                                className="ghost-btn danger-text"
                                onClick={handleKillSwitch}
                              >
                                <StopOctagonIcon size={13} />
                                <span>Abort Run</span>
                              </button>
                              <button
                                type="button"
                                className="primary-btn"
                                disabled={pendingApproval.testCases.length === 0 || revisingPlan}
                                onClick={() => void handleApprovePlan()}
                              >
                                <CheckIcon size={14} />
                                <span>Approve &amp; Start Audit ({pendingApproval.testCases.length})</span>
                              </button>
                            </div>
                          </div>

                          <div className="approval-prompt-row">
                            <input
                              type="text"
                              aria-label="Ask Test Case Designer to revise planned test cases"
                              placeholder="Ask Test Case Designer for edits (e.g. 'Drop load checks, add IDOR test on /api/orders/2, test checkout promo storage')..."
                              value={approvalFeedback}
                              onChange={(e) => setApprovalFeedback(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && approvalFeedback.trim()) {
                                  void handleRevisePlan();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="ghost-btn"
                              disabled={!approvalFeedback.trim() || revisingPlan}
                              onClick={() => void handleRevisePlan()}
                            >
                              <ZapIcon size={13} />
                              <SwapButtonLabel
                                active={revisingPlan}
                                idleLabel="Ask Designer to Revise"
                                activeLabel="Designer Revising..."
                              />
                            </button>
                          </div>

                          <div className="clean-table-wrap" style={{ maxHeight: 260 }}>
                            <table className="clean-table">
                              <thead>
                                <tr>
                                  <th>ID</th>
                                  <th>Type</th>
                                  <th>Target</th>
                                  <th>Hypothesis</th>
                                  <th style={{ width: 64 }}>Action</th>
                                </tr>
                              </thead>
                              <tbody>
                                {pendingApproval.testCases.map((tc) => (
                                  <tr key={tc.id}>
                                    <td className="mono tiny">{tc.id}</td>
                                    <td>
                                      <div className="row wrap gap-xs">
                                        <span className="pill mono">{tc.type}</span>
                                        {tc.coverageTag && (
                                          <span
                                            className={`pill ${
                                              tc.category === 'ai_safety'
                                                ? 'pill-warn'
                                                : tc.category === 'functional'
                                                  ? 'pill-accent'
                                                  : ''
                                            }`}
                                          >
                                            {tc.coverageTag}
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td className="mono tiny">{tc.target}</td>
                                    <td className="tiny muted">{tc.hypothesis}</td>
                                    <td>
                                      <button
                                        type="button"
                                        className="ghost-btn small danger-text"
                                        title={`Remove ${tc.id}`}
                                        onClick={() =>
                                          setPendingApproval((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  testCases: prev.testCases.filter((item) => item.id !== tc.id),
                                                }
                                              : null
                                          )
                                        }
                                      >
                                        <TrashIcon size={12} />
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </section>
                      )}
                    </CollapsibleSection>

                  <CollapsibleSection open={Boolean(monitorError)}>
                    {monitorError && (
                      <div className="alert-error" role="alert">
                        <div className="row between wrap gap-sm">
                          <div>
                            <strong>{jsonError ? 'Unable to read JSON' : 'Audit error'}</strong>
                            <div>{monitorError}</div>
                          </div>
                          {!running &&
                            activeMonitorFullRun &&
                            !activeMonitorFullRun.dryRun &&
                            activeMonitorResumable &&
                            activeMonitorResumable.retryCaseIds.length +
                              activeMonitorResumable.failedLighthousePresets.length +
                              activeMonitorResumable.failedSimulationPresets.length >
                              0 && (
                              <button
                                type="button"
                                className="ghost-btn small"
                                onClick={() => void executeResume(activeMonitorFullRun.id)}
                              >
                                <PlayTriangleIcon size={12} />
                                <span>
                                  Continue from errors (
                                  {activeMonitorResumable.retryCaseIds.length +
                                    activeMonitorResumable.failedLighthousePresets.length +
                                    activeMonitorResumable.failedSimulationPresets.length}
                                  )
                                </span>
                              </button>
                            )}
                        </div>
                      </div>
                    )}
                  </CollapsibleSection>

                  <div className="monitor-workspace-grid">
                    <div className="monitor-left-col">
                      <AgentFlow
                        key={events[0]?.runId ?? activeProjectId}
                        events={events}
                        running={monitorStatus === 'running'}
                        awaitingApproval={monitorStatus === 'awaiting_approval'}
                      />

                      <section className="panel browser-logs-panel">
                        <div className="panel-head">
                          <span>Browser logs</span>
                          <span className="pill">
                            {browserLogs.length} {browserLogs.length === 1 ? 'entry' : 'entries'}
                          </span>
                        </div>
                        {browserLogs.length === 0 ? (
                          <div className="empty-inline">
                            {monitorStatus === 'running'
                              ? 'Waiting for browser agent execution logs…'
                              : 'No browser agent logs recorded for this audit.'}
                          </div>
                        ) : (
                          <div className="browser-logs-list" role="log" aria-label="Browser agent logs">
                            {browserLogs.map((entry) => {
                              const level =
                                entry.kind === 'error' || entry.data?.level === 'error' || entry.data?.ok === false
                                  ? 'error'
                                  : entry.data?.level === 'warn' || entry.data?.skippedReason
                                    ? 'warn'
                                    : 'info';
                              const detail =
                                typeof entry.data?.output === 'string' && !entry.message.includes(entry.data.output)
                                  ? entry.data.output
                                  : null;
                              return (
                                <div key={entry.id} className={`browser-log-row browser-log-${level}`}>
                                  <span className="mono tiny muted">{new Date(entry.timestamp).toLocaleTimeString()}</span>
                                  <span className={`pill browser-log-level-${level}`}>{level.toUpperCase()}</span>
                                  {entry.testCaseId && <span className="pill mono">{entry.testCaseId}</span>}
                                  <span className="browser-log-msg">
                                    {entry.message}
                                    {detail && <span className="muted"> — {detail}</span>}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    </div>

                    <div className="monitor-right-col">
                      <section className="panel telemetry-3d-panel">
                        <div className="telemetry-split">
                          <div className="telemetry-info">
                            <div className="row between gap-xs">
                              <span className="telemetry-label">Run activity</span>
                              <span
                                className={`pill ${
                                  monitorStatus === 'running' || monitorStatus === 'awaiting_approval'
                                    ? 'pill-accent'
                                    : ''
                                }`}
                              >
                                {monitorStatus === 'running'
                                  ? 'Engine running'
                                  : monitorStatus === 'awaiting_approval'
                                    ? 'Engine paused'
                                    : 'Engine idle'}
                              </span>
                            </div>
                            <div className="telemetry-stats-row">
                              <div className="telemetry-stat-box">
                                <small>Events</small>
                                <strong><AnimatedNumber value={events.length} /></strong>
                              </div>
                              <div className="telemetry-stat-box">
                                <small>Browser Ops</small>
                                <strong><AnimatedNumber value={browserLogs.length} /></strong>
                              </div>
                              <div className="telemetry-stat-box">
                                <small>Signals</small>
                                <strong className={liveFindingsCount > 0 ? 'stat-danger' : ''}>
                                  <AnimatedNumber value={liveFindingsCount} />
                                </strong>
                              </div>
                            </div>
                            {latestSimSample && (
                              <div className="sim-live-strip mono tiny">
                                <span>VUs {latestSimSample.users}</span>
                                <span>{latestSimSample.rps} req/s</span>
                                <span>fail {latestSimSample.failRatioPct}%</span>
                                <span>p95 {latestSimSample.p95Ms}ms</span>
                                {latestSimSample.cpuPct !== undefined && (
                                  <span>CPU {latestSimSample.cpuPct}%</span>
                                )}
                              </div>
                            )}
                          </div>

                          {monitorStatus === 'running' && (
                            <div className="telemetry-orb-box">
                              <Suspense fallback={null}>
                                <ThreeHeroScene auditing alertCount={liveFindingsCount} variant="telemetry" />
                              </Suspense>
                            </div>
                          )}
                        </div>
                      </section>

                      <section className="panel browser-viewport">
                        <div className="panel-head">
                          <div className="row gap-xs">
                            <MonitorIcon size={15} />
                            <span>Browser preview</span>
                          </div>
                          {latestBrowserFrame && !frameLoadError && (
                            <span className="pill">{monitorStatus === 'running' ? 'Live' : 'Last frame'}</span>
                          )}
                        </div>
                        {latestBrowserFrame && !frameLoadError ? (
                          <img
                            src={latestBrowserFrame}
                            alt="Latest live browser agent frame"
                            onError={() => setFrameLoadError(true)}
                          />
                        ) : (
                          <div className="browser-waiting">
                            <MonitorIcon size={26} />
                            <span className="mono tiny">{monitoredRun?.targetUrl || targetUrl.trim() || activeProject?.targetUrl}</span>
                            <p>{frameLoadError
                              ? 'The last browser frame could not be displayed.'
                              : browserSkippedOptIn || (showingMonitorRun && !browserTesting)
                                ? 'Browser checks are disabled for this run.'
                                : monitorStatus === 'running'
                                  ? 'Waiting for the first frame from Chromium…'
                                  : 'A preview appears here during browser checks.'}</p>
                          </div>
                        )}
                      </section>
                    </div>
                  </div>
                </section>
            )}

            {tab === 'diagnostics' && (
                <BrowserDiagnostics
                  api={api}
                  defaultTargetUrl={targetUrl}
                  onInspectArtifact={(k) => void handleInspectArtifact(k)}
                />
            )}

            {tab === 'reports' && (
                <ReportsView
                  projectRuns={projectRuns}
                  reportRun={reportRun}
                  running={running}
                  gatewayPool={settings?.gateway?.pool ?? []}
                  gatewayUsage={gatewayUsageEvents}
                  onRefreshUsage={refreshGatewayUsage}
                  formatRunName={formatRunName}
                  onSelectRun={(runId) => setSelectedRunId(runId)}
                  onConfigure={() => setTab('run')}
                  onDeleteRun={(runId) => void handleDeleteRun(runId)}
                  onClearAllRuns={() => void handleClearProjectRuns()}
                  onExportReport={(runId, format) => api.exportReport(runId, format)}
                  onInspectArtifact={(k) => void handleInspectArtifact(k)}
                />
            )}

            {tab === 'gateway' && (
                settings && (
                  <GatewayView
                    settings={settings}
                    onSave={async (next) => {
                      await api.saveSettings(next);
                      setSettings(next);
                      setDryRunOverride(next.safety.dryRun);
                    }}
                    onTestEntry={(entry) => api.testGatewayEntry(entry)}
                    onFetchStatus={() => api.getGatewayStatus()}
                    onFetchUsage={() => api.getGatewayUsage()}
                    onClearUsage={() => api.clearGatewayUsage()}
                  />
                )
            )}

            {tab === 'settings' && (
                settings && (
                  <SettingsView
                    settings={settings}
                    onSave={async (next) => {
                      await api.saveSettings(next);
                      setSettings(next);
                      setDryRunOverride(next.safety.dryRun);
                    }}
                    onOpenGateway={() => setTab('gateway')}
                  />
                )
            )}
          </PageTransition>
        </div>
      </main>

      <ModalDialog
        open={Boolean(rolePromptModal)}
        onClose={() => setRolePromptModal(null)}
        wide
        ariaLabel="Role credentials and target service API keys"
      >
        {rolePromptModal && (
          <>
            <div className="panel-head">
              <div className="row gap-xs">
                <UsersIcon size={16} />
                <strong>
                  {rolePromptModal.integrations.length > 0 && rolePromptModal.roles.length > 0
                    ? 'Enter .breaker Role Logins & Service API Keys'
                    : rolePromptModal.integrations.length > 0
                      ? 'Configure Target Service API Key (.breaker)'
                      : 'Enter Login Credentials for .breaker Roles'}
                </strong>
              </div>
              <button type="button" className="ghost-btn small" onClick={() => setRolePromptModal(null)}>
                Cancel
              </button>
            </div>
            <p className="muted tiny mb-md">
              {rolePromptModal.roles.length > 0
                ? `Detected ${rolePromptModal.roles.length} ${rolePromptModal.roles.length === 1 ? 'role' : 'roles'}`
                : 'No roles required'}
              {rolePromptModal.integrations.length > 0
                ? ` and ${rolePromptModal.integrations.length} external API ${rolePromptModal.integrations.length === 1 ? 'integration' : 'integrations'}`
                : ''}{' '}
              in your manifest. Credentials and target API keys stay strictly in memory—leave API keys blank if your target app already has them set.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '52vh', overflowY: 'auto', marginBottom: 16 }}>
              {rolePromptModal.roles.map((role) => {
                const cred = roleCredentialsByRole[role.name] ?? { identifier: '', password: '' };
                return (
                  <div
                    key={role.name}
                    style={{
                      padding: '10px 12px',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 10,
                      background: 'var(--bg-elevated)',
                    }}
                  >
                    <div className="row between wrap gap-xs mb-xs">
                      <div className="row gap-xs">
                        <span className="pill pill-accent mono">{role.name}</span>
                        <span className="tiny muted">Privilege Level {role.privilegeLevel}</span>
                      </div>
                      <span className="tiny muted mono">
                        {role.loginRoute || 'Auto-detected login'} · {role.privilegedRoutes.length} privileged{' '}
                        {role.privilegedRoutes.length === 1 ? 'route' : 'routes'}
                      </span>
                    </div>
                    <div className="row wrap gap-xs">
                      <input
                        type="text"
                        style={{ flex: '1 1 200px' }}
                        value={cred.identifier}
                        onChange={(e) =>
                          setRoleCredentialsByRole((prev) => ({
                            ...prev,
                            [role.name]: { ...cred, identifier: e.target.value },
                          }))
                        }
                        placeholder={`${role.name} Email or ID`}
                      />
                      <input
                        type="password"
                        style={{ flex: '1 1 180px' }}
                        value={cred.password}
                        onChange={(e) =>
                          setRoleCredentialsByRole((prev) => ({
                            ...prev,
                            [role.name]: { ...cred, password: e.target.value },
                          }))
                        }
                        placeholder={`${role.name} Password`}
                      />
                    </div>
                  </div>
                );
              })}
              {rolePromptModal.integrations.length > 0 && (
                <div style={{ marginTop: rolePromptModal.roles.length > 0 ? 6 : 0 }}>
                  {renderServiceKeyCards(rolePromptModal.integrations, false)}
                </div>
              )}
            </div>
            <div className="row between wrap gap-xs">
              <button
                type="button"
                className="ghost-btn"
                onClick={() => void launchAudit(rolePromptModal.override, true)}
              >
                Skip Missing &amp; Launch
              </button>
              <button
                type="button"
                className="primary-btn"
                onClick={() => void launchAudit(rolePromptModal.override, true)}
              >
                <PlayTriangleIcon size={13} />
                <span>Save &amp; Launch Audit</span>
              </button>
            </div>
          </>
        )}
      </ModalDialog>

      <ModalDialog
        open={Boolean(artifactModal)}
        onClose={() => setArtifactModal(null)}
        wide={Boolean(artifactModal?.key.endsWith('.html'))}
        ariaLabel={artifactModal ? `Artifact ${artifactModal.key}` : 'Artifact viewer'}
      >
        {artifactModal && (
          <>
            <div className="panel-head">
              <span className="mono">Artifact: {artifactModal.key}</span>
              <div className="row gap-xs">
                {artifactModal.key.endsWith('.html') && (
                  <button
                    type="button"
                    className="ghost-btn small"
                    onClick={() => {
                      const blob = new Blob([artifactModal.body], { type: 'text/html' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = artifactModal.key;
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }}
                  >
                    Download .html
                  </button>
                )}
                <button type="button" className="ghost-btn small" onClick={() => setArtifactModal(null)}>
                  Close
                </button>
              </div>
            </div>
            {artifactModal.key.endsWith('.html') ? (
              <iframe
                title={`Artifact ${artifactModal.key}`}
                srcDoc={artifactModal.body}
                sandbox="allow-scripts"
                className="artifact-html-frame"
              />
            ) : (
              <pre>{artifactModal.body}</pre>
            )}
          </>
        )}
      </ModalDialog>

      <ModalDialog
        open={Boolean(dockerCheckModal)}
        onClose={() => {
          if (dockerCheckModal?.phase === 'needs_action') setDockerCheckModal(null);
        }}
        ariaLabel="Checking Docker status"
      >
        {dockerCheckModal && (
          <div className="stack-md">
            <div className="row between gap-sm">
              <div className="row gap-xs">
                <ServerIcon size={18} />
                <h2 style={{ margin: 0 }}>
                  {dockerCheckModal.phase === 'checking'
                    ? 'Checking Docker status...'
                    : dockerCheckModal.phase === 'starting'
                      ? 'Starting Docker containers...'
                      : 'Docker required for selected checks'}
                </h2>
              </div>
              {dockerCheckModal.phase === 'needs_action' && (
                <button
                  type="button"
                  className="ghost-btn small"
                  onClick={() => setDockerCheckModal(null)}
                >
                  Cancel
                </button>
              )}
            </div>

            {dockerCheckModal.phase !== 'needs_action' ? (
              <div className="stack-sm">
                <p className="muted" style={{ margin: 0 }}>
                  {dockerCheckModal.phase === 'checking'
                    ? 'Verifying that Docker Desktop and the required browser / traffic simulation containers are running before spending LLM tokens.'
                    : 'Docker Desktop is awake. Booting the browser / simulation containers now...'}
                </p>
                <div className="row wrap gap-xs">
                  {dockerCheckModal.needsBrowser && (
                    <span className="pill">Browser / Lighthouse container</span>
                  )}
                  {dockerCheckModal.needsSimulation && (
                    <span className="pill">Locust / Toxiproxy containers</span>
                  )}
                </div>
              </div>
            ) : (
              <div className="stack-sm">
                <div className="alert-error" role="alert">
                  {dockerCheckModal.result?.message ||
                    'Docker is not available for the enabled browser or traffic checks.'}
                </div>
                <div className="row wrap gap-xs tiny muted">
                  <span className={`pill ${dockerCheckModal.result?.dockerInstalled ? 'sev-low' : 'sev-high'}`}>
                    Docker CLI: {dockerCheckModal.result?.dockerInstalled ? 'Installed' : 'Missing'}
                  </span>
                  <span className={`pill ${dockerCheckModal.result?.daemonRunning ? 'sev-low' : 'sev-high'}`}>
                    Engine: {dockerCheckModal.result?.daemonRunning ? 'Running' : 'Stopped'}
                  </span>
                  {dockerCheckModal.needsBrowser && (
                    <span className={`pill ${dockerCheckModal.result?.browserReady ? 'sev-low' : 'pill-warn'}`}>
                      Browser runner: {dockerCheckModal.result?.browserReady ? 'Ready' : 'Stopped'}
                    </span>
                  )}
                  {dockerCheckModal.needsSimulation && (
                    <span
                      className={`pill ${
                        dockerCheckModal.result?.locustReady && dockerCheckModal.result?.toxiproxyReady
                          ? 'sev-low'
                          : 'pill-warn'
                      }`}
                    >
                      Simulation: {dockerCheckModal.result?.locustReady ? 'Ready' : 'Stopped'}
                    </span>
                  )}
                </div>
                <div className="row between wrap gap-xs" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => {
                      const pending = dockerCheckModal.pendingAction;
                      setDockerCheckModal(null);
                      if (pending.kind === 'launch') {
                        void launchAudit(pending.override, true, true, true);
                      } else {
                        void executeResume(pending.runId, true, true);
                      }
                    }}
                  >
                    Run without Docker checks
                  </button>
                  <div className="row gap-xs">
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => setDockerCheckModal(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="primary-btn"
                      onClick={() => {
                        const pending = dockerCheckModal.pendingAction;
                        const { needsBrowser, needsSimulation } = dockerCheckModal;
                        void (async () => {
                          setDockerCheckModal((prev) =>
                            prev ? { ...prev, phase: 'checking' } : null
                          );
                          const retried = await api.checkDockerPreflight(true, needsSimulation);
                          if (retried.ok) {
                            setDockerCheckModal(null);
                            if (pending.kind === 'launch') {
                              void launchAudit(pending.override, true, true, false);
                            } else {
                              void executeResume(pending.runId, true, false);
                            }
                          } else {
                            void needsBrowser;
                            setDockerCheckModal((prev) =>
                              prev ? { ...prev, phase: 'needs_action', result: retried } : null
                            );
                          }
                        })();
                      }}
                    >
                      <ZapIcon size={13} />
                      <span>Re-check Docker &amp; Continue</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </ModalDialog>
    </div>
    </MotionConfig>
  );
}
