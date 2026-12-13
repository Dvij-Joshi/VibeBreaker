import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import type { AetherDesktopAPI } from '../electron/preload';
import {
  AppSettings,
  MonitorEvent,
  RunRecord,
  TargetProject,
  TestCase,
  TestCaseType,
} from '../shared/types';
import { AgentFlow } from './AgentFlow';
import { BrowserDiagnostics } from './BrowserDiagnostics';
import { HomeProjectsView } from './HomeProjectsView';
import {
  ActivityIcon,
  ArrowUpRightIcon,
  BrandShieldLogo,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  FileCodeIcon,
  HomeIcon,
  MonitorIcon,
  PlayTriangleIcon,
  ReportShieldIcon,
  SettingsIcon,
  StopOctagonIcon,
  TrashIcon,
  ZapIcon,
} from './Icons';
import { AnimatedNumber, SPRING_GENTLE, SPRING_SNAPPY } from './MotionPrimitives';
import { ReportsView } from './ReportsView';
import { SettingsView } from './SettingsView';
import { SplashIntro } from './SplashIntro';
import { ThreeHeroScene } from './ThreeHeroScene';

declare global {
  interface Window {
    aetherBreaker?: AetherDesktopAPI;
  }
}

type Tab = 'home' | 'run' | 'monitor' | 'diagnostics' | 'reports' | 'settings';
type RunnerExploreTab = 'surface' | 'queue';

const runStatusLabels = {
  idle: 'Idle — Ready for launch',
  running: 'Audit running — Live agents & DevTools active',
  awaiting_approval: 'Paused — Review, ask Designer for edits, or approve test cases to start',
  completed: 'Audit completed',
  failed: 'Audit failed',
  killed: 'Aborted by Global Kill Switch',
  aborted: 'Audit aborted',
  interrupted: 'Audit interrupted',
};

const routeVariants = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0, transition: { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const } },
  exit: { opacity: 0, y: -4, transition: { duration: 0.09, ease: [0.4, 0, 1, 1] as const } },
};

