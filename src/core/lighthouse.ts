import { assertUrlAllowed } from './safety.js';
import type {
  Finding,
  LighthouseAuditReport,
  LighthousePreset,
  MonitorEvent,
} from '../shared/types.js';

export interface LighthouseAuditParams {
  targetUrl: string;
  preset?: LighthousePreset;
  allowlist: string[];
  ensureRunnerReady?: (signal: AbortSignal) => Promise<string | void>;
  signal?: AbortSignal;
  saveArtifact?: (nameHint: string, content: string | Buffer, ext?: string) => Promise<string>;
  emit?: (event: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void;
}

const DEFAULT_RUNNER_URL = 'http://127.0.0.1:4179';

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Lighthouse audit aborted.'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Lighthouse audit aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runLighthouseAudit(
  params: LighthouseAuditParams
): Promise<LighthouseAuditReport> {
  const preset: LighthousePreset = params.preset ?? 'desktop';
  const controller = new AbortController();
  const externalSignal = params.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new Error('Lighthouse audit aborted.');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    assertUrlAllowed(params.targetUrl, params.allowlist);

    params.emit?.({
      plane: 'muscle',
      actor: 'Browser Agent',
      kind: 'executor_start',
      testCaseId: 'lighthouse_web_audit',
      message: `Running Lighthouse (${preset}) audit on ${params.targetUrl}`,
    });

    const resolvedRunner = params.ensureRunnerReady
      ? await params.ensureRunnerReady(controller.signal)
      : undefined;
    const baseUrl =
      typeof resolvedRunner === 'string' && resolvedRunner.trim()
        ? resolvedRunner.trim().replace(/\/+$/, '')
        : DEFAULT_RUNNER_URL;

    const startRes = await fetch(`${baseUrl}/lighthouse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-aether-check': 'lighthouse',
      },
      body: JSON.stringify({
        targetUrl: params.targetUrl,
        preset,
      }),
      signal: controller.signal,
    });

    if (!startRes.ok) {
      const detail = await startRes.text().catch(() => '');
      if (startRes.status === 404) {
        throw new Error(
          'Browser container does not expose /lighthouse yet. Rebuild the Docker container from Browser Diagnostics.'
        );
      }
      throw new Error(`Lighthouse start failed (HTTP ${startRes.status}): ${detail.slice(0, 200)}`);
    }

    const { jobId } = (await startRes.json()) as { jobId?: string };
    if (!jobId) {
      throw new Error('Docker runner did not return a Lighthouse jobId.');
    }

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (controller.signal.aborted) {
        await fetch(`${baseUrl}/lighthouse/${encodeURIComponent(jobId)}/abort`, {
          method: 'POST',
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
        throw new Error('Lighthouse audit aborted.');
      }

      const pollRes = await fetch(`${baseUrl}/lighthouse/${encodeURIComponent(jobId)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!pollRes.ok) {
        throw new Error(`Lighthouse status poll failed (HTTP ${pollRes.status}).`);
      }

      const job = (await pollRes.json()) as {
        phase: 'running' | 'passed' | 'failed';
        step?: string;
        error?: string;
        report?: LighthouseAuditReport;
        htmlReport?: string;
        lhrJson?: string;
      };

      if (job.phase === 'failed') {
        throw new Error(job.error || job.step || 'Lighthouse job failed inside Chromium.');
      }

      if (job.phase === 'passed' && job.report) {
        let htmlArtifactKey: string | undefined;
        let jsonArtifactKey: string | undefined;
        if (params.saveArtifact) {
          if (job.htmlReport) {
            htmlArtifactKey = await params.saveArtifact(
              `lighthouse-${preset}`,
              job.htmlReport,
              'html'
            );
          }
          if (job.lhrJson) {
            jsonArtifactKey = await params.saveArtifact(
              `lighthouse-${preset}-lhr`,
              job.lhrJson,
              'json'
            );
          }
        }

        const completed: LighthouseAuditReport = {
          ...job.report,
          ...(htmlArtifactKey ? { htmlArtifactKey } : {}),
          ...(jsonArtifactKey ? { jsonArtifactKey } : {}),
        };

        params.emit?.({
          plane: 'muscle',
          actor: 'Browser Agent',
          kind: 'executor_result',
          testCaseId: 'lighthouse_web_audit',
          message: completed.summary,
          data: {
            scores: completed.scores,
            preset: completed.preset,
          },
        });
        return completed;
      }

      await delayWithAbort(650, controller.signal);
    }

    await fetch(`${baseUrl}/lighthouse/${encodeURIComponent(jobId)}/abort`, {
      method: 'POST',
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
    throw new Error('Lighthouse audit timed out after 120 seconds.');
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export function lighthouseReportToFindings(
  runId: string,
  report: LighthouseAuditReport
): Finding[] {
  if (report.error) return [];
  const findings: Finding[] = [];
  const evidenceKeys = [report.htmlArtifactKey, report.jsonArtifactKey].filter(
    (k): k is string => Boolean(k)
  );
  const now = report.fetchedAt || new Date().toISOString();

  const perfIssues = report.issues.filter((i) => i.category === 'performance');
  const poorCwv =
    (report.metrics.lcpMs ?? 0) > 4000 ||
    (report.metrics.cls ?? 0) > 0.25 ||
    (report.metrics.tbtMs ?? 0) > 600;
  if (report.scores.performance < 75 || poorCwv) {
    const topTitles = perfIssues.slice(0, 4).map((i) => `${i.title}${i.displayValue ? ` (${i.displayValue})` : ''}`);
    findings.push({
      id: `${runId}_lh_perf`,
      runId,
      testCaseId: 'lighthouse_web_audit',
      title: `Lighthouse Performance score ${report.scores.performance}/100 (${report.preset})`,
      severity: report.scores.performance < 45 || (report.metrics.lcpMs ?? 0) > 4500 ? 'high' : 'medium',
      category: 'resilience',
      domain: 'frontend',
      target: report.url,
      dedupeKey: 'lighthouse:performance',
      description: `Core Web Vitals (${report.preset}) degraded: LCP ${report.metrics.lcpDisplay ?? 'n/a'}, CLS ${report.metrics.clsDisplay ?? 'n/a'}, TBT ${report.metrics.tbtDisplay ?? 'n/a'}, FCP ${report.metrics.fcpDisplay ?? 'n/a'}.`,
      expectedBehavior: 'Performance score >= 75 with LCP <= 2.5s, CLS <= 0.1, TBT <= 200ms.',
      observedBehavior: `Score ${report.scores.performance}/100.${topTitles.length ? ` Top drags: ${topTitles.join('; ')}` : ''}`,
      rootCauseHypothesis: 'Render-blocking scripts/styles, unoptimized payloads, or layout shifts without reserved dimensions.',
      remediation: 'Eliminate render-blocking assets, compress and size media with explicit dimensions, and split heavy client bundles.',
      evidenceKeys,
      timestamp: now,
    });
  }

  const a11yIssues = report.issues.filter((i) => i.category === 'accessibility');
  if (report.scores.accessibility < 85 && a11yIssues.length > 0) {
    const topA11y = a11yIssues.slice(0, 4).map((i) => i.title);
    findings.push({
      id: `${runId}_lh_a11y`,
      runId,
      testCaseId: 'lighthouse_web_audit',
      title: `Lighthouse Accessibility score ${report.scores.accessibility}/100 (${a11yIssues.length} checks failed)`,
      severity: report.scores.accessibility < 65 ? 'medium' : 'low',
      category: 'validation',
      domain: 'frontend',
      target: report.url,
      dedupeKey: 'lighthouse:accessibility',
      description: `Automated WCAG checks identified ${a11yIssues.length} failing accessibility audits.`,
      expectedBehavior: 'Interactive controls, contrast ratios, landmarks, and labels pass Lighthouse accessibility checks (>= 85).',
      observedBehavior: `Failing checks include: ${topA11y.join('; ')}`,
      rootCauseHypothesis: 'Missing accessible labels/alt attributes, insufficient color contrast, or improper heading/ARIA structure.',
      remediation: 'Add explicit accessible names/labels on form inputs and buttons, enforce WCAG AA contrast, and use semantic landmarks.',
      evidenceKeys,
      timestamp: now,
    });
  }

  const bpIssues = report.issues.filter((i) => i.category === 'best-practices');
  const securityBp = bpIssues.some((i) =>
    /csp|xss|vulnerable|mixed|https|insecure|hsts|coop|trusted-types/i.test(`${i.id} ${i.title}`)
  );
  if (report.scores.bestPractices < 85 && bpIssues.length > 0) {
    const topBp = bpIssues.slice(0, 4).map((i) => i.title);
    findings.push({
      id: `${runId}_lh_bp`,
      runId,
      testCaseId: 'lighthouse_web_audit',
      title: `Lighthouse Best Practices score ${report.scores.bestPractices}/100 (${bpIssues.length} issues)`,
      severity: securityBp || report.scores.bestPractices < 65 ? 'medium' : 'low',
      category: securityBp ? 'security' : 'validation',
      domain: 'frontend',
      target: report.url,
      dedupeKey: 'lighthouse:best-practices',
      description: `Client hardening and browser best-practice checks reported ${bpIssues.length} failing audits.`,
      expectedBehavior: 'Page serves hard security headers (CSP/HSTS/COOP), avoids vulnerable client libraries, and logs zero browser console/network errors.',
      observedBehavior: `Failing checks: ${topBp.join('; ')}`,
      rootCauseHypothesis: 'Missing client security headers (e.g. CSP), outdated dependencies, or uncaught runtime console errors.',
      remediation: 'Add strict Content-Security-Policy and transport headers, upgrade vulnerable client packages, and resolve console/4xx resource errors.',
      evidenceKeys,
      timestamp: now,
    });
  }

  const seoIssues = report.issues.filter((i) => i.category === 'seo');
  if (report.scores.seo < 85 && seoIssues.length > 0) {
    const topSeo = seoIssues.slice(0, 4).map((i) => i.title);
    findings.push({
      id: `${runId}_lh_seo`,
      runId,
      testCaseId: 'lighthouse_web_audit',
      title: `Lighthouse SEO score ${report.scores.seo}/100 (${seoIssues.length} gaps)`,
      severity: 'low',
      category: 'validation',
      domain: 'frontend',
      target: report.url,
      dedupeKey: 'lighthouse:seo',
      description: `Crawlability and technical metadata checks surfaced ${seoIssues.length} SEO issues.`,
      expectedBehavior: 'Document provides valid title, meta description, crawlable links, viewport tag, and indexable HTTP status.',
      observedBehavior: `Missing/failing items: ${topSeo.join('; ')}`,
      rootCauseHypothesis: 'Generated page template omits crawlability tags, meta descriptions, or mobile viewport configuration.',
      remediation: 'Define descriptive <title> and <meta name="description"> tags, valid canonical/robots directives, and descriptive link text.',
      evidenceKeys,
      timestamp: now,
    });
  }

  return findings;
}
