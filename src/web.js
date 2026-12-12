
// Source — SiteKit-backed human-facing HTML views.
//
// The frontend is not the primary innovation. These views are enough for a
// maintainer to understand what happened: org, project, work, change, evidence.
// All content is HTML-escaped (repo content is untrusted data).

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const TABLER_ICONS = {
  branch: '<path d="M6 3v12a6 6 0 0 0 6 6h3"/><path d="M18 3v4a6 6 0 0 1-6 6H9"/><circle cx="6" cy="3" r="2"/><circle cx="18" cy="3" r="2"/><circle cx="18" cy="21" r="2"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  file: '<path d="M14 3v4a1 1 0 0 0 1 1h4"/><path d="M5 3h9l5 5v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/>',
  folder: '<path d="M4 19V5a2 2 0 0 1 2-2h5l2 3h5a2 2 0 0 1 2 2v1H4"/><path d="M4 8h16l-2 11H6L4 8Z"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  logout: '<path d="M10 17l5-5-5-5"/><path d="M15 12H3"/><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/>',
  robot: '<rect x="5" y="7" width="14" height="13" rx="2"/><path d="M12 3v4M9 12h.01M15 12h.01M9 16h6"/><path d="M3 11v4M21 11v4"/>',
  settings: '<path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z"/><path d="m19.4 15 .1.1a2 2 0 1 1-2.8 2.8l-.1-.1a2 2 0 0 0-3.4 1.4V19a2 2 0 1 1-4 0v-.2A2 2 0 0 0 5.8 17l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A2 2 0 0 0 1.6 11H1.5a2 2 0 1 1 0-4h.2A2 2 0 0 0 3 3.6l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A2 2 0 0 0 9.2 1.5V1.4a2 2 0 1 1 4 0v.2A2 2 0 0 0 16.6 3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A2 2 0 0 0 20.8 9h.2a2 2 0 1 1 0 4h-.2a2 2 0 0 0-1.4 3.4Z"/>',
  terminal: '<path d="m4 17 6-6-6-6M12 19h8"/>',
};

function icon(name) {
  return `<span class="sk-icon source-icon" aria-hidden="true"><svg viewBox="0 0 24 24">${TABLER_ICONS[name] || TABLER_ICONS.file}</svg></span>`;
}

function page(title, body) {
  return `<!doctype html><html lang="en" data-theme="kujo-light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="/assets/sitekit/sitekit.css"><link rel="stylesheet" href="/assets/source.css?v=review-layout-20261013"><script src="/assets/sitekit/sitekit.js" defer></script></head>
 <body><div class="sk-container sk-stack source-page">${body}</div><script src="/assets/source.js?v=icons-tabs-1" defer></script></body></html>`;
}

// Instance index: list organizations (the tenant boundary).
export function renderOrgIndex(src) {
  const orgs = src.listOrgs();
  const rows = orgs
    .map((o) => `<tr><td><a href="/o/${esc(o.id)}">${esc(o.name)}</a></td><td>${esc(o.slug)}</td><td>${esc(o.visibility)}</td></tr>`)
    .join('');
  return page('Source', `<h1>Source</h1><h2>Organizations</h2><table><tr><th>Name</th><th>Slug</th><th>Visibility</th></tr>${rows || '<tr><td colspan=3>none</td></tr>'}</table>`);
}

// Organization index: list the org's projects.
export function renderIndex(src, orgId) {
  const org = src.getOrg(orgId);
  const projects = src.listProjects(orgId);
  const rows = projects
    .map((p) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(p.id)}">${esc(p.name)}</a></td><td>${esc(p.slug)}</td><td>${esc(p.visibility)}</td></tr>`)
    .join('');
  return page(org ? org.name : 'Source', `<h1>${esc(org?.name ?? 'Source')}</h1><h2>Projects</h2><table><tr><th>Name</th><th>Slug</th><th>Visibility</th></tr>${rows || '<tr><td colspan=3>none</td></tr>'}</table>`);
}

export function renderProject(src, orgId, projectId) {
  const p = src.getProject(orgId, projectId);
  if (!p) return page('Not found', '<h1>Not found</h1>');
  const work = src.listWork(orgId, projectId);
  const changes = src.listChanges(orgId, projectId);
  const workRows = work
    .map((w) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(projectId)}/w/${esc(w.id)}">${esc(w.id)}</a></td><td>${esc(w.intent)}</td><td><span class="badge">${esc(w.status)}</span></td></tr>`)
    .join('');
  const changeRows = changes
    .map((c) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(c.id)}">${esc(c.id)}</a></td><td>${esc(c.workId)}</td><td><span class="badge">${esc(c.decisionState)}</span></td></tr>`)
    .join('');
  return page(
    p.name,
    `<h1>${esc(p.name)}</h1><p>${esc(p.description)}</p>
<h2>Repositories</h2><ul>${p.repositories.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Work</h2><table><tr><th>ID</th><th>Intent</th><th>Status</th></tr>${workRows || '<tr><td colspan=3>none</td></tr>'}</table>
<h2>Changes</h2><table><tr><th>ID</th><th>Work</th><th>Decision</th></tr>${changeRows || '<tr><td colspan=3>none</td></tr>'}</table>`,
  );
}