function NavIcon({ tab }: { tab: Tab }) {
  if (tab === 'home') return <HomeIcon size={17} />;
  if (tab === 'run') return <PlayTriangleIcon size={17} />;
  if (tab === 'monitor') return <ActivityIcon size={17} />;
  if (tab === 'diagnostics') return <MonitorIcon size={17} />;
  if (tab === 'reports') return <ReportShieldIcon size={17} />;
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

const IDE_BREAKER_PROMPT = `Scan this codebase and create a \`security_audit.breaker\` YAML file at the repository root describing the real implemented attack surface, then add \`security_audit.breaker\` to \`.gitignore\`.

Document ONLY what actually exists in source files (do NOT add vulnerability spoilers, TODO comments, or pretend middleware is attached when it is missing). Use this exact YAML structure:

routes:
  - path: /api/example
    method: GET # GET | POST | PUT | PATCH | DELETE
    file: path/to/handler
    middleware: [] # exact auth/role checks attached (e.g. [requireAuth, requireAdmin]), or [] if unprotected

pages_and_forms:
  - route: /
    submits_to: /api/example
    inputs:
      - name: fieldName
        type: text # text | email | password | number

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

Requirements:
1. Include every route (API, SSR/HTML pages, admin/debug/export endpoints), form, model, and exact middleware attached as written in code.
2. Update \`.gitignore\` to ignore \`security_audit.breaker\` (and optionally \`*.breaker\`) so local audit manifests stay untracked.`;

export function App() {
  const api = window.aetherBreaker;
  const [tab, setTab] = useState<Tab>('home');
  const mainAreaRef = useRef<HTMLElement>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [projects, setProjects] = useState<TargetProject[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() =>
    localStorage.getItem('activeProjectId')
  );
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [monitorCleared, setMonitorCleared] = useState(false);
  const [monitorRun, setMonitorRun] = useState<{
    projectId: string | null;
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
  const [targetUrl, setTargetUrl] = useState('http://localhost:4010');
  const [manifestYaml, setManifestYaml] = useState('');
  const [manifestName, setManifestName] = useState<string | null>(null);
  const [showIdePrompt, setShowIdePrompt] = useState(false);
  const [idePromptCopied, setIdePromptCopied] = useState(false);
  const [dryRunOverride, setDryRunOverride] = useState(false);
  const [browserTesting, setBrowserTesting] = useState(false);
  const [browserInternals, setBrowserInternals] = useState(false);
  const [loadRps, setLoadRps] = useState(60);
  const [loadDurationSec, setLoadDurationSec] = useState(3);
  const [skipLoad, setSkipLoad] = useState(false);
  const [requireApproval, setRequireApproval] = useState(true);
  const [queueFilter, setQueueFilter] = useState<'all' | TestCaseType>('all');
  const [runnerExploreTab, setRunnerExploreTab] = useState<RunnerExploreTab>('surface');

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

  const refreshData = async (focusRunId?: string) => {
    if (!api) return;
    const [loadedSettings, loadedRuns, loadedProjects] = await Promise.all([
      api.getSettings(),
      api.listRuns(),
      api.listProjects(),
    ]);
    setSettings(loadedSettings);
    setDryRunOverride(loadedSettings.safety.dryRun);
    setBrowserTesting(loadedSettings.safety.browserTestingOptIn);
    setBrowserInternals(loadedSettings.safety.browserInternalsOptIn);
    setRuns(loadedRuns);
    setProjects(loadedProjects);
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
      (selectedRunId && selectedRunId !== '__new__'
        ? projectRuns.find((r) => r.id === selectedRunId)
        : null) ??
      projectRuns[0] ??
      null,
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
          Electron desktop bridge not detected. Launch Aether-Breaker as a desktop app (`npm start` or `npm run dev`).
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

  const launchAudit = async (override?: {
    projectId?: string;
    label?: string;
    targetUrl: string;
    manifestYaml?: string;
    loadRps?: number;
    loadDurationSec?: number;
  }) => {
    if (running) return;
    const projectId = override?.projectId ?? activeProject?.id ?? null;
    setErrorMsg(null);
    setMonitorCleared(false);
    setBufferedEvents([]);
    setBufferedBrowserFrame(null);
    setPendingApproval(null);
    setApprovalFeedback('');
    setElapsedMs(0);
    setMonitorRun({ projectId, status: 'running', startedAt: Date.now() });
    setTab('monitor');
    try {
      const completed = await api.startRun({
        projectId: projectId ?? undefined,
        label: (override ? override.label : auditLabel)?.trim() || undefined,
        targetUrl: (override?.targetUrl ?? targetUrl).trim(),
        manifestYaml: (override ? override.manifestYaml : manifestYaml)?.trim() || undefined,
        dryRun: dryRunOverride,
        browserTestingOptIn: browserTesting,
        browserInternalsOptIn: browserInternals,
        loadRps: override?.loadRps ?? loadRps,
        loadDurationSec: override?.loadDurationSec ?? loadDurationSec,
        skipLoad,
        requireApproval,
      });
      setPendingApproval(null);
      setMonitorRun({ projectId, status: completed.status, error: completed.error });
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

  const handleDeleteRun = async (runId: string) => {
    if (running) return;
    setErrorMsg(null);
    try {
      await api.deleteRun(runId);
      if (selectedRunId === runId) setSelectedRunId(null);
      if (monitorRun && showingMonitorRun) setMonitorRun(null);
      await refreshData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearProjectRuns = async () => {
    if (running || !activeProject) return;
    setErrorMsg(null);
    try {
      await api.clearProjectRuns(activeProject.id, activeProject.targetUrl);
      setSelectedRunId(null);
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
  const isAgentReady = (role: keyof AppSettings['agents']) => {
    const cfg = settings?.agents[role];
    return Boolean(cfg?.model?.trim() && (cfg.provider === 'local' || cfg.apiKey?.trim()));
  };
  const missingCoreAgents = settings
    ? (['recon', 'designer', 'analyst', 'reporter'] as const).some((r) => !isAgentReady(r))
    : false;
  const browserDecisionReady = settings ? isAgentReady('browser_decision') : true;

  const navItems: Array<{ id: Tab; label: string; badge?: number }> = [
    { id: 'home', label: 'Home Projects', badge: projects.length },
    { id: 'run', label: 'Audit Runner' },
    { id: 'monitor', label: 'Live Monitor', badge: running ? events.length : undefined },
    { id: 'diagnostics', label: 'Browser Diagnostics' },
    { id: 'reports', label: 'Findings & Reports', badge: reportRun?.findings.length || undefined },
    { id: 'settings', label: 'Settings' },
  ];

  return (
    <MotionConfig reducedMotion="user">
    <div className="app-shell" data-auditing={running}>
      <SplashIntro />

      <aside className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''}`}>
        <div className="sidebar-top">
          <div className="brand-row">
            <div className="brand">
              <div className={`brand-mark ${running ? 'is-scanning' : ''}`}>
                <BrandShieldLogo size={22} />
              </div>
              {!sidebarCollapsed && (
                <div className="brand-text">
                  <span className="brand-name">VibeBreaker</span>
                  <span className="brand-sub">Chaos &amp; Security</span>
                </div>
              )}
            </div>
            <button
              type="button"
              className="icon-btn"
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              onClick={() => setSidebarCollapsed((c) => !c)}
            >
              {sidebarCollapsed ? <ChevronRightIcon size={15} /> : <ChevronLeftIcon size={15} />}
            </button>
          </div>

          {!sidebarCollapsed && activeProject && (
            <div className="active-project-chip">
              <span className="label">Active Target</span>
              <span className="value">{activeProject.name}</span>
              <span className="muted mono" style={{ fontSize: 11 }}>
                {activeProject.targetUrl}
              </span>
            </div>
          )}

          <nav className="nav-rail" aria-label="Workspace navigation">
            {navItems.map((item) => {
              const isActive = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${isActive ? 'active' : ''}`}
                  title={item.label}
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
            })}
          </nav>
        </div>

        <div className="sidebar-bottom">
          {!sidebarCollapsed && (
            <div className="status-summary-row">
              <span className={`pill ${running ? 'pill-accent' : ''}`}>
                <span
                  className="dot"
                  style={{ background: running ? 'var(--sun)' : 'var(--dust)' }}
                />
                {monitorRun?.status === 'awaiting_approval'
                  ? 'REVIEW'
                  : running
                    ? 'AUDITING'
                    : 'IDLE'}
              </span>
              {dryRunOverride && <span className="pill sev-medium">DRY RUN</span>}
            </div>
          )}

          <button
            type="button"
            className="kill-btn"
            onClick={handleKillSwitch}
            disabled={!running}
            title="Global Kill Switch (NFR-2)"
          >
            <StopOctagonIcon size={15} />
            {!sidebarCollapsed && <span>GLOBAL KILL SWITCH</span>}
          </button>
        </div>
      </aside>

      <main ref={mainAreaRef} className="main-area" data-page={tab}>
        {errorMsg && (
          <div className="alert-error" role="alert">
            {errorMsg}
          </div>
        )}

        <div className="pages-viewport">
          <AnimatePresence mode="wait" initial={false}>
            {tab === 'home' && (
              <motion.div
                key="page-home"
                className="page-pane"
                variants={routeVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <HomeProjectsView
                  active={true}
                  projects={projects}
                  runs={projectRuns}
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
                    const updated = await api.saveProject(proj);
                    setProjects(updated);
                    if (authorizeHost) {
                      await authorizeTargetHost(proj.targetUrl);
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
                      }
                    }
                  }}
                  onReorderProjects={async (orderedIds) => {
                    const updated = await api.reorderProjects(orderedIds);
                    setProjects(updated);
                  }}
                  onPickManifest={() => api.pickManifestFile()}
                  onInspectRun={(runId) => {
                    setSelectedRunId(runId);
                    setTab('reports');
                  }}
                />
              </motion.div>
            )}

            {tab === 'run' && (
              <motion.div
                key="page-run"
                className="page-pane"
                variants={routeVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <section className="page-section">
                  <div className="page-head">
                    <div>
                      <span className="eyebrow">EXPLOIT-FIRST ENGINE</span>
                      <h1>Audit Runner</h1>
                      <p className="muted">
                        Independent live probing first, interactive DevTools exploration, and optional post-test manifest reconciliation.
                      </p>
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
                              Project: {p.name}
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
                        <ZapIcon size={15} />
                        <span>{running ? 'Audit Running...' : 'Launch Audit Run'}</span>
                        <ArrowUpRightIcon size={14} />
                      </button>
                    </div>
                  </div>

                  <div className="runner-split">
                    <div className="panel">
                      <div className="panel-head">
                        <span>Mission Configurator</span>
                        <span className="pill pill-accent">Ready: {targetUrl || 'target'}</span>
                      </div>

                      <div className="grid-2">
                        <div className="field">
                          <label>Audit Name / Label (optional)</label>
                          <input
                            type="text"
                            value={auditLabel}
                            onChange={(e) => setAuditLabel(e.target.value)}
                            placeholder="e.g. Baseline without manifest"
                          />
                        </div>
                        <div className="field">
                          <label>Target Base URL (Allowlist Enforced)</label>
                          <input
                            type="text"
                            value={targetUrl}
                            onChange={(e) => setTargetUrl(e.target.value)}
                            placeholder="http://localhost:4010"
                          />
                        </div>
                      </div>

                      <div className="grid-2">
                        <div className="field">
                          <label>API Load Rate (req/sec)</label>
                          <input
                            type="number"
                            min={1}
                            value={loadRps}
                            onChange={(e) => setLoadRps(Math.max(1, Number(e.target.value) || 10))}
                          />
                        </div>
                        <div className="field">
                          <label>Load Duration (seconds)</label>
                          <input
                            type="number"
                            min={1}
                            max={15}
                            value={loadDurationSec}
                            onChange={(e) => setLoadDurationSec(Math.max(1, Number(e.target.value) || 3))}
                          />
                        </div>
                      </div>

                      <div className="row gap-md mb-sm wrap">
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={dryRunOverride}
                            onChange={(e) => setDryRunOverride(e.target.checked)}
                          />
                          Dry-Run Mode (Zero outbound traffic)
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={browserTesting}
                            onChange={(e) =>
                              void updateBrowserOptIns({ browserTestingOptIn: e.target.checked })
                            }
                          />
                          Browser Security Probes (Chromium Preview)
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={browserInternals}
                            onChange={(e) =>
                              void updateBrowserOptIns({ browserInternalsOptIn: e.target.checked })
                            }
                          />
                          DevTools Storage, Cookie &amp; DOM Tampering
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={skipLoad}
                            onChange={(e) => setSkipLoad(e.target.checked)}
                          />
                          Skip Load Test
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={requireApproval}
                            onChange={(e) => setRequireApproval(e.target.checked)}
                          />
                          Review &amp; Approve Plan Before Execution
                        </label>
                      </div>

                      {!dryRunOverride && (!browserTesting || !browserInternals) && (
                        <div className="alert-warn row between gap-sm wrap">
                          <span>
                            {!browserTesting
                              ? 'Browser security & DevTools tests will be skipped (no Chromium preview or Browser Findings) until Browser Security Probes is enabled.'
                              : 'DevTools storage, cookie & localStorage tampering probes will be skipped until DevTools Tampering is enabled.'}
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
                            Enable Browser &amp; DevTools
                          </button>
                        </div>
                      )}

                      {missingCoreAgents && (
                        <div className="alert-warn row between gap-sm wrap">
                          <span>
                            Agent credentials required: configure Recon, Designer, Analyst, and Reporter in Settings before launching an audit.
                          </span>
                          <button type="button" className="ghost-btn small" onClick={() => setTab('settings')}>
                            Open Settings
                          </button>
                        </div>
                      )}

                      {!dryRunOverride && settings && runnerTargetHost && !runnerHostAllowlisted && (
                        <div className="alert-warn row between gap-sm wrap">
                          <span>
                            Host <code>{runnerTargetHost.host}</code> is not yet authorized in the Target Allowlist (NFR-1).
                          </span>
                          <button
                            type="button"
                            className="ghost-btn small"
                            onClick={() => void authorizeTargetHost(targetUrl)}
                          >
                            Authorize {runnerTargetHost.host}
                          </button>
                        </div>
                      )}

                      {!missingCoreAgents && settings && browserTesting && !browserDecisionReady && (
                        <div className="alert-warn row between gap-sm wrap">
                          <span>
                            Browser Decision Agent has no model/API key yet — deterministic Chromium checks will run, or configure it in Settings for adaptive AI DevTools probing.
                          </span>
                          <button type="button" className="ghost-btn small" onClick={() => setTab('settings')}>
                            Configure Browser Agent
                          </button>
                        </div>
                      )}

                      <div className="field" style={{ marginBottom: 0 }}>
                        <div className="row between wrap gap-xs mb-xs">
                          <label style={{ marginBottom: 0 }}>Optional Manifest (security_audit.breaker YAML)</label>
                          <div className="row wrap gap-xs">
                            {manifestName && <span className="pill">{manifestName}</span>}
                            <button
                              type="button"
                              className="ghost-btn small"
                              onClick={() => {
                                void navigator.clipboard.writeText(IDE_BREAKER_PROMPT);
                                setIdePromptCopied(true);
                                setTimeout(() => setIdePromptCopied(false), 2000);
                              }}
                            >
                              {idePromptCopied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                              <span>{idePromptCopied ? 'Copied!' : 'Copy IDE Prompt'}</span>
                            </button>
                            <button
                              type="button"
                              className="ghost-btn small"
                              onClick={() => setShowIdePrompt((v) => !v)}
                            >
                              <span>{showIdePrompt ? 'Hide Prompt' : 'View Prompt'}</span>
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

                        <AnimatePresence initial={false}>
                          {showIdePrompt && (
                            <motion.div
                              initial={{ opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={{ opacity: 0, height: 0 }}
                              transition={SPRING_GENTLE}
                              style={{ overflow: 'hidden' }}
                            >
                              <div className="ide-prompt-drawer">
                                <div className="muted tiny mb-xs">
                                  Paste this into Cursor, Windsurf, Copilot, Claude Code, or Antigravity inside your target repo to generate <code>security_audit.breaker</code> and ignore it in Git:
                                </div>
                                <pre>{IDE_BREAKER_PROMPT}</pre>
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>

                        <textarea
                          rows={5}
                          value={manifestYaml}
                          onChange={(e) => setManifestYaml(e.target.value)}
                          placeholder="Leave empty for pure exploit-first live discovery, or paste security_audit.breaker YAML..."
                        />
                      </div>
                    </div>

                    <div className="panel runner-explorer-card">
                      <div className="panel-head wrap">
                        <span>Surface &amp; Queue Explorer</span>
                        {projectRuns.length > 0 && (
                          <div className="row wrap gap-xs">
                            <select
                              aria-label="Inspect run surface and queue"
                              style={{ width: 175 }}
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
                              New Audit
                            </button>
                            <button
                              type="button"
                              className="ghost-btn small danger-text"
                              disabled={!activeRun || running}
                              onClick={() => activeRun && void handleDeleteRun(activeRun.id)}
                              title="Delete Run"
                            >
                              <TrashIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="ghost-btn small"
                              disabled={running}
                              onClick={() => void handleClearProjectRuns()}
                            >
                              Clear All
                            </button>
                          </div>
                        )}
                      </div>

                      {!activeRun ? (
                        <div className="empty-inline">
                          Launch an audit or choose a previous run above to inspect its crawled attack surface map and queued test cases.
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
                                    className={`seg-btn ${selected ? 'is-selected' : ''}`}
                                    onClick={() => setRunnerExploreTab(seg.id)}
                                  >
                                    {selected && (
                                      <motion.span
                                        layoutId="runnerExplorerIndicator"
                                        className="seg-indicator seg-dark"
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

                          <AnimatePresence mode="wait" initial={false}>
                            {runnerExploreTab === 'surface' && activeRun.attackSurface && (
                              <motion.div
                                key="runner-surface"
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -4 }}
                                transition={SPRING_GENTLE}
                                className="clean-table-wrap"
                              >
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
                              </motion.div>
                            )}

                            {runnerExploreTab === 'queue' && (
                              <motion.div
                                key="runner-queue"
                                initial={{ opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -4 }}
                                transition={SPRING_GENTLE}
                                className="clean-table-wrap"
                              >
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
                                        <td className="mono tiny">{tc.type}</td>
                                        <td className="mono tiny">{tc.target}</td>
                                        <td>
                                          <span
                                            className={`pill ${
                                              tc.status === 'failed' ? 'sev-high' : tc.status === 'passed' ? 'sev-low' : ''
                                            }`}
                                          >
                                            {tc.status === 'failed' ? 'exploited' : tc.status}
                                          </span>
                                        </td>
                                        <td className="muted tiny">{tc.hypothesis}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="preflight-strip" aria-label="Audit execution pipeline summary">
                    <div className="preflight-cell">
                      <span className="mono tiny muted">01 / DISCOVERY</span>
                      <strong>Live Routes + 405 Siblings</strong>
                    </div>
                    <div className="preflight-cell">
                      <span className="mono tiny muted">02 / HUMAN GATE</span>
                      <strong>{requireApproval ? 'Approval Required' : 'Auto-Execute Queue'}</strong>
                    </div>
                    <div className="preflight-cell">
                      <span className="mono tiny muted">03 / SWARM ENGINE</span>
                      <strong>{dryRunOverride ? 'Dry-Run Only' : 'HTTP + Docker Chromium CDP'}</strong>
                    </div>
                    <div className="preflight-cell">
                      <span className="mono tiny muted">04 / REPORT ARTIFACT</span>
                      <strong>Layered Exploits vs Runner Health</strong>
                    </div>
                  </div>
                </section>
              </motion.div>
            )}

            {tab === 'monitor' && (
              <motion.div
                key="page-monitor"
                className="page-pane"
                variants={routeVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <section className="page-section">
                  <div className="page-head">
                    <div>
                      <span className="eyebrow">REAL-TIME AGENT &amp; BROWSER STREAM</span>
                      <h1>Live Monitor</h1>
                      <p className="muted">
                        Follow live reasoning traces, DevTools actions, and Docker Chromium frames as audits execute.
                      </p>
                    </div>
                    <div className="row wrap gap-xs">
                      {projectRuns.length > 0 && !running && (
                        <select
                          aria-label="Inspect previous run telemetry"
                          style={{ width: 210 }}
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
                      <span className="pill pill-accent">{events.length} telemetry events</span>
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={running || (monitorStatus === 'idle' && events.length === 0)}
                        onClick={handleClearMonitor}
                      >
                        Clear Monitor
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
                        <span>New Audit</span>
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

                  <AnimatePresence>
                    {pendingApproval && monitorStatus === 'awaiting_approval' && (
                      <motion.section
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -6 }}
                        transition={SPRING_SNAPPY}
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
                            <span>{revisingPlan ? 'Designer Revising...' : 'Ask Designer to Revise'}</span>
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
                                    <span className="pill mono">{tc.type}</span>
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
                      </motion.section>
                    )}
                  </AnimatePresence>

                  {monitorError && (
                    <div className="alert-error" role="alert">
                      <strong>{jsonError ? 'Unable to read JSON' : 'Audit error'}</strong>
                      <div>{monitorError}</div>
                    </div>
                  )}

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
                          <span>Browser Agent Logs</span>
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
                              <span className="telemetry-label">Audit Telemetry</span>
                              <span
                                className={`pill ${
                                  monitorStatus === 'running' || monitorStatus === 'awaiting_approval'
                                    ? 'pill-accent'
                                    : ''
                                }`}
                              >
                                {monitorStatus === 'running'
                                  ? 'SCANNING'
                                  : monitorStatus === 'awaiting_approval'
                                    ? 'PAUSED'
                                    : 'STANDBY'}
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
                          </div>

                          <div className="telemetry-orb-box">
                            <ThreeHeroScene
                              active={tab === 'monitor'}
                              auditing={monitorStatus === 'running'}
                              alertCount={liveFindingsCount}
                              variant="telemetry"
                            />
                          </div>
                        </div>
                      </section>

                      <section className="panel browser-viewport">
                        <div className="panel-head">
                          <div className="row gap-xs">
                            <MonitorIcon size={15} />
                            <span>Browser Agent Live Viewport</span>
                          </div>
                          <span className={`pill ${latestBrowserFrame ? 'pill-accent' : ''}`}>
                            {latestBrowserFrame ? 'LIVE DEVTOOLS FRAME' : 'STANDBY'}
                          </span>
                        </div>
                        {latestBrowserFrame ? (
                          <img src={latestBrowserFrame} alt="Latest live browser agent frame" />
                        ) : (
                          <div className="browser-wireframe-standby">
                            <div className="bw-topbar">
                              <span className="mono tiny muted">○ ○ ○</span>
                              <span className="mono tiny">{activeProject?.targetUrl || 'http://127.0.0.1:4020'}</span>
                              <span className="pill sun-pill">ISOLATED CHROMIUM</span>
                            </div>
                            <div className="bw-canvas">
                              <div className="bw-nav" />
                              <div className="bw-hero-line" />
                              <div className="bw-sub-line" />
                              <div className="bw-cols">
                                <div />
                                <div />
                                <div />
                              </div>
                              <div className="bw-crosshair" aria-hidden="true">+</div>
                              <div className="bw-note mono tiny">
                                {browserSkippedOptIn || (showingMonitorRun && !browserTesting)
                                  ? 'OPT-IN DISABLED // ENABLE BROWSER & DEVTOOLS IN AUDIT RUNNER'
                                  : monitorStatus === 'running'
                                    ? 'CDP LINKING // WAITING FOR FIRST JPEG FRAME'
                                    : 'SESSION BOUNDARY // READY FOR STORAGE & DOM PROBES'}
                              </div>
                            </div>
                            <div className="bw-foot mono tiny">
                              <span>DOM · COOKIES · STORAGE · NETWORK</span>
                              <span>↗ DEVTOOLS CDP</span>
                            </div>
                          </div>
                        )}
                      </section>
                    </div>
                  </div>
                </section>
              </motion.div>
            )}

            {tab === 'diagnostics' && (
              <motion.div
                key="page-diagnostics"
                className="page-pane"
                variants={routeVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <BrowserDiagnostics api={api} />
              </motion.div>
            )}

            {tab === 'reports' && (
              <motion.div
                key="page-reports"
                className="page-pane"
                variants={routeVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <ReportsView
                  projectRuns={projectRuns}
                  reportRun={reportRun}
                  running={running}
                  formatRunName={formatRunName}
                  onSelectRun={(runId) => setSelectedRunId(runId)}
                  onDeleteRun={(runId) => void handleDeleteRun(runId)}
                  onClearAllRuns={() => void handleClearProjectRuns()}
                  onExportReport={(runId, format) => api.exportReport(runId, format)}
                  onInspectArtifact={(k) => void handleInspectArtifact(k)}
                />
              </motion.div>
            )}

            {tab === 'settings' && (
              <motion.div
                key="page-settings"
                className="page-pane"
                variants={routeVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                {settings && (
                  <SettingsView
                    settings={settings}
                    onSave={async (next) => {
                      await api.saveSettings(next);
                      setSettings(next);
                      setDryRunOverride(next.safety.dryRun);
                    }}
                    onTest={(role, cfg) => api.testConnectivity(role, cfg)}
                  />
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </main>

      <AnimatePresence>
        {artifactModal && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setArtifactModal(null)}
          >
            <motion.div
              className="modal"
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={SPRING_SNAPPY}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="panel-head">
                <span className="mono">Artifact: {artifactModal.key}</span>
                <button type="button" className="ghost-btn small" onClick={() => setArtifactModal(null)}>
                  Close
                </button>
              </div>
              <pre>{artifactModal.body}</pre>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
    </MotionConfig>
  );
}
