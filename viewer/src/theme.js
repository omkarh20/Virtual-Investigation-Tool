/**
 * theme.js — Manages VoteSplat UI & 3D Renderer theme switching ('dark' | 'light').
 *
 * Themes:
 *   - 'dark'  : Dark Workstation (charcoal + deep teal + sea green)
 *   - 'light' : Light Studio (deep navy sidebar + cool white workspace + pastel cards)
 */

const THEME_STORAGE_KEY = 'vit_theme';
const VALID_THEMES = new Set(['dark', 'light']);

const SUN_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`;
const MOON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

export function getTheme() {
    try {
        const saved = localStorage.getItem(THEME_STORAGE_KEY);
        if (saved && VALID_THEMES.has(saved)) return saved;
    } catch {
        // Ignore storage errors (e.g. private mode)
    }
    return 'dark';
}

function syncThemeControls(theme) {
    const isLight = theme === 'light';

    // 1. Settings page theme option cards
    document.querySelectorAll('.theme-option-card[data-theme-choice]').forEach(card => {
        const active = card.dataset.themeChoice === theme;
        card.classList.toggle('active', active);
        card.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    // 2. Settings select dropdown (if present)
    const select = document.getElementById('setting-theme-select');
    if (select && select.value !== theme) {
        select.value = theme;
    }

    // 3. Sidebar quick theme toggle
    const sidebarBtn = document.getElementById('sidebar-theme-btn');
    if (sidebarBtn) {
        const iconSlot = sidebarBtn.querySelector('.theme-icon-slot');
        const labelSlot = sidebarBtn.querySelector('span:not(.theme-icon-slot)');
        if (iconSlot) iconSlot.innerHTML = isLight ? MOON_SVG : SUN_SVG;
        if (labelSlot) labelSlot.textContent = isLight ? 'Dark Theme' : 'Light Theme';
        sidebarBtn.title = isLight ? 'Switch to Dark Workstation theme' : 'Switch to Light Studio theme';
    }

    // 4. Renderer topbar quick theme toggle
    const rendererBtn = document.getElementById('renderer-theme-btn');
    if (rendererBtn) {
        rendererBtn.textContent = isLight ? 'Theme: Light' : 'Theme: Dark';
        rendererBtn.title = isLight ? 'Switch to Dark Workstation theme' : 'Switch to Light Studio theme';
    }
}

export function setTheme(theme) {
    const next = VALID_THEMES.has(theme) ? theme : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
        // Ignore storage errors
    }
    syncThemeControls(next);
    window.dispatchEvent(new CustomEvent('theme:change', { detail: { theme: next } }));
    return next;
}

export function toggleTheme() {
    return setTheme(getTheme() === 'light' ? 'dark' : 'light');
}

export function initTheme() {
    const initial = getTheme();
    document.documentElement.setAttribute('data-theme', initial);
    syncThemeControls(initial);

    // Wire Settings page cards
    document.querySelectorAll('.theme-option-card[data-theme-choice]').forEach(card => {
        card.addEventListener('click', () => {
            setTheme(card.dataset.themeChoice);
        });
    });

    // Wire Settings select (if present)
    const select = document.getElementById('setting-theme-select');
    if (select) {
        select.addEventListener('change', (e) => setTheme(e.target.value));
    }

    // Wire Sidebar quick toggle
    const sidebarBtn = document.getElementById('sidebar-theme-btn');
    if (sidebarBtn) {
        sidebarBtn.addEventListener('click', () => toggleTheme());
    }

    // Wire Renderer topbar quick toggle
    const rendererBtn = document.getElementById('renderer-theme-btn');
    if (rendererBtn) {
        rendererBtn.addEventListener('click', () => toggleTheme());
    }
}