export function renderWork(src, orgId, projectId, workId) {
  const w = src.getWork(orgId, projectId, workId);
  if (!w) return page('Not found', '<h1>Not found</h1>');
  return page(
    `Work ${w.id}`,
    `<h1>Work ${esc(w.id)}</h1>
<p><strong>Intent:</strong> ${esc(w.intent)}</p>
<p><strong>Status:</strong> <span class="badge">${esc(w.status)}</span> · <strong>Assignee:</strong> ${esc(w.assignee)}</p>
<h2>Requirements</h2><ul>${w.requirements.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Acceptance conditions</h2><ul>${w.acceptanceConditions.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Sessions</h2><ul>${w.sessions.map((s) => `<li>${esc(s)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Changes</h2><ul>${w.changes.map((c) => `<li><a href="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(c)}">${esc(c)}</a></li>`).join('') || '<li>none</li>'}</ul>`,
  );
}

export function renderChange(src, orgId, projectId, changeId) {
  const c = src.getChange(orgId, projectId, changeId);
  if (!c) return page('Not found', '<h1>Not found</h1>');
  const work = src.getWork(orgId, projectId, c.workId);
  const evaluation = src.evaluateChange({ orgId, projectId, changeId });
  const evidence = c.evidence.map((id) => src.getEvidence(orgId, projectId, id)).filter(Boolean);
  const decisions = (c.decisions || []).map((id) => src.getDecision(orgId, projectId, id)).filter(Boolean);

  const evidenceRows = evidence
    .map((e) => `<tr><td>${esc(e.id)}</td><td>${esc(e.type)}</td><td>${esc(e.claim)}</td><td><span class="badge ${e.validity === 'valid' ? 'ok' : 'missing'}">${esc(e.validity)}</span></td></tr>`)
    .join('');

  const interpretation = evaluation.interpretation
    .map((l) => `<li>${esc(l)}</li>`)
    .join('');

  const decisionRows = decisions
    .map((d) => `<tr><td>${esc(d.id)}</td><td><span class="badge">${esc(d.decision)}</span></td><td>${esc(d.decider)}</td><td>${esc(d.reasoning)}</td></tr>`)
    .join('');

  return page(
    `Change ${c.id}`,
    `<h1>Change ${esc(c.id)}</h1>
<h2>What was requested</h2><p>${esc(work?.intent ?? '')}</p>
<h2>What changed</h2><p>base <code>${esc(c.baseCommit)}</code> → head <code>${esc(c.headCommit)}</code></p>
<h2>What proves it</h2><table><tr><th>ID</th><th>Type</th><th>Claim</th><th>Validity</th></tr>${evidenceRows || '<tr><td colspan=4>none</td></tr>'}</table>
<h2>What requires attention</h2><ul>${interpretation}</ul>
<h2>Decision</h2><table><tr><th>ID</th><th>Decision</th><th>Decider</th><th>Reasoning</th></tr>${decisionRows || '<tr><td colspan=4>none</td></tr>'}</table>
<h2>Technical details</h2><pre>${esc(JSON.stringify({ baseCommit: c.baseCommit, headCommit: c.headCommit, reviewState: c.reviewState, decisionState: c.decisionState }, null, 2))}</pre>`,
  );
}

// Async variants keep the human-facing fallback UI from invoking the legacy
// synchronous Postgres/psql compatibility path on an API event-loop thread.
export async function renderOrgIndexAsync(src) {
  const orgs = await src.listOrgsAsync();
  const rows = orgs.map((o) => `<tr><td><a href="/o/${esc(o.id)}">${esc(o.name)}</a></td><td>${esc(o.slug)}</td><td>${esc(o.visibility)}</td></tr>`).join('');
  return managementPage('Source', `<h1>Source</h1><h2>Organizations</h2><table><tr><th>Name</th><th>Slug</th><th>Visibility</th></tr>${rows || '<tr><td colspan="3">none</td></tr>'}</table><div class="card"><h2>Create organization</h2><form method="POST" action="/admin/orgs">${input('name', 'Name')} ${input('slug', 'Slug')}<button type="submit">Create organization</button></form></div>`, null, null);
}

export async function renderIndexAsync(src, orgId) {
  const org = await src.getOrgAsync(orgId);
  const projects = await src.listProjectsAsync(orgId, { limit: 1_000 });
  const rows = projects.map((p) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(p.id)}">${esc(p.name)}</a></td><td>${esc(p.slug)}</td><td>${esc(p.visibility)}</td></tr>`).join('');
  return managementPage(org ? org.name : 'Source', `<h1>${esc(org?.name ?? 'Source')}</h1><h2>Projects</h2><table><tr><th>Name</th><th>Slug</th><th>Visibility</th></tr>${rows || '<tr><td colspan="3">none</td></tr>'}</table><div class="card"><h2>Create project</h2><form method="POST" action="/o/${esc(orgId)}/projects">${input('name', 'Name')} ${input('slug', 'Slug')}<label>Description<textarea name="description" rows="3"></textarea></label><label>Visibility<select name="visibility"><option value="private">private</option><option value="public">public</option></select></label><button type="submit">Create project</button></form></div>`, orgId, null);
}

export async function renderProjectAsync(src, orgId, projectId) {
  const p = await src.getProjectAsync(orgId, projectId);
  if (!p) return page('Not found', '<h1>Not found</h1>');
  const [work, changes, { count: workflowCount, workflows }] = await Promise.all([
    src.listWorkAsync(orgId, projectId, { limit: 1_000 }),
    src.listChangesAsync(orgId, projectId, { limit: 1_000 }),
    src.getWorkflowOverviewAsync(orgId, projectId),
  ]);
  const repositories = await src.getRepositoriesAsync(orgId, projectId, p.repositories || []);
  const repoCards = repositories.filter(Boolean).map((repo) => `<article class="sk-card source-repo-card"><div class="source-repo-card__top"><div><p class="source-eyebrow">Repository</p><h3><a href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repo.id)}/tree/${encodeURIComponent(repo.defaultBranch)}">${esc(repo.name)}</a></h3></div><span class="sk-badge">${icon('lock')}${esc(repo.visibility)}</span></div><p class="sk-muted">${icon('branch')} Default branch <code>${esc(repo.defaultBranch)}</code></p><code class="source-clone-url">/git/${esc(orgId)}/${esc(projectId)}/${esc(repo.id)}.git</code><div class="sk-cluster source-card-actions"><a class="sk-button" href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repo.id)}/tree/${encodeURIComponent(repo.defaultBranch)}">${icon('folder')} Browse files</a><a class="sk-button" data-variant="secondary" href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repo.id)}/settings">${icon('settings')} Settings</a></div></article>`).join('');
  const workRows = work.slice(0, 8).map((w) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(projectId)}/w/${esc(w.id)}"><code>${esc(w.id)}</code></a></td><td>${esc(w.intent)}</td><td><span class="sk-badge">${esc(w.status)}</span></td></tr>`).join('');
  const changeRows = changes.slice(0, 8).map((c) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(c.id)}"><code>${esc(c.id)}</code></a></td><td>${esc(c.workId)}</td><td><span class="sk-badge">${esc(c.decisionState)}</span></td></tr>`).join('');
  const workflowRows = workflows.slice(0, 5).map((w) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(projectId)}/actions/${esc(w.id)}">${esc(w.name)}</a></td><td>${esc(w.triggers.join(', '))}</td><td><span class="sk-badge" data-variant="${w.enabled ? 'success' : 'warning'}">${w.enabled ? 'enabled' : 'disabled'}</span></td></tr>`).join('');
  return managementPage(p.name, `<header class="source-project-header sk-card"><div class="source-breadcrumb"><a href="/">Organizations</a><span>/</span><a href="/o/${esc(orgId)}">${esc(orgId)}</a><span>/</span><strong>${esc(p.slug)}</strong></div><div class="source-project-title"><div><h1>${esc(p.name)}</h1><p class="source-project-description">${esc(p.description || 'A Git-backed workspace for humans and agents.')}</p></div><div class="sk-cluster source-header-actions"><a class="sk-button" href="#new-work">${icon('robot')} New work</a><a class="sk-button" data-variant="secondary" href="/o/${esc(orgId)}/p/${esc(projectId)}/settings">${icon('settings')} Project settings</a></div></div><nav class="sk-navigation source-tabs" aria-label="Project sections"><a data-active="true" href="/o/${esc(orgId)}/p/${esc(projectId)}">Overview</a><a href="#repositories">Repositories <span class="sk-badge">${repositories.length}</span></a><a href="#work">Work <span class="sk-badge">${work.length}</span></a><a href="#changes">Changes <span class="sk-badge">${changes.length}</span></a><a href="/o/${esc(orgId)}/p/${esc(projectId)}/actions">Actions</a></nav></header>
<section class="source-stats sk-grid" aria-label="Project summary"><div class="sk-card source-stat"><span class="source-eyebrow">Repositories</span><strong>${repositories.length}</strong><span class="sk-muted">Git remotes</span></div><div class="sk-card source-stat"><span class="source-eyebrow">Open work</span><strong>${work.filter((item) => item.status !== 'closed').length}</strong><span class="sk-muted">Agent tasks</span></div><div class="sk-card source-stat"><span class="source-eyebrow">Changes</span><strong>${changes.length}</strong><span class="sk-muted">Recorded proposals</span></div><div class="sk-card source-stat"><span class="source-eyebrow">Workflows</span><strong>${workflowCount}</strong><span class="sk-muted">Automation definitions</span></div></section>
<div class="source-layout"><main class="source-main"><section id="repositories" class="sk-card source-panel"><div class="source-panel-heading"><div><p class="source-eyebrow">Code</p><h2>Repositories</h2><p class="sk-muted">Browse source, inspect commits, and manage Git transport.</p></div><span class="sk-badge" data-variant="success">${repositories.length ? `${icon('check')} ready` : 'empty'}</span></div><div class="sk-grid">${repoCards || '<div class="sk-alert" data-variant="neutral"><strong>No repositories yet</strong><p>Create the first repository to start storing source.</p></div>'}</div><form class="sk-form source-inline-form" method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/repos"><div class="source-form-heading"><strong>Add repository</strong><span class="sk-muted">Create another Git remote in this project.</span></div><div class="source-form-row">${input('name', 'Repository name', 'main')} ${input('defaultBranch', 'Default branch', 'main')}<button class="sk-button" type="submit">Add repository</button></div></form></section>
<section id="work" class="sk-card source-panel"><div class="source-panel-heading"><div><p class="source-eyebrow">Planning</p><h2>Work queue</h2><p class="sk-muted">Issues and tasks ready for people or agents.</p></div><a class="sk-button" href="#new-work">Create work</a></div><table><caption class="sk-sr-only">Project work queue</caption><thead><tr><th scope="col">ID</th><th scope="col">Intent</th><th scope="col">Status</th></tr></thead><tbody>${workRows || '<tr><td colspan="3">No work has been created.</td></tr>'}</tbody></table></section>
<section id="changes" class="sk-card source-panel"><div class="source-panel-heading"><div><p class="source-eyebrow">Review</p><h2>Changes</h2><p class="sk-muted">Evidence-backed changes moving toward canonical Git state.</p></div><span class="sk-badge">${changes.length} total</span></div><table><caption class="sk-sr-only">Project changes</caption><thead><tr><th scope="col">Change</th><th scope="col">Work</th><th scope="col">Decision</th></tr></thead><tbody>${changeRows || '<tr><td colspan="3">No changes are waiting for review.</td></tr>'}</tbody></table></section></main>
<aside class="source-sidebar"><section class="sk-card source-panel"><p class="source-eyebrow">Automation</p><h2>Actions</h2><p class="sk-muted">GitHub Actions-compatible workflows and durable agent jobs.</p><a class="sk-button" href="/o/${esc(orgId)}/p/${esc(projectId)}/actions">Open actions</a><table><caption class="sk-sr-only">Project workflows</caption><thead><tr><th scope="col">Workflow</th><th scope="col">Status</th></tr></thead><tbody>${workflowRows || '<tr><td colspan="2">No workflows configured.</td></tr>'}</tbody></table></section><section id="new-work" class="sk-card source-panel"><p class="source-eyebrow">Agent-ready intake</p><h2>New work item</h2><form class="sk-form" method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/work"><div class="sk-form-field"><label for="work-intent">Intent</label><textarea id="work-intent" name="intent" rows="4" required placeholder="Describe the outcome you want..."></textarea></div><div class="sk-form-field"><label for="work-requirements">Requirements</label><textarea id="work-requirements" name="requirements" rows="3" placeholder="One requirement per line"></textarea></div><div class="sk-form-field"><label for="work-acceptance">Acceptance conditions</label><textarea id="work-acceptance" name="acceptanceConditions" rows="3" placeholder="How will this be verified?"></textarea></div><button class="sk-button" type="submit">Create work item</button></form></section></aside></div>`, orgId, projectId);
}

export async function renderWorkAsync(src, orgId, projectId, workId) {
  const w = await src.getWorkAsync(orgId, projectId, workId);
  if (!w) return page('Not found', '<h1>Not found</h1>');
  return managementPage(`Work ${w.id}`, `<h1>Work ${esc(w.id)}</h1>
<p><strong>Intent:</strong> ${esc(w.intent)}</p>
<p><strong>Status:</strong> <span class="badge">${esc(w.status)}</span> · <strong>Assignee:</strong> ${esc(w.assignee)}</p>
<div class="grid"><div class="card"><h2>Agent lifecycle</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/w/${esc(workId)}/claim"><button type="submit">Claim work</button></form><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/w/${esc(workId)}/sessions">${input('baseCommit', 'Base commit (optional)')}<label>Environment JSON<textarea name="environment" rows="3">{}</textarea></label><button type="submit">Start session</button></form></div><div class="card"><h2>Agent context</h2><p>Use the bounded context endpoint for agent handoff:</p><pre>/api/v1/orgs/${esc(orgId)}/projects/${esc(projectId)}/work/${esc(workId)}/context</pre></div></div>
<h2>Requirements</h2><ul>${w.requirements.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Acceptance conditions</h2><ul>${w.acceptanceConditions.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Sessions</h2><ul>${w.sessions.map((s) => `<li>${esc(s)}</li>`).join('') || '<li>none</li>'}</ul>
<h2>Changes</h2><ul>${w.changes.map((c) => `<li><a href="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(c)}">${esc(c)}</a></li>`).join('') || '<li>none</li>'}</ul>`, orgId, projectId);
}

export async function renderChangeAsync(src, orgId, projectId, changeId) {
  const c = await src.getChangeAsync(orgId, projectId, changeId);
  if (!c) return page('Not found', '<h1>Not found</h1>');
  const [work, evaluation, evidence, decisions] = await Promise.all([
    src.getWorkAsync(orgId, projectId, c.workId),
    src.evaluateChangeAsync({ orgId, projectId, changeId }),
    src.getEvidenceManyAsync(orgId, projectId, c.evidence),
    src.getDecisionManyAsync(orgId, projectId, c.decisions || []),
  ]);
  const evidenceRows = evidence.map((e) => `<tr><td>${esc(e.id)}</td><td>${esc(e.type)}</td><td>${esc(e.claim)}</td><td><span class="badge ${e.validity === 'valid' ? 'ok' : 'missing'}">${esc(e.validity)}</span></td></tr>`).join('');
  const interpretation = evaluation.interpretation.map((l) => `<li>${esc(l)}</li>`).join('');
  const decisionRows = decisions.map((d) => `<tr><td>${esc(d.id)}</td><td><span class="badge">${esc(d.decision)}</span></td><td>${esc(d.decider)}</td><td>${esc(d.reasoning)}</td></tr>`).join('');
  return managementPage(`Change ${c.id}`, `<h1>Change ${esc(c.id)}</h1>
<h2>What was requested</h2><p>${esc(work?.intent ?? '')}</p>
<h2>What changed</h2><p>base <code>${esc(c.baseCommit)}</code> → head <code>${esc(c.headCommit)}</code></p>
<div class="grid"><div class="card"><h2>Review</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(changeId)}/decision"><label>Decision<select name="decision"><option value="accepted">Accept and approve</option><option value="revision_requested">Request changes</option><option value="rejected">Reject</option></select></label><label>Reasoning<textarea name="reasoning" rows="4"></textarea></label><button type="submit">Record decision</button></form><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(changeId)}/evaluate"><button type="submit">Evaluate policy evidence</button></form>${c.decisionState === 'accepted' ? `<form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(changeId)}/canonical"><button type="submit">Merge into canonical Git</button></form>` : ''}<p><a href="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(changeId)}/scan">Scan secrets</a></p></div><div class="card"><h2>Add evidence</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/c/${esc(changeId)}/evidence">${input('type', 'Type', 'human_review')} ${input('claim', 'Claim', '')} ${input('producer', 'Producer', 'web')}<label>Result JSON<textarea name="result" rows="3">{}</textarea></label><button type="submit">Add evidence</button></form></div></div>
<h2>What proves it</h2><table><tr><th>ID</th><th>Type</th><th>Claim</th><th>Validity</th></tr>${evidenceRows || '<tr><td colspan=4>none</td></tr>'}</table>
<h2>What requires attention</h2><ul>${interpretation}</ul>
<h2>Decision</h2><table><tr><th>ID</th><th>Decision</th><th>Decider</th><th>Reasoning</th></tr>${decisionRows || '<tr><td colspan=4>none</td></tr>'}</table>
<h2>Technical details</h2><pre>${esc(JSON.stringify({ baseCommit: c.baseCommit, headCommit: c.headCommit, reviewState: c.reviewState, decisionState: c.decisionState }, null, 2))}</pre>`, orgId, projectId);
}

export function renderLogin(opts = {}) {
  const errorText = opts.error === 'missing credential' ? 'Sign in to access this Source instance.' : opts.error;
  const error = errorText ? `<div class="sk-alert" data-variant="danger" role="alert"><strong>Sign-in error</strong><p>${esc(errorText)}</p></div>` : '';
  return page(
    'Source Login',
    `<main class="source-login sk-grid" aria-labelledby="login-title"><section class="sk-card source-login__panel"><p class="source-eyebrow">Kujo Source · local control plane</p><h1 id="login-title">Sign in with a human principal</h1>
<p>Use the principal, organization, and project IDs created for this Source instance.</p>
${error}<form class="sk-form" method="POST" action="/login">
  <div class="sk-form-field"><label for="principal-id">Principal ID</label><input id="principal-id" name="principalId" placeholder="e.g. U1" autocomplete="username" required /></div>
  <div class="sk-form-field"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required /></div>
  <div class="sk-form-field"><label for="org-id">Org ID</label><input id="org-id" name="orgId" placeholder="e.g. O1" required /></div>
  <div class="sk-form-field"><label for="project-id">Project ID</label><input id="project-id" name="projectId" placeholder="e.g. P1" required /></div>
  <label class="sk-cluster"><input type="checkbox" name="management" value="1" /> <span>Enable project management controls (role-gated)</span></label>
  <button class="sk-button" type="submit">Sign in</button>
</form></section><aside class="sk-card source-login__aside"><p class="source-eyebrow">First run</p><h2>Bring your workspace online</h2><p>Source gives humans a visual control plane while agents use the same capability-gated API.</p><pre><code>node bin/source.js demo --password 'choose-a-strong-password'</code></pre><p class="sk-muted">Source never ships with a default password.</p></aside></main>`,
  );
}

// The management surface intentionally stays server-rendered: it works from a
// browser with no frontend build step, while the JSON API remains the stable
// agent-facing contract. Mutating forms are routed through the same capability
// checks as API clients.
function nav(orgId, projectId) {
  const project = orgId && projectId ? ` <a href="/o/${esc(orgId)}/p/${esc(projectId)}">Project</a> · <a href="/o/${esc(orgId)}/p/${esc(projectId)}/actions">Actions</a> · <a href="/o/${esc(orgId)}/p/${esc(projectId)}/settings">Settings</a>` : '';
  const home = orgId && projectId ? `/o/${esc(orgId)}/p/${esc(projectId)}` : '/';
  return `<nav class="sk-navigation source-primary-nav" aria-label="Primary"><a class="source-brand" href="${home}">Source</a><span class="source-nav-divider" aria-hidden="true"></span><div class="source-nav-links">${project}</div><form class="source-nav__form" method="POST" action="/logout"><button class="sk-button" data-variant="secondary" type="submit">${icon('logout')} Sign out</button></form></nav>`;
}

function input(name, label, value = '', type = 'text') {
  return `<label>${esc(label)}<input name="${esc(name)}" type="${esc(type)}" value="${esc(value)}" /></label>`;
}

export function managementPage(title, body, orgId, projectId) {
  const styledBody = body
    .replace(/class="grid"/g, 'class="sk-grid"')
    .replace(/class="card"/g, 'class="sk-card"')
    .replace(/class="muted"/g, 'class="sk-muted"')
    .replace(/class="badge( [^"]+)?"/g, 'class="sk-badge$1"')
    .replace(/<form(?![^>]*class=)/g, '<form class="sk-form"')
    .replace(/<button(?![^>]*class=)/g, '<button class="sk-button"')
    .replace(/<table/g, '<div class="sk-table"><table')
    .replace(/<\/table>/g, '</table></div>');
  return page(title, `${nav(orgId, projectId)}${styledBody}`);
}

export async function renderRepositoryAsync(src, orgId, projectId, repoId, ref = 'HEAD', directory = '', origin = '') {
  const repository = await src.getRepositoryGitAsync(orgId, projectId, repoId);
  if (!repository) return managementPage('Not found', '<h1>Repository not found</h1>', orgId, projectId);
  const { git, repo } = repository;
  const [branches, tip] = await Promise.all([
    git.listBranchesAsync(),
    git.resolveBrowseCommitAsync(ref),
  ]);
  const [commits, entries] = tip ? await Promise.all([
    git.listCommitsAsync(tip),
    git.listTreeAsync(tip, directory),
  ]) : [[], []];
  const prefix = directory ? `${directory.replace(/\/$/, '')}/` : '';
  const parent = directory ? directory.split('/').slice(0, -1).join('/') : '';
  const sortedEntries = [...entries].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'tree' ? -1 : 1));
  const entryRows = sortedEntries.map((entry) => {
    const next = `${prefix}${entry.name}`;
    const href = entry.type === 'tree'
      ? `/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/tree/${encodeURIComponent(ref)}/${next.split('/').map(encodeURIComponent).join('/')}`
      : `/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/blob/${encodeURIComponent(ref)}/${next.split('/').map(encodeURIComponent).join('/')}`;
    return `<tr><td><span class="source-file-kind">${icon(entry.type === 'tree' ? 'folder' : 'file')}</span><a href="${href}">${esc(entry.name)}</a></td><td>${esc(entry.type)}</td><td>${esc(entry.hash.slice(0, 12))}</td></tr>`;
  }).join('');
  const commitRows = commits.map((commit) => `<tr><td><a href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/commit/${esc(commit.hash)}"><code>${esc(commit.hash.slice(0, 12))}</code></a></td><td>${esc(commit.subject)}</td><td>${esc(commit.author)}</td><td>${esc(commit.date)}</td></tr>`).join('');
  const branchOptions = branches.map((branch) => `<option value="${esc(branch.name)}" ${branch.name === ref ? 'selected' : ''}>${esc(branch.name)}</option>`).join('');
  const clonePath = `/git/${encodeURIComponent(orgId)}/${encodeURIComponent(projectId)}/${encodeURIComponent(repo.id)}.git`;
  const cloneUrl = `${origin}${clonePath}`;
  const cloneCommand = `git clone ${cloneUrl}`;
  return managementPage(repo.name, `<main class="source-repository-page"><header class="source-repository-header sk-card"><div><p class="source-eyebrow">Repository</p><h1>${esc(repo.name)}</h1><p class="muted">${icon(repo.visibility === 'private' ? 'lock' : 'folder')}${esc(repo.visibility)} · default branch ${esc(repo.defaultBranch)} · tip <code>${esc(tip || 'unborn')}</code></p></div><a class="sk-button" data-variant="secondary" href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/settings">${icon('settings')} Repository settings</a></header>
<section class="source-clone-panel" aria-labelledby="clone-heading"><div><p class="source-eyebrow">Quick start</p><h2 id="clone-heading">Clone this repository</h2><p>Copy a transport URL or a ready-to-run terminal command.</p></div><div class="source-clone-tabs" role="tablist" aria-label="Clone options"><span class="source-clone-tab" data-active="true">HTTP</span></div><div class="source-clone-options"><div class="source-copy-row"><input class="source-clone-input" aria-label="Clone URL" readonly value="${esc(cloneUrl)}"><button class="sk-button" type="button" data-source-copy="${esc(cloneUrl)}">${icon('copy')} Copy URL</button></div><div class="source-copy-row"><code class="source-command">${esc(cloneCommand)}</code><button class="sk-button" type="button" data-source-copy="${esc(cloneCommand)}">${icon('terminal')} Copy command</button></div></div><p class="source-clone-help">Private repositories require a Source Git capability for reads and pushes.</p></section>
<section class="source-repo-section"><div class="source-section-heading"><div><p class="source-eyebrow">Navigation</p><h2>Branches</h2></div><label class="source-branch-select"><span class="source-select-label">Branch</span><select data-source-branch-select data-source-branch-base="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/tree/"><option value="">Select a branch</option>${branchOptions}</select></label></div></section>
<div class="source-repository-tabs" data-source-repo-tabs><div class="source-repository-tab-list" role="tablist" aria-label="Repository activity"><button type="button" role="tab" aria-selected="true" data-source-repo-tab="contents">${icon('folder')} Contents</button><button type="button" role="tab" aria-selected="false" data-source-repo-tab="history">${icon('branch')} History</button></div><section class="source-repo-section" data-source-repo-panel="contents"><div class="source-section-heading"><div><p class="source-eyebrow">Contents</p><h2>Files</h2></div><span class="sk-muted">${esc(directory || '/')} @ ${esc(ref)}</span></div>
${directory ? `<p><a href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/tree/${encodeURIComponent(ref)}/${parent.split('/').map(encodeURIComponent).join('/')}">← parent</a></p>` : ''}
<table><tr><th>Name</th><th>Type</th><th>Object</th></tr>${entryRows || '<tr><td colspan="3">No files at this ref.</td></tr>'}</table></section><section class="source-repo-section" data-source-repo-panel="history" hidden><div class="source-section-heading"><div><p class="source-eyebrow">History</p><h2>Recent commits</h2></div></div><table><tr><th>Commit</th><th>Subject</th><th>Author</th><th>Date</th></tr>${commitRows || '<tr><td colspan="4">No commits yet.</td></tr>'}</table></section></div></main>`, orgId, projectId);
}

const browserPreviewBytes = 256 * 1024;

export async function renderCommitAsync(src, orgId, projectId, repoId, hash) {
  const repository = await src.getRepositoryGitAsync(orgId, projectId, repoId);
  if (!repository) return managementPage('Not found', '<h1>Repository not found</h1>', orgId, projectId);
  const { git, repo } = repository;
  let diff;
  try { diff = await git.commitDiffAsync(hash, { maxBytes: browserPreviewBytes }); }
  catch (error) {
    if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    diff = 'Diff exceeds the browser preview limit. Clone the repository to inspect the full commit.';
  }
  return managementPage(`Commit ${hash.slice(0, 12)}`, `<h1>Commit <code>${esc(hash.slice(0, 12))}</code></h1><p><a href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/tree/${encodeURIComponent(repo.defaultBranch)}">← repository</a></p><pre>${esc(diff || 'Commit not found')}</pre>`, orgId, projectId);
}

export async function renderRepositorySettingsAsync(src, orgId, projectId, repoId) {
  const repo = await src.getRepositoryAsync(orgId, projectId, repoId);
  if (!repo) return managementPage('Not found', '<h1>Repository not found</h1>', orgId, projectId);
  return managementPage(`${repo.name} settings`, `<h1>${esc(repo.name)} settings</h1><p><a href="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/tree/${encodeURIComponent(repo.defaultBranch)}">← repository</a></p><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/settings">${input('name', 'Repository name', repo.name)} ${input('defaultBranch', 'Default branch', repo.defaultBranch)}<button type="submit">Save repository settings</button></form><div class="card"><h2>Transport</h2><p><code>/git/${esc(orgId)}/${esc(projectId)}/${esc(repo.id)}.git</code></p><p>Visibility follows the project policy: <strong>${esc(repo.visibility)}</strong>.</p></div>`, orgId, projectId);
}

function markdownInline(value) {
  const render = (html) => html.replace(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\[\]]+)\]\((https?:\/\/[^\s()]+|\/[^\s()]*|#[^\s()]+)\)/g,
    (match, code, strong, label, href) => {
      if (code !== undefined) return `<code>${code}</code>`;
      if (strong !== undefined) return `<strong>${render(strong)}</strong>`;
      if (href.startsWith('//') || href.startsWith('/\\')) return match;
      return `<a href="${href}">${render(label)}</a>`;
    });
  return render(esc(value));
}

