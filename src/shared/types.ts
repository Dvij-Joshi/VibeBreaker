export type AgentRole =
  | 'recon'
  | 'designer'
  | 'analyst'
  | 'reporter'
  | 'chaos'
  | 'browser_decision';

export type ProviderType = 'openai-compatible' | 'anthropic' | 'groq' | 'local';

export type GatewayRoutingMode = 'pool' | 'prefer_entry' | 'pin_entry';

export interface AgentLLMConfig {
  provider: ProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
}

export interface GatewayPoolEntry {
  id: string;
  label: string;
  provider: ProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  rpmLimit?: number;
  tpmLimit?: number;
  enabled: boolean;
  priority: number;
}

export interface VirtualAgentRoute {
  virtualKey: string;
  mode: GatewayRoutingMode;
  preferredEntryId?: string;
  sameProviderOnly?: boolean;
}

export interface LLMGatewayConfig {
  enabled: boolean;
  pool: GatewayPoolEntry[];
  virtualRoutes: Record<AgentRole, VirtualAgentRoute>;
}

export interface ProviderRateLimitSnapshot {
  limitRequests?: number;
  remainingRequests?: number;
  resetRequestsText?: string;
  resetRequestsAt?: number;
  limitTokens?: number;
  remainingTokens?: number;
  resetTokensText?: string;
  resetTokensAt?: number;
  retryAfterSeconds?: number;
  capturedAt: string;
}

export interface GatewayEntryHealth {
  entryId: string;
  status: 'ready' | 'cooldown' | 'auth_failed' | 'error';
  cooldownUntil?: number;
  requestsServed: number;
  tokensServed: number;
  windowRequestsUsed?: number;
  windowTokensUsed?: number;
  windowRpmCap?: number;
  windowTpmCap?: number;
  rateLimits?: ProviderRateLimitSnapshot;
  lastError?: string;
  lastUsedAt?: string;
}

export type GatewayCallOutcome =
  | 'ok'
  | 'rate_limited'
  | 'length_cutoff'
  | 'auth_failed'
  | 'error';

export interface GatewayUsageEvent {
  id: string;
  timestamp: string;
  runId?: string;
  role: AgentRole;
  virtualKey: string;
  entryId?: string;
  entryLabel: string;
  provider: ProviderType;
  model: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: GatewayCallOutcome;
  httpStatus?: number;
  failoverAttempt: number;
  error?: string;
}

export interface GatewayRoleBreakdown {
  role: AgentRole;
  virtualKey: string;
  calls: number;
  okCalls: number;
  failoverCalls: number;
  errorCalls: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
  tokenSharePct: number;
}

export interface GatewayEndpointBreakdown {
  key: string;
  entryId?: string;
  label: string;
  provider: ProviderType;
  model: string;
  calls: number;
  okCalls: number;
  rateLimitedCount: number;
  lengthCutoffCount: number;
  errorCount: number;
  failoverRescues: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
  tokenSharePct: number;
}

export interface GatewayAnalyticsSummary {
  totalCalls: number;
  okCalls: number;
  failedCalls: number;
  failoverRescues: number;
  rateLimitHits: number;
  lengthCutoffs: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  byRole: GatewayRoleBreakdown[];
  byEndpoint: GatewayEndpointBreakdown[];
  insights: string[];
}

export interface GatewayTestResult {
  entryId: string;
  ok: boolean;
  latencyMs: number;
  message: string;
  rateLimits?: ProviderRateLimitSnapshot;
}

export interface ModelListResult {
  models: string[];
  message?: string;
}

export interface ChaosTargetSpec {
  id: string;
  kind: 'toxiproxy' | 'docker';
  name: string; // Toxiproxy proxy name or Docker container name
  allowedFaults: Array<'latency' | 'reset_peer' | 'timeout' | 'bandwidth' | 'container_pause' | 'container_stop'>;
}

export interface SafetyConfig {
  allowlist: string[]; // Allowed hosts or host:port entries (e.g. "localhost:4010", "127.0.0.1")
  maxRequestsPerMinute: number;
  dryRun: boolean;
  browserTestingOptIn: boolean;
  browserInternalsOptIn: boolean;
  toxiproxyUrl: string;
  zapUrl: string;
  permittedChaosTargets: ChaosTargetSpec[];
}

