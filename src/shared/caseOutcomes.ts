import type { LighthousePreset, RunRecord, SimulationPreset } from './types';
import { redactString } from '../core/safety';

export interface CaseOutcomeRow {
  id: string;
  status: string;
  target: string;
  executor: string;
  type: string;
  reason: string;
}

const AGENT_ERROR_RE =
  /^(?:Executor error:|Docker Browser Executor failed|Timed out waiting for Docker|Browser Runner offline|Skipped:)/i;

export function isAgentExecutionIssue(status: string | undefined, summary: string | undefined): boolean {
  return (
    status === 'error' ||
    status === 'aborted' ||
    status === 'skipped' ||
    AGENT_ERROR_RE.test(summary ?? '')
  );
}

export function splitCaseOutcomes(run: RunRecord): {
  exploits: CaseOutcomeRow[];
  inconclusive: CaseOutcomeRow[];
  agentIssues: CaseOutcomeRow[];
  passedCount: number;
  totalCount: number;
} {
  const results = new Map(run.results.map((result) => [result.testCaseId, result]));
  const exploits: CaseOutcomeRow[] = [];
  const inconclusive: CaseOutcomeRow[] = [];
  const agentIssues: CaseOutcomeRow[] = [];
  let passedCount = 0;

  for (const tc of run.testCases) {
    const result = results.get(tc.id);
    const isInconclusive =
      tc.status === 'inconclusive' || (Boolean(result?.ok) && Boolean(result?.inconclusiveReason));

    if (isInconclusive) {
      inconclusive.push({
        id: tc.id,
        status: 'inconclusive',
        target: tc.target,
        executor: result?.executor ?? tc.platform,
        type: tc.type,
        reason: redactString(
          result?.inconclusiveReason || result?.summary || 'Probes were blocked before verifying target behavior.'
        ),
      });
      continue;
    }

    if (tc.status === 'passed') {
      passedCount++;
      continue;
    }
    if (!['failed', 'error', 'aborted', 'skipped'].includes(tc.status)) continue;

    const reason =
      result?.skippedReason === 'awaiting_browser_agent'
        ? 'No registered browser adapter supports this case.'
        : redactString(result?.summary || 'No result details were recorded.');

    const row: CaseOutcomeRow = {
      id: tc.id,
      status: tc.status,
      target: tc.target,
      executor: result?.executor ?? tc.platform,
      type: tc.type,
      reason,
    };

    const isAgentIssue = isAgentExecutionIssue(tc.status, reason);

    if (isAgentIssue) {
      agentIssues.push(row);
    } else {
      exploits.push(row);
    }
  }

  return {
    exploits,
    inconclusive,
    agentIssues,
    passedCount,
    totalCount: run.testCases.length,
  };
}

export function caseOutcomes(run: RunRecord) {
  const { exploits, inconclusive, agentIssues } = splitCaseOutcomes(run);
  return [...agentIssues, ...inconclusive, ...exploits].map(({ id, status, reason }) => ({ id, status, reason }));
}

export interface ResumableRunSummary {
  hasWork: boolean;
  errorCaseIds: string[];
  blockedCaseIds: string[];
  retryCaseIds: string[];
  failedLighthousePresets: LighthousePreset[];
  failedSimulationPresets: SimulationPreset[];
  needsDockerBrowser: boolean;
  needsDockerSimulation: boolean;
  totalRetryable: number;
}

export function getResumableRunSummary(run: RunRecord | null | undefined): ResumableRunSummary {
  if (!run || run.status === 'running' || run.status === 'awaiting_approval') {
    return {
      hasWork: false,
      errorCaseIds: [],
      blockedCaseIds: [],
      retryCaseIds: [],
      failedLighthousePresets: [],
      failedSimulationPresets: [],
      needsDockerBrowser: false,
      needsDockerSimulation: false,
      totalRetryable: 0,
    };
  }

  const results = new Map(run.results.map((r) => [r.testCaseId, r]));
  const errorCaseIds: string[] = [];
  const blockedCaseIds: string[] = [];
  let needsDockerBrowser = false;

  for (const tc of run.testCases) {
    const res = results.get(tc.id);
    const isBrowser =
      tc.platform === 'web' || tc.type === 'ui_security' || tc.type === 'browser_internals';

    if (tc.status === 'inconclusive' || (Boolean(res?.ok) && Boolean(res?.inconclusiveReason))) {
      blockedCaseIds.push(tc.id);
      if (isBrowser) needsDockerBrowser = true;
      continue;
    }

    const skippedResumable =
      tc.status === 'skipped' &&
      (!res ||
        res.skippedReason === 'awaiting_browser_agent' ||
        (res.skippedReason === 'opt_in_required' &&
          Boolean(run.launchSnapshot?.browserTestingOptIn)) ||
        (res.skippedReason === 'browser_internals_opt_in_required' &&
          Boolean(run.launchSnapshot?.browserInternalsOptIn)));
    const missingResult = tc.status !== 'skipped' && !res;
    const isErr =
      ['error', 'aborted', 'pending', 'running', 'queued'].includes(tc.status) ||
      isAgentExecutionIssue(tc.status, res?.summary);

    if ((isErr && tc.status !== 'skipped') || skippedResumable || missingResult) {
      errorCaseIds.push(tc.id);
      if (isBrowser) needsDockerBrowser = true;
    }
  }

  const lhReports = run.lighthouseReports?.length
    ? run.lighthouseReports
    : run.lighthouseReport
      ? [run.lighthouseReport]
      : [];
  const okLh = new Set(lhReports.filter((r) => !r.error).map((r) => r.preset));
  const plannedLh = run.launchSnapshot?.lighthousePresets?.length
    ? run.launchSnapshot.lighthousePresets
    : lhReports.map((r) => r.preset);
  const failedLighthousePresets = [...new Set([
    ...lhReports.filter((r) => Boolean(r.error)).map((r) => r.preset),
    ...plannedLh.filter((p) => !okLh.has(p)),
  ])];
  if (failedLighthousePresets.length > 0) needsDockerBrowser = true;

  const simReports = run.simulationReports?.length
    ? run.simulationReports
    : run.simulationReport
      ? [run.simulationReport]
      : [];
  const okSim = new Set(simReports.filter((r) => !r.error).map((r) => r.preset));
  const plannedSim = run.launchSnapshot?.simulationPresets?.length
    ? run.launchSnapshot.simulationPresets
    : simReports.map((r) => r.preset);
  const failedSimulationPresets = [...new Set([
    ...simReports.filter((r) => Boolean(r.error)).map((r) => r.preset),
    ...plannedSim.filter((p) => !okSim.has(p)),
  ])];
  const needsDockerSimulation = failedSimulationPresets.length > 0;

  const retryCaseIds = [...new Set([...errorCaseIds, ...blockedCaseIds])];
  const totalRetryable =
    retryCaseIds.length + failedLighthousePresets.length + failedSimulationPresets.length;
  const runFailed = run.status === 'failed' || run.status === 'aborted' || Boolean(run.error);

  return {
    hasWork: totalRetryable > 0 || runFailed,
    errorCaseIds,
    blockedCaseIds,
    retryCaseIds,
    failedLighthousePresets,
    failedSimulationPresets,
    needsDockerBrowser,
    needsDockerSimulation,
    totalRetryable,
  };
}
