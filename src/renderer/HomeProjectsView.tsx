import { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { RunRecord, TargetProject } from '../shared/types';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  FileCodeIcon,
  GridIcon,
  ListIcon,
  PinIcon,
  PlusIcon,
  ReportShieldIcon,
  SearchIcon,
  ZapIcon,
} from './Icons';
import { AnimatedNumber, SPRING_GENTLE, SPRING_SNAPPY } from './MotionPrimitives';

interface Props {
  active?: boolean;
  projects: TargetProject[];
  runs: RunRecord[];
  activeProjectId: string | null;
  running: boolean;
  onSelectProject: (project: TargetProject, goToRunner?: boolean) => void;
  onQuickRun: (project: TargetProject) => void;
  onSaveProject: (project: TargetProject) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onReorderProjects: (orderedIds: string[]) => Promise<void>;
  onPickManifest: () => Promise<{ fileName: string; content: string } | null>;
}

function emptyDraft(): TargetProject {
  return {
    id: `proj_${Date.now()}`,
    name: '',
    targetUrl: 'http://localhost:4010',
    description: '',
    tag: 'local-docker',
    pinned: false,
    order: 0,
    manifestYaml: '',
    defaultLoadRps: 60,
    defaultLoadDurationSec: 3,
    createdAt: new Date().toISOString(),
  };
}