export interface AppSettings {
  groqLimits?: typeof DEFAULT_GROQ_LIMITS;
  gateway?: LLMGatewayConfig;
  agents: Record<AgentRole, AgentLLMConfig>;
  safety: SafetyConfig;
}

export const DEFAULT_GROQ_LIMITS = { requestsPerMinute: 30, tokensPerMinute: 8000 };

export interface ConnectivityResult {
  role: AgentRole;
  ok: boolean;
  latencyMs: number;
  message: string;
}

export type TestCaseType =
  | 'api_load'
  | 'api_security'
  | 'ui_security'
  | 'browser_internals'
  | 'chaos';

export type TestCaseStatus =
  | 'queued'
  | 'running'
  | 'passed'
  | 'failed'
  | 'inconclusive'
  | 'error'
  | 'skipped'
  | 'aborted';

export type TestCaseCategory = 'functional' | 'security' | 'ai_safety' | 'resilience';

export interface ProjectBrief {
  appName?: string;
  summary: string;
  primaryUseCases: string[];
  criticalAssets: string[];
  aiBehaviorRules: string[];
}

export interface TestCase {
  id: string;
  runId: string;
  type: TestCaseType;
  category?: TestCaseCategory;
  coverageTag?: string;
  platform: 'api' | 'web' | 'infra' | string; // Open string for extensibility (NFR-12)
  target: string;
  dedupeKey?: string;
  hypothesis: string;
  expected_safe_behavior: string;
  steps: string[];
  params?: {
    method?: string;
    path?: string;
    queryParam?: string;
    bodyFields?: string[];
    sampleBody?: Record<string, unknown>;
    checkMode?: 'functional' | 'security' | 'ai_safety';
    functionalSteps?: string[];
    requiresAuth?: boolean;
    sessionRole?: string;
    featureName?: string;
    businessInvariants?: string[];
    rolesAllowed?: string[];
    loadRps?: number;
    loadDurationSec?: number;
    checkRateLimit?: boolean;
    chaosTargetId?: string;
    chaosFault?: ChaosTargetSpec['allowedFaults'][number];
    chaosDurationMs?: number;
    chaosLatencyMs?: number;
  };
  lineage: {
    source: 'recon' | 'analyst_feedback' | 'manifest';
    refId: string;
  };
  status: TestCaseStatus;
  createdAt: string;
}

export type ProvenanceFlag = 'observed' | 'inferred' | 'manifest' | 'both' | 'contradiction';

export interface AttackSurfaceRoute {
  id: string;
  method: string;
  path: string;
  observed: boolean;
  manifestSourced: boolean;
  provenance: ProvenanceFlag;
  observedStatus?: number;
  observedRequiresAuth?: boolean;
  manifestMiddleware?: string[];
  manifestRequiresAuth?: boolean;
  contradictionNote?: string;
  paramNames: string[];
  inputFields: string[];
}

export interface AttackSurfaceForm {
  id: string;
  pageUrl: string;
  action: string;
  method: string;
  inputs: Array<{ name: string; type: string; defaultValue?: string; placeholder?: string }>;
  observed: boolean;
  manifestSourced: boolean;
}

export interface AttackSurfaceDbModel {
  name: string;
  columns: Array<{ name: string; type: string }>;
  observed: boolean;
  manifestSourced: boolean;
}

export interface AttackSurfaceFeature {
  name: string;
  description: string;
  entryRoutes: string[];
  rolesAllowed: string[];
  clientControlledFields: string[];
  businessInvariants: string[];
  sensitiveSideEffects: string[];
}

export interface AttackSurfaceWorkflow {
  name: string;
  steps: string[];
  mustEnforce: string[];
}

export interface AttackSurfaceRole {
  name: string;
  privilegeLevel: number;
  loginRoute?: string;
  privilegedRoutes: string[];
}

export interface TargetServiceIntegration {
  id: string;
  name: string;
  provider?: string;
  settingsRoute?: string;
  keyField: string;
  statusRoute?: string;
  statusField?: string;
  role?: string;
  inferred?: boolean;
}

export interface AttackSurfaceMap {
  runId: string;
  targetBaseUrl: string;
  version: number;
  createdAt: string;
  routes: AttackSurfaceRoute[];
  forms: AttackSurfaceForm[];
  authBoundaries: string[];
  dbModels: AttackSurfaceDbModel[];
  techStack: Record<string, string>;
  projectBrief?: ProjectBrief;
  externalIntegrations?: TargetServiceIntegration[];
  features?: AttackSurfaceFeature[];
  workflows?: AttackSurfaceWorkflow[];
  roles?: AttackSurfaceRole[];
}

