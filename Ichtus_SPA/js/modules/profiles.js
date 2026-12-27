/* ==========================================================================
   LOCAL ACCOUNTS & AUTHENTICATION MODULE (Option 2)
   Full local accounts with Argon2 password hashing, server-side session
   tokens, Admin/User roles, and automatic Dashboard + Personal Preferences sync.
   Exported as both `window.authModule` and `window.profilesModule` for
   backward-compatible hook calls across dashboard.js, settings.js, sidebar.js.
   ========================================================================== */

const authModule = (() => {
    const STORAGE_TOKEN = 'ichtus_auth_token';

    // Personal preference keys inside `ichtus_settings` that follow a user's account.
    // Machine/booth-specific keys (proPresenterIp, proPresenterPort, proPresenterPassword,
    // calendarIcsUrl, offlineMode, ndiAutoDiscovery) remain per-device.
    const PERSONAL_SETTING_KEYS = [
        'language',
        'clockFormat',
        'dateFormat',
        'liquidGlass',
        'windowBackdrop',
        'ndiPreviewQuality',
        'showDebugPanel',
        'sidebarApps',
        'defaultView',
        'notificationSound',
        'compactMode',
    ];

    const AVATAR_COLORS = [
        '#f47920', // Ichtus Orange
        '#3b82f6', // Blue
        '#10b981', // Emerald
        '#8b5cf6', // Violet
        '#ec4899', // Pink
        '#eab308', // Amber
        '#06b6d4', // Cyan
        '#ef4444', // Red
    ];

    const AVATAR_ICONS = [
        { value: '', label: 'Initials' },
        { value: '🎛️', label: 'Audio / Mixer' },
        { value: '🎸', label: 'Worship' },
        { value: '🎤', label: 'Vocals' },
        { value: '🎬', label: 'Beamer / Media' },
        { value: '💡', label: 'Lighting' },
        { value: '🎥', label: 'Livestream' },
        { value: '🎹', label: 'Keys' },
        { value: '🥁', label: 'Drums' },
        { value: '⚡', label: 'Tech' },
        { value: '🙏', label: 'Ministry' },
        { value: '⭐', label: 'Star' },
    ];

    function hslToHex(h, s = 82, l = 52) {
        const sat = s / 100;
        const light = l / 100;
        const a = sat * Math.min(light, 1 - light);
        const f = (n) => {
            const k = (n + h / 30) % 12;
            const col = light - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
            return Math.round(255 * col).toString(16).padStart(2, '0');
        };
        return `#${f(0)}${f(8)}${f(4)}`;
    }

    function hexToHue(hex) {
        const clean = String(hex || '#f47920').replace('#', '');
        if (clean.length !== 6) return 24;
        const r = parseInt(clean.slice(0, 2), 16) / 255;
        const g = parseInt(clean.slice(2, 4), 16) / 255;
        const b = parseInt(clean.slice(4, 6), 16) / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const d = max - min;
        if (d === 0) return 0;
        let h = 0;
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h = Math.round(h * 60);
        return h < 0 ? h + 360 : h;
    }

    function renderAvatarContent(el, user) {
        if (!el) return;
        el.innerHTML = '';
        el.classList.remove('is-emoji-avatar');
        if (!user) {
            el.textContent = '★';
            el.style.backgroundColor = '';
            return;
        }
        const name = user.displayName || user.username;
        const av = user.avatar || '';
        el.style.backgroundColor = user.color || '#f47920';
        if (av.startsWith('data:image/')) {
            const img = document.createElement('img');
            img.src = av;
            img.alt = name;
            el.appendChild(img);
        } else if (av) {
            el.textContent = av;
            el.classList.add('is-emoji-avatar');
        } else {
            el.textContent = getInitials(name);
        }
    }

    function resizeImageToDataUrl(file, size = 192) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(new Error('Kon afbeelding niet lezen.'));
            reader.onload = () => {
                const img = new Image();
                img.onerror = () => reject(new Error('Ongeldige afbeelding.'));
                img.onload = () => {
                    const canvas = document.createElement('canvas');
                    canvas.width = size;
                    canvas.height = size;
                    const ctx = canvas.getContext('2d');
                    const minDim = Math.min(img.width, img.height);
                    const sx = (img.width - minDim) / 2;
                    const sy = (img.height - minDim) / 2;
                    ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
                    resolve(canvas.toDataURL('image/jpeg', 0.85));
                };
                img.src = reader.result;
            };
            reader.readAsDataURL(file);
        });
    }

    let currentUser = null;
    let cachedLoginUsers = [];
    let _initialized = false;
    let _isApplying = false;
    let _saveTimer = null;
    let _gateEl = null;
    let _modalEl = null;

    // ── Helpers ──────────────────────────────────────────────────────────────

    function getToken() {
        try { return localStorage.getItem(STORAGE_TOKEN) || ''; } catch (_) { return ''; }
    }

    function setToken(token) {
        try {
            if (token) localStorage.setItem(STORAGE_TOKEN, token);
            else localStorage.removeItem(STORAGE_TOKEN);
        } catch (_) {}
    }

    function authHeaders(extra = {}) {
        const headers = { ...extra };
        const tok = getToken();
        if (tok) headers['Authorization'] = 'Bearer ' + tok;
        return headers;
    }

    async function parseJsonSafe(res) {
        const text = await res.text();
        if (!text) return null;
        try { return JSON.parse(text); } catch (_) { return null; }
    }

    function getInitials(name) {
        const cleaned = String(name || '').trim();
        if (!cleaned) return '?';
        const parts = cleaned.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
            return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
        }
        return cleaned.slice(0, 2).toUpperCase();
    }

    function readJsonStorage(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallback;
        } catch (_) {
            return fallback;
        }
    }

    function writeJsonStorage(key, value) {
        try {
            if (value === undefined || value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, JSON.stringify(value));
        } catch (_) {}
    }

    function showToast(message) {
        let toast = document.getElementById('bento-profile-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'bento-profile-toast';
            toast.className = 'bento-toast';
            const dot = document.createElement('span');
            dot.className = 'bento-toast-dot';
            const msg = document.createElement('span');
            msg.id = 'bento-profile-toast-msg';
            toast.appendChild(dot);
            toast.appendChild(msg);
            document.body.appendChild(toast);
        }
        const msgEl = document.getElementById('bento-profile-toast-msg');
        if (msgEl) msgEl.textContent = message;
        toast.classList.add('visible');
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => toast.classList.remove('visible'), 2200);
    }

    // ── Capture & Apply Dashboard + Personal Preferences ─────────────────────

    function captureDashboardState() {
        return {
            activeLayout: localStorage.getItem('ichtus_active_layout') || '__default__',
            layouts: readJsonStorage('ichtus_dashboard_layouts', {}),
            order: readJsonStorage('ichtus_dashboard_widget_order', null),
            positions: readJsonStorage('ichtus_dashboard_widget_positions', {}),
            sizes: readJsonStorage('ichtus_dashboard_widget_sizes', {}),
            zooms: readJsonStorage('ichtus_dashboard_widget_zoom', {}),
        };
    }

    function capturePersonalPreferences() {
        const allSettings = readJsonStorage('ichtus_settings', {});
        const prefs = {};
        PERSONAL_SETTING_KEYS.forEach(key => {
            if (allSettings[key] !== undefined) {
                prefs[key] = allSettings[key];
            } else if (typeof settingsModule !== 'undefined' && settingsModule.defaults && settingsModule.defaults[key] !== undefined) {
                prefs[key] = JSON.parse(JSON.stringify(settingsModule.defaults[key]));
            }
        });
        prefs.sidebarCollapsed = localStorage.getItem('ichtus_sidebar_collapsed') === 'true';
        return prefs;
    }

    function applyDashboardState(dash) {
        const d = (dash && typeof dash === 'object') ? dash : {};
        localStorage.setItem('ichtus_active_layout', d.activeLayout || '__default__');
        writeJsonStorage('ichtus_dashboard_layouts', d.layouts && typeof d.layouts === 'object' ? d.layouts : {});
        if (Array.isArray(d.order)) {
            writeJsonStorage('ichtus_dashboard_widget_order', d.order);
        } else {
            localStorage.removeItem('ichtus_dashboard_widget_order');
        }
        writeJsonStorage('ichtus_dashboard_widget_positions', d.positions && typeof d.positions === 'object' ? d.positions : {});
        writeJsonStorage('ichtus_dashboard_widget_sizes', d.sizes && typeof d.sizes === 'object' ? d.sizes : {});
        writeJsonStorage('ichtus_dashboard_widget_zoom', d.zooms && typeof d.zooms === 'object' ? d.zooms : {});

        if (typeof dashboardModule !== 'undefined') {
            const dashView = document.getElementById('view-dashboard');
            const isDashVisible = !!(dashView && dashView.classList.contains('active'));
            if (isDashVisible) {
                try {
                    const activeLayout = dashboardModule.getActiveLayoutName();
                    dashboardModule.applyLayout(activeLayout);
                    dashboardModule._restoreWidgetSizes();
                    dashboardModule._restoreWidgetZoom();
                    dashboardModule.populateLayoutSelector();
                    dashboardModule._updateRowHeight();
                } catch (err) {
                    console.warn('[AUTH] Dashboard apply warning:', err);
                }
            } else {
                // Defer full layout application until #view-dashboard is actually visible
                // so grid.getBoundingClientRect() has real dimensions.
                dashboardModule.initialized = false;
            }
        }
    }

    function applyPersonalPreferences(prefs) {
        const p = (prefs && typeof prefs === 'object') ? prefs : {};
        const currentSettings = readJsonStorage('ichtus_settings', {});
        const defaults = (typeof settingsModule !== 'undefined' && settingsModule.defaults)
            ? settingsModule.defaults
            : {};

        const prevLang = currentSettings.language || defaults.language || 'nl';

        PERSONAL_SETTING_KEYS.forEach(key => {
            if (p[key] !== undefined) {
                currentSettings[key] = p[key];
            } else if (defaults[key] !== undefined) {
                currentSettings[key] = JSON.parse(JSON.stringify(defaults[key]));
            }
        });

        writeJsonStorage('ichtus_settings', currentSettings);

        const collapsed = !!p.sidebarCollapsed;
        localStorage.setItem('ichtus_sidebar_collapsed', collapsed ? 'true' : 'false');
        const sidebar = document.getElementById('ichtus-sidebar');
        if (sidebar) {
            sidebar.classList.toggle('collapsed', collapsed);
            document.body.classList.toggle('sidebar-collapsed', collapsed);
        }

        if (typeof settingsModule !== 'undefined') {
            settingsModule.loadSettings();
            settingsModule.applySettings();
            if (typeof router !== 'undefined' && router.currentView === 'settings') {
                settingsModule.render();
            }
        }

        const nextLang = currentSettings.language || 'nl';
        if (nextLang !== prevLang && typeof i18n !== 'undefined') {
            if (typeof i18n.setLang === 'function') i18n.setLang(nextLang);
            if (typeof i18n.applyTranslations === 'function') i18n.applyTranslations();
        }
    }

    function applyUserSession(user) {
        currentUser = user;
        document.documentElement.dataset.userRole = user ? (user.role || 'user') : '';
        updateChromeUI();

        if (typeof permissions !== 'undefined' && typeof permissions.applyAllLocks === 'function') {
            permissions.applyAllLocks();
        }

        if (!user) return;

        _isApplying = true;
        try {
            applyPersonalPreferences(user.preferences);
            applyDashboardState(user.dashboard);
        } finally {
            _isApplying = false;
        }
    }

    // ── Auto-save Dashboard & Preferences to /api/auth/me ────────────────────

    async function persistMeNow() {
        if (_isApplying || !currentUser) return;
        const dashboard = captureDashboardState();
        const preferences = capturePersonalPreferences();
        currentUser.dashboard = dashboard;
        currentUser.preferences = preferences;

        try {
            const res = await fetch('/api/auth/me', {
                method: 'PUT',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                keepalive: true,
                body: JSON.stringify({ dashboard, preferences }),
            });
            if (res.status === 401) {
                // Session expired — prompt login
                setToken('');
                currentUser = null;
                showAuthGate('login');
                return;
            }
            const data = await parseJsonSafe(res);
            if (res.ok && data && data.user) {
                currentUser = data.user;
            }
        } catch (err) {
            console.warn('[AUTH] Auto-save failed:', err.message);
        }
    }

    function scheduleSave() {
        if (_isApplying || !currentUser) return;
        if (_saveTimer) clearTimeout(_saveTimer);
        _saveTimer = setTimeout(() => {
            _saveTimer = null;
            persistMeNow();
        }, 700);
    }

    function notifyDashboardChanged() { scheduleSave(); }
    function notifyPreferencesChanged() { scheduleSave(); }

    function flushSave() {
        if (_saveTimer) {
            clearTimeout(_saveTimer);
            _saveTimer = null;
        }
        return persistMeNow();
    }

    // ── Sidebar, Greeting & Top-Right Avatar Sync ────────────────────────────

    function updateChromeUI() {
        const avatarEl = document.getElementById('sidebar-profile-avatar');
        const nameEl = document.getElementById('sidebar-profile-name');
        const subEl = document.querySelector('#nav-profile-item .sidebar-profile-sub');
        const linkEl = document.getElementById('sidebar-profile-btn');
        const logoutItem = document.getElementById('nav-logout-item');
        const greetingEl = document.getElementById('dash-greeting');
        const dashAvatarEl = document.getElementById('dash-avatar-badge');

        if (logoutItem) {
            logoutItem.classList.toggle('hidden', !currentUser);
        }

        if (currentUser) {
            const name = currentUser.displayName || currentUser.username;
            const roleLabel = currentUser.role === 'admin' ? 'Admin' : 'Gebruiker';

            if (avatarEl) {
                renderAvatarContent(avatarEl, currentUser);
                avatarEl.classList.remove('is-guest');
            }
            if (nameEl) nameEl.textContent = name;
            if (subEl) subEl.textContent = roleLabel;
            if (linkEl) linkEl.title = `${name} (${roleLabel}) — klik voor account`;
            if (greetingEl) greetingEl.textContent = `Hi, ${name}!`;
            if (dashAvatarEl) {
                renderAvatarContent(dashAvatarEl, currentUser);
                dashAvatarEl.title = `${name} (${roleLabel}) — klik voor account`;
            }
        } else {
            if (avatarEl) {
                renderAvatarContent(avatarEl, null);
                avatarEl.classList.add('is-guest');
            }
            if (nameEl) nameEl.textContent = 'Inloggen';
            if (subEl) subEl.textContent = 'Account';
            if (linkEl) linkEl.title = 'Inloggen bij Ichtus Workspace';
            if (greetingEl) greetingEl.textContent = 'Welkom!';
            if (dashAvatarEl) {
                renderAvatarContent(dashAvatarEl, null);
                dashAvatarEl.title = 'Inloggen';
            }
        }
    }

    // ── Full-Screen Login / First-Time Admin Setup Gate ──────────────────────

    function ensureGate() {
        if (_gateEl) return _gateEl;
        const overlay = document.createElement('div');
        overlay.id = 'auth-gate-overlay';
        overlay.className = 'auth-gate-overlay hidden';
        const card = document.createElement('div');
        card.className = 'auth-gate-card';
        overlay.appendChild(card);
        document.body.appendChild(overlay);
        _gateEl = overlay;
        return overlay;
    }

    function hideAuthGate() {
        if (_gateEl) _gateEl.classList.add('hidden');
    }

    function showAuthGate(mode, loginUsersList) {
        if (Array.isArray(loginUsersList)) {
            cachedLoginUsers = loginUsersList;
        }
        const overlay = ensureGate();
        const card = overlay.querySelector('.auth-gate-card');
        card.innerHTML = '';
        card.classList.remove('is-picker');
        overlay.classList.remove('hidden');

        const brand = document.createElement('div');
        brand.className = 'auth-gate-brand';
        const logo = document.createElement('img');
        logo.src = 'icons/ICHTUS WORKSPACE.svg';
        logo.alt = 'Ichtus Workspace';
        logo.className = 'auth-gate-logo';
        const title = document.createElement('h2');
        title.className = 'auth-gate-title';
        const subtitle = document.createElement('p');
        subtitle.className = 'auth-gate-subtitle';
        brand.appendChild(logo);
        brand.appendChild(title);
        brand.appendChild(subtitle);
        card.appendChild(brand);

        if (mode === 'setup') {
            title.textContent = 'Admin-account instellen';
            subtitle.textContent = 'Maak het eerste beheerder-account aan. Daarna kun je accounts toevoegen voor je hele team.';
            card.appendChild(buildSetupForm());
        } else if (mode === 'login-manual' || cachedLoginUsers.length === 0) {
            title.textContent = 'Inloggen';
            subtitle.textContent = 'Log in voor je eigen dashboard en persoonlijke voorkeuren.';
            card.appendChild(buildLoginForm(null));
        } else {
            card.classList.add('is-picker');
            title.textContent = 'Wie gebruikt Ichtus Workspace?';
            subtitle.textContent = 'Klik op je profiel om in te loggen.';
            card.appendChild(buildAvatarLoginPicker(card, title, subtitle));
        }
    }

    function buildAvatarLoginPicker(card, titleEl, subtitleEl) {
        const wrap = document.createElement('div');
        const grid = document.createElement('div');
        grid.className = 'auth-login-grid';

        cachedLoginUsers.forEach(u => {
            const tile = document.createElement('button');
            tile.type = 'button';
            tile.className = 'auth-login-tile';

            const av = document.createElement('div');
            av.className = 'auth-login-avatar';
            renderAvatarContent(av, u);

            const nameEl = document.createElement('div');
            nameEl.className = 'auth-login-tile-name';
            nameEl.textContent = u.displayName || u.username;

            tile.appendChild(av);
            tile.appendChild(nameEl);

            tile.addEventListener('click', () => {
                card.classList.remove('is-picker');
                titleEl.textContent = '';
                subtitleEl.textContent = '';
                wrap.replaceWith(buildLoginForm(u));
            });

            grid.appendChild(tile);
        });

        wrap.appendChild(grid);

        const manualBtn = document.createElement('button');
        manualBtn.type = 'button';
        manualBtn.className = 'auth-login-alt-link';
        manualBtn.textContent = 'Handmatig met gebruikersnaam inloggen';
        manualBtn.addEventListener('click', () => showAuthGate('login-manual'));
        wrap.appendChild(manualBtn);

        return wrap;
    }

    function buildColorPicker(initialColor, onChange, onPreview) {
        let selected = (initialColor && /^#[0-9a-fA-F]{6}$/.test(initialColor)) ? initialColor : '#f47920';
        const wrap = document.createElement('div');
        wrap.className = 'bento-spectrum-wrap';

        const row = document.createElement('div');
        row.className = 'bento-spectrum-bar-row';

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '360';
        slider.value = String(hexToHue(selected));
        slider.className = 'bento-spectrum-slider';
        slider.title = 'Sleep over het kleurenspectrum';

        const well = document.createElement('input');
        well.type = 'color';
        well.value = selected;
        well.className = 'bento-spectrum-well';
        well.title = 'Kies exacte kleur';

        const hexLbl = document.createElement('span');
        hexLbl.className = 'bento-spectrum-hex';
        hexLbl.textContent = selected;

        slider.addEventListener('input', () => {
            selected = hslToHex(Number(slider.value));
            well.value = selected;
            hexLbl.textContent = selected;
            if (typeof onPreview === 'function') onPreview(selected);
        });

        slider.addEventListener('change', () => {
            if (typeof onChange === 'function') onChange(selected);
        });

        well.addEventListener('input', () => {
            selected = well.value;
            slider.value = String(hexToHue(selected));
            hexLbl.textContent = selected;
            if (typeof onPreview === 'function') onPreview(selected);
        });

        well.addEventListener('change', () => {
            if (typeof onChange === 'function') onChange(selected);
        });

        row.appendChild(slider);
        row.appendChild(well);
        row.appendChild(hexLbl);
        wrap.appendChild(row);
        return wrap;
    }

    function buildSetupForm() {
        const form = document.createElement('form');
        form.className = 'profiles-form';
        let selectedColor = AVATAR_COLORS[0];

        const userField = document.createElement('div');
        userField.className = 'profiles-field';
        const userLabel = document.createElement('label');
        userLabel.textContent = 'Gebruikersnaam';
        const userInput = document.createElement('input');
        userInput.type = 'text';
        userInput.required = true;
        userInput.placeholder = 'bijv. shamir';
        userInput.className = 'profiles-input';
        userInput.autocomplete = 'username';
        userField.appendChild(userLabel);
        userField.appendChild(userInput);

        const nameField = document.createElement('div');
        nameField.className = 'profiles-field';
        const nameLabel = document.createElement('label');
        nameLabel.textContent = 'Weergavenaam';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.placeholder = 'bijv. Shamir';
        nameInput.className = 'profiles-input';
        nameField.appendChild(nameLabel);
        nameField.appendChild(nameInput);

        const pwField = document.createElement('div');
        pwField.className = 'profiles-field';
        const pwLabel = document.createElement('label');
        pwLabel.textContent = 'Wachtwoord';
        const pwInput = document.createElement('input');
        pwInput.type = 'password';
        pwInput.required = true;
        pwInput.minLength = 4;
        pwInput.placeholder = 'Minimaal 4 tekens';
        pwInput.className = 'profiles-input';
        pwInput.autocomplete = 'new-password';
        pwField.appendChild(pwLabel);
        pwField.appendChild(pwInput);

        const colorField = document.createElement('div');
        colorField.className = 'profiles-field';
        const colorLabel = document.createElement('label');
        colorLabel.textContent = 'Avatar kleur';
        colorField.appendChild(colorLabel);
        colorField.appendChild(buildColorPicker(selectedColor, c => { selectedColor = c; }));

        const copyRow = document.createElement('label');
        copyRow.className = 'profiles-checkbox-row';
        const copyCb = document.createElement('input');
        copyCb.type = 'checkbox';
        copyCb.checked = true;
        const copyTxt = document.createElement('span');
        copyTxt.textContent = 'Huidig dashboard en voorkeuren overnemen';
        copyRow.appendChild(copyCb);
        copyRow.appendChild(copyTxt);

        const errBox = document.createElement('div');
        errBox.className = 'profiles-error hidden';

        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.className = 'profiles-btn profiles-btn-primary profiles-btn-full';
        submitBtn.textContent = 'Admin-account aanmaken';

        form.appendChild(userField);
        form.appendChild(nameField);
        form.appendChild(pwField);
        form.appendChild(colorField);
        form.appendChild(copyRow);
        form.appendChild(errBox);
        form.appendChild(submitBtn);

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            errBox.classList.add('hidden');
            submitBtn.disabled = true;
            try {
                const payload = {
                    username: userInput.value.trim(),
                    displayName: nameInput.value.trim() || userInput.value.trim(),
                    password: pwInput.value,
                    color: selectedColor,
                    dashboard: copyCb.checked ? captureDashboardState() : {},
                    preferences: copyCb.checked ? capturePersonalPreferences() : {},
                };
                const res = await fetch('/api/auth/setup', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                const data = await parseJsonSafe(res);
                if (!res.ok || !data || !data.success) {
                    throw new Error((data && data.error) || `Setup mislukt (HTTP ${res.status})`);
                }
                setToken(data.token);
                applyUserSession(data.user);
                hideAuthGate();
                showToast(`Welkom, ${data.user.displayName}!`);
            } catch (err) {
                errBox.textContent = err.message || 'Kon admin-account niet aanmaken.';
                errBox.classList.remove('hidden');
            } finally {
                submitBtn.disabled = false;
            }
        });

        setTimeout(() => userInput.focus(), 40);
        return form;
    }

    function buildLoginForm(selectedUser) {
        const form = document.createElement('form');
        form.className = 'profiles-form';

        let userInput = null;
        if (selectedUser) {
            const head = document.createElement('div');
            head.className = 'auth-login-selected-head';

            const av = document.createElement('div');
            av.className = 'auth-login-avatar';
            renderAvatarContent(av, selectedUser);

            const nameEl = document.createElement('div');
            nameEl.className = 'auth-login-selected-name';
            nameEl.textContent = selectedUser.displayName || selectedUser.username;

            const handleEl = document.createElement('div');
            handleEl.className = 'auth-login-selected-handle';
            handleEl.textContent = '@' + selectedUser.username;

            head.appendChild(av);
            head.appendChild(nameEl);
            head.appendChild(handleEl);
            form.appendChild(head);
        } else {
            const userField = document.createElement('div');
            userField.className = 'profiles-field';
            const userLabel = document.createElement('label');
            userLabel.textContent = 'Gebruikersnaam';
            userInput = document.createElement('input');
            userInput.type = 'text';
            userInput.required = true;
            userInput.placeholder = 'Gebruikersnaam';
            userInput.className = 'profiles-input';
            userInput.autocomplete = 'username';
            userField.appendChild(userLabel);
            userField.appendChild(userInput);
            form.appendChild(userField);
        }

        const pwField = document.createElement('div');
        pwField.className = 'profiles-field';
        const pwLabel = document.createElement('label');
        pwLabel.textContent = 'Wachtwoord';
        const pwInput = document.createElement('input');
        pwInput.type = 'password';
        pwInput.required = true;
        pwInput.placeholder = 'Voer je wachtwoord in';
        pwInput.className = 'profiles-input';
        pwInput.autocomplete = 'current-password';
        pwField.appendChild(pwLabel);
        pwField.appendChild(pwInput);

        const remRow = document.createElement('label');
        remRow.className = 'profiles-checkbox-row';
        const remCb = document.createElement('input');
        remCb.type = 'checkbox';
        remCb.checked = true;
        const remTxt = document.createElement('span');
        remTxt.textContent = 'Ingelogd blijven op dit apparaat';
        remRow.appendChild(remCb);
        remRow.appendChild(remTxt);

        const errBox = document.createElement('div');
        errBox.className = 'profiles-error hidden';

        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.className = 'profiles-btn profiles-btn-primary profiles-btn-full';
        submitBtn.textContent = 'Inloggen';

        form.appendChild(pwField);
        form.appendChild(remRow);
        form.appendChild(errBox);
        form.appendChild(submitBtn);

        if (cachedLoginUsers.length > 0) {
            const backBtn = document.createElement('button');
            backBtn.type = 'button';
            backBtn.className = 'auth-login-alt-link';
            backBtn.textContent = '← Andere gebruiker kiezen';
            backBtn.addEventListener('click', () => showAuthGate('login'));
            form.appendChild(backBtn);
        }

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            errBox.classList.add('hidden');
            submitBtn.disabled = true;
            try {
                const usernameVal = selectedUser ? selectedUser.username : userInput.value.trim();
                const res = await fetch('/api/auth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        username: usernameVal,
                        password: pwInput.value,
                        rememberMe: remCb.checked,
                    }),
                });
                const data = await parseJsonSafe(res);
                if (!res.ok || !data || !data.success) {
                    throw new Error((data && data.error) || `Inloggen mislukt (HTTP ${res.status})`);
                }
                setToken(data.token);
                applyUserSession(data.user);
                hideAuthGate();
                showToast(`Ingelogd als ${data.user.displayName}`);
                const defView = ((data.user.preferences && data.user.preferences.defaultView) || 'dashboard').toLowerCase();
                if (typeof router !== 'undefined' && typeof router.navigate === 'function') {
                    router.navigate(defView);
                }
            } catch (err) {
                errBox.textContent = err.message || 'Inloggen mislukt.';
                errBox.classList.remove('hidden');
                pwInput.value = '';
                pwInput.focus();
            } finally {
                submitBtn.disabled = false;
            }
        });

        setTimeout(() => (selectedUser ? pwInput : userInput).focus(), 40);
        return form;
    }

    // ── Account & Admin User Management Modal ────────────────────────────────

    function ensureModal() {
        if (_modalEl) return _modalEl;
        const overlay = document.createElement('div');
        overlay.id = 'profiles-modal-overlay';
        overlay.className = 'profiles-modal-overlay hidden';
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModal();
        });
        const modal = document.createElement('div');
        modal.className = 'profiles-modal';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        _modalEl = overlay;

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _modalEl && !_modalEl.classList.contains('hidden')) {
                closeModal();
            }
        });
        return overlay;
    }

    function closeModal() {
        if (_modalEl) _modalEl.classList.add('hidden');
    }

    function openModal(initialTab = 'account') {
        if (!currentUser) {
            showAuthGate('login');
            return;
        }
        const overlay = ensureModal();
        overlay.classList.remove('hidden');
        renderAccountModal(initialTab);
    }

    function renderAccountModal(activeTab) {
        const modal = _modalEl.querySelector('.profiles-modal');
        modal.innerHTML = '';

        const isAdmin = currentUser && currentUser.role === 'admin';
        const tab = (activeTab === 'users' && isAdmin) ? 'users' : 'account';

        // Header
        const header = document.createElement('div');
        header.className = 'profiles-modal-header';

        const userHead = document.createElement('div');
        userHead.className = 'profiles-modal-user-head';

        const avatar = document.createElement('div');
        avatar.className = 'profiles-modal-avatar-lg';
        avatar.style.background = currentUser.color || '#f47920';
        avatar.textContent = getInitials(currentUser.displayName || currentUser.username);

        const titleWrap = document.createElement('div');
        titleWrap.className = 'profiles-modal-title-wrap';
        const title = document.createElement('h3');
        title.className = 'profiles-modal-title';
        title.textContent = currentUser.displayName || currentUser.username;

        const roleBadge = document.createElement('span');
        roleBadge.className = 'auth-role-badge' + (isAdmin ? ' is-admin' : '');
        roleBadge.textContent = isAdmin ? 'Admin' : 'Gebruiker';
        title.appendChild(roleBadge);

        const sub = document.createElement('p');
        sub.className = 'profiles-modal-subtitle';
        sub.textContent = '@' + currentUser.username;

        titleWrap.appendChild(title);
        titleWrap.appendChild(sub);
        userHead.appendChild(avatar);
        userHead.appendChild(titleWrap);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'profiles-modal-close';
        closeBtn.textContent = '×';
        closeBtn.setAttribute('aria-label', 'Sluiten');
        closeBtn.addEventListener('click', closeModal);

        header.appendChild(userHead);
        header.appendChild(closeBtn);
        modal.appendChild(header);

        // Tabs (only show tab bar if admin has Users tab)
        if (isAdmin) {
            const tabsBar = document.createElement('div');
            tabsBar.className = 'auth-tabs';

            const accTab = document.createElement('button');
            accTab.type = 'button';
            accTab.className = 'auth-tab-btn' + (tab === 'account' ? ' active' : '');
            accTab.textContent = 'Mijn account';
            accTab.addEventListener('click', () => renderAccountModal('account'));

            const usersTab = document.createElement('button');
            usersTab.type = 'button';
            usersTab.className = 'auth-tab-btn' + (tab === 'users' ? ' active' : '');
            usersTab.textContent = 'Gebruikers beheren';
            usersTab.addEventListener('click', () => renderAccountModal('users'));

            tabsBar.appendChild(accTab);
            tabsBar.appendChild(usersTab);
            modal.appendChild(tabsBar);
        }

        const body = document.createElement('div');
        body.className = 'profiles-modal-body';
        modal.appendChild(body);

        if (tab === 'users') {
            renderAdminUsersTab(body);
        } else {
            renderMyAccountTab(body);
        }
    }

    function renderMyAccountTab(body) {
        let selectedColor = currentUser.color || AVATAR_COLORS[0];

        const form = document.createElement('form');
        form.className = 'profiles-form';

        const nameField = document.createElement('div');
        nameField.className = 'profiles-field';
        const nameLabel = document.createElement('label');
        nameLabel.textContent = 'Weergavenaam';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.maxLength = 40;
        nameInput.required = true;
        nameInput.className = 'profiles-input';
        nameInput.value = currentUser.displayName || currentUser.username;
        nameField.appendChild(nameLabel);
        nameField.appendChild(nameInput);

        const colorField = document.createElement('div');
        colorField.className = 'profiles-field';
        const colorLabel = document.createElement('label');
        colorLabel.textContent = 'Avatar kleur';
        colorField.appendChild(colorLabel);
        colorField.appendChild(buildColorPicker(selectedColor, c => { selectedColor = c; }));

        const div = document.createElement('div');
        div.className = 'profiles-divider';

        const pwRow = document.createElement('div');
        pwRow.className = 'profiles-field-row';

        const curPwField = document.createElement('div');
        curPwField.className = 'profiles-field';
        const curPwLabel = document.createElement('label');
        curPwLabel.textContent = 'Huidig wachtwoord (optioneel)';
        const curPwInput = document.createElement('input');
        curPwInput.type = 'password';
        curPwInput.className = 'profiles-input';
        curPwInput.placeholder = 'Alleen bij wijzigen';
        curPwInput.autocomplete = 'current-password';
        curPwField.appendChild(curPwLabel);
        curPwField.appendChild(curPwInput);

        const newPwField = document.createElement('div');
        newPwField.className = 'profiles-field';
        const newPwLabel = document.createElement('label');
        newPwLabel.textContent = 'Nieuw wachtwoord';
        const newPwInput = document.createElement('input');
        newPwInput.type = 'password';
        newPwInput.className = 'profiles-input';
        newPwInput.placeholder = 'Minimaal 4 tekens';
        newPwInput.autocomplete = 'new-password';
        newPwField.appendChild(newPwLabel);
        newPwField.appendChild(newPwInput);

        pwRow.appendChild(curPwField);
        pwRow.appendChild(newPwField);

        const errBox = document.createElement('div');
        errBox.className = 'profiles-error hidden';
        const okBox = document.createElement('div');
        okBox.className = 'profiles-success hidden';

        const actions = document.createElement('div');
        actions.className = 'profiles-actions';

        const logoutBtn = document.createElement('button');
        logoutBtn.type = 'button';
        logoutBtn.className = 'profiles-btn profiles-btn-danger';
        logoutBtn.textContent = 'Uitloggen';
        logoutBtn.addEventListener('click', logout);

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'profiles-btn profiles-btn-primary';
        saveBtn.textContent = 'Opslaan';

        actions.appendChild(logoutBtn);
        actions.appendChild(saveBtn);

        form.appendChild(nameField);
        form.appendChild(colorField);
        form.appendChild(div);
        form.appendChild(pwRow);
        form.appendChild(errBox);
        form.appendChild(okBox);
        form.appendChild(actions);

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            errBox.classList.add('hidden');
            okBox.classList.add('hidden');
            saveBtn.disabled = true;
            try {
                const payload = {
                    displayName: nameInput.value.trim(),
                    color: selectedColor,
                };
                if (newPwInput.value) {
                    payload.currentPassword = curPwInput.value;
                    payload.newPassword = newPwInput.value;
                }
                const res = await fetch('/api/auth/me', {
                    method: 'PUT',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify(payload),
                });
                const data = await parseJsonSafe(res);
                if (!res.ok || !data || !data.success) {
                    throw new Error((data && data.error) || `Opslaan mislukt (HTTP ${res.status})`);
                }
                currentUser = data.user;
                updateChromeUI();
                curPwInput.value = '';
                newPwInput.value = '';
                okBox.textContent = 'Account bijgewerkt.';
                okBox.classList.remove('hidden');
                // Refresh header avatar/name
                renderAccountModal('account');
                showToast('Account opgeslagen');
            } catch (err) {
                errBox.textContent = err.message || 'Opslaan mislukt.';
                errBox.classList.remove('hidden');
            } finally {
                saveBtn.disabled = false;
            }
        });

        body.appendChild(form);
    }

    async function renderAdminUsersTab(body) {
        body.innerHTML = '';

        const toolbar = document.createElement('div');
        toolbar.className = 'auth-users-toolbar';

        const hint = document.createElement('span');
        hint.className = 'profiles-field-hint';
        hint.textContent = 'Voeg teamleden toe of reset wachtwoorden.';

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'profiles-btn profiles-btn-primary profiles-btn-sm';
        addBtn.textContent = '+ Nieuw account';
        addBtn.addEventListener('click', () => renderAdminUserForm(body, null));

        toolbar.appendChild(hint);
        toolbar.appendChild(addBtn);
        body.appendChild(toolbar);

        const errBox = document.createElement('div');
        errBox.className = 'profiles-error hidden';
        body.appendChild(errBox);

        const listEl = document.createElement('div');
        listEl.className = 'auth-users-table-wrap';
        listEl.style.padding = '14px';
        listEl.textContent = 'Laden...';
        body.appendChild(listEl);

        try {
            const res = await fetch('/api/auth/users', { headers: authHeaders(), cache: 'no-store' });
            const data = await parseJsonSafe(res);
            if (!res.ok || !data || !Array.isArray(data.users)) {
                throw new Error((data && data.error) || `Kon gebruikers niet laden (HTTP ${res.status})`);
            }
            listEl.innerHTML = '';
            listEl.style.padding = '0';

            const table = document.createElement('table');
            table.className = 'auth-users-table';

            const thead = document.createElement('thead');
            const headTr = document.createElement('tr');
            ['Username', 'Display Name', 'Role', 'Pakket / Rechten', 'Actions'].forEach(col => {
                const th = document.createElement('th');
                th.textContent = col;
                headTr.appendChild(th);
            });
            thead.appendChild(headTr);
            table.appendChild(thead);

            const tbody = document.createElement('tbody');
            data.users.forEach(u => {
                const tr = document.createElement('tr');

                // 1) Username column
                const tdUser = document.createElement('td');
                tdUser.className = 'auth-table-username';
                tdUser.textContent = '@' + u.username + (u.id === currentUser.id ? ' (jij)' : '');
                tr.appendChild(tdUser);

                // 2) Display Name column (with avatar)
                const tdName = document.createElement('td');
                const nameWrap = document.createElement('div');
                nameWrap.className = 'auth-table-display';
                const av = document.createElement('div');
                av.className = 'auth-user-avatar';
                av.style.width = '30px';
                av.style.height = '30px';
                av.style.fontSize = '12px';
                renderAvatarContent(av, u);
                const nameTxt = document.createElement('span');
                nameTxt.textContent = u.displayName || u.username;
                nameWrap.appendChild(av);
                nameWrap.appendChild(nameTxt);
                tdName.appendChild(nameWrap);
                tr.appendChild(tdName);

                // 3) Role column (Admin / Gebruiker inline selector)
                const tdRole = document.createElement('td');
                const roleSelect = document.createElement('select');
                roleSelect.className = 'auth-table-role-select' + (u.role === 'admin' ? ' is-admin' : '');
                roleSelect.setAttribute('aria-label', `Rol voor ${u.username}`);

                const optAdmin = document.createElement('option');
                optAdmin.value = 'admin';
                optAdmin.textContent = 'Admin';
                const optUser = document.createElement('option');
                optUser.value = 'user';
                optUser.textContent = 'Gebruiker';
                roleSelect.appendChild(optAdmin);
                roleSelect.appendChild(optUser);
                roleSelect.value = u.role === 'admin' ? 'admin' : 'user';

                roleSelect.addEventListener('change', async () => {
                    errBox.classList.add('hidden');
                    const prevRole = u.role;
                    const nextRole = roleSelect.value;
                    roleSelect.disabled = true;
                    try {
                        const r = await fetch('/api/auth/users/' + encodeURIComponent(u.id), {
                            method: 'PUT',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ role: nextRole }),
                        });
                        const d = await parseJsonSafe(r);
                        if (!r.ok || !d || !d.success) {
                            throw new Error((d && d.error) || `Rol wijzigen mislukt (HTTP ${r.status})`);
                        }
                        u.role = d.user.role;
                        u.package = d.user.package;
                        u.permissions = d.user.permissions;
                        roleSelect.classList.toggle('is-admin', u.role === 'admin');
                        if (pkgBadge) {
                            pkgBadge.textContent = typeof permissions !== 'undefined'
                                ? permissions.getPackageLabel(u)
                                : (u.role === 'admin' ? 'Admin' : 'Volledig');
                            pkgBadge.className = 'perm-pkg-badge ' + (typeof permissions !== 'undefined'
                                ? permissions.getPackageBadgeClass(u)
                                : 'pkg-full');
                        }
                        if (u.id === currentUser.id) {
                            currentUser = d.user;
                            document.documentElement.dataset.userRole = currentUser.role;
                            updateChromeUI();
                            if (typeof permissions !== 'undefined') permissions.applyAllLocks();
                        }
                        showToast(`Rol van ${u.displayName || u.username} gewijzigd naar ${u.role === 'admin' ? 'Admin' : 'Gebruiker'}`);
                    } catch (err) {
                        roleSelect.value = prevRole;
                        errBox.textContent = err.message;
                        errBox.classList.remove('hidden');
                    } finally {
                        roleSelect.disabled = false;
                    }
                });
                tdRole.appendChild(roleSelect);
                tr.appendChild(tdRole);

                // 3b) Package / Permissions column
                const tdPkg = document.createElement('td');
                const pkgBadge = document.createElement('span');
                pkgBadge.className = 'perm-pkg-badge ' + (typeof permissions !== 'undefined'
                    ? permissions.getPackageBadgeClass(u)
                    : 'pkg-full');
                pkgBadge.textContent = typeof permissions !== 'undefined'
                    ? permissions.getPackageLabel(u)
                    : (u.role === 'admin' ? 'Admin' : 'Volledig');
                tdPkg.appendChild(pkgBadge);
                tr.appendChild(tdPkg);

                // 4) Edit Permissions + Reset Password + Delete column
                const tdAct = document.createElement('td');
                const actWrap = document.createElement('div');
                actWrap.className = 'auth-table-actions';

                const renderDefaultActions = () => {
                    actWrap.innerHTML = '';

                    const editPermsBtn = document.createElement('button');
                    editPermsBtn.type = 'button';
                    editPermsBtn.className = 'profiles-btn profiles-btn-secondary profiles-btn-sm';
                    editPermsBtn.textContent = 'Pakket & rechten';
                    editPermsBtn.addEventListener('click', () => renderAdminUserForm(body, u));
                    actWrap.appendChild(editPermsBtn);

                    const resetBtn = document.createElement('button');
                    resetBtn.type = 'button';
                    resetBtn.className = 'profiles-btn profiles-btn-secondary profiles-btn-sm';
                    resetBtn.textContent = 'Reset wachtwoord';
                    resetBtn.addEventListener('click', () => {
                        actWrap.innerHTML = '';
                        const inlineForm = document.createElement('form');
                        inlineForm.className = 'auth-reset-inline';

                        const pwInp = document.createElement('input');
                        pwInp.type = 'password';
                        pwInp.required = true;
                        pwInp.minLength = 4;
                        pwInp.placeholder = 'Nieuw wachtwoord';
                        pwInp.autocomplete = 'new-password';

                        const okBtn = document.createElement('button');
                        okBtn.type = 'submit';
                        okBtn.className = 'profiles-btn profiles-btn-primary profiles-btn-sm';
                        okBtn.textContent = 'Opslaan';

                        const cancelBtn = document.createElement('button');
                        cancelBtn.type = 'button';
                        cancelBtn.className = 'profiles-btn profiles-btn-secondary profiles-btn-sm';
                        cancelBtn.textContent = '×';
                        cancelBtn.addEventListener('click', renderDefaultActions);

                        inlineForm.appendChild(pwInp);
                        inlineForm.appendChild(okBtn);
                        inlineForm.appendChild(cancelBtn);

                        inlineForm.addEventListener('submit', async (ev) => {
                            ev.preventDefault();
                            errBox.classList.add('hidden');
                            const newPw = pwInp.value;
                            if (newPw.length < 4) {
                                errBox.textContent = 'Wachtwoord moet minimaal 4 tekens lang zijn.';
                                errBox.classList.remove('hidden');
                                return;
                            }
                            okBtn.disabled = true;
                            try {
                                const r = await fetch('/api/auth/users/' + encodeURIComponent(u.id), {
                                    method: 'PUT',
                                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                                    body: JSON.stringify({ password: newPw }),
                                });
                                const d = await parseJsonSafe(r);
                                if (!r.ok || !d || !d.success) {
                                    throw new Error((d && d.error) || `Reset mislukt (HTTP ${r.status})`);
                                }
                                showToast(`Wachtwoord van ${u.displayName || u.username} gereset`);
                                renderDefaultActions();
                            } catch (err) {
                                errBox.textContent = err.message;
                                errBox.classList.remove('hidden');
                                okBtn.disabled = false;
                            }
                        });

                        actWrap.appendChild(inlineForm);
                        setTimeout(() => pwInp.focus(), 20);
                    });
                    actWrap.appendChild(resetBtn);

                    if (u.id !== currentUser.id) {
                        const delBtn = document.createElement('button');
                        delBtn.type = 'button';
                        delBtn.className = 'profiles-btn profiles-btn-danger profiles-btn-sm';
                        delBtn.style.marginRight = '0';
                        delBtn.textContent = 'Verwijder';
                        delBtn.addEventListener('click', async () => {
                            if (!confirm(`Account "${u.displayName || u.username}" definitief verwijderen?`)) return;
                            delBtn.disabled = true;
                            try {
                                const r = await fetch('/api/auth/users/' + encodeURIComponent(u.id), {
                                    method: 'DELETE',
                                    headers: authHeaders(),
                                });
                                const d = await parseJsonSafe(r);
                                if (!r.ok || !d || !d.success) {
                                    throw new Error((d && d.error) || `Verwijderen mislukt (HTTP ${r.status})`);
                                }
                                renderAdminUsersTab(body);
                            } catch (err) {
                                errBox.textContent = err.message;
                                errBox.classList.remove('hidden');
                                delBtn.disabled = false;
                            }
                        });
                        actWrap.appendChild(delBtn);
                    }
                };

                renderDefaultActions();
                tdAct.appendChild(actWrap);
                tr.appendChild(tdAct);

                tbody.appendChild(tr);
            });

            table.appendChild(tbody);
            listEl.appendChild(table);
        } catch (err) {
            listEl.innerHTML = '';
            errBox.textContent = err.message;
            errBox.classList.remove('hidden');
        }
    }

    function renderAdminUserForm(body, existing) {
        body.innerHTML = '';
        const isEdit = !!existing;
        let selectedColor = (existing && existing.color) || AVATAR_COLORS[1];

        const form = document.createElement('form');
        form.className = 'profiles-form';

        const heading = document.createElement('h4');
        heading.style.margin = '0 0 4px';
        heading.textContent = isEdit ? `Account bewerken: @${existing.username}` : 'Nieuw account aanmaken';
        form.appendChild(heading);

        let userInput = null;
        if (!isEdit) {
            const uf = document.createElement('div');
            uf.className = 'profiles-field';
            const ul = document.createElement('label');
            ul.textContent = 'Gebruikersnaam';
            userInput = document.createElement('input');
            userInput.type = 'text';
            userInput.required = true;
            userInput.placeholder = 'bijv. beamer';
            userInput.className = 'profiles-input';
            uf.appendChild(ul);
            uf.appendChild(userInput);
            form.appendChild(uf);
        }

        const row = document.createElement('div');
        row.className = 'profiles-field-row';

        const nf = document.createElement('div');
        nf.className = 'profiles-field';
        const nl = document.createElement('label');
        nl.textContent = 'Weergavenaam';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.required = true;
        nameInput.placeholder = 'bijv. Beamer Team';
        nameInput.className = 'profiles-input';
        nameInput.value = existing ? (existing.displayName || existing.username) : '';
        nf.appendChild(nl);
        nf.appendChild(nameInput);

        const rf = document.createElement('div');
        rf.className = 'profiles-field';
        const rl = document.createElement('label');
        rl.textContent = 'Rol';
        const roleSelect = document.createElement('select');
        roleSelect.className = 'profiles-select';
        const optUser = document.createElement('option');
        optUser.value = 'user';
        optUser.textContent = 'Gebruiker (eigen dashboard & voorkeuren)';
        const optAdmin = document.createElement('option');
        optAdmin.value = 'admin';
        optAdmin.textContent = 'Admin (volledige toegang)';
        roleSelect.appendChild(optUser);
        roleSelect.appendChild(optAdmin);
        roleSelect.value = existing ? existing.role : 'user';
        rf.appendChild(rl);
        rf.appendChild(roleSelect);

        row.appendChild(nf);
        row.appendChild(rf);
        form.appendChild(row);

        const pwf = document.createElement('div');
        pwf.className = 'profiles-field';
        const pwl = document.createElement('label');
        pwl.textContent = isEdit ? 'Wachtwoord resetten (laat leeg om te behouden)' : 'Wachtwoord';
        const pwInput = document.createElement('input');
        pwInput.type = 'password';
        pwInput.required = !isEdit;
        pwInput.placeholder = isEdit ? 'Optioneel nieuw wachtwoord' : 'Minimaal 4 tekens';
        pwInput.className = 'profiles-input';
        pwInput.autocomplete = 'new-password';
        pwf.appendChild(pwl);
        pwf.appendChild(pwInput);
        form.appendChild(pwf);

        const cf = document.createElement('div');
        cf.className = 'profiles-field';
        const cl = document.createElement('label');
        cl.textContent = 'Avatar kleur';
        cf.appendChild(cl);
        cf.appendChild(buildColorPicker(selectedColor, c => { selectedColor = c; }));
        form.appendChild(cf);

        // Package & Feature Permissions Editor
        let selectedPackage = (existing && existing.package) || 'full';
        let selectedPerms = (typeof permissions !== 'undefined')
            ? (existing && existing.permissions
                ? { ...permissions.buildPermissionsForPackage('viewer'), ...existing.permissions }
                : permissions.buildPermissionsForPackage(selectedPackage))
            : {};

        const permSection = document.createElement('div');
        permSection.className = 'profiles-field';
        const permLabel = document.createElement('label');
        permLabel.textContent = 'Pakket & Functietoegang (overige modules blijven alleen-lezen)';
        permSection.appendChild(permLabel);

        const permBox = document.createElement('div');
        permBox.className = 'perm-editor-box';

        const adminNote = document.createElement('div');
        adminNote.className = 'perm-admin-note';
        adminNote.textContent = 'Admin-accounts hebben automatisch volledige toegang tot alle functies en pakketten.';

        const pkgPillsWrap = document.createElement('div');
        pkgPillsWrap.className = 'perm-pkg-pills';

        const featGrid = document.createElement('div');
        featGrid.className = 'perm-feature-grid';

        const presetOrder = ['full', 'audio', 'beamer', 'worship', 'viewer', 'custom'];
        const pkgButtons = {};
        const featCheckboxes = {};

        function syncPermEditorUI() {
            const isRoleAdmin = roleSelect.value === 'admin';
            adminNote.classList.toggle('hidden', !isRoleAdmin);
            pkgPillsWrap.classList.toggle('hidden', isRoleAdmin);
            featGrid.classList.toggle('hidden', isRoleAdmin);
            if (isRoleAdmin) return;

            presetOrder.forEach(pid => {
                if (pkgButtons[pid]) {
                    pkgButtons[pid].classList.toggle('is-active', selectedPackage === pid);
                }
            });
            if (typeof permissions !== 'undefined') {
                permissions.FEATURES.forEach(f => {
                    const cb = featCheckboxes[f.key];
                    if (cb) {
                        const on = !!selectedPerms[f.key];
                        cb.checked = on;
                        if (cb.parentElement) cb.parentElement.classList.toggle('is-enabled', on);
                    }
                });
            }
        }

        if (typeof permissions !== 'undefined') {
            presetOrder.forEach(pid => {
                const pkg = permissions.PACKAGES[pid];
                if (!pkg) return;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'perm-pkg-pill';
                btn.textContent = pkg.label;
                btn.title = pkg.description;
                btn.addEventListener('click', () => {
                    selectedPackage = pid;
                    if (pid !== 'custom') {
                        selectedPerms = permissions.buildPermissionsForPackage(pid);
                    }
                    syncPermEditorUI();
                });
                pkgButtons[pid] = btn;
                pkgPillsWrap.appendChild(btn);
            });

            permissions.FEATURES.forEach(f => {
                const item = document.createElement('label');
                item.className = 'perm-feature-item';

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = !!selectedPerms[f.key];
                cb.addEventListener('change', () => {
                    selectedPerms[f.key] = cb.checked;
                    selectedPackage = permissions.detectPackageFromPermissions(selectedPerms);
                    syncPermEditorUI();
                });
                featCheckboxes[f.key] = cb;

                const info = document.createElement('div');
                info.className = 'perm-feature-info';
                const nm = document.createElement('span');
                nm.className = 'perm-feature-name';
                nm.textContent = f.label;
                const ds = document.createElement('span');
                ds.className = 'perm-feature-desc';
                ds.textContent = f.desc;
                info.appendChild(nm);
                info.appendChild(ds);

                item.appendChild(cb);
                item.appendChild(info);
                featGrid.appendChild(item);
            });
        }

        roleSelect.addEventListener('change', syncPermEditorUI);
        permBox.appendChild(adminNote);
        permBox.appendChild(pkgPillsWrap);
        permBox.appendChild(featGrid);
        permSection.appendChild(permBox);
        form.appendChild(permSection);
        syncPermEditorUI();

        const errBox = document.createElement('div');
        errBox.className = 'profiles-error hidden';
        form.appendChild(errBox);

        const actions = document.createElement('div');
        actions.className = 'profiles-actions';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'profiles-btn profiles-btn-secondary';
        backBtn.textContent = 'Terug';
        backBtn.addEventListener('click', () => renderAdminUsersTab(body));

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'profiles-btn profiles-btn-primary';
        saveBtn.textContent = isEdit ? 'Opslaan' : 'Account aanmaken';

        actions.appendChild(backBtn);
        actions.appendChild(saveBtn);
        form.appendChild(actions);

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            errBox.classList.add('hidden');
            saveBtn.disabled = true;
            try {
                if (isEdit) {
                    const payload = {
                        displayName: nameInput.value.trim(),
                        role: roleSelect.value,
                        color: selectedColor,
                        package: roleSelect.value === 'admin' ? 'full' : selectedPackage,
                        permissions: roleSelect.value === 'admin' ? undefined : selectedPerms,
                    };
                    if (pwInput.value) payload.password = pwInput.value;
                    const res = await fetch('/api/auth/users/' + encodeURIComponent(existing.id), {
                        method: 'PUT',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify(payload),
                    });
                    const data = await parseJsonSafe(res);
                    if (!res.ok || !data || !data.success) {
                        throw new Error((data && data.error) || `Opslaan mislukt (HTTP ${res.status})`);
                    }
                    if (!data.user || typeof data.user.permissions !== 'object') {
                        throw new Error('De draaiende server is nog een oude versie zonder pakket-ondersteuning. Herstart de app (start-dev.bat) om de nieuwe backend te laden.');
                    }
                    if (data.user.id === currentUser.id) {
                        currentUser = data.user;
                        document.documentElement.dataset.userRole = currentUser.role;
                        updateChromeUI();
                        if (typeof permissions !== 'undefined') permissions.applyAllLocks();
                    }
                    showToast(`Account van ${data.user.displayName || data.user.username} opgeslagen`);
                    renderAdminUsersTab(body);
                } else {
                    const res = await fetch('/api/auth/users', {
                        method: 'POST',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({
                            username: userInput.value.trim(),
                            displayName: nameInput.value.trim(),
                            password: pwInput.value,
                            role: roleSelect.value,
                            color: selectedColor,
                            package: roleSelect.value === 'admin' ? 'full' : selectedPackage,
                            permissions: roleSelect.value === 'admin' ? undefined : selectedPerms,
                        }),
                    });
                    const data = await parseJsonSafe(res);
                    if (!res.ok || !data || !data.success) {
                        throw new Error((data && data.error) || `Aanmaken mislukt (HTTP ${res.status})`);
                    }
                    renderAdminUsersTab(body);
                }
            } catch (err) {
                errBox.textContent = err.message || 'Actie mislukt.';
                errBox.classList.remove('hidden');
            } finally {
                saveBtn.disabled = false;
            }
        });

        body.appendChild(form);
        setTimeout(() => (userInput || nameInput).focus(), 40);
    }

    // ── 2-Column Matte Bento Profile View (#view-profile) ────────────────────

    function renderProfileView() {
        const container = document.getElementById('view-profile');
        if (!container) return;
        container.innerHTML = '';

        if (!currentUser) {
            showAuthGate('login');
            return;
        }

        const prefs = (currentUser.preferences && typeof currentUser.preferences === 'object')
            ? currentUser.preferences
            : {};
        const displayName = currentUser.displayName || currentUser.username;
        const usernameHandle = '@' + currentUser.username;
        const initials = getInitials(displayName);
        const isAdmin = currentUser.role === 'admin';
        const defaultView = prefs.defaultView || 'Dashboard';
        const notifSound = prefs.notificationSound !== false; // default true
        const compactMode = !!prefs.compactMode;

        const root = document.createElement('main');
        root.id = 'profile-root';
        root.className = 'bento-profile-root' + (compactMode ? ' is-compact' : '');

        // ── LEFT COLUMN: Identity & Status Card ──
        const aside = document.createElement('aside');
        aside.className = 'matte-card bento-identity-card';

        const avatarEl = document.createElement('div');
        avatarEl.className = 'bento-avatar-lg';
        renderAvatarContent(avatarEl, currentUser);
        avatarEl.style.borderColor = 'rgba(244, 121, 32, 0.7)';

        const nameH1 = document.createElement('h1');
        nameH1.id = 'card-display-name';
        nameH1.className = 'bento-display-name';
        nameH1.textContent = displayName;

        const userP = document.createElement('p');
        userP.id = 'card-display-username';
        userP.className = 'bento-username';
        userP.textContent = usernameHandle;

        const divider = document.createElement('div');
        divider.className = 'bento-divider';

        // KPIs
        const kpis = document.createElement('div');
        kpis.className = 'bento-kpis';

        const kpiServices = document.createElement('div');
        kpiServices.className = 'bento-kpi-col';
        const layoutCount = currentUser.dashboard && currentUser.dashboard.layouts
            ? Object.keys(currentUser.dashboard.layouts).length + 1
            : 1;
        const kpiVal1 = document.createElement('span');
        kpiVal1.className = 'bento-kpi-value';
        kpiVal1.textContent = String(layoutCount);
        const kpiLbl1 = document.createElement('span');
        kpiLbl1.className = 'bento-kpi-label';
        kpiLbl1.textContent = 'Layouts';
        kpiServices.appendChild(kpiVal1);
        kpiServices.appendChild(kpiLbl1);

        const kpiStatus = document.createElement('div');
        kpiStatus.className = 'bento-kpi-col';
        const kpiVal2 = document.createElement('span');
        kpiVal2.className = 'bento-kpi-online';
        const dot = document.createElement('span');
        dot.className = 'bento-online-dot';
        kpiVal2.appendChild(dot);
        kpiVal2.appendChild(document.createTextNode('Online'));
        const kpiLbl2 = document.createElement('span');
        kpiLbl2.className = 'bento-kpi-label';
        kpiLbl2.textContent = isAdmin ? 'Admin' : 'Status';
        kpiStatus.appendChild(kpiVal2);
        kpiStatus.appendChild(kpiLbl2);

        kpis.appendChild(kpiServices);
        kpis.appendChild(kpiStatus);

        // Inline Avatar Icon + Photo + Color Tray (hidden until Change Avatar is clicked)
        const avatarTray = document.createElement('div');
        avatarTray.className = 'bento-avatar-tray hidden';

        async function saveAvatarUpdate(payload, toastText) {
            try {
                const res = await fetch('/api/auth/me', {
                    method: 'PUT',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify(payload),
                });
                const data = await parseJsonSafe(res);
                if (res.ok && data && data.user) {
                    currentUser = data.user;
                    renderAvatarContent(avatarEl, currentUser);
                    updateChromeUI();
                    showToast(toastText);
                } else {
                    showToast((data && data.error) || 'Could not update avatar');
                }
            } catch (_) {
                showToast('Could not update avatar');
            }
        }

        // Hidden file input for photo upload
        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/*';
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', async () => {
            const file = fileInput.files && fileInput.files[0];
            fileInput.value = '';
            if (!file) return;
            try {
                const dataUrl = await resizeImageToDataUrl(file, 192);
                await saveAvatarUpdate({ avatar: dataUrl }, 'Profile photo updated');
                iconsGrid.querySelectorAll('.bento-icon-choice').forEach(b => b.classList.remove('selected'));
            } catch (err) {
                showToast(err.message || 'Image upload failed');
            }
        });
        avatarTray.appendChild(fileInput);

        const uploadRow = document.createElement('div');
        uploadRow.className = 'bento-avatar-upload-row';
        const uploadBtn = document.createElement('button');
        uploadBtn.type = 'button';
        uploadBtn.className = 'bento-btn-mini';
        uploadBtn.textContent = 'Upload Photo';
        uploadBtn.addEventListener('click', () => fileInput.click());

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'bento-btn-mini';
        resetBtn.textContent = 'Use Initials';
        resetBtn.addEventListener('click', async () => {
            await saveAvatarUpdate({ avatar: '' }, 'Avatar reset to initials');
            iconsGrid.querySelectorAll('.bento-icon-choice').forEach(b => {
                b.classList.toggle('selected', b.dataset.iconVal === '');
            });
        });
        uploadRow.appendChild(uploadBtn);
        uploadRow.appendChild(resetBtn);
        avatarTray.appendChild(uploadRow);

        const iconLbl = document.createElement('span');
        iconLbl.className = 'bento-avatar-tray-label';
        iconLbl.textContent = 'Choose Profile Icon';
        avatarTray.appendChild(iconLbl);

        const iconsGrid = document.createElement('div');
        iconsGrid.className = 'bento-avatar-icons-grid';
        const curAv = currentUser.avatar || '';
        AVATAR_ICONS.forEach(item => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'bento-icon-choice'
                + (item.value === '' ? ' is-initials-choice' : '')
                + (curAv === item.value ? ' selected' : '');
            btn.dataset.iconVal = item.value;
            btn.title = item.label;
            btn.textContent = item.value || initials;
            btn.addEventListener('click', async () => {
                iconsGrid.querySelectorAll('.bento-icon-choice').forEach(b => b.classList.remove('selected'));
                btn.classList.add('selected');
                await saveAvatarUpdate({ avatar: item.value }, 'Profile icon updated');
            });
            iconsGrid.appendChild(btn);
        });
        avatarTray.appendChild(iconsGrid);

        const trayLbl = document.createElement('span');
        trayLbl.className = 'bento-avatar-tray-label';
        trayLbl.textContent = 'Avatar Color Spectrum';
        avatarTray.appendChild(trayLbl);
        avatarTray.appendChild(buildColorPicker(
            currentUser.color || AVATAR_COLORS[0],
            async (hex) => {
                await saveAvatarUpdate({ color: hex }, 'Avatar color updated');
            },
            (previewHex) => {
                avatarEl.style.backgroundColor = previewHex;
            }
        ));

        // Action buttons
        const actions = document.createElement('div');
        actions.className = 'bento-actions';

        const changeAvBtn = document.createElement('button');
        changeAvBtn.type = 'button';
        changeAvBtn.className = 'bento-btn-primary';
        changeAvBtn.textContent = 'Change Avatar';
        changeAvBtn.addEventListener('click', () => {
            avatarTray.classList.toggle('hidden');
        });

        const signOutBtn = document.createElement('button');
        signOutBtn.type = 'button';
        signOutBtn.className = 'bento-btn-secondary';
        signOutBtn.textContent = 'Sign Out';
        signOutBtn.addEventListener('click', logout);

        actions.appendChild(changeAvBtn);

        let manageBtn = null;
        if (isAdmin) {
            manageBtn = document.createElement('button');
            manageBtn.type = 'button';
            manageBtn.className = 'bento-btn-secondary';
            manageBtn.textContent = 'Manage Users';
            actions.appendChild(manageBtn);
        }

        actions.appendChild(signOutBtn);

        aside.appendChild(avatarEl);
        aside.appendChild(nameH1);
        aside.appendChild(userP);
        aside.appendChild(divider);
        aside.appendChild(kpis);
        aside.appendChild(avatarTray);
        aside.appendChild(actions);

        // ── RIGHT COLUMN: Modular Settings Cards ──
        const rightCol = document.createElement('div');
        rightCol.className = 'bento-right-col';

        // 1) Personal Details Card
        const detailsCard = document.createElement('section');
        detailsCard.className = 'matte-card';
        detailsCard.setAttribute('aria-label', 'Personal Details');

        const detailsHeader = document.createElement('header');
        detailsHeader.className = 'bento-card-header';

        const detailsTitleWrap = document.createElement('div');
        const detailsH2 = document.createElement('h2');
        detailsH2.className = 'bento-card-title';
        detailsH2.textContent = 'Personal Details';
        const editHint = document.createElement('p');
        editHint.id = 'bento-edit-hint';
        editHint.className = 'bento-card-subtitle';
        editHint.textContent = 'Click the pencil icon to edit your details';
        detailsTitleWrap.appendChild(detailsH2);
        detailsTitleWrap.appendChild(editHint);

        // Morphing Edit-to-Checkmark Button
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'bento-edit-toggle-btn';
        editBtn.setAttribute('aria-label', 'Edit personal details');
        editBtn.setAttribute('aria-pressed', 'false');
        editBtn.title = 'Edit / Save';
        editBtn.innerHTML =
            '<svg class="bento-icon-edit" viewBox="0 0 24 24" aria-hidden="true">' +
                '<path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />' +
                '<path d="m15 5 4 4" />' +
            '</svg>' +
            '<svg class="bento-icon-check" viewBox="0 0 24 24" aria-hidden="true">' +
                '<path d="M20 6 9 17l-5-5" />' +
            '</svg>';

        detailsHeader.appendChild(detailsTitleWrap);
        detailsHeader.appendChild(editBtn);

        const fieldsGrid = document.createElement('div');
        fieldsGrid.className = 'bento-fields-grid';

        const nameLabelWrap = document.createElement('label');
        nameLabelWrap.className = 'bento-field';
        const nameLbl = document.createElement('span');
        nameLbl.className = 'bento-field-label';
        nameLbl.textContent = 'Display Name';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'bento-profile-input';
        nameInput.value = displayName;
        nameInput.readOnly = true;
        nameInput.maxLength = 40;
        nameLabelWrap.appendChild(nameLbl);
        nameLabelWrap.appendChild(nameInput);

        const userLabelWrap = document.createElement('label');
        userLabelWrap.className = 'bento-field';
        const userLbl = document.createElement('span');
        userLbl.className = 'bento-field-label';
        userLbl.textContent = 'User Name';
        const userInput = document.createElement('input');
        userInput.type = 'text';
        userInput.className = 'bento-profile-input';
        userInput.value = usernameHandle;
        userInput.readOnly = true;
        userInput.title = 'Username is fixed';
        userLabelWrap.appendChild(userLbl);
        userLabelWrap.appendChild(userInput);

        fieldsGrid.appendChild(nameLabelWrap);
        fieldsGrid.appendChild(userLabelWrap);

        let isEditing = false;
        editBtn.addEventListener('click', async () => {
            isEditing = !isEditing;
            editBtn.classList.toggle('is-checked', isEditing);
            editBtn.setAttribute('aria-pressed', String(isEditing));
            editBtn.setAttribute('aria-label', isEditing ? 'Save personal details' : 'Edit personal details');
            nameInput.readOnly = !isEditing;

            if (isEditing) {
                editHint.textContent = 'Editing mode — click checkmark to save';
                nameInput.focus();
                nameInput.select();
            } else {
                const nextName = nameInput.value.trim() || currentUser.username;
                nameInput.value = nextName;
                editHint.textContent = 'Click the pencil icon to edit your details';
                try {
                    const res = await fetch('/api/auth/me', {
                        method: 'PUT',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({ displayName: nextName }),
                    });
                    const data = await parseJsonSafe(res);
                    if (res.ok && data && data.user) {
                        currentUser = data.user;
                        nameH1.textContent = currentUser.displayName;
                        renderAvatarContent(avatarEl, currentUser);
                        updateChromeUI();
                        showToast('Personal details saved');
                    } else {
                        showToast((data && data.error) || 'Failed to save details');
                    }
                } catch (_) {
                    showToast('Failed to save details');
                }
            }
        });

        detailsCard.appendChild(detailsHeader);
        detailsCard.appendChild(fieldsGrid);

        // 2) Workspace Preferences Card
        const prefsCard = document.createElement('section');
        prefsCard.className = 'matte-card';
        prefsCard.setAttribute('aria-label', 'Workspace Preferences');

        const prefsHeader = document.createElement('header');
        prefsHeader.className = 'bento-card-header';
        prefsHeader.style.marginBottom = '18px';
        const prefsTitleWrap = document.createElement('div');
        const prefsH2 = document.createElement('h2');
        prefsH2.className = 'bento-card-title';
        prefsH2.textContent = 'Workspace Preferences';
        const prefsSub = document.createElement('p');
        prefsSub.className = 'bento-card-subtitle';
        prefsSub.textContent = 'Customize your default workspace behavior';
        prefsTitleWrap.appendChild(prefsH2);
        prefsTitleWrap.appendChild(prefsSub);
        prefsHeader.appendChild(prefsTitleWrap);
        prefsCard.appendChild(prefsHeader);

        // Helper to save a single personal preference cleanly
        function saveBentoPref(key, value) {
            const allSettings = readJsonStorage('ichtus_settings', {});
            allSettings[key] = value;
            writeJsonStorage('ichtus_settings', allSettings);
            if (!currentUser.preferences || typeof currentUser.preferences !== 'object') {
                currentUser.preferences = {};
            }
            currentUser.preferences[key] = value;
            scheduleSave();
        }

        // Row 1: Default View Selector Pills
        const rowView = document.createElement('div');
        rowView.className = 'bento-pref-row';
        const viewInfo = document.createElement('div');
        const viewTitle = document.createElement('div');
        viewTitle.className = 'bento-pref-title';
        viewTitle.textContent = 'Default View';
        const viewDesc = document.createElement('div');
        viewDesc.className = 'bento-pref-desc';
        viewDesc.textContent = 'Opening page after sign-in';
        viewInfo.appendChild(viewTitle);
        viewInfo.appendChild(viewDesc);

        const pillGroup = document.createElement('div');
        pillGroup.className = 'bento-pill-group';
        pillGroup.setAttribute('role', 'radiogroup');
        pillGroup.setAttribute('aria-label', 'Default view');

        ['Dashboard', 'Setlist', 'Agenda'].forEach(viewName => {
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = 'bento-view-pill' + (defaultView.toLowerCase() === viewName.toLowerCase() ? ' is-active' : '');
            pill.textContent = viewName;
            pill.addEventListener('click', () => {
                pillGroup.querySelectorAll('.bento-view-pill').forEach(p => p.classList.remove('is-active'));
                pill.classList.add('is-active');
                saveBentoPref('defaultView', viewName);
                showToast(`Default view set to ${viewName}`);
            });
            pillGroup.appendChild(pill);
        });

        rowView.appendChild(viewInfo);
        rowView.appendChild(pillGroup);
        prefsCard.appendChild(rowView);

        // Row 2: Notification Sound Toggle
        const rowSound = document.createElement('div');
        rowSound.className = 'bento-pref-row';
        const soundInfo = document.createElement('div');
        const soundTitle = document.createElement('div');
        soundTitle.className = 'bento-pref-title';
        soundTitle.textContent = 'Notification Sound';
        const soundDesc = document.createElement('div');
        soundDesc.className = 'bento-pref-desc';
        soundDesc.textContent = 'Play subtle alert tones during live cues';
        soundInfo.appendChild(soundTitle);
        soundInfo.appendChild(soundDesc);

        const soundSwitch = document.createElement('button');
        soundSwitch.type = 'button';
        soundSwitch.className = 'bento-switch-track';
        soundSwitch.setAttribute('role', 'switch');
        soundSwitch.setAttribute('aria-checked', String(notifSound));
        soundSwitch.setAttribute('aria-label', 'Toggle notification sound');
        const soundThumb = document.createElement('span');
        soundThumb.className = 'bento-switch-thumb';
        soundSwitch.appendChild(soundThumb);
        soundSwitch.addEventListener('click', () => {
            const next = soundSwitch.getAttribute('aria-checked') !== 'true';
            soundSwitch.setAttribute('aria-checked', String(next));
            saveBentoPref('notificationSound', next);
            showToast(`Notification sounds ${next ? 'enabled' : 'disabled'}`);
        });

        rowSound.appendChild(soundInfo);
        rowSound.appendChild(soundSwitch);
        prefsCard.appendChild(rowSound);

        // Row 3: Compact Mode Toggle
        const rowCompact = document.createElement('div');
        rowCompact.className = 'bento-pref-row';
        const compactInfo = document.createElement('div');
        const compactTitle = document.createElement('div');
        compactTitle.className = 'bento-pref-title';
        compactTitle.textContent = 'Compact Mode';
        const compactDesc = document.createElement('div');
        compactDesc.className = 'bento-pref-desc';
        compactDesc.textContent = 'Tighter card padding and spacing';
        compactInfo.appendChild(compactTitle);
        compactInfo.appendChild(compactDesc);

        const compactSwitch = document.createElement('button');
        compactSwitch.type = 'button';
        compactSwitch.className = 'bento-switch-track';
        compactSwitch.setAttribute('role', 'switch');
        compactSwitch.setAttribute('aria-checked', String(compactMode));
        compactSwitch.setAttribute('aria-label', 'Toggle compact mode');
        const compactThumb = document.createElement('span');
        compactThumb.className = 'bento-switch-thumb';
        compactSwitch.appendChild(compactThumb);
        compactSwitch.addEventListener('click', () => {
            const next = compactSwitch.getAttribute('aria-checked') !== 'true';
            compactSwitch.setAttribute('aria-checked', String(next));
            root.classList.toggle('is-compact', next);
            saveBentoPref('compactMode', next);
            showToast(`Compact mode ${next ? 'enabled' : 'disabled'}`);
        });

        rowCompact.appendChild(compactInfo);
        rowCompact.appendChild(compactSwitch);
        prefsCard.appendChild(rowCompact);

        // 3) Security & Password Card
        const pwCard = document.createElement('section');
        pwCard.className = 'matte-card';
        pwCard.setAttribute('aria-label', 'Change Password');

        const pwHeader = document.createElement('header');
        pwHeader.className = 'bento-card-header';
        pwHeader.style.marginBottom = '18px';
        const pwTitleWrap = document.createElement('div');
        const pwH2 = document.createElement('h2');
        pwH2.className = 'bento-card-title';
        pwH2.textContent = 'Change Password';
        const pwSub = document.createElement('p');
        pwSub.className = 'bento-card-subtitle';
        pwSub.textContent = 'Update your account password';
        pwTitleWrap.appendChild(pwH2);
        pwTitleWrap.appendChild(pwSub);
        pwHeader.appendChild(pwTitleWrap);
        pwCard.appendChild(pwHeader);

        const pwForm = document.createElement('form');

        const curPwWrap = document.createElement('label');
        curPwWrap.className = 'bento-field';
        curPwWrap.style.marginBottom = '14px';
        const curPwLbl = document.createElement('span');
        curPwLbl.className = 'bento-field-label';
        curPwLbl.textContent = 'Current Password';
        const curPwInput = document.createElement('input');
        curPwInput.type = 'password';
        curPwInput.required = true;
        curPwInput.placeholder = 'Enter current password';
        curPwInput.className = 'bento-profile-input';
        curPwInput.autocomplete = 'current-password';
        curPwWrap.appendChild(curPwLbl);
        curPwWrap.appendChild(curPwInput);

        const newPwGrid = document.createElement('div');
        newPwGrid.className = 'bento-fields-grid';

        const newPwWrap = document.createElement('label');
        newPwWrap.className = 'bento-field';
        const newPwLbl = document.createElement('span');
        newPwLbl.className = 'bento-field-label';
        newPwLbl.textContent = 'New Password';
        const newPwInput = document.createElement('input');
        newPwInput.type = 'password';
        newPwInput.required = true;
        newPwInput.minLength = 4;
        newPwInput.placeholder = 'Min. 4 characters';
        newPwInput.className = 'bento-profile-input';
        newPwInput.autocomplete = 'new-password';
        newPwWrap.appendChild(newPwLbl);
        newPwWrap.appendChild(newPwInput);

        const confirmPwWrap = document.createElement('label');
        confirmPwWrap.className = 'bento-field';
        const confirmPwLbl = document.createElement('span');
        confirmPwLbl.className = 'bento-field-label';
        confirmPwLbl.textContent = 'Confirm Password';
        const confirmPwInput = document.createElement('input');
        confirmPwInput.type = 'password';
        confirmPwInput.required = true;
        confirmPwInput.minLength = 4;
        confirmPwInput.placeholder = 'Repeat new password';
        confirmPwInput.className = 'bento-profile-input';
        confirmPwInput.autocomplete = 'new-password';
        confirmPwWrap.appendChild(confirmPwLbl);
        confirmPwWrap.appendChild(confirmPwInput);

        newPwGrid.appendChild(newPwWrap);
        newPwGrid.appendChild(confirmPwWrap);

        const pwErr = document.createElement('div');
        pwErr.className = 'profiles-error hidden';
        pwErr.style.marginTop = '12px';

        const pwActions = document.createElement('div');
        pwActions.className = 'bento-pw-actions';
        const pwSubmit = document.createElement('button');
        pwSubmit.type = 'submit';
        pwSubmit.className = 'bento-btn-primary bento-pw-submit';
        pwSubmit.textContent = 'Update Password';
        pwActions.appendChild(pwSubmit);

        pwForm.appendChild(curPwWrap);
        pwForm.appendChild(newPwGrid);
        pwForm.appendChild(pwErr);
        pwForm.appendChild(pwActions);

        pwForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            pwErr.classList.add('hidden');
            if (newPwInput.value.length < 4) {
                pwErr.textContent = 'New password must be at least 4 characters.';
                pwErr.classList.remove('hidden');
                return;
            }
            if (newPwInput.value !== confirmPwInput.value) {
                pwErr.textContent = 'New passwords do not match.';
                pwErr.classList.remove('hidden');
                return;
            }
            pwSubmit.disabled = true;
            try {
                const res = await fetch('/api/auth/me', {
                    method: 'PUT',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({
                        currentPassword: curPwInput.value,
                        newPassword: newPwInput.value,
                    }),
                });
                const data = await parseJsonSafe(res);
                if (!res.ok || !data || !data.success) {
                    throw new Error((data && data.error) || `Update failed (HTTP ${res.status})`);
                }
                curPwInput.value = '';
                newPwInput.value = '';
                confirmPwInput.value = '';
                showToast('Password updated');
            } catch (err) {
                pwErr.textContent = err.message || 'Could not update password.';
                pwErr.classList.remove('hidden');
            } finally {
                pwSubmit.disabled = false;
            }
        });

        pwCard.appendChild(pwForm);

        // 3b) Package & Access Summary Card
        const accessCard = document.createElement('section');
        accessCard.className = 'matte-card';
        accessCard.setAttribute('aria-label', 'Pakket & Functietoegang');

        const accessHeader = document.createElement('header');
        accessHeader.className = 'bento-card-header';
        const accessTitleWrap = document.createElement('div');
        const accessH2 = document.createElement('h2');
        accessH2.className = 'bento-card-title';
        accessH2.textContent = 'Pakket & Functietoegang';
        const accessSub = document.createElement('p');
        accessSub.className = 'bento-card-subtitle';
        accessSub.textContent = 'Overzicht van modules die je mag bedienen of alleen kunt bekijken';
        accessTitleWrap.appendChild(accessH2);
        accessTitleWrap.appendChild(accessSub);

        const accessBadge = document.createElement('span');
        accessBadge.className = 'perm-pkg-badge ' + (typeof permissions !== 'undefined'
            ? permissions.getPackageBadgeClass(currentUser)
            : 'pkg-full');
        accessBadge.textContent = typeof permissions !== 'undefined'
            ? permissions.getPackageFullLabel(currentUser)
            : 'Volledig Pakket';

        accessHeader.appendChild(accessTitleWrap);
        accessHeader.appendChild(accessBadge);
        accessCard.appendChild(accessHeader);

        if (typeof permissions !== 'undefined') {
            const accessGrid = document.createElement('div');
            accessGrid.className = 'perm-profile-grid';
            permissions.FEATURES.forEach(f => {
                const allowed = permissions.can(f.key, currentUser);
                const chip = document.createElement('div');
                chip.className = 'perm-profile-chip ' + (allowed ? 'is-allowed' : 'is-readonly');
                const lbl = document.createElement('span');
                lbl.textContent = f.label;
                const st = document.createElement('span');
                st.className = 'perm-profile-chip-state';
                st.textContent = allowed ? 'Actief' : 'Alleen lezen';
                chip.appendChild(lbl);
                chip.appendChild(st);
                accessGrid.appendChild(chip);
            });
            accessCard.appendChild(accessGrid);
        }

        rightCol.appendChild(detailsCard);
        rightCol.appendChild(accessCard);
        rightCol.appendChild(prefsCard);
        rightCol.appendChild(pwCard);

        // 4) Inline Admin Manage Users Card (replaces right-column cards when Manage Users is clicked)
        if (isAdmin && manageBtn) {
            const usersCard = document.createElement('section');
            usersCard.className = 'matte-card hidden';
            usersCard.setAttribute('aria-label', 'Manage Users');

            const usersHeader = document.createElement('header');
            usersHeader.className = 'bento-card-header';
            usersHeader.style.marginBottom = '18px';
            const usersTitleWrap = document.createElement('div');
            const usersH2 = document.createElement('h2');
            usersH2.className = 'bento-card-title';
            usersH2.textContent = 'Manage Users';
            const usersSub = document.createElement('p');
            usersSub.className = 'bento-card-subtitle';
            usersSub.textContent = 'Manage team accounts, roles, and passwords';
            usersTitleWrap.appendChild(usersH2);
            usersTitleWrap.appendChild(usersSub);

            const backToProfileBtn = document.createElement('button');
            backToProfileBtn.type = 'button';
            backToProfileBtn.className = 'bento-back-profile-btn';
            backToProfileBtn.textContent = '← Profile Settings';

            usersHeader.appendChild(usersTitleWrap);
            usersHeader.appendChild(backToProfileBtn);
            usersCard.appendChild(usersHeader);

            const usersBody = document.createElement('div');
            usersCard.appendChild(usersBody);
            rightCol.appendChild(usersCard);

            const setUsersMode = (active) => {
                root.classList.toggle('is-managing-users', active);
                aside.classList.toggle('hidden', active);
                detailsCard.classList.toggle('hidden', active);
                accessCard.classList.toggle('hidden', active);
                prefsCard.classList.toggle('hidden', active);
                pwCard.classList.toggle('hidden', active);
                usersCard.classList.toggle('hidden', !active);
                if (active) {
                    renderAdminUsersTab(usersBody);
                }
            };

            manageBtn.addEventListener('click', () => setUsersMode(true));
            backToProfileBtn.addEventListener('click', () => setUsersMode(false));
        }

        root.appendChild(aside);
        root.appendChild(rightCol);
        container.appendChild(root);
    }

    // ── Logout & Initialization ──────────────────────────────────────────────

    async function logout() {
        await flushSave();
        try {
            await fetch('/api/auth/logout', {
                method: 'POST',
                headers: authHeaders(),
            });
        } catch (_) {}
        setToken('');
        currentUser = null;
        document.documentElement.dataset.userRole = '';
        closeModal();
        updateChromeUI();
        // Refresh public login tiles so avatar/name changes show immediately
        try {
            const res = await fetch('/api/auth/status', { cache: 'no-store' });
            const data = await parseJsonSafe(res);
            if (data && Array.isArray(data.loginUsers)) {
                cachedLoginUsers = data.loginUsers;
            }
        } catch (_) {}
        showAuthGate('login');
    }

    async function init() {
        if (_initialized) return;
        _initialized = true;
        updateChromeUI();

        try {
            const res = await fetch('/api/auth/status', {
                headers: authHeaders(),
                cache: 'no-store',
            });
            const data = await parseJsonSafe(res);
            if (!res.ok || !data || !data.success) {
                console.warn('[AUTH] Status check failed:', res.status);
                return;
            }
            if (data.setupRequired) {
                showAuthGate('setup');
            } else if (data.authenticated && data.user) {
                applyUserSession(data.user);
                hideAuthGate();
                if (typeof router !== 'undefined') {
                    if (router.currentView === 'profile') {
                        renderProfileView();
                    } else if (!window.location.hash || window.location.hash === '#dashboard') {
                        const defView = data.user.preferences && data.user.preferences.defaultView;
                        if (defView && defView.toLowerCase() !== router.currentView) {
                            router.navigate(defView.toLowerCase());
                        }
                    }
                }
            } else {
                setToken('');
                showAuthGate('login', data.loginUsers || []);
            }
        } catch (err) {
            console.warn('[AUTH] Server unreachable:', err.message);
        }
    }

    async function refreshSessionPermissions() {
        if (!currentUser) return;
        try {
            const res = await fetch('/api/auth/status', {
                headers: authHeaders(),
                cache: 'no-store',
            });
            const data = await parseJsonSafe(res);
            if (res.ok && data && data.authenticated && data.user) {
                currentUser = data.user;
                document.documentElement.dataset.userRole = currentUser.role || 'user';
                updateChromeUI();
                if (typeof permissions !== 'undefined') {
                    permissions.applyAllLocks();
                }
                if (typeof router !== 'undefined' && router.currentView === 'profile') {
                    renderProfileView();
                }
            }
        } catch (_) {}
    }

    document.addEventListener('ws:auth:user_updated', (ev) => {
        const detail = ev && ev.detail ? ev.detail : {};
        if (currentUser && detail.userId === currentUser.id) {
            refreshSessionPermissions();
        }
    });

    return {
        init,
        openModal,
        closeModal,
        renderProfileView,
        logout,
        notifyDashboardChanged,
        notifyPreferencesChanged,
        flushSave,
        refreshSessionPermissions,
        getCurrentUser: () => currentUser,
        getActiveProfile: () => currentUser,
    };
})();

window.authModule = authModule;
window.profilesModule = authModule;
