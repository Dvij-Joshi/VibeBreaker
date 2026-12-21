import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import type { MonitorEvent } from '../shared/types';
import { ActivityIcon, CheckIcon, CpuIcon, PinIcon } from './Icons';
import { CollapsibleSection, PanelSwitch } from './MotionPrimitives';

type AgentNodeId =
  | 'recon'
  | 'designer'
  | 'approval'
  | 'api_exec'
  | 'browser_exec'
  | 'chaos_exec'
  | 'analyst'
  | 'reporter';

type NodeState = 'idle' | 'working' | 'waiting' | 'done' | 'error';

interface AgentNodeSpec {
  id: AgentNodeId;
  graphTitle: string;
  title: string;
  shortRole: string;
}

const NODE_SPECS: Record<AgentNodeId, AgentNodeSpec> = {
  recon: { id: 'recon', graphTitle: 'Recon Agent', title: 'Recon Agent', shortRole: 'Route & Surface Crawl' },
  designer: { id: 'designer', graphTitle: 'Case Designer', title: 'Test Case Designer', shortRole: 'Attack Planning' },
  approval: { id: 'approval', graphTitle: 'Approval Gate', title: 'Approval Gate', shortRole: 'Review & Edit Loop' },
  api_exec: { id: 'api_exec', graphTitle: 'API Executor', title: 'API Executor', shortRole: 'HTTP & API Probes' },
  browser_exec: { id: 'browser_exec', graphTitle: 'Browser Agent', title: 'Browser Agent', shortRole: 'CDP DevTools & DOM' },
  chaos_exec: { id: 'chaos_exec', graphTitle: 'Chaos Executor', title: 'Chaos Executor', shortRole: 'Fault Injection' },
  analyst: { id: 'analyst', graphTitle: 'Analyst Agent', title: 'Analyst Agent', shortRole: 'Triage & Follow-ups' },
  reporter: { id: 'reporter', graphTitle: 'Reporter Agent', title: 'Reporter Agent', shortRole: 'Ranked Audit Report' },
};

interface ConsolidatedItem {
  id: string;
  key: string;
  title: string;
  detail: string;
  statusTag: string;
  tone: 'ok' | 'warn' | 'crit' | 'accent' | 'neutral';
  timestamp: string;
  tokens: number;
  data?: Record<string, unknown>;
}

interface AgentNodeSummary {
  spec: AgentNodeSpec;
  state: NodeState;
  items: ConsolidatedItem[];
  currentWork: string | null;
  findingsCount: number;
  errorsCount: number;
  tokens: number;
  modelRequests: number;
  lastTimestamp: string | null;
}

function mapEventToNodeId(ev: MonitorEvent): AgentNodeId | null {
  const actor = ev.actor.toLowerCase();
  if (ev.kind === 'plan_approval' || actor.includes('approval')) return 'approval';
  if (actor.includes('recon')) return 'recon';
  if (actor.includes('designer')) return 'designer';
  if (actor.includes('api executor')) return 'api_exec';
  if (actor.includes('browser')) return 'browser_exec';
  if (actor.includes('chaos')) return 'chaos_exec';
  if (actor.includes('analyst')) return 'analyst';
  if (actor.includes('reporter')) return 'reporter';
  return null;
}

function extractTokenCount(event: MonitorEvent): number {
  const data = event.data;
  if (!data) return 0;
  if (typeof data.totalTokens === 'number') return data.totalTokens;
  if (typeof data.tokens === 'number') return data.tokens;
  const usage = data.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage.total_tokens === 'number') return usage.total_tokens;
  const prompt = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
  const comp = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : 0;
  return prompt + comp;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function statePillText(state: NodeState): string {
  if (state === 'working') return 'Working';
  if (state === 'waiting') return 'Review';
  if (state === 'done') return 'Done';
  if (state === 'error') return 'Error';
  return 'Idle';
}