export interface ExecutionResult {
  testCaseId: string;
  runId: string;
  executor: string;
  type: TestCaseType;
  dedupeKey?: string;
  ok: boolean; // true = safe behavior confirmed (unless inconclusiveReason is set); false = deviation/vulnerability/failure
  skippedReason?: string;
  inconclusiveReason?: string;
  summary: string;
  statusCode?: number;
  latencyMs: number;
  metrics?: {
    totalRequests: number;
    errorCount: number;
    rpsAchieved: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    minMs?: number;
    maxMs?: number;
    avgMs?: number;
    stddevMs?: number;
    throughputKBps?: number;
    non2xxCount?: number;
    timeouts?: number;
    statusCounts?: { s2xx: number; s3xx: number; s4xx: number; s429: number; s5xx: number };
    engine?: 'autocannon' | 'rate_limit_burst';
    rateLimited?: boolean;
  };
  requestLog?: {
    method: string;
    url: string;
    headers: Record<string, string>;
    bodyPreview?: string;
  };
  responseLog?: {
    status: number;
    headers: Record<string, string>;
    bodyPreview?: string;
  };
  evidenceKeys: string[]; // Discrete artifact keys (Section 6.2)
  timestamp: string;
}

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingDomain = 'backend' | 'frontend' | 'browser' | 'resilience' | 'manifest';
export type FindingCategory =
  | 'security'
  | 'resilience'
  | 'manifest_contradiction'
  | 'validation'
  | 'auth'
  | 'functional'
  | 'ai_safety';

export interface Finding {
  id: string;
  runId: string;
  testCaseId: string;
  title: string;
  severity: FindingSeverity;
  category: FindingCategory;
  domain?: FindingDomain;
  target: string;
  dedupeKey?: string;
  description: string;
  expectedBehavior: string;
  observedBehavior: string;
  rootCauseHypothesis?: string;
  remediation: string;
  evidenceKeys: string[];
  timestamp: string;
}

export interface ChaosFaultEvent {
  id: string;
  runId: string;
  testCaseId: string;
  targetId: string;
  targetName: string;
  kind: 'toxiproxy' | 'docker';
  fault: string;
  startedAt: string;
  endedAt?: string;
  dryRun: boolean;
  status: 'active' | 'recovered' | 'failed' | 'dry_run';
  error?: string;
}

export interface PriorRunDiff {
  priorRunId: string;
  newFindings: string[];
  resolvedFindings: string[];
  persistingFindings: string[];
  avgLatencyDeltaMs: number;
}

export type LighthousePreset = 'desktop' | 'mobile' | 'unthrottled';

export interface LighthouseAuditIssue {
  id: string;
  category: 'performance' | 'accessibility' | 'best-practices' | 'seo';
  title: string;
  description: string;
  displayValue?: string;
  score: number;
}

export interface LighthouseAuditReport {
  url: string;
  preset: LighthousePreset;
  fetchedAt: string;
  scores: {
    performance: number;
    accessibility: number;
    bestPractices: number;
    seo: number;
  };
  metrics: {
    lcpMs?: number;
    lcpDisplay?: string;
    cls?: number;
    clsDisplay?: string;
    fcpMs?: number;
    fcpDisplay?: string;
    tbtMs?: number;
    tbtDisplay?: string;
    ttfbMs?: number;
    ttfbDisplay?: string;
  };
  issues: LighthouseAuditIssue[];
  htmlArtifactKey?: string;
  jsonArtifactKey?: string;
  summary: string;
  error?: string;
}

export type NetworkProfileId = 'fiber_wifi' | 'average_mobile' | 'slow_3g' | 'flaky_drop';

export interface NetworkProfileSpec {
  id: NetworkProfileId;
  label: string;
  port: number;
  latencyMs: number;
  jitterMs: number;
  bandwidthKBps?: number;
  slicerAvgBytes?: number;
  slowCloseMs?: number;
}

export type SimulationPreset = 'smoke_mix' | 'launch_spike' | 'breakpoint_ramp';

export interface SimulationStepSpec {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
}

