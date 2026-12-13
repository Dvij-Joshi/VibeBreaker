export type AgentRole =
  | 'recon'
  | 'designer'
  | 'analyst'
  | 'reporter'
  | 'chaos'
  | 'browser_decision';

export type ProviderType = 'openai-compatible' | 'anthropic' | 'groq' | 'local';

export interface AgentLLMConfig {
  provider: ProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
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
  | 'error'
  | 'skipped'
  | 'aborted';

export interface TestCase {
  id: string;
  runId: string;
  type: TestCaseType;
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
    sampleBody?: Record<string, unknown>;
    requiresAuth?: boolean;
    loadRps?: number;
    loadDurationSec?: number;
    chaosTargetId?: string;
    chaosFault?: ChaosTargetSpec['allowedFaults'][number];
    chaosDurationMs?: number;
    chaosLatencyMs?: number;
  };
  lineage: {
    source: 'recon' | 'analyst_feedback';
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
  inputs: Array<{ name: string; type: string }>;
  observed: boolean;
  manifestSourced: boolean;
}

export interface AttackSurfaceDbModel {
  name: string;
  columns: Array<{ name: string; type: string }>;
  observed: boolean;
  manifestSourced: boolean;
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
}

export interface ExecutionResult {
  testCaseId: string;
  runId: string;
  executor: string;
  type: TestCaseType;
  dedupeKey?: string;
  ok: boolean; // true = safe behavior confirmed; false = deviation/vulnerability/failure
  skippedReason?: string;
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
  | 'auth';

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

export interface FinalReport {
  runId: string;
  targetUrl: string;
  generatedAt: string;
  executiveSummary: string;
  stats: {
    totalTestCases: number;
    executed: number;
    skipped: number;
    totalFindings: number;
    bySeverity: Record<FindingSeverity, number>;
    manifestContradictions: number;
  };
  endpointMetrics: Array<{
    target: string;
    requests: number;
    avgLatencyMs: number;
    failures: number;
  }>;
  rankedFindings: Finding[];
  manifestContradictions: Finding[];
  sections?: Record<FindingDomain, Finding[]>;
  chaosRecoverySummary: string;
  priorRunComparison?: PriorRunDiff;
}

export type RunStatus = 'running' | 'awaiting_approval' | 'completed' | 'aborted' | 'failed';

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
  attackSurface?: AttackSurfaceMap;
  testCases: TestCase[];
  results: ExecutionResult[];
  findings: Finding[];
  faultEvents: ChaosFaultEvent[];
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

export interface RunStartOptions {
  projectId?: string;
  label?: string;
  targetUrl: string;
  manifestYaml?: string;
  dryRun?: boolean;
  loadRps?: number;
  loadDurationSec?: number;
  skipLoad?: boolean;
  requireApproval?: boolean;
  browserTestingOptIn?: boolean;
  browserInternalsOptIn?: boolean;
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
