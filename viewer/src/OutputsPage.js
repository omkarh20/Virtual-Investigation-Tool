/**
 * OutputsPage.js
 *
 * Dedicated Outputs browser (#/outputs):
 *   - Lists jobs with generated outputs from GET /jobs
 *   - Filter by name/ID or output phase (3DGS, Segmented, VR Export)
 *   - Direct download links for generated PLYs, segmentation ZIPs, and engine bundles
 *   - Lazy-loads GET /jobs/{id}/tree when expanding a job's file explorer
 */

import { router } from './router.js';

const BACKEND = `http://${window.location.hostname}:8000`;

const THUMB_PLACEHOLDER_HTML = `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--text-muted);"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></div>`;

const PHASE_LABELS = {
    1: 'COLMAP',
    2: 'Dense',
    3: '3DGS',
    4: 'Segmented',
    5: 'VR Export',
};

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    return div.innerHTML;
}

function buildTreeHtml(node) {
    if (!node) return '';
    if (node.type === 'file') {
        const sizeStr = typeof node.size === 'number'
            ? ` <span style="color:var(--text-muted);font-size:0.72rem;">(${(node.size / (1024 * 1024)).toFixed(2)} MB)</span>`
            : '';
        return `<li><span class="tree-file">${escapeHtml(node.name)}${sizeStr}</span></li>`;
    }
    const children = Array.isArray(node.children) ? node.children.map(buildTreeHtml).join('') : '';
    return `<li><details><summary class="tree-folder">${escapeHtml(node.name)}</summary><ul>${children}</ul></details></li>`;
}

