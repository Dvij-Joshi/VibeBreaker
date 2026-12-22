import { app, BrowserWindow, dialog, ipcMain, nativeImage } from 'electron';
import {
  connectStorefront,
  dockerPreflight,
  ensureBrowserRunnerReady,
  ensureSimulationReady,
  simulationStatus,
  storefrontPort,
  storefrontSetup,
} from './storefront-docker.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpLLMClient } from '../core/llm.js';
import { listModels } from '../core/llm.js';
import { RunOrchestrator } from '../core/orchestrator.js';
import { runLighthouseAudit } from '../core/lighthouse.js';
import { executeFullSimulation } from '../core/population.js';
import { createDockerBrowserAdapter } from '../core/browser-adapter.js';
import { getRegisteredBrowserExecutor, registerBrowserExecutor } from '../core/executors.js';
import { redactValue } from '../core/safety.js';
import { DataStore } from '../core/store.js';
import { resolveEffectiveAgentConfig } from '../shared/gateway.js';
import {
  AgentLLMConfig,
  AgentRole,
  AppSettings,
  GatewayPoolEntry,
  LighthousePreset,
  RunResumeOptions,
  RunStartOptions,
  SimulationPreset,
  TargetProject,
  TestCase,
} from '../shared/types.js';

let mainWindow: BrowserWindow | null = null;
let store: DataStore;
let orchestrator: RunOrchestrator;
let standaloneSimAbort: AbortController | null = null;
const llmClient = new HttpLLMClient(
  fetch,
  async () => (await store.getSettings()).groqLimits,
  () => store.getSettings(),
  (ev) => {
    void store?.appendGatewayUsage(ev);
  }
);

function resolveAppIcon() {
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const iconPath = path.resolve(__dirname, '../build', iconFile);
  const image = nativeImage.createFromPath(iconPath);
  return image.isEmpty() ? iconPath : image;
}

