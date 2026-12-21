import { motion } from 'motion/react';
import { useMemo, useState } from 'react';
import {
  findProjectPortConflict,
  nextUniqueLocalUrl,
  parseManifestProjectMetaFromYaml,
} from '../shared/manifestRoles';
import { RunRecord, TargetProject } from '../shared/types';
import {
  ActivityIcon,
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  FileCodeIcon,
  GridIcon,
  ListIcon,
  PinIcon,
  PlayTriangleIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  TrashIcon,
} from './Icons';
import { HoldConfirmButton, ModalDialog, SPRING_SNAPPY } from './MotionPrimitives';

interface Props {
  projects: TargetProject[];
  runs: RunRecord[];
  activeProjectId: string | null;
  running: boolean;
  onSelectProject: (project: TargetProject, goToRunner?: boolean) => void;
  onQuickRun: (project: TargetProject) => void;
  onSaveProject: (project: TargetProject, authorizeHost?: boolean) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onReorderProjects: (orderedIds: string[]) => Promise<void>;
  onPickManifest: () => Promise<{ fileName: string; content: string } | null>;
  onInspectRun: (project: TargetProject, runId: string) => void;
}

function normalizeUrl(url: string) {
  return url.replace(/\/+$/, '').toLowerCase();
}

function RunTime({ run }: { run: RunRecord }) {
  const date = new Date(run.startedAt);
  return (
    <time dateTime={run.startedAt} title={date.toLocaleString()}>
      {date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
    </time>
  );
}

function RunResult({ run }: { run: RunRecord }) {
  const count = run.findings.length;
  const labels = { running: 'Running', awaiting_approval: 'In review', aborted: 'Stopped', failed: 'Failed' };
  const urgent = run.findings.some((f) => f.severity === 'critical' || f.severity === 'high');
  const status = run.status !== 'completed' ? run.status : run.dryRun ? 'dry' : urgent ? 'urgent' : count ? 'issues' : 'completed';
  return (
    <span className="audit-result" data-status={status}>
      {run.status !== 'completed' ? labels[run.status] : run.dryRun ? 'Dry run' :
        `${count.toLocaleString()} ${count === 1 ? 'finding' : 'findings'}`}
    </span>
  );
}

// Mirror a small pixel pattern so each project keeps its mark through renames and reordering.
function ProjectMark({ id }: { id: string }) {
  let hash = 0;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (
    <svg className="project-mark" viewBox="0 0 32 32" aria-hidden="true" fill="currentColor">
      <rect width="32" height="32" rx="8" opacity=".1" />
      {Array.from({ length: 25 }, (_, i) => {
        const x = i % 5;
        const y = Math.floor(i / 5);
        const bit = y * 3 + Math.min(x, 4 - x);
        return (hash & (1 << (bit + 3))) || i === 12
          ? <rect key={i} x={6 + x * 4} y={6 + y * 4} width="4" height="4" rx=".7" />
          : null;
      })}
    </svg>
  );
}


function emptyDraft(existingProjects: TargetProject[] = []): TargetProject {
  return {
    id: `proj_${Date.now()}`,
    name: '',
    targetUrl: nextUniqueLocalUrl(existingProjects),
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
  onInspectRun,
}: Props) {
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [layout, setLayout] = useState<'grid' | 'list'>(() => localStorage.getItem('projectLayout') === 'grid' ? 'grid' : 'list');
  const [editing, setEditing] = useState<TargetProject | null>(null);
  const [authorizeHostOnSave, setAuthorizeHostOnSave] = useState(true);

  const tags = useMemo(
    () => Array.from(new Set(projects.map((p) => p.tag).filter(Boolean))),
    [projects]
  );

  const currentTag = tags.includes(tagFilter) ? tagFilter : '';
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (currentTag && p.tag !== currentTag) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.targetUrl.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.tag.toLowerCase().includes(q)
      );
    });
  }, [projects, search, currentTag]);

  const selected = projects.find((p) => p.id === activeProjectId);
  const history = useMemo(() => {
    const byId = new Map(projects.map((p) => [p.id, p]));
    const byUrl = new Map(projects.map((p) => [normalizeUrl(p.targetUrl), p]));
    const latest = new Map<string, RunRecord>();
    const recent: { project: TargetProject; run: RunRecord }[] = [];
    for (const run of runs) {
      const project = run.projectId ? byId.get(run.projectId) : byUrl.get(normalizeUrl(run.targetUrl));
      if (!project) continue;
      if (!latest.has(project.id)) latest.set(project.id, run);
      if (recent.length < 5) recent.push({ project, run });
    }
    return { latest, recent };
  }, [projects, runs]);

  const moveByOffset = async (index: number, delta: -1 | 1) => {
    const ids = projects.map((p) => p.id);
    const next = index + delta;
    if (!ids[next] || projects[next].pinned !== projects[index].pinned) return;
    [ids[index], ids[next]] = [ids[next], ids[index]];
    await onReorderProjects(ids);
  };

  const addProject = (
    <button type="button" className="btn btn-dark" onClick={() => {
      setAuthorizeHostOnSave(true);
      setEditing(emptyDraft(projects));
    }}>
      <PlusIcon size={15} /> New project
    </button>
  );

  return (
    <div className="page-stage project-page">
      <header className="page-header">
        <h1 className="page-title">Projects</h1>
        {projects.length > 0 && addProject}
      </header>

      {!projects.length ? (
        <section className="project-welcome">
          <svg width="148" height="106" viewBox="0 0 148 106" fill="none" aria-hidden="true">
            <path d="M8 86h132M32 10v86m84-86v86" stroke="var(--line)" strokeDasharray="3 4" />
            <g stroke="var(--ink)" strokeWidth="1.6" strokeLinejoin="round">
              <path d="M32 80V30q0-5 5-5h22l8 8h44q5 0 5 5v42Z" fill="var(--signal)" />
              <rect x="45" y="24" width="61" height="50" rx="4" fill="#fff" transform="rotate(-8 45 24)" />
              <path d="M54 33l32-4m-31 11 20-2" stroke="var(--storm)" />
              <path d="M32 80V49q0-5 5-5h74q5 0 5 5v31q0 6-6 6H38q-6 0-6-6Z" fill="var(--banner)" />
              <path d="M68 58h-3v14h3m12-14h3v14h-3m-4-14-4 14" strokeWidth="2" />
            </g>
          </svg>
          <h2>Add your first project</h2>
          <p>Save an app’s URL and test settings to start an audit and track its results here.</p>
          {addProject}
        </section>
      ) : (
        <>
          <div className="project-toolbar">
            <div className="search-input-wrap">
              <SearchIcon size={15} className="search-input-icon" />
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)}
                aria-label="Search projects by name, URL, description or tag" placeholder="Search projects…" />
            </div>
            <select aria-label="Filter by tag" value={currentTag} onChange={(e) => setTagFilter(e.target.value)}>
              <option value="">All tags</option>
              {tags.map((tag) => <option value={tag} key={tag}>{tag}</option>)}
            </select>
            <div className="segmented-pills" role="group" aria-label="Project layout">
              {(['list', 'grid'] as const).map((mode) => (
                <button key={mode} type="button" aria-label={mode === 'grid' ? 'Grid view' : 'List view'}
                  title={mode === 'grid' ? 'Grid view' : 'List view'} aria-pressed={layout === mode}
                  className={`seg-btn has-indicator ${layout === mode ? 'is-selected' : ''}`}
                  onClick={() => {
                    setLayout(mode);
                    localStorage.setItem('projectLayout', mode);
                  }}>
                  {layout === mode && (
                    <motion.span layoutId="homeLayoutPill" className="seg-indicator" transition={SPRING_SNAPPY} />
                  )}
                  <span className="seg-text">{mode === 'grid' ? <GridIcon /> : <ListIcon />}</span>
                </button>
              ))}
            </div>
          </div>

          {!filtered.length ? (
            <div className="empty-state">
              <h3>No matching projects</h3>
              <button className="btn" onClick={() => { setSearch(''); setTagFilter(''); }}>Clear filters</button>
            </div>
          ) : (
            <section aria-label="Projects" className={`projects-${layout}`}>
              {layout === 'list' && (
                <div className="project-columns" aria-hidden="true">
                  <span>Project &amp; saved URL</span><span>Tag</span><span>Last audit</span><span>Result</span>
                </div>
              )}
              {filtered.map((proj) => {
                const latest = history.latest.get(proj.id);
                const index = projects.indexOf(proj);
                const menuId = `project-actions-${proj.id}`;
                return (
                  <motion.article
                    key={proj.id}
                    layout="position"
                    transition={SPRING_SNAPPY}
                    className="project-card"
                    data-selected={proj === selected}
                  >
                    <button className="project-identity" type="button" aria-pressed={proj === selected}
                      aria-label={`Select ${proj.name}${proj.pinned ? ', pinned' : ''}`} title={proj.description || proj.name}
                      onClick={() => { if (proj !== selected) onSelectProject(proj); }}>
                      <ProjectMark id={proj.id} />
                      <span className="project-copy">
                        <span className="row gap-xs">
                          <strong dir="auto">{proj.name}</strong>
                          {proj.pinned && <PinIcon size={13} filled />}
                        </span>
                        <span className="project-url mono" title={proj.targetUrl}>{proj.targetUrl}</span>
                      </span>
                    </button>
                    {layout === 'grid' && proj.description && <p dir="auto">{proj.description}</p>}
                    <span className="project-tag" title={proj.tag}>{proj.tag || '—'}</span>
                    <span className="project-date">{latest ? <RunTime run={latest} /> : 'Never'}</span>
                    <span className="project-result">{latest ? <RunResult run={latest} /> : '—'}</span>
                    <div className="project-actions">
                      <button className="btn small" type="button" aria-label={`Configure ${proj.name}`} onClick={() => onSelectProject(proj, true)}>
                        Configure <ArrowRightIcon size={14} />
                      </button>
                      <button type="button" className="icon-btn" aria-label={`Actions for ${proj.name}`} popoverTarget={menuId}>
                        <svg width="18" height="16" fill="currentColor" aria-hidden="true">
                          {[3, 9, 15].map((x) => <circle key={x} cx={x} cy="8" r="1.45" />)}
                        </svg>
                      </button>
                      <div id={menuId} popover="auto" className="project-menu"
                        onClick={(e) => {
                          const action = (e.target as Element).closest('button');
                          if (action && !action.classList.contains('hold-confirm-btn')) e.currentTarget.hidePopover();
                        }}>
                        <button disabled={running} onClick={() => onQuickRun(proj)}><PlayTriangleIcon />Run now</button>
                        <button onClick={() => { setAuthorizeHostOnSave(true); setEditing({ ...proj }); }}>
                          <SettingsIcon />Edit project
                        </button>
                        <button onClick={() => void onSaveProject({ ...proj, pinned: !proj.pinned })}>
                          <PinIcon filled={proj.pinned} />{proj.pinned ? 'Unpin' : 'Pin to top'}
                        </button>
                        <button disabled={projects[index - 1]?.pinned !== proj.pinned} onClick={() => void moveByOffset(index, -1)}>
                          <ArrowUpIcon />Move up
                        </button>
                        <button disabled={projects[index + 1]?.pinned !== proj.pinned} onClick={() => void moveByOffset(index, 1)}>
                          <ArrowDownIcon />Move down
                        </button>
                        <hr />
                        <HoldConfirmButton className="danger-text" label="Hold to remove" icon={<TrashIcon />}
                          holdingLabel="Removing…" onConfirm={() => void onDeleteProject(proj.id)} />
                      </div>
                    </div>
                  </motion.article>
                );
              })}
            </section>
          )}

          <section className="recent-audits">
            <h2>Recent audits</h2>
            {history.recent.length > 0 && (
              <div className="audit-columns" aria-hidden="true">
                <span>Project or run</span><span>Tested URL</span><span>Result</span><span>Started</span>
              </div>
            )}
            {history.recent.length ? history.recent.map(({ project, run }) => (
              <button type="button" key={run.id} className="audit-row"
                onClick={() => onInspectRun(project, run.id)} title={`Open report for ${project.name}`}>
                <ActivityIcon size={16} />
                <span className="audit-name">{run.label || project.name}{run.label && <small>{project.name}</small>}</span>
                <span className="audit-target" title={run.targetUrl}>{run.targetUrl}</span>
                <RunResult run={run} />
                <RunTime run={run} />
                <ChevronRightIcon size={14} />
              </button>
            )) : (
              <p className="audit-placeholder"><ActivityIcon />Your recent runs and reports will appear here.</p>
            )}
          </section>
        </>
      )}

      <ModalDialog
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        ariaLabel={editing && projects.some((p) => p.id === editing.id) ? 'Edit project' : 'New project'}
      >
        {editing && (
          <>
            <div className="panel-head">
              <h2>
                {projects.some((p) => p.id === editing.id) ? 'Edit project' : 'New project'}
              </h2>
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="project-name">Project name</label>
                <input
                  type="text"
                  id="project-name"
                  autoFocus
                  value={editing.name}
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  placeholder="My Local Web App"
                />
              </div>
              <div className="field">
                <label htmlFor="project-tag">Tag</label>
                <input
                  type="text"
                  id="project-tag"
                  value={editing.tag}
                  onChange={(e) => setEditing({ ...editing, tag: e.target.value })}
                  placeholder="local-docker / staging / api"
                />
              </div>
            </div>

            <div className="field">
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <label htmlFor="project-targetUrl">Target URL</label>
                {findProjectPortConflict(projects, editing.targetUrl, editing.id) && (
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: '2px 8px', fontSize: 12 }}
                    onClick={() =>
                      setEditing({
                        ...editing,
                        targetUrl: nextUniqueLocalUrl(projects.filter((p) => p.id !== editing.id)),
                      })
                    }
                  >
                    Assign Unique Port
                  </button>
                )}
              </div>
              <input
                type="text"
                id="project-targetUrl"
                value={editing.targetUrl}
                onChange={(e) => setEditing({ ...editing, targetUrl: e.target.value })}
                placeholder={nextUniqueLocalUrl(projects.filter((p) => p.id !== editing.id))}
              />
              {(() => {
                const conflict = findProjectPortConflict(projects, editing.targetUrl, editing.id);
                if (!conflict) return null;
                return (
                  <div className="tiny" style={{ color: 'var(--warn)', marginTop: 4 }}>
                    Port {conflict.port} is already used by &quot;{conflict.project.name || conflict.project.targetUrl}&quot;. Give each running app a unique port or click Assign Unique Port.
                  </div>
                );
              })()}
            </div>

            <div className="field">
              <label htmlFor="project-description">Description</label>
              <input
                type="text"
                id="project-description"
                value={editing.description}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                placeholder="Short note about endpoints or purpose"
              />
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="project-defaultLoadRps">Requests per second</label>
                <input
                  type="number"
                  min={1}
                  id="project-defaultLoadRps"
                  value={editing.defaultLoadRps ?? 60}
                  onChange={(e) =>
                    setEditing({ ...editing, defaultLoadRps: Math.max(1, Number(e.target.value) || 60) })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="project-defaultLoadDurationSec">Duration (seconds)</label>
                <input
                  type="number"
                  min={1}
                  max={15}
                  id="project-defaultLoadDurationSec"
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
                <label htmlFor="project-manifestYaml">Manifest (optional)</label>
                <button
                  className="btn"
                  type="button"
                  onClick={async () => {
                    const picked = await onPickManifest();
                    if (!picked) return;
                    const meta = parseManifestProjectMetaFromYaml(picked.content);
                    setEditing({
                      ...editing,
                      manifestYaml: picked.content,
                      ...(meta.targetUrl ? { targetUrl: meta.targetUrl } : {}),
                      ...(!editing.name.trim() && meta.appName ? { name: meta.appName } : {}),
                    });
                  }}
                >
                  <FileCodeIcon size={13} />
                  Import .breaker
                </button>
              </div>
              <textarea
                rows={4}
                id="project-manifestYaml"
                value={editing.manifestYaml ?? ''}
                onChange={(e) => {
                  const yamlText = e.target.value;
                  const meta = parseManifestProjectMetaFromYaml(yamlText);
                  const autoDefault = nextUniqueLocalUrl(projects.filter((p) => p.id !== editing.id));
                  const stillDefault = editing.targetUrl.trim() === autoDefault;
                  setEditing({
                    ...editing,
                    manifestYaml: yamlText,
                    ...(meta.targetUrl && stillDefault ? { targetUrl: meta.targetUrl } : {}),
                    ...(!editing.name.trim() && meta.appName ? { name: meta.appName } : {}),
                  });
                }}
                placeholder="Optional YAML manifest..."
              />
            </div>

            <div className="row wrap" style={{ justifyContent: 'space-between', marginTop: 6, gap: 10 }}>
              <div className="row wrap" style={{ gap: 14 }}>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={editing.pinned}
                    onChange={(e) => setEditing({ ...editing, pinned: e.target.checked })}
                  />
                  Pin to top of workspace
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={authorizeHostOnSave}
                    onChange={(e) => setAuthorizeHostOnSave(e.target.checked)}
                  />
                  Add host to allowlist
                </label>
              </div>

              <div className="row">
                <button type="button" className="btn" onClick={() => setEditing(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!editing.name.trim() || !editing.targetUrl.trim()}
                  onClick={async () => {
                    await onSaveProject(
                      {
                        ...editing,
                        name: editing.name.trim(),
                        targetUrl: editing.targetUrl.trim(),
                      },
                      authorizeHostOnSave
                    );
                    setEditing(null);
                  }}
                >
                  Save project
                </button>
              </div>
            </div>
          </>
        )}
      </ModalDialog>
    </div>
  );
}
