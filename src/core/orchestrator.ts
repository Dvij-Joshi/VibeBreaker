import {
  AppSettings,
  ChaosFaultEvent,
  ExecutionResult,
  Executor,
  ExecutorContext,
  Finding,
  LighthouseAuditReport,
  LighthousePreset,
  MonitorEvent,
  RunLaunchSnapshot,
  RunRecord,
  RunResumeOptions,
  RunStartOptions,
  SafetyConfig,
  SimulationPreset,
  SimulationReport,
  TestCase,
} from '../shared/types.js';
import { getResumableRunSummary } from '../shared/caseOutcomes.js';
import {
  acquireRunSessionContext,
  analyzeResultsAndAdapt,
  compileFinalReport,
  designTestCases,
  parseManifestYaml,
  reconcileManifest,
  reviseTestCases,
  runLiveRecon,
} from './agents.js';
import {
  ApiExecutor,
  BrowserExecutorSlot,
  ChaosExecutor,
  getRegisteredBrowserExecutor,
} from './executors.js';
import { lighthouseReportToFindings, runLighthouseAudit } from './lighthouse.js';
import { executeFullSimulation, simulationReportToFindings } from './population.js';
import { assertAgentsConfigured, HttpLLMClient, LLMClient } from './llm.js';
import {
  assertUrlAllowed,
  createGuardedFetch,
  GlobalRateLimiter,
  KillSwitch,
  KillSwitchTriggeredError,
  redactValue,
} from './safety.js';
import { DataStore } from './store.js';

export class RunOrchestrator {
  private activeKillSwitch: KillSwitch | null = null;
  private activeRunId: string | null = null;
  private pendingApproval: {
    runId: string;
    settings: AppSettings;
    effectiveSafety: SafetyConfig;
    run: RunRecord;
    emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void;
    killSwitch: KillSwitch;
    resolveDecision: (action: { kind: 'approve' | 'abort'; testCases?: TestCase[] }) => void;
  } | null = null;

  constructor(
    private readonly store: DataStore,
    private readonly llm: LLMClient = new HttpLLMClient(),
    private readonly extraExecutors: Executor[] = [],
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly ensureBrowserRunnerReady?: (signal: AbortSignal) => Promise<string | void>,
    private readonly ensureSimulationReady?: (signal: AbortSignal) => Promise<{
      browserUrl: string;
      locustUrl: string;
      toxiproxyUrl: string;
    }>
  ) {}

  getActiveRunId(): string | null {
    return this.activeRunId;
  }

  async killActiveRun(reason = 'Operator triggered global kill switch'): Promise<boolean> {
    if (!this.activeKillSwitch) return false;
    await this.activeKillSwitch.trigger(reason);
    return true;
  }

  async revisePendingTestCases(
    runId: string,
    feedback: string,
    editedCases?: TestCase[]
  ): Promise<TestCase[]> {
    const pending = this.pendingApproval;
    if (!pending || pending.runId !== runId) {
      throw new Error('No run is currently waiting for test-case approval.');
    }
    let nextCases =
      editedCases && editedCases.length > 0
        ? editedCases.map((tc) => ({ ...tc, runId, status: 'queued' as const }))
        : pending.run.testCases;
    if (feedback.trim() && pending.run.attackSurface) {
      nextCases = await reviseTestCases(
        runId,
        nextCases,
        pending.run.attackSurface,
        pending.effectiveSafety,
        feedback.trim(),
        this.llm,
        pending.settings.agents.designer,
        pending.emit,
        pending.killSwitch.signal
      );
    }
    pending.run.testCases = nextCases;
    await this.store.saveRun(pending.run);
    pending.emit({
      plane: 'system',
      actor: 'Approval Gate',
      kind: 'plan_approval',
      message: `Updated ${nextCases.length} planned test cases awaiting approval.`,
      data: { phase: 'awaiting_approval', testCases: nextCases },
    });
    return nextCases;
  }

  approvePendingRun(runId: string, approvedCases?: TestCase[]): boolean {
    const pending = this.pendingApproval;
    if (!pending || pending.runId !== runId) return false;
    pending.resolveDecision({ kind: 'approve', testCases: approvedCases });
    return true;
  }