function markdownHtml(source) {
  const lines = String(source).split('\n');
  const blocks = [];
  let paragraph = [];
  let list = null;
  let code = null;

  const flushParagraph = () => {
    if (paragraph.length) blocks.push(`<p>${paragraph.map(markdownInline).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push(`<${list.kind}>${list.items.map((item) => `<li>${markdownInline(item)}</li>`).join('')}</${list.kind}>`);
    list = null;
  };
  const flushCode = () => {
    if (!code) return;
    blocks.push(`<pre class="source-markdown-code"><code>${esc(code.lines.join('\n'))}</code></pre>`);
    code = null;
  };

  for (const line of lines) {
    if (code) {
      if (/^```/.test(line.trim())) flushCode();
      else code.lines.push(line);
      continue;
    }
    const fence = line.match(/^```\s*([\w-]*)/);
    if (fence) {
      flushParagraph();
      flushList();
      code = { language: fence[1], lines: [] };
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(heading[1].length + 1, 4);
      blocks.push(`<h${level}>${markdownInline(heading[2])}</h${level}>`);
      continue;
    }
    const item = line.match(/^\s*([-*+] |\d+\. )(.+)$/);
    if (item) {
      flushParagraph();
      const kind = /^\d/.test(item[1]) ? 'ol' : 'ul';
      if (!list || list.kind !== kind) {
        flushList();
        list = { kind, items: [] };
      }
      list.items.push(item[2]);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    paragraph.push(line);
  }
  flushCode();
  flushParagraph();
  flushList();
  return blocks.join('');
}

function sourceCodeViewer(source) {
  const lines = String(source).split('\n');
  return `<pre class="source-code-viewer"><code>${lines.map((line, index) => `<span class="source-code-line"><span class="source-line-number" aria-hidden="true">${index + 1}</span><span class="source-line-content">${esc(line) || ' '}</span></span>`).join('')}</code></pre>`;
}

export async function renderBlobAsync(src, orgId, projectId, repoId, ref, filePath) {
  const repository = await src.getRepositoryGitAsync(orgId, projectId, repoId);
  if (!repository) return managementPage('Not found', '<h1>Repository not found</h1>', orgId, projectId);
  const { git } = repository;
  const preview = await git.readBlobPreviewAsync(ref, filePath, browserPreviewBytes);
  if (preview.kind === 'missing') return managementPage('Not found', '<h1>File not found</h1>', orgId, projectId);
  const directory = filePath.split('/').slice(0, -1).join('/');
  const treeUrl = `/o/${esc(orgId)}/p/${esc(projectId)}/r/${esc(repoId)}/tree/${encodeURIComponent(ref)}${directory ? `/${directory.split('/').map(encodeURIComponent).join('/')}` : ''}`;
  let content = null;
  if (preview.kind === 'blob' && !preview.bytes.includes(0)) {
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(preview.bytes); }
    catch (error) { if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error; }
  }
  const isMarkdown = /\.(md|markdown)$/i.test(filePath);
  const lineCount = content?.split('\n').length;
  let rendered;
  if (preview.kind === 'oversized' || lineCount > 2_000) {
    rendered = '<p>File exceeds the browser preview limit. Clone the repository to read the full file.</p>';
  } else if (content === null) {
    rendered = '<p>Binary file. Clone the repository to read it.</p>';
  } else if (isMarkdown) {
    rendered = `<article class="source-readme-content">${markdownHtml(content)}</article><details class="source-file-source"><summary>View source</summary>${sourceCodeViewer(content)}</details>`;
  } else {
    rendered = sourceCodeViewer(content);
  }
  const lines = lineCount === undefined ? '' : ` · ${lineCount} lines`;
  return managementPage(filePath, `<main class="source-file-page"><header class="source-file-header sk-card"><div><p class="source-eyebrow">${isMarkdown ? 'Documentation' : 'File'}</p><h1>${esc(filePath)}</h1><p class="sk-muted">${esc(ref)}${lines}</p></div><a class="sk-button" data-variant="secondary" href="${treeUrl}">← Back to repository</a></header><section class="source-file-panel">${rendered}</section></main>`, orgId, projectId);
}

export async function renderActionsAsync(src, orgId, projectId, { includeJobs = true } = {}) {
  const [project, workflows, jobs] = await Promise.all([
    src.getProjectAsync(orgId, projectId),
    src.listWorkflowsAsync(orgId, projectId, { limit: 1000 }),
    includeJobs ? src.jobs.recent({ orgId, projectId }) : [],
  ]);
  const workflowCards = workflows.map((workflow) => `<div class="card"><h3><a href="/o/${esc(orgId)}/p/${esc(projectId)}/actions/${esc(workflow.id)}">${esc(workflow.name)}</a></h3><p>${esc(workflow.triggers.join(', '))} · ${workflow.enabled ? 'enabled' : 'disabled'}</p><p class="muted">${workflow.jobs.length} job definition(s)</p></div>`).join('');
  const jobRows = jobs.map((job) => `<tr><td><code>${esc(job.id)}</code></td><td>${esc(job.kind)}</td><td>${esc(job.status)}</td><td>${esc(job.attempts ?? 0)}</td><td>${esc(job.createdAt || '')}</td></tr>`).join('');
  return managementPage(`${project?.name || 'Project'} Actions`, `<h1>Actions & workflows</h1><p class="muted">Define durable workflows, import GitHub Actions, dispatch events, and inspect the worker queue.</p>
<div class="grid"><div class="card"><h2>Create workflow</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/actions"><label>Name<input name="name" required maxlength="120" /></label><label>Triggers<input name="triggers" value="push" required /></label><label>Jobs (JSON)<textarea name="jobs" rows="8">[{"kind":"agent.workflow.check","payload":{"command":"kujo check"}}]</textarea></label><button type="submit">Create workflow</button></form></div>
<div class="card"><h2>Import GitHub Actions</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/actions/import"><label>Repository<input name="repository" required placeholder="R1 or main" /></label><label>Workflow path<input name="path" value=".github/workflows/ci.yml" required /></label><label>Ref<input name="ref" value="HEAD" /></label><button type="submit">Import workflow</button></form></div></div>
<h2>Workflows</h2><div class="grid">${workflowCards || '<p>No workflows defined.</p>'}</div>
${includeJobs ? `<h2>Recent runs / jobs</h2><table><tr><th>ID</th><th>Kind</th><th>Status</th><th>Attempts</th><th>Created</th></tr>${jobRows || '<tr><td colspan="5">No jobs dispatched.</td></tr>'}</table>` : ''}`, orgId, projectId);
}

export async function renderActionDetailAsync(src, orgId, projectId, workflowId, { includeJobs = true } = {}) {
  const workflow = await src.getWorkflowAsync(orgId, projectId, workflowId);
  if (!workflow) return managementPage('Not found', '<h1>Workflow not found</h1>', orgId, projectId);
  const related = includeJobs ? await src.jobs.recent({ orgId, projectId, workflowId }) : [];
  const definitions = workflow.jobs.map((job, i) => `<li><code>${esc(job.kind)}</code> <pre>${esc(JSON.stringify(job.payload || {}, null, 2))}</pre></li>`).join('');
  const runs = related.map((job) => `<tr><td>${esc(job.id)}</td><td>${esc(job.status)}</td><td>${esc(job.attempts ?? 0)}</td><td>${esc(job.updatedAt || job.createdAt || '')}</td><td><pre>${esc(JSON.stringify(job.result || job.error || {}, null, 2))}</pre></td></tr>`).join('');
  return managementPage(workflow.name, `<h1>${esc(workflow.name)}</h1><p>Triggers: ${esc(workflow.triggers.join(', '))} · version ${esc(workflow.version)}</p><h2>Dispatch</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/actions/${esc(workflowId)}/dispatch">${input('event', 'Event', workflow.triggers[0] || 'manual')} ${input('eventId', 'Event ID (optional)')}<label>Payload JSON<textarea name="payload" rows="6">{}</textarea></label><button type="submit">Run workflow</button></form><h2>Job definitions</h2><ol>${definitions}</ol>${includeJobs ? `<h2>Runs and logs</h2><table><tr><th>Job</th><th>Status</th><th>Attempts</th><th>Updated</th><th>Result / error</th></tr>${runs || '<tr><td colspan="5">No runs yet. Start a worker to execute queued jobs.</td></tr>'}</table>` : ''}`, orgId, projectId);
}

export async function renderSettingsAsync(src, orgId, projectId) {
  const [org, project, members] = await Promise.all([src.getOrgAsync(orgId), src.getProjectAsync(orgId, projectId), src.listOrgMembersAsync?.(orgId) || []]);
  const memberRows = (members || []).map((member) => `<tr><td>${esc(member.principalId)}</td><td>${esc(member.role)}</td><td>${esc(member.createdAt)}</td></tr>`).join('');
  return managementPage('Settings', `<h1>Project settings</h1><div class="grid"><div class="card"><h2>Identity</h2><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/settings/project">${input('name', 'Project name', project?.name)}<label>Description<textarea name="description" rows="3">${esc(project?.description)}</textarea></label><label>Visibility<select name="visibility"><option value="private" ${project?.visibility === 'private' ? 'selected' : ''}>private</option><option value="public" ${project?.visibility === 'public' ? 'selected' : ''}>public</option></select></label><button type="submit">Save project settings</button></form></div><div class="card"><h2>Deployment</h2><p>Production mutations require Postgres writer fencing. Action execution is isolated in separate workers with signed manifests and brokered secrets.</p><p><a href="/.well-known/source">View agent discovery manifest</a> · <a href="/metrics">View metrics</a></p></div></div>
<h2>Collaborators</h2><table><tr><th>Principal</th><th>Role</th><th>Added</th></tr>${memberRows || '<tr><td colspan="3">No collaborators recorded.</td></tr>'}</table><form method="POST" action="/o/${esc(orgId)}/p/${esc(projectId)}/settings/members"><h3>Add collaborator</h3>${input('principalId', 'Principal ID')}<label>Role<select name="role"><option>member</option><option>maintainer</option><option>admin</option></select></label><button type="submit">Add collaborator</button></form>
<h2>Secrets and credentials</h2><div class="card"><p>Workflow secrets are issued as short-lived leases by the configured external secret provider; raw secret values are never stored or rendered here.</p><p>Git credentials are capability tokens issued by the operator or agent-facing API and should be delivered through your identity system.</p></div><h2>Administration boundary</h2><p class="muted">Repository, workflow, member, and credential mutations remain capability-gated. This page exposes the deployment contract rather than weakening those boundaries.</p>`, orgId, projectId);
}
