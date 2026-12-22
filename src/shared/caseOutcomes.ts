import type { RunRecord } from './types';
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