function createWindow(): void {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.dvij.vibebreaker');
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#e8eddf',
    icon: resolveAppIcon(),
    title: 'VibeBreaker — Autonomous Chaos & Security Workbench',
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.setMenuBarVisibility(false);

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('storefront:setup', () => storefrontSetup());
  ipcMain.handle('storefront:connect', () => { void connectStorefront(); });
  ipcMain.handle('browser:adapter-registered', () => Boolean(getRegisteredBrowserExecutor()));
  ipcMain.handle('storefront:check', async (_event, start: boolean) => {
    const response = await fetch(`http://127.0.0.1:${storefrontPort}/check`, {
      method: start === true ? 'POST' : 'GET',
      headers: { 'x-aether-check': 'storefront' },
      signal: AbortSignal.timeout(2500),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('Browser container unavailable');
    const result = await response.json();
    if (result?.checks !== undefined && (!Array.isArray(result.checks) || result.checks.length > 7 ||
      !result.checks.every((row: { name?: unknown; detail?: unknown; status?: unknown } | null) =>
        row && typeof row.name === 'string' && typeof row.detail === 'string' &&
        ['pending', 'running', 'passed', 'failed', 'skipped'].includes(String(row.status))))) {
      throw new Error('Unexpected browser inspection results');
    }
    if (!['idle', 'running', 'passed', 'failed'].includes(result.phase) ||
        typeof result.step !== 'string' ||
        !(result.frame === null || (typeof result.frame === 'string' && result.frame.startsWith('data:image/jpeg;base64,')))) {
      throw new Error('Unexpected browser container response');
    }
    return result;
  });
  ipcMain.handle(
    'lighthouse:run',
    async (_event, targetUrl: string, preset: LighthousePreset = 'desktop') => {
      try {
        const settings = await store.getSettings();
        return await runLighthouseAudit({
          targetUrl,
          preset,
          allowlist: settings.safety.allowlist,
          ensureRunnerReady: (sig) => ensureBrowserRunnerReady(sig),
          saveArtifact: (nameHint, content, ext) => store.saveArtifact(nameHint, content, ext),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          url: targetUrl,
          preset,
          fetchedAt: new Date().toISOString(),
          scores: { performance: 0, accessibility: 0, bestPractices: 0, seo: 0 },
          metrics: {},
          issues: [],
          summary: `Lighthouse audit failed: ${msg}`,
          error: msg,
        };
      }
    }
  );
  ipcMain.handle(
    'docker:preflight',
    (_ev, startIfNeeded = false, requireSimulation = false) =>
      dockerPreflight(Boolean(startIfNeeded), Boolean(requireSimulation))
  );
  ipcMain.handle('simulation:status', () => simulationStatus());
  ipcMain.handle(
    'simulation:run',
    async (
      _ev,
      options: { targetUrl: string; preset?: SimulationPreset; containerName?: string }
    ) => {
      const preset: SimulationPreset = options.preset ?? 'smoke_mix';
      const controller = new AbortController();
      standaloneSimAbort?.abort();
      standaloneSimAbort = controller;
      try {
        const settings = await store.getSettings();
        return await executeFullSimulation({
          targetUrl: options.targetUrl,
          preset,
          allowlist: settings.safety.allowlist,
          containerName: options.containerName,
          llm: llmClient,
          designerConfig: resolveEffectiveAgentConfig('designer', settings),
          ensureSimulationReady: (sig) => ensureSimulationReady(sig),
          signal: controller.signal,
          saveArtifact: (nameHint, content, ext) => store.saveArtifact(nameHint, content, ext),
          emit: (event) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('monitor:event', {
                ...event,
                id: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                runId: 'standalone_sim',
                timestamp: new Date().toISOString(),
              });
            }
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          preset,
          targetUrl: options.targetUrl,
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          durationSec: 0,
          targetUsers: 0,
          spawnRatePerSec: 0,
          totalRequests: 0,
          totalFailures: 0,
          failRatePct: 0,
          peakRps: 0,
          avgRps: 0,
          p50Ms: 0,
          p95Ms: 0,
          p99Ms: 0,
          toxiproxyUsed: false,
          verdict: `Simulation failed: ${msg}`,
          personas: [],
          timeline: [],
          error: msg,
        };
      } finally {
        if (standaloneSimAbort === controller) standaloneSimAbort = null;
      }
    }
  );
  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:save', async (_ev, settings: AppSettings) => {
    await store.saveSettings(settings);
    llmClient.resetGatewayHealth();
  });
  ipcMain.handle('settings:test', (_ev, role: AgentRole, config: AgentLLMConfig) =>
    llmClient.testConnectivity(role, config)
  );
  ipcMain.handle('settings:models', (_ev, config: AgentLLMConfig) => listModels(config));
  ipcMain.handle('gateway:status', () => llmClient.getGatewayStatus());
  ipcMain.handle('gateway:test-entry', (_ev, entry: GatewayPoolEntry) =>
    llmClient.testPoolEntry(entry)
  );
  ipcMain.handle('gateway:usage', () => store.listGatewayUsage());
  ipcMain.handle('gateway:clear-usage', async () => {
    llmClient.clearUsageHistory();
    await store.clearGatewayUsage();
    return true;
  });
  ipcMain.handle('projects:list', () => store.listProjects());
  ipcMain.handle('projects:save', (_ev, project: TargetProject) => store.saveProject(project));
  ipcMain.handle('projects:delete', (_ev, projectId: string) => store.deleteProject(projectId));
  ipcMain.handle('projects:reorder', (_ev, orderedIds: string[]) => store.reorderProjects(orderedIds));

  ipcMain.handle('run:start', (_ev, options: RunStartOptions) =>
    orchestrator.startRun(options, (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('monitor:event', event);
      }
    })
  );

  ipcMain.handle('run:resume', (_ev, runId: string, options?: RunResumeOptions) =>
    orchestrator.resumeRun(runId, options ?? {}, (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('monitor:event', event);
      }
    })
  );

  ipcMain.handle('run:approve', (_ev, runId: string, approvedCases?: TestCase[]) =>
    orchestrator.approvePendingRun(runId, approvedCases)
  );

  ipcMain.handle('run:revise', (_ev, runId: string, feedback: string, editedCases?: TestCase[]) =>
    orchestrator.revisePendingTestCases(runId, feedback, editedCases)
  );

  ipcMain.handle('run:kill', () => {
    standaloneSimAbort?.abort();
    return orchestrator.killActiveRun();
  });
  ipcMain.handle('run:list', () => store.listRuns());
  ipcMain.handle('run:get', (_ev, runId: string) => store.getRun(runId));
  ipcMain.handle('run:delete', async (_ev, runId: string) => {
    if (orchestrator.getActiveRunId() === runId) {
      throw new Error('Cannot delete an audit while it is running. Stop it first.');
    }
    return store.deleteRun(runId);
  });
  ipcMain.handle('run:clearProject', async (_ev, projectId: string | null, targetUrl?: string) => {
    const activeId = orchestrator.getActiveRunId();
    const normUrl = targetUrl?.replace(/\/+$/, '').toLowerCase();
    const allRuns = await store.listRuns();
    const matchingIds = allRuns
      .filter((r) => {
        if (r.id === activeId) return false;
        if (projectId && r.projectId) return r.projectId === projectId;
        if (projectId && !r.projectId && normUrl) {
          return r.targetUrl.replace(/\/+$/, '').toLowerCase() === normUrl;
        }
        return !projectId;
      })
      .map((r) => r.id);
    return store.clearRuns(matchingIds);
  });
  ipcMain.handle('artifact:read', (_ev, key: string) => store.readArtifact(key));

  ipcMain.handle('manifest:pick', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select security_audit.breaker Manifest',
      properties: ['openFile'],
      filters: [
        { name: 'Breaker Manifest / YAML', extensions: ['breaker', 'yaml', 'yml'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const filePath = res.filePaths[0];
    const content = await fs.readFile(filePath, 'utf8');
    return { fileName: path.basename(filePath), content };
  });

  ipcMain.handle('report:export', async (_ev, runId: string, format: 'md' | 'json') => {
    if (!mainWindow) return { savedPath: null };
    const run = await store.getRun(runId);
    if (!run || !run.report) throw new Error('Run report not found');

    const ext = format === 'json' ? 'json' : 'md';
    const res = await dialog.showSaveDialog(mainWindow, {
      title: `Export Report (${ext.toUpperCase()})`,
      defaultPath: `aether-breaker-${runId}.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (res.canceled || !res.filePath) return { savedPath: null };

    const body =
      format === 'json'
        ? JSON.stringify(redactValue(run.report), null, 2)
        : store.formatReportMarkdown(run);
    await fs.writeFile(res.filePath, body, 'utf8');
    return { savedPath: res.filePath };
  });
}

app.whenReady().then(async () => {
  const dataDir = process.env.AETHER_DATA_DIR || path.join(app.getPath('userData'), 'aether-data');
  store = new DataStore(dataDir);
  await store.init();
  registerBrowserExecutor(
    createDockerBrowserAdapter({
      llm: llmClient,
      getDecisionConfig: async () =>
        resolveEffectiveAgentConfig('browser_decision', await store.getSettings()),
      ensureRunnerReady: (signal) => ensureBrowserRunnerReady(signal),
    })
  );
  orchestrator = new RunOrchestrator(
    store,
    llmClient,
    [],
    fetch,
    (signal) => ensureBrowserRunnerReady(signal),
    (signal) => ensureSimulationReady(signal)
  );

  registerIpcHandlers();
  createWindow();
  void connectStorefront();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