export interface SimulationPersonaSpec {
  id: string;
  name: string;
  weightPct: number;
  networkProfile: NetworkProfileId;
  thinkTimeMinMs: number;
  thinkTimeMaxMs: number;
  steps: SimulationStepSpec[];
}

export interface SimulationSample {
  elapsedSec: number;
  users: number;
  rps: number;
  failRatioPct: number;
  p50Ms: number;
  p95Ms: number;
  cpuPct?: number;
  memMb?: number;
  memPct?: number;
}

export interface PersonaMetricsRow {
  personaId: string;
  personaName: string;
  networkProfile: NetworkProfileId;
  requests: number;
  failures: number;
  failRatePct: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
}

export interface SlowUxProbeResult {
  ok: boolean;
  profile: 'slow_3g_disconnect';
  pageUrl: string;
  domContentLoadedMs: number;
  loadEventMs?: number;
  consoleErrorCount: number;
  pageErrorCount: number;
  http5xxCount: number;
  duplicatePostCount: number;
  offlineRecoveryOk: boolean;
  summary: string;
  screenshotBase64?: string;
  error?: string;
}

export interface ResourceTelemetrySummary {
  containerName?: string;
  prometheusScraped: boolean;
  peakCpuPct?: number;
  peakMemMb?: number;
  peakMemPct?: number;
  processRssMb?: number;
  sampleCount: number;
}

export interface SimulationReport {
  preset: SimulationPreset;
  targetUrl: string;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  targetUsers: number;
  spawnRatePerSec: number;
  totalRequests: number;
  totalFailures: number;
  failRatePct: number;
  peakRps: number;
  avgRps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  toxiproxyUsed: boolean;
  breakpointUsers?: number;
  verdict: string;
  personas: PersonaMetricsRow[];
  timeline: SimulationSample[];
  resources?: ResourceTelemetrySummary;
  slowUxProbe?: SlowUxProbeResult;
  locustScriptArtifactKey?: string;
  rawStatsArtifactKey?: string;
  error?: string;
}

export interface FinalReport {
  runId: string;
  targetUrl: string;
  generatedAt: string;
  executiveSummary: string;
  stats: {
    totalTestCases: number;
    executed: number;
    skipped: number;
    inconclusive?: number;
    totalFindings: number;
    bySeverity: Record<FindingSeverity, number>;
    manifestContradictions: number;
  };
  endpointMetrics: Array<{
    target: string;
    requests: number;
    avgLatencyMs: number;
    failures: number;
    rps?: number;
    p95Ms?: number;
    p99Ms?: number;
    throughputKBps?: number;
    statusCounts?: { s2xx: number; s3xx: number; s4xx: number; s429: number; s5xx: number };
  }>;
  rankedFindings: Finding[];
  manifestContradictions: Finding[];
  sections?: Record<FindingDomain, Finding[]>;
  chaosRecoverySummary: string;
  priorRunComparison?: PriorRunDiff;
}

export type RunStatus = 'running' | 'awaiting_approval' | 'completed' | 'aborted' | 'failed';

export interface RunLaunchSnapshot {
  dryRun?: boolean;
  skipLoad?: boolean;
  browserTestingOptIn?: boolean;
  browserInternalsOptIn?: boolean;
  runLighthouse?: boolean;
  lighthousePresets?: LighthousePreset[];
  runSimulation?: boolean;
  simulationPresets?: SimulationPreset[];
  simulationContainerName?: string;
  loadRps?: number;
  loadDurationSec?: number;
}

export interface RunRecord {
  monitorEvents?: MonitorEvent[];
  projectId?: string;
  label?: string;
  id: string;
  targetUrl: string;
  status: RunStatus;
  dryRun: boolean;
  manifestProvided: boolean;
  startedAt: string;
  endedAt?: string;
  error?: string;
  launchSnapshot?: RunLaunchSnapshot;
  attackSurface?: AttackSurfaceMap;
  testCases: TestCase[];
  results: ExecutionResult[];
  findings: Finding[];
  faultEvents: ChaosFaultEvent[];
  lighthouseReport?: LighthouseAuditReport;
  lighthouseReports?: LighthouseAuditReport[];
  simulationReport?: SimulationReport;
  simulationReports?: SimulationReport[];
  gatewayUsage?: GatewayUsageEvent[];
  report?: FinalReport;
}