export function initOutputsPage() {
    const container   = document.getElementById('outputs-container');
    const searchInput = document.getElementById('outputs-search-input');
    const phaseFilter = document.getElementById('outputs-phase-filter');
    const refreshBtn  = document.getElementById('outputs-refresh-btn');
    const newBtn      = document.getElementById('outputs-new-btn');

    let outputJobs = [];

    if (newBtn)      newBtn.addEventListener('click', () => router.goPipeline('new'));
    if (refreshBtn)  refreshBtn.addEventListener('click', () => loadOutputs());
    if (searchInput) searchInput.addEventListener('input', () => renderCards());
    if (phaseFilter) phaseFilter.addEventListener('change', () => renderCards());

    async function loadOutputs() {
        if (!container) return;
        container.innerHTML = '<div class="panel-card"><p class="projects-empty">Loading outputs...</p></div>';

        try {
            const res = await fetch(`${BACKEND}/jobs`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const jobs = await res.json();

            outputJobs = jobs.filter(j => {
                const phases = Array.isArray(j.completed_phases) ? j.completed_phases : [];
                return phases.length > 0 || j.status === 'done';
            });

            outputJobs.sort((a, b) => {
                if (!a.updated_at && !b.updated_at) return 0;
                if (!a.updated_at) return 1;
                if (!b.updated_at) return -1;
                return new Date(b.updated_at) - new Date(a.updated_at);
            });

            renderCards();
        } catch {
            container.innerHTML = '<div class="panel-card"><p class="projects-empty">Could not load outputs (is the backend running?).</p></div>';
        }
    }

    function renderCards() {
        if (!container) return;
        const query = (searchInput?.value || '').trim().toLowerCase();
        const filter = phaseFilter?.value || 'all';

        const filtered = outputJobs.filter(job => {
            const name = (job.project_name || job.filename || job.job_id || '').toLowerCase();
            if (query && !name.includes(query) && !job.job_id.toLowerCase().includes(query)) {
                return false;
            }
            const phases = Array.isArray(job.completed_phases) ? job.completed_phases : [];
            if (filter === 'seg') return phases.includes(4);
            if (filter === 'vr') return phases.includes(5);
            if (filter === '3dgs') return phases.includes(3);
            return true;
        });

        if (!filtered.length) {
            container.innerHTML = '<div class="panel-card"><p class="projects-empty">No generated outputs match your filter.</p></div>';
            return;
        }

        const grid = document.createElement('div');
        grid.className = 'outputs-grid';

        filtered.forEach((job, idx) => {
            const card = document.createElement('article');
            card.className = 'output-card';

            const displayName = escapeHtml(job.project_name || job.filename || job.job_id);
            const phases = Array.isArray(job.completed_phases) ? [...job.completed_phases].sort((a, b) => a - b) : [];
            const mediaHtml = job.thumbnail
                ? `<img src="${BACKEND}${job.thumbnail}" loading="lazy" alt="${displayName}" />`
                : THUMB_PLACEHOLDER_HTML;
            const status = escapeHtml(job.status || 'done');
            const statusLabel = status === 'done' ? 'Completed' : status.charAt(0).toUpperCase() + status.slice(1);

            const pillsHtml = phases
                .map(p => `<span class="output-phase-pill">${escapeHtml(PHASE_LABELS[p] || `Phase ${p}`)}</span>`)
                .join('');

            const hasSeg = phases.includes(4);
            const hasVr  = phases.includes(5);
            const has3dgs = phases.includes(3);

            card.innerHTML = `
                <div class="output-card-media">
                    ${mediaHtml}
                    <span class="project-status status-${status} output-card-badge">${statusLabel}</span>
                </div>
                <div class="output-card-body">
                    <div>
                        <h2 class="output-card-title">${displayName}</h2>
                        <p class="output-card-sub">ID: ${escapeHtml(job.job_id.slice(0, 12))}</p>
                    </div>
                    <div class="output-phase-pills">${pillsHtml}</div>
                    <div class="output-card-actions">
                        ${(hasSeg || hasVr) ? `<button class="btn btn-primary out-render-btn">Open in Renderer</button>` : ''}
                        ${hasSeg ? `<a class="btn btn-secondary" href="${BACKEND}/download/${job.job_id}/4" target="_blank">Labelled PLY</a>` : ''}
                        ${hasSeg ? `<a class="btn btn-secondary" href="${BACKEND}/download/${job.job_id}/segmentation-zip" target="_blank">Seg ZIP</a>` : ''}
                        ${hasVr ? `<a class="btn btn-secondary" href="${BACKEND}/jobs/${job.job_id}/export-engine" target="_blank">Engine Bundle</a>` : ''}
                        ${(!hasSeg && has3dgs) ? `<a class="btn btn-secondary" href="${BACKEND}/download/${job.job_id}/3" target="_blank">3DGS Splat</a>` : ''}
                        <button class="btn btn-ghost out-job-btn">Job Details</button>
                    </div>
                </div>
                <details class="output-files-details">
                    <summary>Generated Files</summary>
                    <div class="output-files-tree project-tree">Loading file tree...</div>
                </details>
            `;

            const img = card.querySelector('.output-card-media img');
            if (img) {
                img.addEventListener('error', () => {
                    const media = card.querySelector('.output-card-media');
                    if (media) {
                        img.remove();
                        media.insertAdjacentHTML('afterbegin', THUMB_PLACEHOLDER_HTML);
                    }
                });
            }

            const renderBtn = card.querySelector('.out-render-btn');
            if (renderBtn) {
                renderBtn.addEventListener('click', () => {
                    if (hasVr) {
                        sessionStorage.setItem('vit_manifest_url', `${BACKEND}/jobs/${job.job_id}/vr-assets/manifest.json`);
                        router.goRenderer();
                    } else {
                        window.location.hash = `#/renderer?seg=${job.job_id}`;
                    }
                });
            }

            const jobBtn = card.querySelector('.out-job-btn');
            if (jobBtn) {
                jobBtn.addEventListener('click', () => router.goPipeline(job.job_id));
            }

            const details = card.querySelector('.output-files-details');
            const treeEl  = card.querySelector('.output-files-tree');
            let treeLoaded = false;
            details.addEventListener('toggle', async () => {
                if (!details.open || treeLoaded) return;
                treeLoaded = true;
                try {
                    const tRes = await fetch(`${BACKEND}/jobs/${job.job_id}/tree`);
                    if (!tRes.ok) throw new Error('Tree unavailable');
                    const treeData = await tRes.json();
                    treeEl.innerHTML = `<ul>${buildTreeHtml(treeData)}</ul>`;
                } catch {
                    treeEl.textContent = 'Could not load file tree.';
                }
            });

            grid.appendChild(card);
        });

        container.innerHTML = '';
        container.appendChild(grid);
    }

    window.addEventListener('route:outputs', () => loadOutputs());
}

