# VibeBreaker desktop review

## Scope

Windows desktop, long sessions. A tester should be able to identify the configured target, check the host actually tested, and open the correct report without remembering a port from another screen. Preserve the current commands, permissions, execution paths and data sources.

The review used the local production renderer and Electron preload at 1360 × 820 with read-only IPC responses. Projects and audit history came from the local workspace. Manifests were omitted, preferences were defaults, and the gateway and browser services were disconnected. These captures demonstrate layout, not the state of the user's services. No audit ran. Screenshots remain local in the ignored dist-test/vb-look directory because they contain test results.

## Screen inventory

| Screen | Main job | Capture |
| --- | --- | --- |
| Projects | Pick a saved target, configure its next run or reopen a past audit. | projects.png |
| New project | Save a URL, defaults and optional manifest, and decide whether to authorize the host. | new-project.png |
| Audit runner | Check the target, scope and permissions before starting. Inspect routes and planned checks. | runner.png, runner-detail.png |
| Live monitor | Follow execution, review a plan and intervene when needed. | monitor.png |
| Browser diagnostics | Check browser availability and run individual browser, performance or traffic tests. | diagnostics.png, diagnostics-detail.png |
| Reports | Triage findings and evidence separately from skipped checks and runner errors. | reports.png, reports-detail.png |
| LLM gateway | Connect providers and choose routing for each agent. | gateway.png |
| Gateway usage | Trace requests, cost drivers, latency and failovers. | usage.png |
| Settings | Set shared limits, allowed hosts, permissions and fault targets. | settings.png |

## Ranked review

1. **Target identity.** The latest result sits beside the saved URL even when the run used another port. Put the tested address under its own heading and keep the saved value by the project name.
2. **Authorization.** An amber status-style dot is part of a clickable allowlist action. Give permission changes an explicit verb and show the host beside it. In the project dialog, keep the allowlist checkbox with the URL.
3. **Latency comparison.** Each benchmark divides by its own maximum. A 20.5 ms average can look as long as 401.4 ms. Present the existing values in aligned columns or label the local scale.
4. **Run status.** A completed audit can show Standby and Idle alongside its outcome. Label the selected run separately from current engine activity.
5. **Agent labels.** Multiple graph nodes truncate the agent name to make room for repeated Done badges. Wrap names and put the state below them.
6. **Report layout.** A short Lighthouse panel stretches to the height of a long latency list while a timing explanation wraps almost word by word. Give descriptions a full line and let sections size independently.
7. **History actions.** Destructive controls share the export group, and the current run is cut off. Give the run picker room, pair the two export formats and separate removal.
8. **Reading effort.** Logs, URLs and graph metadata fall to 10–11.5 px. Reserve mono for literal values, increase the minimum size and align numbers.
9. **Control visibility.** Input borders measure about 1.30:1 against white and unchecked boxes about 1.48:1. Use a dedicated control stroke reaching 3:1, separate from decorative rules.
10. **Visual hierarchy.** Pale selection, repeated panel borders, nested surfaces and extra badges compete with the important states. Give navigation, selection and section headers a consistent color role. Use quiet rows for evidence.

## Method

Independent visual and technical reviews of the Electron captures and renderer source. The Impeccable launcher lacked its engine and could not initialize its cache, so the review used the written rubric and manual checks. No detector result, overlay or historical score comparison is claimed. The design review scored 25/40. In Nielsen order the scores were 3, 3, 3, 2, 3, 2, 3, 2, 2, 2.

Keep the persistent project context, configuration summary, recent history and keyboard dismissal. Frequent users need to compare hosts and latency without decoding tiny labels. New users need to recognize a permission change before clicking it. Keyboard users need clear focus and legible controls.

Additional checks for rollout include the inactive browser preview pushing logs below the fold and six tab groups whose semantics suggest arrow-key navigation while the current controls use Tab and Enter. Preserve the existing behavior and flag any change requiring logic separately.
