/**
 * router.js — Lightweight hash-based client-side router.
 *
 * Routes:
 *   #/               → Home page
 *   #/jobs           → Jobs management page
 *   #/pipeline/:id   → Pipeline config & progress page
 *   #/outputs        → Outputs browser & export page
 *   #/settings       → Client-side preferences page
 *   #/renderer       → 3D Renderer (lazy-initialised on first visit)
 */

const pages = {
    home:     document.getElementById('page-home'),
    jobs:     document.getElementById('page-jobs'),
    pipeline: document.getElementById('page-pipeline'),
    outputs:  document.getElementById('page-outputs'),
    settings: document.getElementById('page-settings'),
    renderer: document.getElementById('page-renderer'),
};

let rendererInitialised = false;
let initRendererFn = null;

function showPage(name) {
    for (const [key, el] of Object.entries(pages)) {
        if (el) el.classList.toggle('active', key === name);
    }

    // Update persistent sidebar active state
    const navTarget = name === 'pipeline' ? 'jobs' : name;
    document.querySelectorAll('.sidebar-link[data-route]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.route === navTarget);
    });

    // Give Renderer full viewport width by toggling body class
    document.body.classList.toggle('in-renderer', name === 'renderer');
}

function navigate(hash) {
    window.location.hash = hash;
}

function handleRoute() {
    const hash = window.location.hash || '#/';

    // ── Pipeline page: #/pipeline/<jobId>
    const pipelineMatch = hash.match(/^#\/pipeline\/(.+)$/);
    if (pipelineMatch) {
        const jobId = pipelineMatch[1];
        showPage('pipeline');
        window.dispatchEvent(new CustomEvent('route:pipeline', { detail: { jobId } }));
        return;
    }

    // ── Jobs page: #/jobs
    if (hash.startsWith('#/jobs')) {
        showPage('jobs');
        window.dispatchEvent(new CustomEvent('route:jobs'));
        return;
    }

    // ── Outputs page: #/outputs
    if (hash.startsWith('#/outputs')) {
        showPage('outputs');
        window.dispatchEvent(new CustomEvent('route:outputs'));
        return;
    }

    // ── Settings page: #/settings
    if (hash.startsWith('#/settings')) {
        showPage('settings');
        window.dispatchEvent(new CustomEvent('route:settings'));
        return;
    }

    // ── Renderer page: #/renderer
    if (hash.startsWith('#/renderer')) {
        showPage('renderer');
        if (!rendererInitialised && initRendererFn) {
            rendererInitialised = true;
            initRendererFn();
        }
        window.dispatchEvent(new CustomEvent('route:renderer', { detail: { hash } }));
        return;
    }

    // ── Home page: everything else (#/ or empty)
    showPage('home');
    window.dispatchEvent(new CustomEvent('route:home'));
}

export const router = {
    navigate,

    goHome()            { navigate('#/'); },
    goJobs()            { navigate('#/jobs'); },
    goPipeline(jobId)   { navigate(`#/pipeline/${jobId}`); },
    goOutputs()         { navigate('#/outputs'); },
    goSettings()        { navigate('#/settings'); },
    goRenderer()        { navigate('#/renderer'); },

    onRendererNeeded(fn) { initRendererFn = fn; },

    init() {
        window.addEventListener('hashchange', handleRoute);

        // Wire sidebar navigation buttons
        document.querySelectorAll('.sidebar-link[data-route]').forEach(btn => {
            btn.addEventListener('click', () => {
                const route = btn.dataset.route;
                if (route === 'home') this.goHome();
                else if (route === 'renderer') this.goRenderer();
                else if (route === 'jobs') this.goJobs();
                else if (route === 'outputs') this.goOutputs();
                else if (route === 'settings') this.goSettings();
            });
        });

        // Backward-compat: real ?manifest= query param → stash and go to renderer
        const params = new URLSearchParams(window.location.search);
        const manifest = params.get('manifest');
        if (manifest) {
            sessionStorage.setItem('vit_manifest_url', manifest);
            window.history.replaceState(null, '', window.location.pathname + '#/renderer');
            handleRoute();
            return;
        }

        handleRoute();
    },
};
