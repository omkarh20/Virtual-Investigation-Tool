/**
 * JobsPage.js
 *
 * Dedicated Jobs Management page (#/jobs):
 *   - Lists all jobs from GET /jobs
 *   - Search by name/ID and filter by status
 *   - Shows pipeline type, current stage, progress bar, updated time, and actions
 */

import { router } from './router.js';

const BACKEND = `http://${window.location.hostname}:8000`;

const THUMB_PLACEHOLDER_HTML = `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--text-muted);"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></div>`;

const STAGE_NAMES = {
    1: 'COLMAP',
    2: 'COLMAP Dense',
    3: '3DGS Training',
    4: 'Segmentation',
    5: 'VR Export',
};

function inferPipelineType(completedPhases = []) {
    if (!Array.isArray(completedPhases) || completedPhases.length === 0) return 'Reconstruction';
    const hasRecon = completedPhases.some(p => p <= 3);
    const hasSeg = completedPhases.includes(4);
    const hasVr = completedPhases.includes(5);
    if (hasRecon && hasSeg) return 'Reconstruction + Seg';
    if (hasSeg && !hasRecon) return 'Segmentation';
    if (hasVr && !hasSeg) return 'VR Export';
    return 'Reconstruction';
}

function getStageAndProgress(job) {
    const phases = Array.isArray(job.completed_phases) ? job.completed_phases : [];
    const maxCompleted = phases.length ? Math.max(...phases) : 0;
    if (job.status === 'done') {
        return { stage: 'Completed', pct: 100 };
    }
    if (job.status === 'running') {
        const next = Math.min(5, maxCompleted + 1);
        return { stage: STAGE_NAMES[next] || `Phase ${next}`, pct: Math.min(95, Math.round((maxCompleted / 5) * 100) + 10) };
    }
    if (job.status === 'paused') {
        const next = Math.min(5, maxCompleted + 1);
        return { stage: `Paused before ${STAGE_NAMES[next] || `Phase ${next}`}`, pct: Math.round((maxCompleted / 5) * 100) };
    }
    if (maxCompleted > 0) {
        return { stage: `${STAGE_NAMES[maxCompleted] || `Phase ${maxCompleted}`} done`, pct: Math.round((maxCompleted / 5) * 100) };
    }
    return { stage: 'Queued / Uploaded', pct: 0 };
}

function formatDate(isoStr) {
    if (!isoStr) return '—';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) +
        ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function formatStatusLabel(status) {
    if (status === 'done') return 'Completed';
    if (!status) return 'Uploaded';
    return status.charAt(0).toUpperCase() + status.slice(1);
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    return div.innerHTML;
}