  async startRun(
    options: RunStartOptions,
    onEvent: (event: MonitorEvent) => void,
    overrideSettings?: AppSettings
  ): Promise<RunRecord> {
    if (this.activeRunId) {
      throw new Error(`Run "${this.activeRunId}" is already in progress.`);
    }

    const settings = overrideSettings ?? (await this.store.getSettings());
    const dryRun = options.dryRun ?? settings.safety.dryRun;
    const effectiveSafety = {
      ...settings.safety,
      dryRun,
      browserTestingOptIn: options.browserTestingOptIn ?? settings.safety.browserTestingOptIn,
      browserInternalsOptIn: options.browserInternalsOptIn ?? settings.safety.browserInternalsOptIn,
    };

    // NFR-1: Validate target host against allowlist before any work begins
    assertUrlAllowed(options.targetUrl, effectiveSafety.allowlist);

    // Section 3.5: Refuse to start if any required Brain agent lacks configured provider/credentials
    const requiredRoles: Array<keyof AppSettings['agents']> = [
      'recon',
      'designer',
      'analyst',
      'reporter',
    ];
    if (effectiveSafety.permittedChaosTargets.length > 0) {
      requiredRoles.push('chaos');
    }
    const registeredBrowser = getRegisteredBrowserExecutor() as { requiresLLM?: boolean } | null;
    if (effectiveSafety.browserTestingOptIn && registeredBrowser?.requiresLLM) {
      requiredRoles.push('browser_decision');
    }
    assertAgentsConfigured(settings, requiredRoles);

    const runId = `run_${Date.now()}`;
    const killSwitch = new KillSwitch();
    this.activeKillSwitch = killSwitch;
    this.activeRunId = runId;

    const rateLimiter = new GlobalRateLimiter(effectiveSafety.maxRequestsPerMinute);
    const guardedFetch = createGuardedFetch(effectiveSafety, rateLimiter, killSwitch, this.fetchImpl);

    const monitorEvents: MonitorEvent[] = [];
    const emit = (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => {
      const event: MonitorEvent = {
        id: `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        runId,
        timestamp: new Date().toISOString(),
        ...ev,
      };
      if (event.kind !== 'browser_frame') {
        event.message = redactValue(event.message);
        if (typeof event.data?.output === 'string') {
          event.data = { ...event.data, output: redactValue(event.data.output).slice(0, 6000) };
        }
        monitorEvents.push({ ...event, data: event.kind.startsWith('model_') ? event.data :
          { ok: event.data?.ok, level: event.data?.level, skippedReason: event.data?.skippedReason, output: event.data?.output } });
      }
      onEvent(event);
    };
    const actors = { recon: 'Recon Agent', designer: 'Test Case Designer', analyst: 'Analyst Agent',
      reporter: 'Reporter Agent', chaos: 'Chaos Agent (Brain)', browser_decision: 'Browser Decision Agent' };
    this.llm.observeRequests?.(killSwitch.signal, (role, kind, model, message, tokens) =>
      emit({ plane: 'brain', actor: actors[role], kind, message, data: { model, tokens } }));
    this.llm.bindRunSettings?.(killSwitch.signal, settings, runId);

    const desiredLhPresets: LighthousePreset[] = options.runLighthouse
      ? options.lighthousePresets?.length
        ? [...new Set(options.lighthousePresets)]
        : [options.lighthousePreset ?? 'desktop']
      : [];
    const desiredSimPresets: SimulationPreset[] = options.runSimulation
      ? options.simulationPresets?.length
        ? [...new Set(options.simulationPresets)]
        : [options.simulationPreset ?? 'smoke_mix']
      : [];
    const launchSnapshot: RunLaunchSnapshot = {
      dryRun,
      skipLoad: options.skipLoad,
      browserTestingOptIn: effectiveSafety.browserTestingOptIn,
      browserInternalsOptIn: effectiveSafety.browserInternalsOptIn,
      runLighthouse: Boolean(options.runLighthouse),
      lighthousePresets: desiredLhPresets,
      runSimulation: Boolean(options.runSimulation),
      simulationPresets: desiredSimPresets,
      simulationContainerName: options.simulationContainerName,
      loadRps: options.loadRps,
      loadDurationSec: options.loadDurationSec,
    };

    const run: RunRecord = {
      monitorEvents,
      id: runId,
      projectId: options.projectId,
      label: options.label?.trim() || undefined,
      targetUrl: options.targetUrl.replace(/\/+$/, ''),
      status: 'running',
      dryRun,
      manifestProvided: Boolean(options.manifestYaml?.trim()),
      startedAt: new Date().toISOString(),
      launchSnapshot,
      testCases: [],
      results: [],
      findings: [],
      faultEvents: [],
    };
    await this.store.saveRun(run);
    emit({
      plane: 'system',
      actor: 'Orchestrator',
      kind: 'run_status',
      message: `Started run ${runId} against ${run.targetUrl} (dryRun=${dryRun})`,
    });

    const ctx: ExecutorContext = {
      runId,
      targetBaseUrl: run.targetUrl,
      dryRun,
      safety: effectiveSafety,
      signal: killSwitch.signal,
      emit,
      saveArtifact: (nameHint, content, ext) => this.store.saveArtifact(nameHint, content, ext),
      guardedFetch,
    };

    const faultEvents: ChaosFaultEvent[] = [];
    const executors: Executor[] = [
      new ApiExecutor(),
      new ChaosExecutor(
        this.llm,
        () => settings.agents.chaos,
        (fe) => {
          const idx = faultEvents.findIndex((f) => f.id === fe.id);
          if (idx >= 0) faultEvents[idx] = fe;
          else faultEvents.push(fe);
          run.faultEvents = [...faultEvents];
        },
        (fn) => killSwitch.onKill(fn)
      ),
      new BrowserExecutorSlot(),
      ...this.extraExecutors,
    ];

    const runCase = async (tc: TestCase): Promise<ExecutionResult> => {
      if (killSwitch.isKilled()) throw new KillSwitchTriggeredError();
      const executor = executors.find((ex) => ex.supports(tc));
      if (!executor) {
        tc.status = 'skipped';
        return {
          testCaseId: tc.id,
          runId,
          executor: 'Unassigned',
          type: tc.type,
          ok: true,
          skippedReason: `No executor registered for platform "${tc.platform}" / type "${tc.type}"`,
          summary: `Skipped: no executor for ${tc.type}`,
          latencyMs: 0,
          evidenceKeys: [],
          timestamp: new Date().toISOString(),
        };
      }

      tc.status = 'running';
      emit({
        plane: 'muscle',
        actor: executor.name,
        kind: 'executor_start',
        testCaseId: tc.id,
        message: `Executing ${tc.id} (${tc.type}): ${tc.target}`,
      });

      try {
        const res = await executor.execute(tc, ctx);
        tc.status = res.skippedReason
          ? 'skipped'
          : res.inconclusiveReason
            ? 'inconclusive'
            : res.ok
              ? 'passed'
              : 'failed';
        emit({
          plane: 'muscle',
          actor: executor.name,
          kind: 'executor_result',
          testCaseId: tc.id,
          message: `${tc.id} [${tc.status.toUpperCase()}]: ${res.summary}`,
          data: {
            ok: res.ok,
            skippedReason: res.skippedReason,
            inconclusiveReason: res.inconclusiveReason,
            metrics: res.metrics,
          },
        });
        return res;
      } catch (err) {
        if (err instanceof KillSwitchTriggeredError || killSwitch.isKilled()) {
          tc.status = 'aborted';
          throw new KillSwitchTriggeredError();
        }
        // NFR-10: Isolate single-executor / single-case failure so unrelated cases keep running
        tc.status = 'error';
        const errMsg = err instanceof Error ? err.message : String(err);
        emit({
          plane: 'muscle',
          actor: executor.name,
          kind: 'error',
          testCaseId: tc.id,
          message: `Executor error on ${tc.id}: ${errMsg}`,
        });
        return {
          testCaseId: tc.id,
          runId,
          executor: executor.name,
          type: tc.type,
          ok: false,
          summary: `Executor error: ${errMsg}`,
          latencyMs: 0,
          evidenceKeys: [],
          timestamp: new Date().toISOString(),
        };
      }
    };

    try {
      // 1. Exploit-first Live Recon (FR-1)
      run.attackSurface = await runLiveRecon(ctx, this.llm, settings.agents.recon, emit);
      let parsedManifest: ReturnType<typeof parseManifestYaml> | undefined;
      if (options.manifestYaml?.trim()) {
        try {
          parsedManifest = parseManifestYaml(options.manifestYaml);
          if (parsedManifest.projectBrief) {
            run.attackSurface.projectBrief = parsedManifest.projectBrief;
          }
          if (parsedManifest.externalIntegrations.length > 0) {
            run.attackSurface.externalIntegrations = parsedManifest.externalIntegrations;
          }
          if (parsedManifest.features.length > 0) {
            run.attackSurface.features = parsedManifest.features;
          }
          if (parsedManifest.workflows.length > 0) {
            run.attackSurface.workflows = parsedManifest.workflows;
          }
          if (parsedManifest.roles.length > 0) {
            run.attackSurface.roles = parsedManifest.roles;
          }
          emit({
            plane: 'brain',
            actor: 'Recon Agent',
            kind: 'agent_thinking',
            message: `Parsed security_audit.breaker blueprint (${parsedManifest.routes.length} routes, ${parsedManifest.features.length} features, ${parsedManifest.workflows.length} workflows${parsedManifest.projectBrief ? ', project brief' : ''}) for Test Case Designer & post-run reconciliation.`,
          });
        } catch (manifestErr) {
          emit({
            plane: 'system',
            actor: 'Orchestrator',
            kind: 'error',
            message: `Could not parse security_audit.breaker YAML: ${manifestErr instanceof Error ? manifestErr.message : String(manifestErr)}`,
          });
        }
      }
      await this.store.saveRun(run);

      // 2. Test Case Design & Persist Queue (FR-6..FR-9)
      run.testCases = await designTestCases(
        runId,
        run.attackSurface,
        options,
        effectiveSafety,
        this.llm,
        settings.agents.designer,
        emit,
        killSwitch.signal,
        parsedManifest
      );
      await this.store.saveRun(run);

      if (options.requireApproval && !killSwitch.isKilled()) {
        run.status = 'awaiting_approval';
        await this.store.saveRun(run);
        emit({
          plane: 'system',
          actor: 'Approval Gate',
          kind: 'plan_approval',
          message: `Designed ${run.testCases.length} test cases. Review, ask for AI edits, or approve to start execution.`,
          data: { phase: 'awaiting_approval', testCases: run.testCases },
        });

        const decision = await new Promise<{ kind: 'approve' | 'abort'; testCases?: TestCase[] }>(
          (resolve) => {
            let settled = false;
            const finish = (res: { kind: 'approve' | 'abort'; testCases?: TestCase[] }) => {
              if (settled) return;
              settled = true;
              this.pendingApproval = null;
              resolve(res);
            };
            this.pendingApproval = {
              runId,
              settings,
              effectiveSafety,
              run,
              emit,
              killSwitch,
              resolveDecision: finish,
            };
            killSwitch.onKill(async () => {
              finish({ kind: 'abort' });
            });
          }
        );

        if (decision.kind === 'abort' || killSwitch.isKilled()) {
          throw new KillSwitchTriggeredError();
        }
        if (decision.testCases) {
          run.testCases = decision.testCases.map((tc) => ({ ...tc, runId, status: 'queued' as const }));
        }
        run.status = 'running';
        await this.store.saveRun(run);
        emit({
          plane: 'system',
          actor: 'Approval Gate',
          kind: 'run_status',
          message: `Operator approved ${run.testCases.length} test cases. Starting audit execution.`,
          data: { phase: 'executing', testCaseCount: run.testCases.length },
        });
      }

      // Acquire runtime multi-role sessions & form/catalog sample hints generically (zero target hardcoding)
      const sessionCtx = await acquireRunSessionContext(
        ctx,
        run.attackSurface,
        parsedManifest,
        emit,
        options.roleCredentials,
        options.serviceKeys
      );
      if (sessionCtx.authSession) ctx.authSession = sessionCtx.authSession;
      if (sessionCtx.adminSession) ctx.adminSession = sessionCtx.adminSession;
      if (Object.keys(sessionCtx.roleSessions).length > 0) ctx.roleSessions = sessionCtx.roleSessions;
      ctx.sampleValues = sessionCtx.sampleValues;
      const validRoleCreds = [...(options.roleCredentials ?? [])]
        .filter((rc) => rc.identifier?.trim() && rc.password)
        .sort((a, b) => (a.privilegeLevel ?? 0) - (b.privilegeLevel ?? 0));
      const browserCred =
        validRoleCreds.find(
          (rc) => sessionCtx.authSession?.roleName && rc.roleName.toLowerCase() === sessionCtx.authSession.roleName.toLowerCase()
        ) ?? validRoleCreds[0];
      if (browserCred) {
        ctx.browserLogin = {
          roleName: browserCred.roleName,
          identifier: browserCred.identifier.trim(),
          password: browserCred.password,
          ...(browserCred.loginRoute ? { loginRoute: browserCred.loginRoute } : {}),
        };
      }

      // 3. Concurrent multi-agent execution: API worker pool + Browser Agent + Chaos Executor run in parallel
      const execAndPersist = async (tc: TestCase): Promise<ExecutionResult> => {
        const res = await runCase(tc);
        run.results.push(res);
        await this.store.saveRun(run);
        return res;
      };

      const routeKey = (tc: TestCase): string =>
        String(tc.params?.path ?? tc.target).toLowerCase().replace(/\?.*$/, '').trim();

      const summarizeLane = (actor: string, label: string, laneResults: ExecutionResult[]) => {
        if (laneResults.length === 0 || killSwitch.isKilled()) return;
        const passed = laneResults.filter((r) => r.ok && !r.skippedReason && !r.inconclusiveReason).length;
        const inconclusive = laneResults.filter((r) => Boolean(r.inconclusiveReason) && !r.skippedReason).length;
        const flagged = laneResults.filter((r) => !r.ok && !r.skippedReason).length;
        const skipped = laneResults.filter((r) => Boolean(r.skippedReason)).length;
        emit({
          plane: 'muscle',
          actor,
          kind: 'agent_done',
          message: `${label} completed ${laneResults.length} check(s) (${passed} verified safe · ${flagged} flagged${inconclusive ? ` · ${inconclusive} inconclusive` : ''} · ${skipped} skipped).`,
        });
      };

      const runExecutorLanes = async (cases: TestCase[]): Promise<ExecutionResult[]> => {
        const chaosCases = cases.filter((tc) => tc.type === 'chaos');
        const browserCases = cases.filter(
          (tc) => tc.type === 'ui_security' || tc.type === 'browser_internals'
        );
        const apiCases = cases.filter(
          (tc) => tc.type !== 'chaos' && tc.type !== 'ui_security' && tc.type !== 'browser_internals'
        );
        const laneResults: ExecutionResult[] = [];

        const runSerialLane = async (actor: string, label: string, queue: TestCase[]) => {
          if (queue.length === 0) return;
          const out: ExecutionResult[] = [];
          for (const tc of queue) {
            if (killSwitch.isKilled()) break;
            const res = await execAndPersist(tc);
            out.push(res);
            laneResults.push(res);
          }
          summarizeLane(actor, label, out);
        };

        const runApiLane = async () => {
          if (apiCases.length === 0) return;
          const apiParallelCases = apiCases.filter((tc) => tc.type !== 'api_load');
          const apiSerialCases = apiCases.filter((tc) => tc.type === 'api_load');
          const out: ExecutionResult[] = [];

          if (apiParallelCases.length > 0) {
            const pending = [...apiParallelCases];
            const busyRoutes = new Set<string>();
            const runWorker = async () => {
              while (pending.length > 0 && !killSwitch.isKilled()) {
                let pickIdx = pending.findIndex((c) => !busyRoutes.has(routeKey(c)));
                if (pickIdx < 0) {
                  await new Promise((r) => setTimeout(r, 15));
                  if (pending.length === 0 || killSwitch.isKilled()) break;
                  pickIdx = pending.findIndex((c) => !busyRoutes.has(routeKey(c)));
                  if (pickIdx < 0) pickIdx = 0;
                }
                const [tc] = pending.splice(pickIdx, 1);
                if (!tc) break;
                const rk = routeKey(tc);
                busyRoutes.add(rk);
                try {
                  const res = await execAndPersist(tc);
                  out.push(res);
                  laneResults.push(res);
                } finally {
                  busyRoutes.delete(rk);
                }
              }
            };
            const workerCount = dryRun ? 1 : Math.min(4, apiParallelCases.length);
            await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
          }

          for (const tc of apiSerialCases) {
            if (killSwitch.isKilled()) break;
            const res = await execAndPersist(tc);
            out.push(res);
            laneResults.push(res);
          }
          summarizeLane('API Executor', 'API Executor', out);
        };

        await Promise.all([
          runApiLane(),
          runSerialLane('Browser Agent', 'Browser Agent', browserCases),
          runSerialLane('Chaos Executor', 'Chaos Executor', chaosCases),
        ]);
        return laneResults;
      };

      await runExecutorLanes(run.testCases);

      // 4. Adaptive Analyst Feedback Loop (FR-24..FR-26)
      const initialAnalysis = await analyzeResultsAndAdapt(
        runId,
        run.results,
        run.faultEvents,
        run.testCases,
        this.llm,
        settings.agents.analyst,
        emit,
        killSwitch.signal
      );
      run.findings.push(...initialAnalysis.findings);

      if (initialAnalysis.followUpCases.length > 0 && !killSwitch.isKilled()) {
        run.testCases.push(...initialAnalysis.followUpCases);
        await this.store.saveRun(run);
        const followUpResults = await runExecutorLanes(initialAnalysis.followUpCases);
        const followUpAnalysis = await analyzeResultsAndAdapt(
          runId,
          followUpResults,
          run.faultEvents,
          run.testCases,
          this.llm,
          settings.agents.analyst,
          emit,
          killSwitch.signal
        );
        run.findings.push(...followUpAnalysis.findings);
      }

      // 5. Manifest Reconciliation AFTER independent execution (FR-3, FR-4)
      if (parsedManifest && run.attackSurface) {
        const reconciled = reconcileManifest(
          runId,
          run.attackSurface,
          run.results,
          parsedManifest
        );
        run.attackSurface = reconciled.updatedSurface;
        run.findings.push(...reconciled.contradictionFindings);
        emit({
          plane: 'brain',
          actor: 'Recon Agent',
          kind: 'agent_done',
          message: `Reconciled manifest: found ${reconciled.contradictionFindings.length} manifest contradiction(s).`,
        });
      }

      // 5b. Optional Lighthouse Web & Security Hardening Audit
      if (options.runLighthouse && !killSwitch.isKilled()) {
        if (dryRun) {
          emit({
            plane: 'muscle',
            actor: 'Browser Agent',
            kind: 'browser_log',
            testCaseId: 'lighthouse_web_audit',
            message: 'Dry-run mode enabled: skipped live Lighthouse web audit.',
          });
        } else {
          const lhReports = await this.executeLighthousePresets(
            runId,
            run.targetUrl,
            desiredLhPresets,
            effectiveSafety.allowlist,
            killSwitch,
            ctx.saveArtifact,
            emit,
            run.findings
          );
          if (lhReports.length > 0) {
            run.lighthouseReports = lhReports;
            run.lighthouseReport = lhReports.find((r) => !r.error) ?? lhReports[0];
          }
        }
      }

      // 5c. Optional Population, Network Chaos (Toxiproxy) & Slow-3G UX Simulation
      if (options.runSimulation && !killSwitch.isKilled()) {
        if (dryRun) {
          emit({
            plane: 'muscle',
            actor: 'API Executor',
            kind: 'executor_result',
            testCaseId: 'population_sim',
            message: 'Dry-run mode enabled: skipped live population & Toxiproxy simulation.',
          });
        } else {
          const simReports = await this.executeSimulationPresets(
            runId,
            run,
            desiredSimPresets,
            options.simulationContainerName,
            effectiveSafety.allowlist,
            settings.agents.designer,
            ctx.authSession,
            ctx.sampleValues,
            killSwitch,
            ctx.saveArtifact,
            emit,
            run.findings
          );
          if (simReports.length > 0) {
            run.simulationReports = simReports;
            run.simulationReport = simReports.slice().reverse().find((r) => !r.error) ?? simReports[0];
          }
        }
      }

      // 6. Compile Ranked, Redacted Final Report (FR-30..FR-33)
      const priorRun = await this.store.getPriorRunForTarget(run.targetUrl, run.id);
      run.report = await compileFinalReport(
        run,
        priorRun,
        this.llm,
        settings.agents.reporter,
        emit,
        killSwitch.signal
      );
      run.findings = [...run.report.rankedFindings, ...run.report.manifestContradictions];
      run.status = killSwitch.isKilled() ? 'aborted' : 'completed';
      run.endedAt = new Date().toISOString();
      const capturedUsage = (this.llm.getUsageHistory?.() ?? []).filter((ev) => ev.runId === runId);
      if (capturedUsage.length > 0) {
        run.gatewayUsage = capturedUsage;
      }
      emit({
        plane: 'system',
        actor: 'Orchestrator',
        kind: 'run_status',
        message: `Run ${run.id} ${run.status}.`,
      });
      await this.store.saveRun(run);
      return run;
    } catch (err) {
      const isKill = err instanceof KillSwitchTriggeredError || killSwitch.isKilled();
      run.status = isKill ? 'aborted' : 'failed';
      run.error = err instanceof Error ? err.message : String(err);
      run.endedAt = new Date().toISOString();
      const capturedUsage = (this.llm.getUsageHistory?.() ?? []).filter((ev) => ev.runId === runId);
      if (capturedUsage.length > 0) {
        run.gatewayUsage = capturedUsage;
      }
      for (const tc of run.testCases) {
        if (tc.status === 'queued' || tc.status === 'running') {
          tc.status = isKill ? 'aborted' : 'error';
        }
      }
      emit({
        plane: 'system',
        actor: 'Orchestrator',
        kind: isKill ? 'kill_switch' : 'error',
        message: isKill ? `Run ${run.id} halted by global kill switch.` : `Run ${run.id} failed: ${run.error}`,
      });
      await this.store.saveRun(run);
      return run;
    } finally {
      this.pendingApproval = null;
      this.activeKillSwitch = null;
      this.activeRunId = null;
    }
  }

  async resumeRun(
    runId: string,
    options: RunResumeOptions,
    onEvent: (event: MonitorEvent) => void,
    overrideSettings?: AppSettings
  ): Promise<RunRecord> {
    if (this.activeRunId) {
      throw new Error(`Run "${this.activeRunId}" is already in progress.`);
    }
    const existing = await this.store.getRun(runId);
    if (!existing) {
      throw new Error(`Run "${runId}" was not found.`);
    }

    const resumable = getResumableRunSummary(existing);
    const settings = overrideSettings ?? (await this.store.getSettings());
    const snap = existing.launchSnapshot ?? {};
    const dryRun = existing.dryRun;
    const browserTestingOptIn =
      options.browserTestingOptIn ?? snap.browserTestingOptIn ?? settings.safety.browserTestingOptIn;
    const browserInternalsOptIn =
      options.browserInternalsOptIn ?? snap.browserInternalsOptIn ?? settings.safety.browserInternalsOptIn;
    const effectiveSafety: SafetyConfig = {
      ...settings.safety,
      dryRun,
      browserTestingOptIn,
      browserInternalsOptIn,
    };

    assertUrlAllowed(existing.targetUrl, effectiveSafety.allowlist);

    const requiredRoles: Array<keyof AppSettings['agents']> = ['analyst', 'reporter'];
    const registeredBrowser = getRegisteredBrowserExecutor() as { requiresLLM?: boolean } | null;
    if (effectiveSafety.browserTestingOptIn && registeredBrowser?.requiresLLM) {
      requiredRoles.push('browser_decision');
    }
    assertAgentsConfigured(settings, requiredRoles);

    const killSwitch = new KillSwitch();
    this.activeKillSwitch = killSwitch;
    this.activeRunId = existing.id;

    const rateLimiter = new GlobalRateLimiter(effectiveSafety.maxRequestsPerMinute);
    const guardedFetch = createGuardedFetch(effectiveSafety, rateLimiter, killSwitch, this.fetchImpl);

    const monitorEvents: MonitorEvent[] = [...(existing.monitorEvents ?? [])];
    const emit = (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => {
      const event: MonitorEvent = {
        id: `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        runId: existing.id,
        timestamp: new Date().toISOString(),
        ...ev,
      };
      if (event.kind !== 'browser_frame') {
        event.message = redactValue(event.message);
        if (typeof event.data?.output === 'string') {
          event.data = { ...event.data, output: redactValue(event.data.output).slice(0, 6000) };
        }
        monitorEvents.push({
          ...event,
          data: event.kind.startsWith('model_')
            ? event.data
            : { ok: event.data?.ok, level: event.data?.level, skippedReason: event.data?.skippedReason, output: event.data?.output },
        });
      }
      onEvent(event);
    };

    const actors = {
      recon: 'Recon Agent',
      designer: 'Test Case Designer',
      analyst: 'Analyst Agent',
      reporter: 'Reporter Agent',
      chaos: 'Chaos Agent (Brain)',
      browser_decision: 'Browser Decision Agent',
    };
    this.llm.observeRequests?.(killSwitch.signal, (role, kind, model, message, tokens) =>
      emit({ plane: 'brain', actor: actors[role], kind, message, data: { model, tokens } })
    );
    this.llm.bindRunSettings?.(killSwitch.signal, settings, existing.id);

    const desiredLhPresets: LighthousePreset[] = options.runLighthouse === false
      ? []
      : options.lighthousePresets?.length
        ? [...new Set(options.lighthousePresets)]
        : snap.lighthousePresets?.length
          ? snap.lighthousePresets
          : resumable.failedLighthousePresets;
    const desiredSimPresets: SimulationPreset[] = options.runSimulation === false
      ? []
      : options.simulationPresets?.length
        ? [...new Set(options.simulationPresets)]
        : snap.simulationPresets?.length
          ? snap.simulationPresets
          : resumable.failedSimulationPresets;

    const run: RunRecord = {
      ...existing,
      monitorEvents,
      status: 'running',
      error: undefined,
      testCases: existing.testCases.map((tc) => ({ ...tc })),
      results: existing.results.map((r) => ({ ...r })),
      findings: existing.findings.map((f) => ({ ...f })),
      faultEvents: existing.faultEvents.map((fe) => ({ ...fe })),
      launchSnapshot: {
        ...snap,
        browserTestingOptIn,
        browserInternalsOptIn,
        runLighthouse: desiredLhPresets.length > 0 || options.runLighthouse || snap.runLighthouse,
        lighthousePresets: desiredLhPresets,
        runSimulation: desiredSimPresets.length > 0 || options.runSimulation || snap.runSimulation,
        simulationPresets: desiredSimPresets,
        simulationContainerName: options.simulationContainerName ?? snap.simulationContainerName,
      },
    };
    await this.store.saveRun(run);

    const parsedManifest = options.manifestYaml?.trim()
      ? parseManifestYaml(options.manifestYaml)
      : null;
    if (parsedManifest && run.attackSurface) {
      if (parsedManifest.projectBrief) run.attackSurface.projectBrief = parsedManifest.projectBrief;
      if (parsedManifest.externalIntegrations.length > 0) {
        run.attackSurface.externalIntegrations = parsedManifest.externalIntegrations;
      }
    }

    const ctx: ExecutorContext = {
      runId: run.id,
      targetBaseUrl: run.targetUrl,
      dryRun: run.dryRun,
      safety: effectiveSafety,
      signal: killSwitch.signal,
      emit,
      saveArtifact: (nameHint, content, ext) => this.store.saveArtifact(nameHint, content, ext),
      guardedFetch,
    };

    const executors: Executor[] = [
      new ApiExecutor(),
      new ChaosExecutor(
        this.llm,
        () => settings.agents.chaos,
        (fe) => {
          const idx = run.faultEvents.findIndex((f) => f.id === fe.id);
          if (idx >= 0) run.faultEvents[idx] = fe;
          else run.faultEvents.push(fe);
        },
        (fn) => killSwitch.onKill(fn)
      ),
      new BrowserExecutorSlot(),
      ...this.extraExecutors,
    ];

    const runCase = async (tc: TestCase): Promise<ExecutionResult> => {
      if (killSwitch.isKilled()) throw new KillSwitchTriggeredError();
      const executor = executors.find((ex) => ex.supports(tc));
      if (!executor) {
        tc.status = 'skipped';
        return {
          testCaseId: tc.id,
          runId: run.id,
          executor: 'Unassigned',
          type: tc.type,
          ok: true,
          skippedReason: `No executor registered for platform "${tc.platform}" / type "${tc.type}"`,
          summary: `Skipped: no executor for ${tc.type}`,
          latencyMs: 0,
          evidenceKeys: [],
          timestamp: new Date().toISOString(),
        };
      }
      tc.status = 'running';
      emit({
        plane: 'muscle',
        actor: executor.name,
        kind: 'executor_start',
        testCaseId: tc.id,
        message: `Retrying ${tc.id} (${tc.type}): ${tc.target}`,
      });
      try {
        const res = await executor.execute(tc, ctx);
        tc.status = res.skippedReason
          ? 'skipped'
          : res.inconclusiveReason
            ? 'inconclusive'
            : res.ok
              ? 'passed'
              : 'failed';
        emit({
          plane: 'muscle',
          actor: executor.name,
          kind: 'executor_result',
          testCaseId: tc.id,
          message: `${tc.id} [${tc.status.toUpperCase()}]: ${res.summary}`,
          data: {
            ok: res.ok,
            skippedReason: res.skippedReason,
            inconclusiveReason: res.inconclusiveReason,
            metrics: res.metrics,
          },
        });
        return res;
      } catch (err) {
        if (err instanceof KillSwitchTriggeredError || killSwitch.isKilled()) {
          tc.status = 'aborted';
          throw new KillSwitchTriggeredError();
        }
        tc.status = 'error';
        const errMsg = err instanceof Error ? err.message : String(err);
        emit({
          plane: 'muscle',
          actor: executor.name,
          kind: 'error',
          testCaseId: tc.id,
          message: `${tc.id} executor error: ${errMsg}`,
        });
        return {
          testCaseId: tc.id,
          runId: run.id,
          executor: executor.name,
          type: tc.type,
          ok: false,
          summary: `Executor error: ${errMsg}`,
          latencyMs: 0,
          evidenceKeys: [],
          timestamp: new Date().toISOString(),
        };
      }
    };

    try {
      const surface = run.attackSurface ?? {
        runId: run.id,
        targetBaseUrl: run.targetUrl,
        version: 1,
        createdAt: run.startedAt,
        routes: [],
        forms: [],
        authBoundaries: [],
        dbModels: [],
        techStack: {},
      };

      const retryIdSet = new Set(resumable.retryCaseIds);
      if (effectiveSafety.browserTestingOptIn) {
        const resById = new Map(run.results.map((r) => [r.testCaseId, r]));
        for (const tc of run.testCases) {
          const skipReason = resById.get(tc.id)?.skippedReason;
          if (
            tc.status === 'skipped' &&
            (skipReason === 'opt_in_required' ||
              (effectiveSafety.browserInternalsOptIn && skipReason === 'browser_internals_opt_in_required'))
          ) {
            retryIdSet.add(tc.id);
          }
        }
      }

      const existingLh = run.lighthouseReports?.length
        ? run.lighthouseReports
        : run.lighthouseReport
          ? [run.lighthouseReport]
          : [];
      const okLhMap = new Map(existingLh.filter((r) => !r.error).map((r) => [r.preset, r]));
      const lhToRun = desiredLhPresets.filter((p) => !okLhMap.has(p));

      const existingSim = run.simulationReports?.length
        ? run.simulationReports
        : run.simulationReport
          ? [run.simulationReport]
          : [];
      const okSimMap = new Map(existingSim.filter((r) => !r.error).map((r) => [r.preset, r]));
      const simToRun = desiredSimPresets.filter((p) => !okSimMap.has(p));

      const casesToRun = run.testCases.filter((tc) => retryIdSet.has(tc.id));

      emit({
        plane: 'system',
        actor: 'Orchestrator',
        kind: 'run_status',
        message: `Resuming ${run.id}: retrying ${casesToRun.length} case(s)${lhToRun.length ? `, ${lhToRun.length} Lighthouse profile(s)` : ''}${simToRun.length ? `, ${simToRun.length} Simulation profile(s)` : ''}.`,
      });

      if (casesToRun.length > 0 || simToRun.length > 0) {
        const sessionCtx = await acquireRunSessionContext(
          ctx,
          surface,
          parsedManifest ?? undefined,
          emit,
          options.roleCredentials,
          options.serviceKeys
        );
        if (sessionCtx.authSession) ctx.authSession = sessionCtx.authSession;
        if (sessionCtx.adminSession) ctx.adminSession = sessionCtx.adminSession;
        if (Object.keys(sessionCtx.roleSessions).length > 0) ctx.roleSessions = sessionCtx.roleSessions;
        ctx.sampleValues = sessionCtx.sampleValues;

        const validRoleCreds = [...(options.roleCredentials ?? [])]
          .filter((rc) => rc.identifier?.trim() && rc.password)
          .sort((a, b) => (a.privilegeLevel ?? 0) - (b.privilegeLevel ?? 0));
        const browserCred =
          validRoleCreds.find(
            (rc) => sessionCtx.authSession?.roleName && rc.roleName.toLowerCase() === sessionCtx.authSession.roleName.toLowerCase()
          ) ?? validRoleCreds[0];
        if (browserCred) {
          ctx.browserLogin = {
            roleName: browserCred.roleName,
            identifier: browserCred.identifier.trim(),
            password: browserCred.password,
            ...(browserCred.loginRoute ? { loginRoute: browserCred.loginRoute } : {}),
          };
        }
      }

      if (casesToRun.length > 0) {
        for (const tc of casesToRun) tc.status = 'queued';
        // Remove stale findings associated with retried cases or manifest contradictions before re-scoring
        run.findings = run.findings.filter(
          (f) => !retryIdSet.has(f.testCaseId) && f.category !== 'manifest_contradiction'
        );

        const upsertAndSave = async (tc: TestCase): Promise<ExecutionResult> => {
          const res = await runCase(tc);
          const idx = run.results.findIndex((r) => r.testCaseId === tc.id);
          if (idx >= 0) run.results[idx] = res;
          else run.results.push(res);
          await this.store.saveRun(run);
          return res;
        };

        const chaosQueue = casesToRun.filter((tc) => tc.type === 'chaos');
        const browserQueue = casesToRun.filter(
          (tc) => tc.type === 'ui_security' || tc.type === 'browser_internals'
        );
        const apiQueue = casesToRun.filter(
          (tc) => tc.type !== 'chaos' && tc.type !== 'ui_security' && tc.type !== 'browser_internals'
        );
        const retriedResults: ExecutionResult[] = [];
        const runSerial = async (q: TestCase[]) => {
          for (const tc of q) {
            if (killSwitch.isKilled()) break;
            retriedResults.push(await upsertAndSave(tc));
          }
        };
        await Promise.all([runSerial(apiQueue), runSerial(browserQueue), runSerial(chaosQueue)]);

        if (retriedResults.length > 0 && !killSwitch.isKilled()) {
          const adaptive = await analyzeResultsAndAdapt(
            run.id,
            retriedResults,
            run.faultEvents,
            run.testCases,
            this.llm,
            settings.agents.analyst,
            emit,
            killSwitch.signal
          );
          run.findings.push(...adaptive.findings);
        }
      }

      if (parsedManifest && run.attackSurface && !killSwitch.isKilled()) {
        run.findings = run.findings.filter((f) => f.category !== 'manifest_contradiction');
        const reconciled = reconcileManifest(run.id, run.attackSurface, run.results, parsedManifest);
        run.attackSurface = reconciled.updatedSurface;
        run.findings.push(...reconciled.contradictionFindings);
      }

      if (lhToRun.length > 0 && !killSwitch.isKilled()) {
        run.findings = run.findings.filter((f) => f.testCaseId !== 'lighthouse_web_audit');
        const newLh = await this.executeLighthousePresets(
          run.id,
          run.targetUrl,
          lhToRun,
          effectiveSafety.allowlist,
          killSwitch,
          ctx.saveArtifact,
          emit,
          []
        );
        for (const r of newLh) okLhMap.set(r.preset, r);
        const mergedLh = desiredLhPresets
          .map((p) => okLhMap.get(p))
          .filter((r): r is LighthouseAuditReport => Boolean(r));
        run.lighthouseReports = mergedLh;
        run.lighthouseReport = mergedLh.find((r) => !r.error) ?? mergedLh[0];
        const seenLh = new Set<string>();
        for (const r of mergedLh) {
          for (const f of lighthouseReportToFindings(run.id, r)) {
            if (f.dedupeKey && seenLh.has(f.dedupeKey)) continue;
            if (f.dedupeKey) seenLh.add(f.dedupeKey);
            run.findings.push({ ...f, id: `${f.id}_${r.preset}` });
          }
        }
      }

      if (simToRun.length > 0 && !killSwitch.isKilled()) {
        run.findings = run.findings.filter((f) => f.testCaseId !== 'population_sim');
        const newSim = await this.executeSimulationPresets(
          run.id,
          run,
          simToRun,
          run.launchSnapshot?.simulationContainerName,
          effectiveSafety.allowlist,
          settings.agents.designer,
          ctx.authSession,
          ctx.sampleValues,
          killSwitch,
          ctx.saveArtifact,
          emit,
          []
        );
        for (const r of newSim) okSimMap.set(r.preset, r);
        const mergedSim = desiredSimPresets
          .map((p) => okSimMap.get(p))
          .filter((r): r is SimulationReport => Boolean(r));
        run.simulationReports = mergedSim;
        run.simulationReport = mergedSim.slice().reverse().find((r) => !r.error) ?? mergedSim[0];
        const seenSim = new Set<string>();
        for (const r of mergedSim) {
          for (const f of simulationReportToFindings(run.id, r)) {
            if (f.dedupeKey && seenSim.has(f.dedupeKey)) continue;
            if (f.dedupeKey) seenSim.add(f.dedupeKey);
            run.findings.push({ ...f, id: `${f.id}_${r.preset}` });
          }
        }
      }

      const priorRun = await this.store.getPriorRunForTarget(run.targetUrl, run.id);
      run.report = await compileFinalReport(
        run,
        priorRun,
        this.llm,
        settings.agents.reporter,
        emit,
        killSwitch.signal
      );
      run.findings = [...run.report.rankedFindings, ...run.report.manifestContradictions];
      run.status = killSwitch.isKilled() ? 'aborted' : 'completed';
      run.endedAt = new Date().toISOString();

      const usageMap = new Map((existing.gatewayUsage ?? []).map((u) => [u.id, u]));
      for (const ev of (this.llm.getUsageHistory?.() ?? []).filter((u) => u.runId === run.id)) {
        usageMap.set(ev.id, ev);
      }
      if (usageMap.size > 0) run.gatewayUsage = [...usageMap.values()];

      emit({
        plane: 'system',
        actor: 'Orchestrator',
        kind: 'run_status',
        message: `Resumed run ${run.id} ${run.status}.`,
      });
      await this.store.saveRun(run);
      return run;
    } catch (err) {
      const isKill = err instanceof KillSwitchTriggeredError || killSwitch.isKilled();
      run.status = isKill ? 'aborted' : 'failed';
      run.error = err instanceof Error ? err.message : String(err);
      run.endedAt = new Date().toISOString();
      emit({
        plane: 'system',
        actor: 'Orchestrator',
        kind: isKill ? 'kill_switch' : 'error',
        message: isKill ? `Resumed run ${run.id} halted by global kill switch.` : `Resume failed: ${run.error}`,
      });
      await this.store.saveRun(run);
      return run;
    } finally {
      this.activeKillSwitch = null;
      this.activeRunId = null;
    }
  }

  private async executeLighthousePresets(
    runId: string,
    targetUrl: string,
    presets: LighthousePreset[],
    allowlist: string[],
    killSwitch: KillSwitch,
    saveArtifact: ExecutorContext['saveArtifact'],
    emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
    findingsOut: Finding[]
  ): Promise<LighthouseAuditReport[]> {
    const lhReports: LighthouseAuditReport[] = [];
    const seenLhDedupe = new Set<string>();
    for (const preset of presets) {
      if (killSwitch.isKilled()) break;
      try {
        const lhReport = await runLighthouseAudit({
          targetUrl,
          preset,
          allowlist,
          ensureRunnerReady: this.ensureBrowserRunnerReady,
          signal: killSwitch.signal,
          saveArtifact,
          emit,
        });
        lhReports.push(lhReport);
        for (const f of lighthouseReportToFindings(runId, lhReport)) {
          if (f.dedupeKey && seenLhDedupe.has(f.dedupeKey)) continue;
          if (f.dedupeKey) seenLhDedupe.add(f.dedupeKey);
          findingsOut.push({ ...f, id: `${f.id}_${preset}` });
          emit({
            plane: 'muscle',
            actor: 'Browser Agent',
            kind: 'finding',
            testCaseId: f.testCaseId,
            message: `[${f.severity.toUpperCase()}] ${f.title}`,
          });
        }
      } catch (lhErr) {
        if (killSwitch.isKilled()) throw lhErr;
        const msg = lhErr instanceof Error ? lhErr.message : String(lhErr);
        lhReports.push({
          url: targetUrl,
          preset,
          fetchedAt: new Date().toISOString(),
          scores: { performance: 0, accessibility: 0, bestPractices: 0, seo: 0 },
          metrics: {},
          issues: [],
          summary: `Lighthouse audit failed: ${msg}`,
          error: msg,
        });
        emit({
          plane: 'muscle',
          actor: 'Browser Agent',
          kind: 'error',
          testCaseId: 'lighthouse_web_audit',
          message: `Lighthouse (${preset}) skipped/failed: ${msg}`,
        });
      }
    }
    if (!killSwitch.isKilled() && lhReports.length > 0) {
      const okCount = lhReports.filter((r) => !r.error).length;
      emit({
        plane: 'muscle',
        actor: 'Browser Agent',
        kind: 'agent_done',
        testCaseId: 'lighthouse_web_audit',
        message:
          lhReports.length > 1
            ? `Lighthouse finished (${okCount}/${lhReports.length} device profiles completed).`
            : lhReports[0].error
              ? `Lighthouse (${presets[0]}) skipped/failed.`
              : `Lighthouse (${presets[0]}) finished: ${lhReports[0].summary ?? 'done'}.`,
      });
    }
    return lhReports;
  }

  private async executeSimulationPresets(
    runId: string,
    run: RunRecord,
    presets: SimulationPreset[],
    containerName: string | undefined,
    allowlist: string[],
    designerConfig: AppSettings['agents']['designer'],
    authSession: ExecutorContext['authSession'],
    sampleValues: ExecutorContext['sampleValues'],
    killSwitch: KillSwitch,
    saveArtifact: ExecutorContext['saveArtifact'],
    emit: (ev: Omit<MonitorEvent, 'id' | 'runId' | 'timestamp'>) => void,
    findingsOut: Finding[]
  ): Promise<SimulationReport[]> {
    const simReports: SimulationReport[] = [];
    const seenSimDedupe = new Set<string>();
    for (const preset of presets) {
      if (killSwitch.isKilled()) break;
      try {
        const simReport = await executeFullSimulation({
          targetUrl: run.targetUrl,
          preset,
          allowlist,
          containerName,
          surface: run.attackSurface,
          llm: this.llm,
          designerConfig,
          authSession,
          sampleValues,
          ensureSimulationReady: this.ensureSimulationReady,
          signal: killSwitch.signal,
          saveArtifact,
          emit,
        });
        simReports.push(simReport);
        for (const f of simulationReportToFindings(runId, simReport)) {
          if (f.dedupeKey && seenSimDedupe.has(f.dedupeKey)) continue;
          if (f.dedupeKey) seenSimDedupe.add(f.dedupeKey);
          findingsOut.push({ ...f, id: `${f.id}_${preset}` });
          emit({
            plane: 'muscle',
            actor: f.domain === 'frontend' ? 'Browser Agent' : 'API Executor',
            kind: 'finding',
            testCaseId: f.testCaseId,
            message: `[${f.severity.toUpperCase()}] ${f.title}`,
          });
        }
      } catch (simErr) {
        if (killSwitch.isKilled()) throw simErr;
        const msg = simErr instanceof Error ? simErr.message : String(simErr);
        simReports.push({
          preset,
          targetUrl: run.targetUrl,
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
        });
        emit({
          plane: 'muscle',
          actor: 'API Executor',
          kind: 'error',
          testCaseId: 'population_sim',
          message: `Population simulation (${preset}) skipped/failed: ${msg}`,
        });
      }
    }
    if (!killSwitch.isKilled() && simReports.length > 0) {
      const okCount = simReports.filter((r) => !r.error).length;
      emit({
        plane: 'muscle',
        actor: 'API Executor',
        kind: 'agent_done',
        testCaseId: 'population_sim',
        message:
          simReports.length > 1
            ? `Population simulations finished (${okCount}/${simReports.length} traffic profiles completed).`
            : simReports[0].verdict ?? `Population simulation (${presets[0]}) finished.`,
      });
      if (simReports.some((r) => r.toxiproxyUsed)) {
        emit({
          plane: 'muscle',
          actor: 'Chaos Executor',
          kind: 'agent_done',
          testCaseId: 'population_sim',
          message: 'Toxiproxy network chaos tiers rolled back after simulation.',
        });
      }
    }
    return simReports;
  }
}
