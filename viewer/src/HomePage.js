/**
 * HomePage.js
 *
 * Handles the Home / Dashboard page logic:
 *   - "Start New Job" card → Navigates to pipeline with 'new' job_id
 *   - "Open Renderer" card → Navigates to 3D Renderer
 *   - "Job List" card → Scrolls smoothly to Recent Jobs
 *   - "Recent Jobs" table → Wired to GET /jobs with thumbnails, metadata, and delete
 */

import { router } from './router.js';

const host = window.location.hostname === 'localhost' ? '127.0.0.1' : window.location.hostname;
const BACKEND = `http://${host}:8000`;

const THUMB_PLACEHOLDER_SVG = `<span class="job-thumb-placeholder" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></span>`;

const TRASH_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;

function formatPipelineSummary(completedPhases = []) {
    if (!Array.isArray(completedPhases) || completedPhases.length === 0) {
        return 'Not started';
    }
    const maxPhase = Math.max(...completedPhases);
    const labels = {
        1: 'COLMAP',
        2: 'Dense',
        3: '3DGS',
        4: 'Segmented',
        5: 'VR Exported',
    };
    return `${completedPhases.length} phase${completedPhases.length > 1 ? 's' : ''} · ${labels[maxPhase] || `Phase ${maxPhase}`}`;
}

function formatDate(isoStr) {
    if (!isoStr) return '—';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
        ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    return div.innerHTML;
}

export function initHomePage() {
    const newBtn          = document.getElementById('home-new-btn');
    const skipBtn         = document.getElementById('home-skip-btn');
    const jobsBtn         = document.getElementById('home-jobs-btn');
    const refreshBtn      = document.getElementById('home-refresh-btn');
    const projectsList    = document.getElementById('home-projects-list');
    const projectsSection = document.getElementById('home-projects-section');

    const inputPly      = document.getElementById('home-input-ply');
    const uploadStatus  = document.getElementById('home-upload-status');

    if (newBtn) {
        newBtn.addEventListener('click', () => router.goPipeline('new'));
    }

    if (skipBtn) {
        skipBtn.addEventListener('click', () => router.goRenderer());
    }

    if (inputPly) {
        inputPly.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            if (!file.name.endsWith('.ply')) {
                alert('Only .ply files are supported!');
                return;
            }

            if (uploadStatus) {
                uploadStatus.innerText = `Uploading ${file.name}...`;
                uploadStatus.style.color = '#cbd5e1';
            }

            const formData = new FormData();
            formData.append('file', file);

            try {
                const res = await fetch(`${BACKEND}/mesh-ply`, {
                    method: 'POST',
                    body: formData
                });
                if (!res.ok) {
                    throw new Error('Upload failed');
                }
                const data = await res.json();
                if (data.job_id) {
                    if (uploadStatus) uploadStatus.innerText = '';
                    router.goPipeline(data.job_id);
                } else {
                    throw new Error('No job ID returned');
                }
            } catch (err) {
                console.error(err);
                if (uploadStatus) {
                    uploadStatus.innerText = `Upload failed: ${err.message}`;
                    uploadStatus.style.color = '#f87171';
                }
            }
        });
    }

    if (jobsBtn && projectsSection) {
        jobsBtn.addEventListener('click', () => {
            projectsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    }
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => loadProjects());
    }

    async function loadProjects() {
        if (!projectsList) return;
        projectsList.innerHTML = '<p class="projects-empty">Loading jobs...</p>';

        try {
            const res = await fetch(`${BACKEND}/jobs`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const jobs = await res.json();

            if (!jobs.length) {
                projectsList.innerHTML = '<p class="projects-empty">No saved jobs yet. Click "Start New Job" to begin.</p>';
                return;
            }

            // Sort most recently updated first when timestamps exist
            jobs.sort((a, b) => {
                if (!a.updated_at && !b.updated_at) return 0;
                if (!a.updated_at) return 1;
                if (!b.updated_at) return -1;
                return new Date(b.updated_at) - new Date(a.updated_at);
            });

            const table = document.createElement('div');
            table.className = 'jobs-table';
            table.innerHTML = `
                <div class="jobs-table-head">
                    <span></span>
                    <span>Project</span>
                    <span>Status</span>
                    <span class="col-date">Updated</span>
                    <span></span>
                </div>
            `;

            jobs.forEach(job => {
                const row = document.createElement('div');
                row.className = 'job-row';
                const displayName = escapeHtml(job.project_name || job.filename || job.job_id);
                const summary = escapeHtml(formatPipelineSummary(job.completed_phases));
                const status = escapeHtml(job.status || 'uploaded');
                const dateStr = escapeHtml(formatDate(job.updated_at));
                const thumbHtml = job.thumbnail
                    ? `<img class="job-thumb" src="${BACKEND}${job.thumbnail}" loading="lazy" alt="" />`
                    : THUMB_PLACEHOLDER_SVG;

                row.innerHTML = `
                    <div class="job-thumb-wrap">${thumbHtml}</div>
                    <div class="job-info">
                        <div class="job-name">${displayName}</div>
                        <div class="job-meta">${summary}</div>
                    </div>
                    <span class="project-status status-${status}">${status}</span>
                    <span class="job-date">${dateStr}</span>
                    <button class="delete-job-btn" title="Delete Project" aria-label="Delete ${displayName}">
                        ${TRASH_SVG}
                    </button>
                `;

                const img = row.querySelector('img.job-thumb');
                if (img) {
                    img.addEventListener('error', () => {
                        const wrap = row.querySelector('.job-thumb-wrap');
                        if (wrap) wrap.innerHTML = THUMB_PLACEHOLDER_SVG;
                    });
                }

                const delBtn = row.querySelector('.delete-job-btn');
                delBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const label = job.project_name || job.filename || job.job_id;
                    if (!confirm(`Are you sure you want to delete "${label}"? This cannot be undone.`)) return;
                    try {
                        const delRes = await fetch(`${BACKEND}/jobs/${job.job_id}`, { method: 'DELETE' });
                        if (delRes.ok) {
                            loadProjects();
                        }
                    } catch (err) {
                        console.error('Failed to delete', err);
                    }
                });

                row.addEventListener('click', () => {
                    router.goPipeline(job.job_id);
                });

                table.appendChild(row);
            });

            projectsList.innerHTML = '';
            projectsList.appendChild(table);
        } catch {
            projectsList.innerHTML = '<p class="projects-empty">Could not load projects (is the backend running?).</p>';
        }
    }

    window.addEventListener('route:home', () => loadProjects());
    loadProjects();
}