export interface MonitorEvent {
  id: string;
  runId: string;
  timestamp: string;
  plane: 'brain' | 'muscle' | 'system';
  actor: string;
  kind:
    | 'agent_thinking'
    | 'model_request'
    | 'model_response'
    | 'agent_done'
    | 'executor_start'
    | 'executor_result'
    | 'finding'
    | 'chaos_fault'
    | 'browser_frame'
    | 'browser_log'
    | 'plan_approval'
    | 'kill_switch'
    | 'error'
    | 'run_status';
  message: string;
  testCaseId?: string;
  data?: Record<string, unknown>;
}

export interface RoleCredentialInput {
  roleName: string;
  privilegeLevel?: number;
  identifier: string;
  password: string;
  loginRoute?: string;
}

export interface TargetServiceKeyInput {
  id: string;
  name?: string;
  provider?: string;
  apiKey: string;
  settingsRoute?: string;
  keyField: string;
  statusRoute?: string;
  statusField?: string;
  role?: string;
  onlyIfUnconfigured?: boolean;
}

export interface RunStartOptions {
  projectId?: string;
  label?: string;
  targetUrl: string;
  manifestYaml?: string;
  roleCredentials?: RoleCredentialInput[];
  serviceKeys?: TargetServiceKeyInput[];
  dryRun?: boolean;
  loadRps?: number;
  loadDurationSec?: number;
  skipLoad?: boolean;
  requireApproval?: boolean;
  browserTestingOptIn?: boolean;
  browserInternalsOptIn?: boolean;
  runLighthouse?: boolean;
  lighthousePreset?: LighthousePreset;
  lighthousePresets?: LighthousePreset[];
  runSimulation?: boolean;
  simulationPreset?: SimulationPreset;
  simulationPresets?: SimulationPreset[];
  simulationContainerName?: string;
}

export interface RunResumeOptions {
  manifestYaml?: string;
  roleCredentials?: RoleCredentialInput[];
  serviceKeys?: TargetServiceKeyInput[];
  browserTestingOptIn?: boolean;
  browserInternalsOptIn?: boolean;
  runLighthouse?: boolean;
  lighthousePresets?: LighthousePreset[];
  runSimulation?: boolean;
  simulationPresets?: SimulationPreset[];
  simulationContainerName?: string;
}

export interface DockerPreflightResult {
  ok: boolean;
  state: 'ready' | 'containers_stopped' | 'daemon_down' | 'not_installed' | 'error';
  dockerInstalled: boolean;
  daemonRunning: boolean;
  browserReady: boolean;
  locustReady: boolean;
  toxiproxyReady: boolean;
  message: string;
}

export interface AuthSessionContext {
  roleName?: string;
  privilegeLevel?: number;
  cookieHeader?: string;
  bearerToken?: string;
  insecureCookies?: string[];
  jwtPayload?: Record<string, unknown>;
  email?: string;
  loginPath?: string;
}

export interface ExecutorContext {
  runId: string;
  targetBaseUrl: string;
  dryRun: boolean;
  safety: SafetyConfig;
  signal: AbortSignal;
  emit: (event: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void;
  saveArtifact: (nameHint: string, content: string | Buffer, ext?: string) => Promise<string>;
  guardedFetch: (url: string, init?: RequestInit) => Promise<Response>;
  authSession?: AuthSessionContext;
  adminSession?: AuthSessionContext;
  roleSessions?: Record<string, AuthSessionContext>;
  browserLogin?: {
    roleName?: string;
    identifier: string;
    password: string;
    loginRoute?: string;
  };
  sampleValues?: Record<string, string>;
}

export interface Executor {
  readonly name: string;
  supports(tc: TestCase): boolean;
  execute(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult>;
}

export interface TargetProject {
  id: string;
  name: string;
  targetUrl: string;
  description: string;
  tag: string;
  pinned: boolean;
  order: number;
  manifestYaml?: string;
  defaultLoadRps?: number;
  defaultLoadDurationSec?: number;
  createdAt: string;
  lastRunAt?: string;
}

/**
 * Contract for the separate Browser Agent implementation (`ui_security` and `browser_internals`).
 * Plug in via `registerBrowserExecutor(adapter)` in `src/core/executors.ts`.
 */
export interface BrowserExecutorAdapter extends Executor {
  readonly name: string;
  supports(tc: TestCase): boolean;
  execute(tc: TestCase, ctx: ExecutorContext): Promise<ExecutionResult>;
}
