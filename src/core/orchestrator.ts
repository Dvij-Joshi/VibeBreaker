import {
  AppSettings,
  ChaosFaultEvent,
  ExecutionResult,
  Executor,
  ExecutorContext,
  LighthouseAuditReport,
  LighthousePreset,
  MonitorEvent,
  RunRecord,
  RunStartOptions,
  SafetyConfig,
  SimulationPreset,
  SimulationReport,
  TestCase,
} from '../shared/types.js';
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
            message: `Parsed security_audit.breaker blueprint (${parsedManifest.routes.length} routes, ${parsedManifest.features.length} features, ${parsedManifest.workflows.length} workflows) for Test Case Designer & post-run reconciliation.`,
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
          const lhPresets: LighthousePreset[] = options.lighthousePresets?.length
            ? [...new Set(options.lighthousePresets)]
            : [options.lighthousePreset ?? 'desktop'];
          const lhReports: LighthouseAuditReport[] = [];
          const seenLhDedupe = new Set<string>();
          for (const preset of lhPresets) {
            if (killSwitch.isKilled()) break;
            try {
              const lhReport = await runLighthouseAudit({
                targetUrl: run.targetUrl,
                preset,
                allowlist: effectiveSafety.allowlist,
                ensureRunnerReady: this.ensureBrowserRunnerReady,
                signal: killSwitch.signal,
                saveArtifact: ctx.saveArtifact,
                emit,
              });
              lhReports.push(lhReport);
              for (const f of lighthouseReportToFindings(runId, lhReport)) {
                if (f.dedupeKey && seenLhDedupe.has(f.dedupeKey)) continue;
                if (f.dedupeKey) seenLhDedupe.add(f.dedupeKey);
                run.findings.push({ ...f, id: `${f.id}_${preset}` });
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
                url: run.targetUrl,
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
          if (lhReports.length > 0) {
            run.lighthouseReports = lhReports;
            run.lighthouseReport = lhReports.find((r) => !r.error) ?? lhReports[0];
          }
          if (!killSwitch.isKilled()) {
            const okCount = lhReports.filter((r) => !r.error).length;
            emit({
              plane: 'muscle',
              actor: 'Browser Agent',
              kind: 'agent_done',
              testCaseId: 'lighthouse_web_audit',
              message:
                lhReports.length > 1
                  ? `Lighthouse finished (${okCount}/${lhReports.length} device profiles completed).`
                  : run.lighthouseReport?.error
                    ? `Lighthouse (${lhPresets[0]}) skipped/failed.`
                    : `Lighthouse (${lhPresets[0]}) finished: ${run.lighthouseReport?.summary ?? 'done'}.`,
            });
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
          const simPresets: SimulationPreset[] = options.simulationPresets?.length
            ? [...new Set(options.simulationPresets)]
            : [options.simulationPreset ?? 'smoke_mix'];
          const simReports: SimulationReport[] = [];
          const seenSimDedupe = new Set<string>();
          for (const preset of simPresets) {
            if (killSwitch.isKilled()) break;
            try {
              const simReport = await executeFullSimulation({
                targetUrl: run.targetUrl,
                preset,
                allowlist: effectiveSafety.allowlist,
                containerName: options.simulationContainerName,
                surface: run.attackSurface,
                llm: this.llm,
                designerConfig: settings.agents.designer,
                authSession: ctx.authSession,
                sampleValues: ctx.sampleValues,
                ensureSimulationReady: this.ensureSimulationReady,
                signal: killSwitch.signal,
                saveArtifact: ctx.saveArtifact,
                emit,
              });
              simReports.push(simReport);
              for (const f of simulationReportToFindings(runId, simReport)) {
                if (f.dedupeKey && seenSimDedupe.has(f.dedupeKey)) continue;
                if (f.dedupeKey) seenSimDedupe.add(f.dedupeKey);
                run.findings.push({ ...f, id: `${f.id}_${preset}` });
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
          if (simReports.length > 0) {
            run.simulationReports = simReports;
            run.simulationReport = simReports.slice().reverse().find((r) => !r.error) ?? simReports[0];
          }
          if (!killSwitch.isKilled()) {
            const okCount = simReports.filter((r) => !r.error).length;
            emit({
              plane: 'muscle',
              actor: 'API Executor',
              kind: 'agent_done',
              testCaseId: 'population_sim',
              message:
                simReports.length > 1
                  ? `Population simulations finished (${okCount}/${simReports.length} traffic profiles completed).`
                  : run.simulationReport?.verdict ?? `Population simulation (${simPresets[0]}) finished.`,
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
}
