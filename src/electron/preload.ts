import { contextBridge, ipcRenderer } from 'electron';
import {
  AgentLLMConfig,
  AgentRole,
  AppSettings,
  ConnectivityResult,
  DockerPreflightResult,
  GatewayEntryHealth,
  GatewayPoolEntry,
  GatewayTestResult,
  GatewayUsageEvent,
  LighthouseAuditReport,
  LighthousePreset,
  ModelListResult,
  MonitorEvent,
  RunRecord,
  RunResumeOptions,
  RunStartOptions,
  SimulationPreset,
  SimulationReport,
  TargetProject,
  TestCase,
} from '../shared/types.js';

export interface AetherDesktopAPI {
  storefrontSetup(): Promise<{ message: string; busy: boolean }>;
  connectStorefront(): Promise<void>;
  browserAdapterRegistered(): Promise<boolean>;
  storefrontCheck(start: boolean): Promise<{ phase: 'idle' | 'running' | 'passed' | 'failed'; step: string; frame: string | null;
    checks?: Array<{ name: string; status: string; detail: string }> }>;
  runLighthouseCheck(targetUrl: string, preset?: LighthousePreset): Promise<LighthouseAuditReport>;
  checkDockerPreflight(startIfNeeded?: boolean, requireSimulation?: boolean): Promise<DockerPreflightResult>;
  simulationStatus(): Promise<{
    browserReady: boolean;
    locustReady: boolean;
    toxiproxyReady: boolean;
    setupMessage: string;
    busy: boolean;
  }>;
  runSimulationCheck(options: {
    targetUrl: string;
    preset?: SimulationPreset;
    containerName?: string;
  }): Promise<SimulationReport>;
  getSettings(): Promise<AppSettings>;
  saveSettings(settings: AppSettings): Promise<void>;
  testConnectivity(role: AgentRole, config: AgentLLMConfig): Promise<ConnectivityResult>;
  listModels(config: AgentLLMConfig): Promise<ModelListResult>;
  getGatewayStatus(): Promise<GatewayEntryHealth[]>;
  testGatewayEntry(entry: GatewayPoolEntry): Promise<GatewayTestResult>;
  getGatewayUsage(): Promise<GatewayUsageEvent[]>;
  clearGatewayUsage(): Promise<boolean>;
  listProjects(): Promise<TargetProject[]>;
  saveProject(project: TargetProject): Promise<TargetProject[]>;
  deleteProject(projectId: string): Promise<TargetProject[]>;
  reorderProjects(orderedIds: string[]): Promise<TargetProject[]>;
  startRun(options: RunStartOptions): Promise<RunRecord>;
  resumeRun(runId: string, options?: RunResumeOptions): Promise<RunRecord>;
  approveRun(runId: string, approvedCases?: TestCase[]): Promise<boolean>;
  reviseRun(runId: string, feedback: string, editedCases?: TestCase[]): Promise<TestCase[]>;
  killRun(): Promise<boolean>;
  listRuns(): Promise<RunRecord[]>;
  getRun(runId: string): Promise<RunRecord | null>;
  deleteRun(runId: string): Promise<boolean>;
  clearProjectRuns(projectId: string | null, targetUrl?: string): Promise<number>;
  readArtifact(key: string): Promise<string | null>;
  exportReport(runId: string, format: 'md' | 'json'): Promise<{ savedPath: string | null }>;
  pickManifestFile(): Promise<{ fileName: string; content: string } | null>;
  onMonitorEvent(cb: (ev: MonitorEvent) => void): () => void;
}

const api: AetherDesktopAPI = {
  storefrontSetup: () => ipcRenderer.invoke('storefront:setup'),
  connectStorefront: () => ipcRenderer.invoke('storefront:connect'),
  browserAdapterRegistered: () => ipcRenderer.invoke('browser:adapter-registered'),
  storefrontCheck: (start) => ipcRenderer.invoke('storefront:check', start),
  runLighthouseCheck: (targetUrl, preset = 'desktop') =>
    ipcRenderer.invoke('lighthouse:run', targetUrl, preset),
  checkDockerPreflight: (startIfNeeded = false, requireSimulation = false) =>
    ipcRenderer.invoke('docker:preflight', startIfNeeded, requireSimulation),
  simulationStatus: () => ipcRenderer.invoke('simulation:status'),
  runSimulationCheck: (options) => ipcRenderer.invoke('simulation:run', options),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  testConnectivity: (role, config) => ipcRenderer.invoke('settings:test', role, config),
  listModels: (config) => ipcRenderer.invoke('settings:models', config),
  getGatewayStatus: () => ipcRenderer.invoke('gateway:status'),
  testGatewayEntry: (entry) => ipcRenderer.invoke('gateway:test-entry', entry),
  getGatewayUsage: () => ipcRenderer.invoke('gateway:usage'),
  clearGatewayUsage: () => ipcRenderer.invoke('gateway:clear-usage'),
  listProjects: () => ipcRenderer.invoke('projects:list'),
  saveProject: (project) => ipcRenderer.invoke('projects:save', project),
  deleteProject: (projectId) => ipcRenderer.invoke('projects:delete', projectId),
  reorderProjects: (orderedIds) => ipcRenderer.invoke('projects:reorder', orderedIds),
  startRun: (options) => ipcRenderer.invoke('run:start', options),
  resumeRun: (runId, options) => ipcRenderer.invoke('run:resume', runId, options),
  approveRun: (runId, approvedCases) => ipcRenderer.invoke('run:approve', runId, approvedCases),
  reviseRun: (runId, feedback, editedCases) => ipcRenderer.invoke('run:revise', runId, feedback, editedCases),
  killRun: () => ipcRenderer.invoke('run:kill'),
  listRuns: () => ipcRenderer.invoke('run:list'),
  getRun: (runId) => ipcRenderer.invoke('run:get', runId),
  deleteRun: (runId) => ipcRenderer.invoke('run:delete', runId),
  clearProjectRuns: (projectId, targetUrl) => ipcRenderer.invoke('run:clearProject', projectId, targetUrl),
  readArtifact: (key) => ipcRenderer.invoke('artifact:read', key),
  exportReport: (runId, format) => ipcRenderer.invoke('report:export', runId, format),
  pickManifestFile: () => ipcRenderer.invoke('manifest:pick'),
  onMonitorEvent: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MonitorEvent) => cb(payload);
    ipcRenderer.on('monitor:event', listener);
    return () => ipcRenderer.removeListener('monitor:event', listener);
  },
};

contextBridge.exposeInMainWorld('aetherBreaker', api);