export function initJobsPage() {
    const container    = document.getElementById('jobs-table-container');
    const searchInput  = document.getElementById('jobs-search-input');
    const statusFilter = document.getElementById('jobs-status-filter');
    const refreshBtn   = document.getElementById('jobs-refresh-btn');
    const newBtn       = document.getElementById('jobs-new-btn');

    let allJobs = [];

    if (newBtn)     newBtn.addEventListener('click', () => router.goPipeline('new'));
    if (refreshBtn) refreshBtn.addEventListener('click', () => loadJobs());
    if (searchInput) searchInput.addEventListener('input', () => renderTable());
    if (statusFilter) statusFilter.addEventListener('change', () => renderTable());

    async function loadJobs() {
        if (!container) return;
        container.innerHTML = '<p class="projects-empty">Loading jobs...</p>';
        try {
            const res = await fetch(`${BACKEND}/jobs`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            allJobs = await res.json();
            allJobs.sort((a, b) => {
                if (!a.updated_at && !b.updated_at) return 0;
                if (!a.updated_at) return 1;
                if (!b.updated_at) return -1;
                return new Date(b.updated_at) - new Date(a.updated_at);
            });
            renderTable();
        } catch {
            container.innerHTML = '<p class="projects-empty">Could not load jobs (is the backend running?).</p>';
        }
    }

    function renderTable() {
        if (!container) return;
        const query = (searchInput?.value || '').trim().toLowerCase();
        const filter = statusFilter?.value || 'all';

        const filtered = allJobs.filter(job => {
            const name = (job.project_name || job.filename || job.job_id || '').toLowerCase();
            const matchesQuery = !query || name.includes(query) || job.job_id.toLowerCase().includes(query);
            if (!matchesQuery) return false;
            if (filter === 'all') return true;
            if (filter === 'failed') return job.status === 'failed' || job.status === 'cancelled';
            return job.status === filter;
        });

        if (!filtered.length) {
            container.innerHTML = '<p class="projects-empty">No matching jobs found.</p>';
            return;
        }

        const table = document.createElement('table');
        table.className = 'jobs-table';
        table.innerHTML = `
            <thead>
                <tr>
                    <th>Scene</th>
                    <th>Job Name</th>
                    <th>Pipeline</th>
                    <th>Status</th>
                    <th>Current Stage</th>
                    <th>Progress</th>
                    <th>Updated</th>
                    <th style="text-align:right;">Actions</th>
                </tr>
            </thead>
            <tbody></tbody>
        `;

        const tbody = table.querySelector('tbody');
        filtered.forEach(job => {
            const tr = document.createElement('tr');
            const displayName = escapeHtml(job.project_name || job.filename || job.job_id);
            const pipelineType = escapeHtml(inferPipelineType(job.completed_phases));
            const status = escapeHtml(job.status || 'uploaded');
            const statusLabel = escapeHtml(formatStatusLabel(job.status));
            const { stage, pct } = getStageAndProgress(job);
            const dateStr = escapeHtml(formatDate(job.updated_at));
            const phases = Array.isArray(job.completed_phases) ? job.completed_phases : [];
            const canRender = phases.includes(4) || phases.includes(5);

            const thumbHtml = job.thumbnail
                ? `<img class="job-thumb" src="${BACKEND}${job.thumbnail}" loading="lazy" alt="${displayName}" />`
                : THUMB_PLACEHOLDER_HTML;

            tr.innerHTML = `
                <td><div class="job-thumb-wrap">${thumbHtml}</div></td>
                <td>
                    <div class="job-name">${displayName}</div>
                    <div class="job-sub">${escapeHtml(job.job_id.slice(0, 12))}</div>
                </td>
                <td>${pipelineType}</td>
                <td><span class="project-status status-${status}">${statusLabel}</span></td>
                <td>${escapeHtml(stage)}</td>
                <td>
                    <div class="progress-mini">
                        <div class="progress-mini-bar"><div class="progress-mini-fill" style="width:${pct}%"></div></div>
                        <span class="job-date">${pct}%</span>
                    </div>
                </td>
                <td class="job-date">${dateStr}</td>
                <td>
                    <div class="table-actions-cell">
                        <button class="btn btn-ghost job-open-btn">Open</button>
                        ${canRender ? '<button class="btn btn-ghost job-render-btn">Renderer</button>' : ''}
                        <button class="btn btn-danger-ghost job-del-btn">Delete</button>
                    </div>
                </td>
            `;

            const img = tr.querySelector('img.job-thumb');
            if (img) {
                img.addEventListener('error', () => {
                    const wrap = tr.querySelector('.job-thumb-wrap');
                    if (wrap) wrap.innerHTML = THUMB_PLACEHOLDER_HTML;
                });
            }

            tr.querySelector('.job-open-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                router.goPipeline(job.job_id);
            });

            const renderBtn = tr.querySelector('.job-render-btn');
            if (renderBtn) {
                renderBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (phases.includes(5)) {
                        sessionStorage.setItem('vit_manifest_url', `${BACKEND}/jobs/${job.job_id}/vr-assets/manifest.json`);
                        router.goRenderer();
                    } else {
                        window.location.hash = `#/renderer?seg=${job.job_id}`;
                    }
                });
            }

            tr.querySelector('.job-del-btn').addEventListener('click', async (e) => {
                e.stopPropagation();
                const label = job.project_name || job.filename || job.job_id;
                if (!confirm(`Delete "${label}"? This cannot be undone.`)) return;
                try {
                    const delRes = await fetch(`${BACKEND}/jobs/${job.job_id}`, { method: 'DELETE' });
                    if (delRes.ok) loadJobs();
                } catch (err) {
                    console.error('Failed to delete job', err);
                }
            });

            tr.addEventListener('click', () => router.goPipeline(job.job_id));
            tbody.appendChild(tr);
        });

        container.innerHTML = '';
        container.appendChild(table);
    }

    window.addEventListener('route:jobs', () => loadJobs());
}

