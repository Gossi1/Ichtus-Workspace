// Integrations Module for Ichtus Workspace
const integrationModule = {
    initialized: false,

    // Source of truth — rendered into #integration-card-grid
    // `connected` is recomputed from settings on render so card status
    // always reflects reality, not a stale hard-coded value.
    INTEGRATIONS: [
        {
            id: 'propresenter',
            name: 'ProPresenter',
            icon: 'PP',
            iconTheme: 'orange',
            tagline: '',
            description: 'Follow slides and timers in live service dashboards.',
            // connected / accountName refreshed by _applyProPresenterState()
            connected: false,
            accountName: '',
            primaryAction: true,
            actionLabel: 'Connect',
            managedByModal: true
        },
        {
            id: 'worshiptools-api',
            name: 'WorshipTools API',
            icon: 'WT',
            iconTheme: 'green',
            tagline: 'Direct Cloud Sync',
            description: 'Directe koppeling met WorshipTools Planning & diensten via de officiële API (geen extensie nodig).',
            connected: false,
            accountName: '',
            primaryAction: true,
            actionLabel: 'Beheren',
            managedByModal: true
        },
        {
            id: 'x32-console',
            name: 'Behringer X32 / M32',
            icon: 'X32',
            iconTheme: 'blue',
            tagline: 'OSC Mixer Bridge',
            description: 'Configureer het IP-adres van de X32/M32 mengtafel voor Stage Builder kanaal-recalls en scribble strips.',
            connected: false,
            accountName: '',
            primaryAction: true,
            actionLabel: 'Beheren',
            managedByModal: true
        }
    ],

    init() {
        if (this.initialized) return;
        this.initialized = true;
        this._bindCardEvents();
        this._bindModalEvents();
        this.render();

        // Re-sync every time the integration view comes into focus
        if (typeof router !== 'undefined') {
            const orig = router.navigate.bind(router);
            router.navigate = (view, updateHash) => {
                const result = orig(view, updateHash);
                if (view === 'integration') {
                    this._applyProPresenterState();
                    this._applyX32State();
                    this.loadWorshipToolsConfig();
                    this.loadX32Status();
                    this.render();
                }
                return result;
            };
        }

        // WorshipTools config live sync listener
        document.addEventListener('ws:worshiptools:config_updated', (e) => {
            console.log('[integrationModule] WorshipTools config updated via WS:', e.detail);
            this.loadWorshipToolsConfig();
            if (this._isWtModalOpen()) {
                this._showWtModalStatus('✓ Gegevens succesvol automatisch gesynchroniseerd!', 'success');
            }
        });

        // X32 live connection status listener (disconnect detection + auto-reconnect)
        document.addEventListener('ws:x32:status', (e) => {
            const d = (e && e.detail) || {};
            this._lastX32Connected = !!d.connected;
            this._lastX32Model = d.model || d.consoleName || '';
            this._applyX32State();
            if (typeof router !== 'undefined' && router.currentView === 'integration') {
                this.render();
            }
        });

        // Initial config load
        this.loadWorshipToolsConfig();
        this.loadX32Status();
    },

    // ── Card event delegation ──────────────────────────────────────────
    _bindCardEvents() {
        const grid = document.getElementById('integration-card-grid');
        if (!grid || grid._integrationDelegated) return;
        grid._integrationDelegated = true;
        grid.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-action]');
            if (!btn) return;
            const id = btn.dataset.action;
            if (id === 'propresenter') {
                this.openProPresenterModal();
            } else if (id === 'worshiptools-ext') {
                this.openWorshipToolsExtModal();
            } else if (id === 'worshiptools-api') {
                this.openWorshipToolsModal();
            } else if (id === 'x32-console') {
                this.openX32Modal();
            }
        });
    },

    render() {
        const grid = document.getElementById('integration-card-grid');
        if (!grid) return;
        this._applyProPresenterState();
        this._applyWorshipToolsExtState();
        this._applyX32State();
        grid.innerHTML = this.INTEGRATIONS.map(i => this._cardMarkup(i)).join('');
    },

    // Re-read the ProPresenter connection state from settings so the card
    // label/dot reflect reality (instead of a hard-coded literal).
    _applyProPresenterState() {
        if (typeof settingsModule === 'undefined') return;
        const ip     = settingsModule.getSetting('proPresenterIp');
        const port   = settingsModule.getSetting('proPresenterPort');
        const pass   = settingsModule.getSetting('proPresenterPassword');
        const haveCredentials = !!ip && !!port && this._lastProConnected === true;

        const card = this.INTEGRATIONS.find(i => i.id === 'propresenter');
        if (!card) return;
        card.connected = haveCredentials;
        card.accountName = haveCredentials ? `${ip}:${port}` : '';
        card.actionLabel = haveCredentials ? 'Manage' : 'Connect';
        // password presence hints present but we don't show it on the card.
        void pass;
    },

    // Last test outcome — used by _applyProPresenterState() above.
    _lastProConnected: false,
    // Guard against parallel auto-connect attempts (e.g. if app.js and a
    // view-init fire roughly at the same time on cold-boot).
    _autoConnecting: false,

    // Called once on app boot. If the user previously saved ProPresenter
    // credentials, reconnect silently so the rest of the app can rely on
    // the API being available without forcing a modal visit.
    async autoConnectProPresenter() {
        if (this._autoConnecting) return;
        if (typeof settingsModule === 'undefined') return;

        const ip = settingsModule.getSetting('proPresenterIp');
        const port = settingsModule.getSetting('proPresenterPort');
        if (!ip || !port) return; // nothing saved — leave disconnected

        this._autoConnecting = true;
        try {
            const password = settingsModule.getSetting('proPresenterPassword') || '';
            const ok = await this._probeProPresenter(ip, port, password);
            this._lastProConnected = ok;
            if (ok && typeof console !== 'undefined') {
                console.info(`[integrationModule] ProPresenter reachable at ${ip}:${port}`);
            }
            // Only re-render if the user is actually looking at the
            // integration view — otherwise there's no card to update.
            if (typeof router !== 'undefined' && router.currentView === 'integration') {
                this._applyProPresenterState();
                this.render();
            }
        } finally {
            this._autoConnecting = false;
        }
    },

    // ── Modal: open / close / submit ────────────────────────────────────

    openProPresenterModal() {
        if (typeof settingsModule === 'undefined') {
            console.warn('integrationModule: settingsModule missing, cannot open ProPresenter modal');
            return;
        }
        const modal = document.getElementById('integration-pp-modal');
        if (!modal) return;

        // Prefill from settings
        this._setModalField('integration-pp-ip', settingsModule.getSetting('proPresenterIp'));
        this._setModalField('integration-pp-port', settingsModule.getSetting('proPresenterPort'));
        this._setModalField('integration-pp-password', settingsModule.getSetting('proPresenterPassword') || '');

        // Reset status banner
        const banner = document.getElementById('integration-pp-status');
        if (banner) {
            banner.className = 'integration-pp-status';
            banner.style.display = 'none';
            banner.textContent = '';
        }

        modal.classList.remove('hidden');
        const ipField = document.getElementById('integration-pp-ip');
        if (ipField) ipField.focus();
    },

    closeProPresenterModal() {
        const modal = document.getElementById('integration-pp-modal');
        if (modal) modal.classList.add('hidden');
    },

    _setModalField(id, value) {
        const el = document.getElementById(id);
        if (el) el.value = value == null ? '' : value;
    },

    _bindModalEvents() {
        // Allow clicking the backdrop to dismiss
        const modal = document.getElementById('integration-pp-modal');
        if (modal && !modal._integrationDelegated) {
            modal._integrationDelegated = true;
            modal.addEventListener('click', (e) => {
                if (e.target === modal) this.closeProPresenterModal();
            });
        }
        const wtModal = document.getElementById('integration-wt-modal');
        if (wtModal && !wtModal._integrationDelegated) {
            wtModal._integrationDelegated = true;
            wtModal.addEventListener('click', (e) => {
                if (e.target === wtModal) this.closeWorshipToolsModal();
            });
        }
        const x32Modal = document.getElementById('integration-x32-modal');
        if (x32Modal && !x32Modal._integrationDelegated) {
            x32Modal._integrationDelegated = true;
            x32Modal.addEventListener('click', (e) => {
                if (e.target === x32Modal) this.closeX32Modal();
            });
        }
        // Persist as you type so a reload doesn't lose what was typed.
        // Using input (not change) means we capture every keystroke.
        const fieldMap = {
            'integration-pp-ip': 'proPresenterIp',
            'integration-pp-port': 'proPresenterPort',
            'integration-pp-password': 'proPresenterPassword'
        };
        Object.keys(fieldMap).forEach((fieldId) => {
            const el = document.getElementById(fieldId);
            if (!el || el._integrationBound) return;
            el._integrationBound = true;
            const key = fieldMap[fieldId];
            el.addEventListener('input', () => {
                if (typeof settingsModule === 'undefined') return;
                const raw = el.value;
                // Strip surrounding whitespace; trim port too.
                const value = fieldId === 'integration-pp-password' ? raw : raw.trim();
                settingsModule.setSetting(key, value);
            });
        });
        // Esc to close
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const pp = document.getElementById('integration-pp-modal');
                const wt = document.getElementById('integration-wt-ext-modal');
                const wtm = document.getElementById('integration-wt-modal');
                const x32 = document.getElementById('integration-x32-modal');
                if (pp && !pp.classList.contains('hidden')) this.closeProPresenterModal();
                if (wt && !wt.classList.contains('hidden')) this.closeWorshipToolsExtModal();
                if (wtm && !wtm.classList.contains('hidden')) this.closeWorshipToolsModal();
                if (x32 && !x32.classList.contains('hidden')) this.closeX32Modal();
            }
        });
    },

    // ── Modal: WorshipTools Extension ────────────────────────────────────

    openWorshipToolsExtModal() {
        const modal = document.getElementById('integration-wt-ext-modal');
        if (!modal) return;
        this._applyWorshipToolsExtState();
        modal.classList.remove('hidden');
    },

    closeWorshipToolsExtModal() {
        const modal = document.getElementById('integration-wt-ext-modal');
        if (modal) modal.classList.add('hidden');
    },

    async copyExtPath() {
        const extPath = window.location.origin + '/extensions/worshiptools-sync';
        try {
            await navigator.clipboard.writeText(extPath);
            this._showCopyFeedback('Pad gekopieerd!');
        } catch (_) {
            // Fallback: select text for manual copy
            const input = document.createElement('input');
            input.value = extPath;
            document.body.appendChild(input);
            input.select();
            document.execCommand('copy');
            document.body.removeChild(input);
            this._showCopyFeedback('Pad gekopieerd!');
        }
    },

    _showCopyFeedback(msg) {
        const status = document.getElementById('wt-ext-status');
        if (!status) return;
        status.innerHTML = `<div class='wt-ext-copied'>✓ ${msg}</div>`;
        setTimeout(() => { status.innerHTML = ''; }, 2000);
    },

    _applyWorshipToolsExtState() {
        const status = document.documentElement.dataset.ichtusBridge;
        const card = this.INTEGRATIONS.find(i => i.id === 'worshiptools-ext');
        if (!card) return;

        if (status === 'active' || status === 'loaded') {
            card.connected = true;
            card.accountName = status === 'active' ? 'Actief ✓' : 'Geladen...';
            card.actionLabel = 'Geïnstalleerd';
        } else {
            card.connected = false;
            card.accountName = '';
            card.actionLabel = 'Installeer';
        }
    },

    toggleProPresenterPasswordVisibility() {
        const field = document.getElementById('integration-pp-password');
        const toggle = document.getElementById('integration-pp-password-toggle');
        if (!field || !toggle) return;
        if (field.type === 'password') {
            field.type = 'text';
            toggle.textContent = '🙈';
        } else {
            field.type = 'password';
            toggle.textContent = '👁';
        }
    },

    async submitProPresenterConnection() {
        if (typeof settingsModule === 'undefined') return;

        const ip       = (document.getElementById('integration-pp-ip')?.value || '').trim();
        const port     = (document.getElementById('integration-pp-port')?.value || '').trim() || '50001';
        const password = document.getElementById('integration-pp-password')?.value || '';

        if (!ip) {
            this._showModalStatus('Vul een IP-adres in.', 'error');
            return;
        }

        const submitBtn = document.getElementById('integration-pp-submit');
        if (submitBtn) submitBtn.disabled = true;

        this._showModalStatus(`Verbinden met ${ip}:${port}…`, 'pending');

        // Persist user input FIRST — even if the probe fails we want the
        // last-typed values to survive across reloads.
        settingsModule.setSetting('proPresenterIp', ip);
        settingsModule.setSetting('proPresenterPort', port);
        if (password) {
            settingsModule.setSetting('proPresenterPassword', password);
        } else {
            // Empty password → clear the key so we don't ship a stale one.
            settingsModule.setSetting('proPresenterPassword', '');
        }

        const ok = await this._probeProPresenter(ip, port, password);
        if (ok) {
            this._lastProConnected = true;
            this._showModalStatus('✓ Verbonden. Gegevens opgeslagen.', 'success');
            this.render();
            setTimeout(() => this.closeProPresenterModal(), 600);
        } else {
            this._lastProConnected = false;
            this._showModalStatus(`✗ Niet bereikbaar (${ip}:${port}). Controleer IP en of ProPresenter draait.`, 'error');
            this.render();
        }

        if (submitBtn) submitBtn.disabled = false;
    },

    // Probes /v1/looks (exists in every ProPresenter version) using Basic
    // auth when a password is supplied. Returns boolean.
    async _probeProPresenter(ip, port, password) {
        try {
            const headers = {};
            if (password) {
                // ProPresenter's REST API uses HTTP Basic with user "API".
                headers['Authorization'] = 'Basic ' + this._base64('API:' + password);
            }
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), 4000);
            const res = await fetch(`http://${ip}:${port}/v1/looks`, {
                method: 'GET',
                headers,
                signal: controller.signal
            });
            clearTimeout(t);
            return res.ok;
        } catch (err) {
            return false;
        }
    },

    _base64(str) {
        // Works in both browser and mixed-script contexts.
        try { return btoa(str); }
        catch { return Buffer.from(str).toString('base64'); }
    },

    _showModalStatus(message, type) {
        const el = document.getElementById('integration-pp-status');
        if (!el) return;
        el.style.display = 'block';
        el.textContent = message;
        el.className = `integration-pp-status status-${type}`;
    },

    // ── Card markup ─────────────────────────────────────────────────────
    _cardMarkup(item) {
        const iconClass = `int-icon-${item.iconTheme || 'slate'}`;
        const statusRow = item.connected && item.accountName
            ? `<div class="integration-card-status">
                 <span class="integration-dot"></span>
                 <span>${this._escape(item.accountName)}</span>
               </div>`
            : '';
        const titleRow = item.learnMoreUrl
            ? `<div class="integration-card-title-row">
                 <h3 class="integration-card-title">${this._escape(item.name)}</h3>
                 <a href="${this._escape(item.learnMoreUrl)}" class="integration-card-extlink" title="${this._escape(item.name)}">
                   <i class="fa-solid fa-arrow-up-right-from-square"></i>
                 </a>
               </div>`
            : `<h3 class="integration-card-title">${this._escape(item.name)}</h3>`;

        const tagline = item.tagline
            ? `<div class="integration-card-tagline">${this._escape(item.tagline)}</div>`
            : '';
        const btnClass = item.primaryAction ? 'integration-btn primary' : 'integration-btn';
        const chevron = `<svg viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"></polyline></svg>`;

        return `
            <article class="integration-card" data-integration-id="${this._escape(item.id)}">
                <div>
                    <div class="integration-card-head">
                        <div class="integration-card-icon ${iconClass}">${this._escape(item.icon)}</div>
                        <div>
                            ${titleRow}
                            ${tagline}
                        </div>
                    </div>
                    <p class="integration-card-desc">${this._escape(item.description)}</p>
                </div>
                <div class="integration-card-footer">
                    ${statusRow}
                    <button type="button" class="${btnClass}" data-action="${this._escape(item.id)}">
                        <span>${this._escape(item.actionLabel)}</span>
                        ${chevron}
                    </button>
                </div>
            </article>
        `;
    },

    // Minimal HTML escape so user-facing strings can't break the layout.
    _escape(value) {
        if (value === undefined || value === null) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    },

    // ── Modal: WorshipTools API Configuration ────────────────────────────

    _isWtModalOpen() {
        const modal = document.getElementById('integration-wt-modal');
        return modal && !modal.classList.contains('hidden');
    },

    async openWorshipToolsModal() {
        const modal = document.getElementById('integration-wt-modal');
        if (!modal) return;

        // Reset status banner
        const banner = document.getElementById('integration-wt-status');
        if (banner) {
            banner.className = 'integration-pp-status';
            banner.style.display = 'none';
            banner.textContent = '';
        }

        modal.classList.remove('hidden');
        await this.loadWorshipToolsConfig();
    },

    closeWorshipToolsModal() {
        const modal = document.getElementById('integration-wt-modal');
        if (modal) modal.classList.add('hidden');
    },

    toggleWtPasswordVisibility(fieldId, btn) {
        const field = document.getElementById(fieldId);
        if (!field) return;
        if (field.type === 'password') {
            field.type = 'text';
            if (btn) btn.textContent = '🙈';
        } else {
            field.type = 'password';
            if (btn) btn.textContent = '👁';
        }
    },

    async loadWorshipToolsConfig() {
        try {
            const res = await fetch('/api/worshiptools/config');
            if (!res.ok) return;
            const data = await res.json();

            const card = this.INTEGRATIONS.find(i => i.id === 'worshiptools-api');
            if (card) {
                card.connected = !!data.configured;
                card.accountName = data.configured
                    ? (data.accountId ? 'Account: ' + data.accountId.slice(0, 8) + '...' : 'Cloud Sync Actief')
                    : 'Niet geconfigureerd';
                card.actionLabel = data.configured ? 'Beheren' : 'Verbinden';
                this.render();
            }

            // Fill inputs if modal is present
            if (document.getElementById('integration-wt-account-id')) {
                this._setModalField('integration-wt-account-id', data.accountId || '');
                this._setModalField('integration-wt-api-key', data.apiKeyMasked || (data.hasApiKey ? '••••••••••••••••' : ''));
                this._setModalField('integration-wt-refresh-token', data.hasRefreshToken ? '••••••••••••••••' : '');
                this._setModalField('integration-wt-api-token', data.hasApiToken ? '••••••••••••••••' : '');
            }

            return data;
        } catch (err) {
            console.error('[integrationModule] loadWorshipToolsConfig fout:', err);
        }
    },

    async openWorshipToolsLogin() {
        if (window.permissions && !window.permissions.guard('integrations', 'WorshipTools inloggen')) return;
        this._showWtModalStatus('Inlogvenster openen... Log in bij WorshipTools om alle sleutels automatisch op te halen.', 'pending');
        try {
            const resp = await fetch('/api/worshiptools/open-login', { method: 'POST' });
            if (!resp.ok) {
                throw new Error('Server gaf status ' + resp.status);
            }
        } catch (err) {
            this._showWtModalStatus('Kon inlogvenster niet openen: ' + err.message, 'error');
        }
    },

    async saveWorshipToolsConfig() {
        if (window.permissions && !window.permissions.guard('integrations', 'WorshipTools opslaan')) return;
        const accountId = (document.getElementById('integration-wt-account-id')?.value || '').trim();
        let apiKey = (document.getElementById('integration-wt-api-key')?.value || '').trim();
        let refreshToken = (document.getElementById('integration-wt-refresh-token')?.value || '').trim();
        let apiToken = (document.getElementById('integration-wt-api-token')?.value || '').trim();

        // Do not send placeholder / masked values to avoid overwriting existing stored secrets
        if (apiKey.includes('****') || apiKey.includes('•')) apiKey = null;
        if (refreshToken.includes('****') || refreshToken.includes('•')) refreshToken = null;
        if (apiToken.includes('****') || apiToken.includes('•')) apiToken = null;

        const saveBtn = document.getElementById('btn-wt-save');
        if (saveBtn) saveBtn.disabled = true;

        this._showWtModalStatus('Instellingen opslaan op de server...', 'pending');

        try {
            const res = await fetch('/api/worshiptools/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    accountId: accountId || null,
                    apiKey: apiKey || null,
                    refreshToken: refreshToken || null,
                    apiToken: apiToken || null
                })
            });

            const data = await res.json();
            if (res.ok && data.success) {
                this._showWtModalStatus('✓ WorshipTools configuratie succesvol opgeslagen!', 'success');
                await this.loadWorshipToolsConfig();
            } else {
                this._showWtModalStatus('✗ Fout bij opslaan: ' + (data.error || 'Onbekende fout'), 'error');
            }
        } catch (err) {
            this._showWtModalStatus('✗ Netwerkfout bij opslaan: ' + err.message, 'error');
        } finally {
            if (saveBtn) saveBtn.disabled = false;
        }
    },

    async testWorshipToolsConnection() {
        if (window.permissions && !window.permissions.guard('integrations', 'WorshipTools testen')) return;
        const testBtn = document.getElementById('btn-wt-test');
        if (testBtn) testBtn.disabled = true;

        this._showWtModalStatus('Verbinding met WorshipTools & Firestore testen...', 'pending');

        try {
            const res = await fetch('/api/worshiptools/test', { method: 'POST' });
            const data = await res.json();

            if (res.ok && data.success) {
                this._showWtModalStatus('✓ ' + data.message, 'success');
                await this.loadWorshipToolsConfig();
            } else {
                this._showWtModalStatus('✗ ' + (data.error || 'Verbinding mislukt'), 'error');
            }
        } catch (err) {
            this._showWtModalStatus('✗ Fout bij testen: ' + err.message, 'error');
        } finally {
            if (testBtn) testBtn.disabled = false;
        }
    },

    _showWtModalStatus(message, type) {
        const el = document.getElementById('integration-wt-status');
        if (!el) return;
        el.style.display = 'block';
        el.textContent = message;
        el.className = 'integration-pp-status status-' + type;
    },

    // ── Modal: Behringer X32 / M32 Console ───────────────────────────────

    DEFAULT_X32_IP: '192.168.180.198',
    _lastX32Connected: false,
    _lastX32Model: '',

    getX32Ip() {
        try {
            const stored = localStorage.getItem('x32:x32ip');
            if (typeof stored === 'string' && stored.trim()) return stored.trim();
        } catch (_) {}
        return this.DEFAULT_X32_IP;
    },

    _applyX32State() {
        const card = this.INTEGRATIONS.find(i => i.id === 'x32-console');
        if (!card) return;
        const ip = this.getX32Ip();
        card.connected = this._lastX32Connected === true;
        card.accountName = this._lastX32Connected
            ? (this._lastX32Model ? `${this._lastX32Model} · ${ip}` : ip)
            : '';
        card.actionLabel = this._lastX32Connected ? 'Beheren' : 'Verbinden';
    },

    async loadX32Status() {
        try {
            const res = await fetch('/api/x32/presets/status');
            if (!res.ok) return;
            const data = await res.json();
            this._lastX32Connected = !!(data && data.connected);
            this._lastX32Model = (data && (data.model || data.consoleName)) || '';
            this._applyX32State();
            if (typeof router !== 'undefined' && router.currentView === 'integration') {
                this.render();
            }
        } catch (_) {
            // Bridge offline or unreachable — keep disconnected state
        }
    },

    openX32Modal() {
        const modal = document.getElementById('integration-x32-modal');
        if (!modal) return;
        this._setModalField('integration-x32-ip', this.getX32Ip());
        const banner = document.getElementById('integration-x32-status');
        if (banner) {
            banner.className = 'integration-pp-status';
            banner.style.display = 'none';
            banner.textContent = '';
        }
        modal.classList.remove('hidden');
        const ipField = document.getElementById('integration-x32-ip');
        if (ipField) ipField.focus();
    },

    closeX32Modal() {
        const modal = document.getElementById('integration-x32-modal');
        if (modal) modal.classList.add('hidden');
    },

    _showX32ModalStatus(message, type) {
        const el = document.getElementById('integration-x32-status');
        if (!el) return;
        el.style.display = 'block';
        el.textContent = message;
        el.className = 'integration-pp-status status-' + type;
    },

    _persistX32Ip(ip) {
        const clean = (ip || '').trim();
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) {
            this._showX32ModalStatus('Vul een geldig IPv4-adres in (bijv. 192.168.180.198).', 'error');
            return null;
        }
        try {
            localStorage.setItem('x32:x32ip', clean);
        } catch (_) {}
        if (typeof stagebuilderModule !== 'undefined' && typeof stagebuilderModule._syncX32IpDisplay === 'function') {
            stagebuilderModule._syncX32IpDisplay();
        }
        return clean;
    },

    saveX32Config() {
        if (window.permissions && !window.permissions.guard('integrations', 'X32 configuratie opslaan')) return;
        const raw = document.getElementById('integration-x32-ip')?.value || '';
        const ip = this._persistX32Ip(raw);
        if (!ip) return;
        this._applyX32State();
        this.render();
        this._showX32ModalStatus('✓ IP-adres opgeslagen (' + ip + ').', 'success');
    },

    async submitX32Connection() {
        const raw = document.getElementById('integration-x32-ip')?.value || '';
        const ip = this._persistX32Ip(raw);
        if (!ip) return;

        const submitBtn = document.getElementById('integration-x32-submit');
        if (submitBtn) submitBtn.disabled = true;
        this._showX32ModalStatus('Verbinden met X32 op ' + ip + '…', 'pending');

        try {
            const r = await fetch('/api/x32/presets/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ip })
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
                throw new Error(data.error || ('HTTP ' + r.status));
            }
            this._lastX32Connected = true;
            this._lastX32Model = data.model || data.consoleName || 'X32';
            this._applyX32State();
            this.render();
            this._showX32ModalStatus('✓ Verbonden met ' + this._lastX32Model + ' (' + ip + ').', 'success');
            if (typeof stagebuilderModule !== 'undefined') {
                stagebuilderModule._setUserDisconnectedFlag(false);
                stagebuilderModule._syncX32IpDisplay();
            }
            setTimeout(() => this.closeX32Modal(), 700);
        } catch (err) {
            this._lastX32Connected = false;
            this._applyX32State();
            this.render();
            this._showX32ModalStatus('✗ Niet bereikbaar (' + ip + '): ' + err.message, 'error');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    },

};
