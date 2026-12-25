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

// Initialize local profiles (loads active profile's dashboard + preferences from Host)
if (typeof profilesModule !== 'undefined' && typeof profilesModule.init === 'function') {
    profilesModule.init();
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

// Sidebar Notifications Popover
window.ichtusNotifications = (function () {
    const items = [];
    let unread = 0;

    function formatTime(d) {
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function updateBadge() {
        const badge = document.getElementById('badge-notifications');
        const headerDot = document.getElementById('dash-notif-dot');
        if (badge) {
            if (unread > 0) {
                badge.textContent = unread > 9 ? '9+' : String(unread);
                badge.classList.remove('hidden');
            } else {
                badge.textContent = '';
                badge.classList.add('hidden');
            }
        }
        if (headerDot) {
            headerDot.classList.toggle('hidden', unread <= 0);
        }
    }

    function render() {
        const list = document.getElementById('notifications-pop-list');
        if (!list) return;
        list.innerHTML = '';
        if (items.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'notifications-empty';
            empty.textContent = 'Geen nieuwe meldingen';
            list.appendChild(empty);
            return;
        }
        items.forEach(item => {
            const row = document.createElement('div');
            row.className = 'notifications-item' + (item.onClick ? ' clickable' : '');
            const top = document.createElement('div');
            top.className = 'notifications-item-top';
            const title = document.createElement('span');
            title.className = 'notifications-item-title';
            title.textContent = item.title;
            const time = document.createElement('span');
            time.className = 'notifications-item-time';
            time.textContent = item.time;
            top.appendChild(title);
            top.appendChild(time);
            row.appendChild(top);
            if (item.body) {
                const body = document.createElement('div');
                body.className = 'notifications-item-body';
                body.textContent = item.body;
                row.appendChild(body);
            }
            if (item.onClick) {
                row.addEventListener('click', () => {
                    close();
                    item.onClick();
                });
            }
            list.appendChild(row);
        });
    }

    function push(title, body, onClick) {
        items.unshift({
            title: String(title || 'Melding'),
            body: body ? String(body) : '',
            time: formatTime(new Date()),
            onClick: typeof onClick === 'function' ? onClick : null
        });
        if (items.length > 25) items.pop();
        unread += 1;
        updateBadge();
        render();
    }

    function close() {
        const pop = document.getElementById('notifications-popover');
        const navItem = document.getElementById('nav-notifications-item');
        const headerBtn = document.getElementById('dash-notifications-btn');
        if (pop) {
            pop.classList.add('hidden');
            pop.classList.remove('from-header');
            pop.style.top = '';
            pop.style.right = '';
            pop.style.left = '';
            pop.style.bottom = '';
        }
        if (navItem) navItem.classList.remove('active');
        if (headerBtn) headerBtn.classList.remove('active');
    }

    function toggle(ev, anchorEl) {
        if (ev) ev.stopPropagation();
        const pop = document.getElementById('notifications-popover');
        const navItem = document.getElementById('nav-notifications-item');
        const headerBtn = document.getElementById('dash-notifications-btn');
        if (!pop) return;
        const willOpen = pop.classList.contains('hidden');
        if (willOpen) {
            unread = 0;
            updateBadge();
            render();
            if (anchorEl && anchorEl.id === 'dash-notifications-btn') {
                const r = anchorEl.getBoundingClientRect();
                pop.classList.add('from-header');
                pop.style.top = `${Math.round(r.bottom + 10)}px`;
                pop.style.right = `${Math.max(12, Math.round(window.innerWidth - r.right))}px`;
                pop.style.left = 'auto';
                pop.style.bottom = 'auto';
                if (headerBtn) headerBtn.classList.add('active');
            } else {
                pop.classList.remove('from-header');
                pop.style.top = '';
                pop.style.right = '';
                pop.style.left = '';
                pop.style.bottom = '';
                if (navItem) navItem.classList.add('active');
            }
            pop.classList.remove('hidden');
        } else {
            close();
        }
    }

    function clear() {
        items.length = 0;
        unread = 0;
        updateBadge();
        render();
    }

    document.addEventListener('click', (e) => {
        const pop = document.getElementById('notifications-popover');
        const navItem = document.getElementById('nav-notifications-item');
        const headerBtn = document.getElementById('dash-notifications-btn');
        if (!pop || pop.classList.contains('hidden')) return;
        if (!pop.contains(e.target) && (!navItem || !navItem.contains(e.target)) && (!headerBtn || !headerBtn.contains(e.target))) {
            close();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') close();
    });

    return { toggle, close, push, clear };
})();