export function HomeProjectsView({
  projects,
  runs,
  activeProjectId,
  running,
  onSelectProject,
  onQuickRun,
  onSaveProject,
  onDeleteProject,
  onReorderProjects,
  onPickManifest,
}: Props) {
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('all');
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [editing, setEditing] = useState<TargetProject | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);

  const tags = useMemo(
    () => ['all', ...Array.from(new Set(projects.map((p) => p.tag).filter(Boolean)))],
    [projects]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (tagFilter !== 'all' && p.tag !== tagFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.targetUrl.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.tag.toLowerCase().includes(q)
      );
    });
  }, [projects, search, tagFilter]);

  const highCriticalCount = useMemo(() => {
    const latestByTarget = new Map<string, RunRecord>();
    for (const r of runs) {
      const key = r.targetUrl.replace(/\/+$/, '').toLowerCase();
      if (!latestByTarget.has(key)) latestByTarget.set(key, r);
    }
    let total = 0;
    for (const r of latestByTarget.values()) {
      total += r.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
    }
    return total;
  }, [runs]);

  const pinnedCount = useMemo(() => projects.filter((p) => p.pinned).length, [projects]);
  const completedCount = useMemo(() => runs.filter((r) => r.status === 'completed').length, [runs]);

  const moveByOffset = async (projectId: string, delta: -1 | 1) => {
    const ids = projects.map((p) => p.id);
    const idx = ids.indexOf(projectId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    [ids[idx], ids[targetIdx]] = [ids[targetIdx], ids[idx]];
    await onReorderProjects(ids);
  };

  const handleDrop = async (targetId: string) => {
    if (!dragId || dragId === targetId) return;
    const ids = projects.map((p) => p.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, dragId);
    setDragId(null);
    await onReorderProjects(ids);
  };

  return (
    <div className="page-stage">
      <div className="page-header">
        <div>
          <span className="hero-eyebrow">Workspace &amp; Attack Targets</span>
          <h1 className="page-title">Target Projects</h1>
          <p className="page-subtitle">
            Select a target application to map routes, launch headless DevTools audits, or review findings.
          </p>
        </div>
        <motion.button
          whileTap={{ scale: 0.97 }}
          className="btn btn-dark"
          onClick={() => setEditing(emptyDraft())}
        >
          <PlusIcon size={15} />
          New Project
        </motion.button>
      </div>

      <div className="stats-ribbon">
        <div className="stat-cell stat-accent">
          <div className="stat-top">
            <span className="stat-label">Configured Projects</span>
            <span className="pill sun-pill">{pinnedCount} pinned</span>
          </div>
          <div className="stat-num">
            <AnimatedNumber value={projects.length} />
          </div>
        </div>

        <div className="stat-cell">
          <div className="stat-top">
            <span className="stat-label">Audit Runs Recorded</span>
            <span className="pill sev-low">{completedCount} done</span>
          </div>
          <div className="stat-num">
            <AnimatedNumber value={runs.length} />
          </div>
        </div>

        <div className="stat-cell">
          <div className="stat-top">
            <span className="stat-label">High &amp; Critical Alerts</span>
            {highCriticalCount > 0 ? (
              <span className="pill sev-high">Review</span>
            ) : (
              <span className="pill">Clean</span>
            )}
          </div>
          <div className={`stat-num ${highCriticalCount > 0 ? 'stat-danger' : ''}`}>
            <AnimatedNumber value={highCriticalCount} />
          </div>
        </div>
      </div>

      <div className="panel toolbar-bar">
        <div className="search-input-wrap">
          <SearchIcon size={14} className="search-input-icon" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter targets by name, URL, or tag..."
          />
        </div>

        <div className="segmented-pills" role="group" aria-label="Filter by tag">
          {tags.map((t) => {
            const isActive = tagFilter === t;
            return (
              <button
                key={t}
                type="button"
                className={`seg-btn ${isActive ? 'is-selected' : ''}`}
                onClick={() => setTagFilter(t)}
              >
                {isActive && (
                  <motion.span
                    layoutId="homeTagIndicator"
                    className="seg-indicator seg-dark"
                    transition={SPRING_SNAPPY}
                  />
                )}
                <span className="seg-text">{t}</span>
              </button>
            );
          })}
        </div>

        <div className="segmented-pills" role="group" aria-label="View layout">
          {(['grid', 'list'] as const).map((mode) => {
            const isActive = layout === mode;
            return (
              <button
                key={mode}
                type="button"
                className={`seg-btn ${isActive ? 'is-selected' : ''}`}
                onClick={() => setLayout(mode)}
              >
                {isActive && (
                  <motion.span
                    layoutId="homeLayoutIndicator"
                    className="seg-indicator seg-dark"
                    transition={SPRING_SNAPPY}
                  />
                )}
                <span className="seg-text">
                  {mode === 'grid' ? <GridIcon size={13} /> : <ListIcon size={13} />}
                  {mode === 'grid' ? 'Grid' : 'List'}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="panel empty-state">
          <ReportShieldIcon size={28} />
          <h3>No matching target projects</h3>
          <p className="muted">Click <strong>New Project</strong> above to configure an app target.</p>
        </div>
      ) : (
        <motion.div layout className={layout === 'grid' ? 'projects-grid' : 'projects-list'}>
          {filtered.map((proj) => {
            const norm = proj.targetUrl.replace(/\/+$/, '').toLowerCase();
            const projRuns = runs.filter((r) => r.targetUrl.replace(/\/+$/, '').toLowerCase() === norm);
            const latest = projRuns[0];
            const isSelected = activeProjectId === proj.id;

            return (
              <motion.div
                layout
                key={proj.id}
                transition={SPRING_GENTLE}
                draggable
                onDragStart={() => setDragId(proj.id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => void handleDrop(proj.id)}
                className={`project-card ${isSelected ? 'active-selected' : ''}`}
              >
                <div className="project-meta">
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="pill">{proj.tag || 'target'}</span>
                      {proj.pinned && <span className="pill sun-pill">Pinned</span>}
                      {latest ? (
                        <span className={`pill ${latest.findings.length > 0 ? 'sev-high' : 'sev-low'}`}>
                          <span
                            className="dot"
                            style={{
                              background: latest.findings.length > 0 ? 'var(--danger)' : 'var(--safe)',
                            }}
                          />
                          {latest.findings.length} {latest.findings.length === 1 ? 'finding' : 'findings'}
                        </span>
                      ) : (
                        <span className="pill">Not run yet</span>
                      )}
                    </div>

                    <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      <button
                        className="icon-btn"
                        title={proj.pinned ? 'Unpin project' : 'Pin project'}
                        onClick={() => void onSaveProject({ ...proj, pinned: !proj.pinned })}
                      >
                        <PinIcon size={13} filled={proj.pinned} />
                      </button>
                      <button
                        className="icon-btn"
                        title="Move up"
                        onClick={() => void moveByOffset(proj.id, -1)}
                      >
                        <ArrowUpIcon size={13} />
                      </button>
                      <button
                        className="icon-btn"
                        title="Move down"
                        onClick={() => void moveByOffset(proj.id, 1)}
                      >
                        <ArrowDownIcon size={13} />
                      </button>
                    </div>
                  </div>

                  <h3 className="project-title">{proj.name}</h3>
                  <div className="project-url">{proj.targetUrl}</div>
                  {proj.description && (
                    <div className="muted" style={{ fontSize: 12.5 }}>
                      {proj.description}
                    </div>
                  )}
                </div>

                <div className="project-actions">
                  <div className="row" style={{ gap: 6 }}>
                    <motion.button
                      whileTap={{ scale: 0.97 }}
                      className="btn btn-dark"
                      onClick={() => onSelectProject(proj, true)}
                    >
                      Configure Run
                    </motion.button>
                    <button
                      className={isSelected ? 'btn active-soft-btn' : 'btn'}
                      onClick={() => onSelectProject(proj)}
                    >
                      {isSelected ? 'Selected' : 'Select'}
                    </button>
                    <button className="btn" onClick={() => setEditing({ ...proj })}>
                      Edit
                    </button>
                    <button
                      className="btn"
                      onClick={() => void onDeleteProject(proj.id)}
                      title="Delete project"
                    >
                      Remove
                    </button>
                  </div>

                  <motion.button
                    whileHover={{ scale: 1.05 }}
                    whileTap={{ scale: 0.94 }}
                    className="icon-btn lime"
                    title="Launch Audit Run"
                    disabled={running}
                    onClick={() => onQuickRun(proj)}
                  >
                    <ArrowUpRightIcon size={15} />
                  </motion.button>
                </div>
              </motion.div>
            );
          })}
        </motion.div>
      )}

      <AnimatePresence>
        {editing && (
          <motion.div
            key="proj-modal-backdrop"
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => setEditing(null)}
          >
            <motion.div
              key="proj-modal-box"
              className="modal"
              initial={{ opacity: 0, scale: 0.96, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={SPRING_GENTLE}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="panel-head">
                <span className="row" style={{ gap: 8 }}>
                  <ZapIcon size={16} />
                  {projects.some((p) => p.id === editing.id) ? 'Edit Project' : 'New Target Project'}
                </span>
                <button className="btn" onClick={() => setEditing(null)}>
                  Close
                </button>
              </div>

              <div className="grid-2">
                <div className="field">
                  <label>Project Name</label>
                  <input
                    type="text"
                    value={editing.name}
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    placeholder="My Local Web App"
                  />
                </div>
                <div className="field">
                  <label>Environment / Stack Tag</label>
                  <input
                    type="text"
                    value={editing.tag}
                    onChange={(e) => setEditing({ ...editing, tag: e.target.value })}
                    placeholder="local-docker / staging / api"
                  />
                </div>
              </div>

              <div className="field">
                <label>Target Base URL (Include host in Settings Allowlist)</label>
                <input
                  type="text"
                  value={editing.targetUrl}
                  onChange={(e) => setEditing({ ...editing, targetUrl: e.target.value })}
                  placeholder="http://localhost:4010"
                />
              </div>

              <div className="field">
                <label>Description</label>
                <input
                  type="text"
                  value={editing.description}
                  onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  placeholder="Short note about endpoints or purpose"
                />
              </div>

              <div className="grid-2">
                <div className="field">
                  <label>Default Load RPS</label>
                  <input
                    type="number"
                    min={1}
                    value={editing.defaultLoadRps ?? 60}
                    onChange={(e) =>
                      setEditing({ ...editing, defaultLoadRps: Math.max(1, Number(e.target.value) || 60) })
                    }
                  />
                </div>
                <div className="field">
                  <label>Default Load Duration (sec)</label>
                  <input
                    type="number"
                    min={1}
                    max={15}
                    value={editing.defaultLoadDurationSec ?? 3}
                    onChange={(e) =>
                      setEditing({
                        ...editing,
                        defaultLoadDurationSec: Math.max(1, Number(e.target.value) || 3),
                      })
                    }
                  />
                </div>
              </div>

              <div className="field">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <label>Optional Saved Manifest (`security_audit.breaker`)</label>
                  <button
                    className="btn"
                    type="button"
                    onClick={async () => {
                      const picked = await onPickManifest();
                      if (picked) setEditing({ ...editing, manifestYaml: picked.content });
                    }}
                  >
                    <FileCodeIcon size={13} />
                    Load .breaker File
                  </button>
                </div>
                <textarea
                  rows={4}
                  value={editing.manifestYaml ?? ''}
                  onChange={(e) => setEditing({ ...editing, manifestYaml: e.target.value })}
                  placeholder="Optional YAML manifest..."
                />
              </div>

              <div className="row" style={{ justifyContent: 'space-between', marginTop: 6 }}>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={editing.pinned}
                    onChange={(e) => setEditing({ ...editing, pinned: e.target.checked })}
                  />
                  Pin to top of workspace
                </label>

                <div className="row">
                  <button className="btn" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                  <motion.button
                    whileTap={{ scale: 0.97 }}
                    className="btn btn-primary"
                    disabled={!editing.name.trim() || !editing.targetUrl.trim()}
                    onClick={async () => {
                      await onSaveProject({
                        ...editing,
                        name: editing.name.trim(),
                        targetUrl: editing.targetUrl.trim(),
                      });
                      setEditing(null);
                    }}
                  >
                    Save Project
                  </motion.button>
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
