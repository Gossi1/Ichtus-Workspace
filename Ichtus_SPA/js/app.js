/* ============================================
   SPA MAIN APPLICATION
   Entry point and initialization
   ============================================ */

function updateFullscreenButton(isFullscreen) {
    const btn = document.getElementById('btn-global-fullscreen');
    if (!btn) return;
    if (isFullscreen) {
        btn.classList.add('active');
        btn.title = typeof __ === 'function' ? __('fullscreen_exit') : 'Volledig scherm verlaten';
    } else {
        btn.classList.remove('active');
        btn.title = typeof __ === 'function' ? __('fullscreen_enter') : 'Volledig scherm';
    }
}

// Global fullscreen toggle function (called from onclick attribute & F11)
window.toggleFullscreen = function() {
    const isLocalHost = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (window.__ICHTUS_DESKTOP__ && isLocalHost) {
        fetch('/api/window/fullscreen', { method: 'POST' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => updateFullscreenButton(!!data.fullscreen))
            .catch(() => {
                if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') {
                    window.__TAURI__.core.invoke('toggle_fullscreen')
                        .then(isFs => updateFullscreenButton(!!isFs))
                        .catch(err => console.warn('toggle_fullscreen failed:', err));
                }
            });
        return;
    }
    if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') {
        window.__TAURI__.core.invoke('toggle_fullscreen')
            .then(isFs => updateFullscreenButton(!!isFs))
            .catch(err => console.warn('toggle_fullscreen failed:', err));
        return;
    }
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(err => {
            console.log('Error enabling fullscreen: ' + err.message);
        });
    } else {
        if (document.exitFullscreen) document.exitFullscreen();
    }
};

// Bind F11 to toggle native fullscreen in Tauri desktop (and browser fallback)
window.addEventListener('keydown', (e) => {
    if (e.key === 'F11' || e.code === 'F11' || e.keyCode === 122) {
        e.preventDefault();
        e.stopPropagation();
        window.toggleFullscreen();
    }
}, { capture: true });

// Make modules globally available for onclick handlers
window.agendaModule = agendaModule;
window.checklistModule = checklistModule;
window.setlistModule = setlistModule;
window.patchbayModule = patchbayModule;
window.analyticsModule = analyticsModule;
window.router = router;

// Make NDI module globally available
window.ndiModule = ndiModule;

// Make Song ID Assigner module globally available
window.songidassignerModule = songidassignerModule;

// Keep fullscreenchange listener for updating button state (browser mode)
document.addEventListener('fullscreenchange', () => {
    updateFullscreenButton(!!document.fullscreenElement);
});

// Splash cleanup — alleen DOM verwijderen NA de CSS-animatie (1.6s)
// Het tonen/verbergen gebeurt volledig via CSS in <head>
window.hideSplash = function() {
    var splash = document.getElementById('splash-screen');
    if (!splash) return;

    // Luister naar animationend event (cleanste manier)
    function removeSplash() {
        if (splash && splash.parentNode) {
            splash.parentNode.removeChild(splash);
        }
    }

    splash.addEventListener('animationend', removeSplash, { once: true });

    // Fallback: als animationend om een reden niet afvuurt, verwijder na 2s
    setTimeout(removeSplash, 2000);
};

// Start splash cleanup — app.js is het laatste script
hideSplash();

// Apply sidebar visibility & Liquid Glass settings on page load
if (typeof settingsModule !== 'undefined') {
    settingsModule.loadSettings();
    settingsModule.applySidebarVisibility();
    settingsModule.applyLiquidGlass();
}

// Auto-connect to ProPresenter if credentials were saved previously.
// Runs silently; the rest of the app can then rely on the API being up.
if (typeof integrationModule !== 'undefined' && typeof integrationModule.autoConnectProPresenter === 'function') {
    integrationModule.autoConnectProPresenter();
}

// Start the background update checker (polls server for updates every 5 min)
if (window.updateChecker) {
    // Delay first check to let the app fully initialize
    setTimeout(function() { window.updateChecker.start(); }, 5000);
}

console.log('Ichtus Workspace SPA ready.');