export function AgentFlow({
  events,
  running,
  awaitingApproval = false,
}: {
  events: MonitorEvent[];
  running: boolean;
  awaitingApproval?: boolean;
}) {
  const [pinnedNode, setPinnedNode] = useState<AgentNodeId | null>(null);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);

  const flowEvents = useMemo(
    () =>
      [...events]
        .filter((ev) => ev.kind !== 'browser_frame')
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
    [events]
  );

  useEffect(() => {
    if (running) {
      setPinnedNode(null);
    }
  }, [running]);

  const { nodes, activeNodeId, activeWorkingCount, totalRequests, totalTokens, meteredResponses } = useMemo(() => {
    const map = {} as Record<AgentNodeId, AgentNodeSummary>;
    (Object.keys(NODE_SPECS) as AgentNodeId[]).forEach((id) => {
      map[id] = {
        spec: NODE_SPECS[id],
        state: 'idle',
        items: [],
        currentWork: null,
        findingsCount: 0,
        errorsCount: 0,
        tokens: 0,
        modelRequests: 0,
        lastTimestamp: null,
      };
    });

    let latestWorking: AgentNodeId | null = null;
    let totalReq = 0;
    let totalTok = 0;
    let metered = 0;

    for (const ev of flowEvents) {
      const nodeId = mapEventToNodeId(ev);
      if (!nodeId) continue;

      const node = map[nodeId];
      node.lastTimestamp = ev.timestamp;
      latestWorking = nodeId;

      const tok = ev.kind === 'model_response' ? extractTokenCount(ev) : 0;
      if (ev.kind === 'model_request') {
        node.modelRequests += 1;
        totalReq += 1;
      }
      if (tok > 0) {
        node.tokens += tok;
        totalTok += tok;
        metered += 1;
      }
      if (ev.kind === 'finding' || (ev.kind === 'executor_result' && ev.data?.ok === false)) {
        node.findingsCount += 1;
      }
      if (ev.kind === 'error') {
        node.errorsCount += 1;
      }

      // Deduplicate executor_start + executor_result for the same testCaseId on one node
      const groupKey =
        ev.testCaseId && (ev.kind === 'executor_start' || ev.kind === 'executor_result')
          ? `${nodeId}:${ev.testCaseId}`
          : ev.kind === 'plan_approval'
            ? `${nodeId}:approval`
            : `${nodeId}:${ev.id}`;

      const existingIdx = node.items.findIndex((it) => it.key === groupKey);

      const tone: ConsolidatedItem['tone'] =
        ev.kind === 'error'
          ? 'crit'
          : ev.kind === 'finding' || (ev.kind === 'executor_result' && ev.data?.ok === false)
            ? 'warn'
            : ev.kind === 'agent_done' || (ev.kind === 'executor_result' && ev.data?.ok === true)
              ? 'ok'
              : ev.kind === 'model_request' || ev.kind === 'model_response' || ev.kind === 'plan_approval'
                ? 'accent'
                : 'neutral';

      const statusTag =
        ev.kind === 'executor_start'
          ? 'Running'
          : ev.kind === 'executor_result'
            ? ev.data?.skippedReason
              ? 'Skipped'
              : ev.data?.ok
                ? 'Safe'
                : 'Exploited'
            : ev.kind === 'agent_thinking'
              ? 'Thinking'
              : ev.kind === 'model_request'
                ? 'LLM Prompt'
                : ev.kind === 'model_response'
                  ? 'LLM Reply'
                  : ev.kind === 'agent_done'
                    ? 'Stage Done'
                    : ev.kind === 'finding'
                      ? 'Finding'
                      : ev.kind === 'chaos_fault'
                        ? 'Chaos'
                        : ev.kind === 'plan_approval'
                          ? 'Review'
                          : ev.kind === 'error'
                            ? 'Error'
                            : 'Log';

      const title = ev.testCaseId ? `${ev.testCaseId}` : statusTag;

      if (existingIdx >= 0) {
        const prev = node.items[existingIdx];
        node.items[existingIdx] = {
          ...prev,
          detail: ev.message,
          statusTag,
          tone,
          timestamp: ev.timestamp,
          tokens: prev.tokens + tok,
          data: ev.data ?? prev.data,
        };
      } else {
        node.items.push({
          id: ev.id,
          key: groupKey,
          title,
          detail: ev.message,
          statusTag,
          tone,
          timestamp: ev.timestamp,
          tokens: tok,
          data: ev.data,
        });
      }

      if (ev.kind === 'agent_thinking' || ev.kind === 'executor_start' || ev.kind === 'model_request') {
        node.currentWork = ev.message;
        node.state = 'working';
      } else if (ev.kind === 'plan_approval') {
        node.currentWork = ev.message;
        node.state = awaitingApproval ? 'waiting' : 'done';
      } else if (ev.kind === 'error') {
        node.currentWork = ev.message;
        node.state = 'error';
      } else if (ev.kind === 'agent_done') {
        node.currentWork = ev.message;
        node.state = node.errorsCount > 0 ? 'error' : 'done';
      } else if (ev.kind === 'executor_result' && node.state === 'working') {
        node.currentWork = ev.message;
      }
    }

    // Finalize node completion states cleanly once run stops or moves downstream
    if (!running && !awaitingApproval) {
      for (const id of Object.keys(map) as AgentNodeId[]) {
        if (map[id].state === 'working') {
          map[id].state = map[id].errorsCount > 0 ? 'error' : 'done';
        }
      }
    } else if (running && !awaitingApproval) {
      // Upstream nodes before current pointer settle to done
      const order: AgentNodeId[] = ['recon', 'designer', 'approval', 'api_exec', 'browser_exec', 'chaos_exec', 'analyst', 'reporter'];
      const activeIdx = latestWorking ? order.indexOf(latestWorking) : -1;
      for (let i = 0; i < order.length; i++) {
        const nid = order[i];
        if (map[nid].items.length > 0 && i < activeIdx && !(nid.endsWith('_exec') && latestWorking?.endsWith('_exec'))) {
          if (map[nid].state === 'working' || map[nid].state === 'waiting') {
            map[nid].state = map[nid].errorsCount > 0 ? 'error' : 'done';
          }
        }
      }
      if (map.approval.items.length > 0 && activeIdx > 2) {
        map.approval.state = 'done';
      }
    }

    if (awaitingApproval) {
      latestWorking = 'approval';
      map.approval.state = 'waiting';
      if (map.designer.items.length > 0) map.designer.state = 'done';
    }

    const activeNodeIds = (Object.keys(map) as AgentNodeId[]).filter(
      (id) => map[id].state === 'working' || map[id].state === 'waiting'
    );
    const effectiveActiveNodeId =
      latestWorking &&
      (map[latestWorking].state === 'working' || map[latestWorking].state === 'waiting')
        ? latestWorking
        : activeNodeIds[0] ?? latestWorking ?? 'recon';

    return {
      nodes: map,
      activeNodeId: effectiveActiveNodeId,
      activeWorkingCount: activeNodeIds.length,
      totalRequests: totalReq,
      totalTokens: totalTok,
      meteredResponses: metered,
    };
  }, [flowEvents, running, awaitingApproval]);

  const focusedNodeId = pinnedNode ?? activeNodeId;
  const focusedNode = nodes[focusedNodeId];

  const renderGraphNode = (id: AgentNodeId, compact = false) => {
    const node = nodes[id];
    const isFocused = focusedNodeId === id;
    const isWorking = node.state === 'working' || node.state === 'waiting';
    return (
      <button
        key={id}
        type="button"
        onClick={() => {
          setPinnedNode(id);
          setExpandedItemId(null);
        }}
        className={`wf-node wf-state-${node.state} ${isFocused ? 'is-focused' : ''} ${compact ? 'is-compact' : ''}`}
      >
        <div className="wf-node-inner">
          <div className="row between gap-xs">
            <strong className="wf-node-title">{node.spec.graphTitle}</strong>
            <span className={`wf-state-chip wf-chip-${node.state}`}>
              {isWorking && (
                <motion.span
                  className="wf-pulse-dot"
                  animate={{ scale: [1, 1.5, 1], opacity: [1, 0.4, 1] }}
                  transition={{ duration: 1.2, repeat: Infinity }}
                />
              )}
              {node.state === 'done' && <CheckIcon size={10} />}
              <span>{statePillText(node.state)}</span>
            </span>
          </div>
          <div className="wf-node-sub">
            {node.items.length > 0
              ? `${node.items.length.toLocaleString()} step${node.items.length === 1 ? '' : 's'}${node.findingsCount > 0 ? ` · ${node.findingsCount.toLocaleString()} ${node.findingsCount === 1 ? 'hit' : 'hits'}` : ''}`
              : node.spec.shortRole}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className="panel agent-flow-panel">
      <div className="panel-head">
        <div className="row gap-xs">
          <ActivityIcon size={15} />
          <span>Agent workflow</span>
          {(running || awaitingApproval) && (
            <span className="live-trace-badge">
              <motion.span
                className="live-trace-dot"
                animate={{ scale: [1, 1.45, 1], opacity: [1, 0.5, 1] }}
                transition={{ duration: 1.3, repeat: Infinity }}
              />
              <span>
                {awaitingApproval
                  ? 'PAUSED FOR REVIEW'
                  : activeWorkingCount > 1
                    ? `Parallel (${activeWorkingCount} active)`
                    : 'Active agent'}
              </span>
            </span>
          )}
        </div>

        <div className="row gap-xs wrap">
          <span className="mono tiny muted">
            {totalRequests.toLocaleString()} {totalRequests === 1 ? 'model req' : 'model reqs'} · {totalTokens.toLocaleString()} tok
            {meteredResponses > 0 ? ` (${meteredResponses.toLocaleString()} metered)` : ''}
          </span>
          {pinnedNode && (
            <button
              type="button"
              className="ghost-btn small"
              onClick={() => setPinnedNode(null)}
            >
              Track active agent
            </button>
          )}
        </div>
      </div>

      {/* Visual Connected Multi-Agent Two-Tier DAG Graph (zero horizontal clipping) */}
      <div className="wf-graph-board" role="region" aria-label="Agent pipeline workflow graph">
        {/* Tier 1: Discovery, Planning & Human Gate */}
        <div className="wf-tier-row wf-tier-top">
          <div className="wf-slot">{renderGraphNode('recon')}</div>
          <div className="wf-edge-col" aria-hidden="true">
            <svg viewBox="0 0 36 24" className="wf-edge-svg">
              <line x1="0" y1="12" x2="29" y2="12" className={nodes.designer.items.length > 0 ? 'edge-done' : ''} />
              <polygon points="27,8 36,12 27,16" className={nodes.designer.items.length > 0 ? 'edge-fill-done' : ''} />
            </svg>
          </div>

          <div className="wf-slot">{renderGraphNode('designer')}</div>
          <div className="wf-edge-col" aria-hidden="true">
            <svg viewBox="0 0 36 24" className="wf-edge-svg">
              <line x1="0" y1="12" x2="29" y2="12" className={nodes.approval.items.length > 0 || nodes.api_exec.items.length > 0 || nodes.browser_exec.items.length > 0 ? 'edge-done' : ''} />
              <polygon points="27,8 36,12 27,16" className={nodes.approval.items.length > 0 || nodes.api_exec.items.length > 0 || nodes.browser_exec.items.length > 0 ? 'edge-fill-done' : ''} />
            </svg>
          </div>

          <div className="wf-slot">{renderGraphNode('approval')}</div>
        </div>

        {/* Inter-Tier Connector: Approval Gate -> Execution Swarm */}
        <div className="wf-tier-bridge" aria-hidden="true">
          <svg viewBox="0 0 600 28" preserveAspectRatio="none" className="wf-bridge-svg">
            <path
              d="M 509 0 L 509 12 L 91 12 L 91 26"
              className={
                nodes.api_exec.items.length > 0 ||
                nodes.browser_exec.items.length > 0 ||
                nodes.chaos_exec.items.length > 0
                  ? 'edge-done'
                  : ''
              }
            />
            <polygon
              points="86,20 91,28 96,20"
              className={
                nodes.api_exec.items.length > 0 ||
                nodes.browser_exec.items.length > 0 ||
                nodes.chaos_exec.items.length > 0
                  ? 'edge-fill-done'
                  : ''
              }
            />
          </svg>
        </div>

        {/* Tier 2: Execution Swarm -> Analyst -> Reporter */}
        <div className="wf-tier-row wf-tier-bottom">
          <div className="wf-slot wf-executors-stack">
            {renderGraphNode('api_exec', true)}
            {renderGraphNode('browser_exec', true)}
            {renderGraphNode('chaos_exec', true)}
          </div>

          <div className="wf-edge-col wf-fan-col" aria-hidden="true">
            <svg viewBox="0 0 36 120" preserveAspectRatio="none" className="wf-fan-svg">
              <path d="M 0 20 C 18 20, 18 60, 36 60" className={nodes.analyst.items.length > 0 ? 'edge-done' : ''} />
              <path d="M 0 60 L 36 60" className={nodes.analyst.items.length > 0 ? 'edge-done' : ''} />
              <path d="M 0 100 C 18 100, 18 60, 36 60" className={nodes.analyst.items.length > 0 ? 'edge-done' : ''} />
            </svg>
          </div>

          <div className="wf-slot">{renderGraphNode('analyst')}</div>
          <div className="wf-edge-col" aria-hidden="true">
            <svg viewBox="0 0 36 24" className="wf-edge-svg">
              <line x1="0" y1="12" x2="29" y2="12" className={nodes.reporter.items.length > 0 ? 'edge-done' : ''} />
              <polygon points="27,8 36,12 27,16" className={nodes.reporter.items.length > 0 ? 'edge-fill-done' : ''} />
            </svg>
          </div>

          <div className="wf-slot">{renderGraphNode('reporter')}</div>
        </div>
      </div>

      {/* Single Expanded Inspector for the Focused Agent Node */}
      <div className="wf-stage-inspector">
        <PanelSwitch panelKey={focusedNodeId}>
          <div className="wf-stage-head">
            <div className="row gap-xs wrap">
              <CpuIcon size={15} />
              <strong>{focusedNode.spec.title}</strong>
              <span className="muted tiny">— {focusedNode.spec.shortRole}</span>
              <span className={`wf-state-chip wf-chip-${focusedNode.state}`}>
                {statePillText(focusedNode.state)}
              </span>
            </div>

            <div className="row gap-xs">
              {focusedNode.tokens > 0 && (
                <span className="pill">{focusedNode.tokens.toLocaleString()} tok</span>
              )}
              {focusedNode.findingsCount > 0 && (
                <span className="pill pill-warn">
                  {focusedNode.findingsCount.toLocaleString()} {focusedNode.findingsCount === 1 ? 'hit' : 'hits'}
                </span>
              )}
              <span className="pill">
                <PinIcon size={11} />
                <span>{pinnedNode ? 'Pinned node' : 'Live pointer'}</span>
              </span>
            </div>
          </div>

          <CollapsibleSection open={Boolean(focusedNode.currentWork && (focusedNode.state === 'working' || focusedNode.state === 'waiting'))}>
            {focusedNode.currentWork && (focusedNode.state === 'working' || focusedNode.state === 'waiting') && (
              <div className="wf-active-pointer-banner">
                <span className="wf-active-tag">Current action</span>
                <span>{focusedNode.currentWork}</span>
              </div>
            )}
          </CollapsibleSection>

          {focusedNode.items.length === 0 ? (
            <div className="empty-inline">
              {flowEvents.length === 0
                ? 'Launch an audit or select a completed run above to watch agents traverse this workflow graph.'
                : `${focusedNode.spec.title} has not executed yet in this run.`}
            </div>
          ) : (
            <div className="wf-consolidated-list">
              {focusedNode.items.map((item) => {
                const isOpen = expandedItemId === item.id;
                const hasData = Boolean(item.data && Object.keys(item.data).length > 0);
                return (
                  <div key={item.id} className={`wf-log-item tone-${item.tone}`}>
                    <button
                      type="button"
                      className="wf-log-row-btn"
                      onClick={() => setExpandedItemId(isOpen ? null : item.id)}
                    >
                      <span className="mono tiny muted">{formatClock(item.timestamp)}</span>
                      <span className={`pill ${item.tone === 'crit' ? 'pill-crit' : item.tone === 'warn' ? 'pill-warn' : item.tone === 'ok' ? 'pill-ok' : item.tone === 'accent' ? 'pill-accent' : ''}`}>
                        {item.statusTag}
                      </span>
                      <strong className="mono tiny">{item.title}</strong>
                      <span className="wf-log-summary">{item.detail}</span>
                    </button>
                    <CollapsibleSection open={isOpen && hasData}>
                      {item.data && (
                        <pre className="flow-json-pre mono" style={{ marginTop: 6 }}>
                          {JSON.stringify(item.data, null, 2).slice(0, 1200)}
                        </pre>
                      )}
                    </CollapsibleSection>
                  </div>
                );
              })}
            </div>
          )}
        </PanelSwitch>
      </div>
    </div>
  );
}
