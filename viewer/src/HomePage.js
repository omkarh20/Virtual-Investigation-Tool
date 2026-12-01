/**
 * HomePage.js
 *
 * VoteSplat Home Workspace:
 *   - 3 Primary Action Cards (Open Renderer, Job List, Start New Job)
 *   - Recent Jobs table (4–5 most recent real jobs from GET /jobs)
 *   - Local System Status bar (real data from GET /health and GET /jobs)
 */

import { router } from './router.js';

const BACKEND = `http://${window.location.hostname}:8000`;

const THUMB_PLACEHOLDER_HTML = `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--text-muted);"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></div>`;

const TRASH_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;

function inferPipelineType(completedPhases = []) {
    if (!Array.isArray(completedPhases) || completedPhases.length === 0) {
        return 'Reconstruction';
    }
    const hasRecon = completedPhases.some(p => p <= 3);
    const hasSeg = completedPhases.includes(4);
    const hasVr = completedPhases.includes(5);
    if (hasRecon && hasSeg) return 'Reconstruction + Seg';
    if (hasSeg && !hasRecon) return 'Segmentation';
    if (hasVr && !hasSeg) return 'VR Export';
    return 'Reconstruction';
}

function formatDate(isoStr) {
    if (!isoStr) return '—';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
        ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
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

export function initHomePage() {
    const newBtn        = document.getElementById('home-new-btn');
    const skipBtn       = document.getElementById('home-skip-btn');
    const jobsBtn       = document.getElementById('home-jobs-btn');
    const viewAllBtn    = document.getElementById('home-view-all-btn');
    const refreshBtn    = document.getElementById('home-refresh-btn');
    const projectsList  = document.getElementById('home-projects-list');

    const backendDot    = document.getElementById('sys-backend-dot');
    const backendText   = document.getElementById('sys-backend-text');
    const activeJobsEl  = document.getElementById('sys-active-jobs');
    const totalJobsEl   = document.getElementById('sys-total-jobs');

    if (newBtn)     newBtn.addEventListener('click', () => router.goPipeline('new'));
    if (skipBtn)    skipBtn.addEventListener('click', () => router.goRenderer());
    if (jobsBtn)    jobsBtn.addEventListener('click', () => router.goJobs());
    if (viewAllBtn) viewAllBtn.addEventListener('click', () => router.goJobs());
    if (refreshBtn) refreshBtn.addEventListener('click', () => refreshHome());

    async function checkSystemHealth() {
        try {
            const res = await fetch(`${BACKEND}/health`);
            if (!res.ok) throw new Error('offline');
            const data = await res.json();
            if (backendDot) backendDot.className = 'status-dot online';
            if (backendText) backendText.textContent = `Connected (${data.version || 'v0.1'})`;
        } catch {
            if (backendDot) backendDot.className = 'status-dot offline';
            if (backendText) backendText.textContent = 'Disconnected';
        }
    }

    async function loadRecentJobs() {
        if (!projectsList) return;
        projectsList.innerHTML = '<p class="projects-empty">Loading jobs...</p>';

        try {
            const res = await fetch(`${BACKEND}/jobs`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const jobs = await res.json();

            const activeCount = jobs.filter(j => j.status === 'running').length;
            if (activeJobsEl) activeJobsEl.textContent = String(activeCount);
            if (totalJobsEl)  totalJobsEl.textContent = String(jobs.length);

            if (!jobs.length) {
                projectsList.innerHTML = '<p class="projects-empty">No saved jobs yet. Click "Start New Job" to begin.</p>';
                return;
            }

            jobs.sort((a, b) => {
                if (!a.updated_at && !b.updated_at) return 0;
                if (!a.updated_at) return 1;
                if (!b.updated_at) return -1;
                return new Date(b.updated_at) - new Date(a.updated_at);
            });

            const recent = jobs.slice(0, 5);
            const table = document.createElement('table');
            table.className = 'jobs-table';
            table.innerHTML = `
                <thead>
                    <tr>
                        <th>Scene</th>
                        <th>Job Name</th>
                        <th>Pipeline</th>
                        <th>Status</th>
                        <th>Last Updated</th>
                        <th></th>
                    </tr>
                </thead>
                <tbody></tbody>
            `;

            const tbody = table.querySelector('tbody');
            recent.forEach((job, idx) => {
                const tr = document.createElement('tr');
                const displayName = escapeHtml(job.project_name || job.filename || job.job_id);
                const shortId = escapeHtml(job.job_id.slice(0, 8));
                const pipelineType = escapeHtml(inferPipelineType(job.completed_phases));
                const status = escapeHtml(job.status || 'uploaded');
                const statusLabel = escapeHtml(formatStatusLabel(job.status));
                const dateStr = escapeHtml(formatDate(job.updated_at));
                const thumbHtml = job.thumbnail
                    ? `<img class="job-thumb" src="${BACKEND}${job.thumbnail}" loading="lazy" alt="${displayName}" />`
                    : THUMB_PLACEHOLDER_HTML;

                tr.innerHTML = `
                    <td>
                        <div class="job-thumb-wrap">${thumbHtml}</div>
                    </td>
                    <td>
                        <div class="job-name">${displayName}</div>
                        <div class="job-sub">${shortId}</div>
                    </td>
                    <td>${pipelineType}</td>
                    <td><span class="project-status status-${status}">${statusLabel}</span></td>
                    <td class="job-date">${dateStr}</td>
                    <td style="text-align:right;">
                        <button class="delete-job-btn" title="Delete Job" aria-label="Delete ${displayName}">
                            ${TRASH_SVG}
                        </button>
                    </td>
                `;

                const img = tr.querySelector('img.job-thumb');
                if (img) {
                    img.addEventListener('error', () => {
                        const wrap = tr.querySelector('.job-thumb-wrap');
                        if (wrap) wrap.innerHTML = THUMB_PLACEHOLDER_HTML;
                    });
                }

                const delBtn = tr.querySelector('.delete-job-btn');
                delBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const label = job.project_name || job.filename || job.job_id;
                    if (!confirm(`Delete "${label}"? This cannot be undone.`)) return;
                    try {
                        const delRes = await fetch(`${BACKEND}/jobs/${job.job_id}`, { method: 'DELETE' });
                        if (delRes.ok) refreshHome();
                    } catch (err) {
                        console.error('Failed to delete', err);
                    }
                });

                tr.addEventListener('click', () => router.goPipeline(job.job_id));
                tbody.appendChild(tr);
            });

            projectsList.innerHTML = '';
            projectsList.appendChild(table);
        } catch {
            if (activeJobsEl) activeJobsEl.textContent = '—';
            if (totalJobsEl)  totalJobsEl.textContent = '—';
            projectsList.innerHTML = '<p class="projects-empty">Could not load jobs (is the backend running?).</p>';
        }
    }

    function refreshHome() {
        checkSystemHealth();
        loadRecentJobs();
    }

    window.addEventListener('route:home', () => refreshHome());
    refreshHome();
}
