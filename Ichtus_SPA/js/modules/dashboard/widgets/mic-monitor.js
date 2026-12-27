/**
 * Mic & IEM Monitor Widget Module
 * 
 * Handles:
 * - Real-time mic data from the Ichtus server (WebSocket hub + REST)
 * - 3D flip cards for mic info (front) and editing (back)
 * - Roster auto-assignment from WorshipTools extension
 * - AV Stage Business Rules for mic allocation
 * - Hardware write-back via the server (no Firebase)
 * 
 * Namespace: window.dashboardWidgets.micMonitor
 */
window.dashboardWidgets = window.dashboardWidgets || {};
window.dashboardWidgets.micMonitor = {

    _micLocalCache: [],
    _iemListenerAdded: false,
    _onIemStatus: null,
    _rosterListenerAdded: false,
    _wtSyncInFlight: false,
    _wtInitialSyncDone: false,

    _initMicMonitor() {
        this._initIemListener();
        this._initRosterListener();
        if (this._micLocalCache && this._micLocalCache.length > 0) {
            this._renderMicCardsDOM(this._micLocalCache);
        }
        this._fetchIemStatus();
    },

    // Server pushes iem:status over the WebSocket hub (ws-client.js
    // dispatches it as a ws:iem:status CustomEvent) whenever the
    // assignment changes — on any device.
    _initIemListener() {
        if (this._iemListenerAdded) return;
        this._iemListenerAdded = true;
        this._onIemStatus = (e) => {
            const channels = e.detail?.channels;
            if (!channels || !Array.isArray(channels)) return;
            this._micLocalCache = channels;
            this._renderMicCardsDOM(channels);
        };
        document.addEventListener('ws:iem:status', this._onIemStatus);
    },

    // Hydratatie: haal de huidige status op bij het laden van de widget
    // (dekt ook de periode vóór de eerste WebSocket broadcast).
    async _fetchIemStatus() {
        try {
            const resp = await fetch('/api/iem/status', { cache: 'no-store' });
            if (!resp.ok) {
                console.warn('[MIC] Status endpoint niet bereikbaar:', resp.status);
                return;
            }
            const data = await resp.json();
            if (data.channels && Array.isArray(data.channels)) {
                this._micLocalCache = data.channels;
                this._renderMicCardsDOM(data.channels);

                const hasAssigned = data.channels.some(c => c.active && c.name && c.name !== 'Unassigned / Standby');
                if (!hasAssigned || !this._wtInitialSyncDone) {
                    this._wtInitialSyncDone = true;
                    this._syncFromWorshipTools();
                }
            }
        } catch (err) {
            console.warn('[MIC] Status ophalen mislukt:', err.message);
        }
    },

    async _syncFromWorshipTools(preferredServiceId) {
        if (this._wtSyncInFlight) return;
        this._wtSyncInFlight = true;
        try {
            let serviceId = preferredServiceId || '';
            if (!serviceId) {
                try { serviceId = localStorage.getItem('wt_selected_service') || ''; } catch (e) {}
            }

            const svcsResp = await fetch('/api/worshiptools-services/services', { cache: 'no-store' });
            if (svcsResp.ok) {
                const svcsData = await svcsResp.json();
                const upcoming = Array.isArray(svcsData.upcoming) ? svcsData.upcoming : [];
                const past = Array.isArray(svcsData.past) ? svcsData.past : [];
                const all = upcoming.concat(past);

                // Als de opgeslagen serviceId niet (meer) bestaat of in het verleden ligt terwijl er een komende dienst is,
                // kies dan de eerstvolgende dienst.
                const found = serviceId ? all.find(s => s.id === serviceId) : null;
                if (!found || (found.isPast && upcoming.length > 0 && !preferredServiceId)) {
                    serviceId = (upcoming[0] && upcoming[0].id) || (past[0] && past[0].id) || '';
                }
            }

            if (!serviceId) return;

            const rosterResp = await fetch('/api/worshiptools-services/services/' + encodeURIComponent(serviceId) + '/roster', { cache: 'no-store' });
            if (!rosterResp.ok) return;
            const rosterData = await rosterResp.json();
            if (rosterData && Array.isArray(rosterData.roster) && rosterData.roster.length > 0) {
                this._processRoster(rosterData.roster);
            }
        } catch (err) {
            console.warn('[MIC] Auto-sync vanuit WorshipTools mislukt:', err.message);
        } finally {
            this._wtSyncInFlight = false;
        }
    },

    _renderMicCardsDOM(channels) {
        const grids = document.querySelectorAll('#mic-monitor-grid, .mic-monitor-grid');
        if (!grids || grids.length === 0) return;

        const escapeHtml = str => String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        const safeAvatarUrl = (url) => {
            if (!url || typeof url !== 'string') return '';
            const t = url.trim();
            if (t.startsWith('http://') || t.startsWith('https://') || t.startsWith('data:image/')) {
                return t.replace(/["'()]/g, '');
            }
            return '';
        };

        grids.forEach(gridContainer => {
            if (gridContainer.querySelector('.mic-flip-card.flipped')) return;

            if (!channels || channels.length === 0) {
                gridContainer.innerHTML = '<div class="pp-loading">Geen data…</div>';
                return;
            }

            const totalCount = channels.length;
            const activeCount = channels.filter(c => Boolean(c.active && c.name && c.name !== 'Unassigned / Standby')).length;
            const standbyCount = Math.max(0, totalCount - activeCount);
            const percent = totalCount > 0 ? Math.round((activeCount / totalCount) * 100) : 0;

            const tilesHtml = channels.map(mic => {
                const rawName = mic.name || 'Unassigned / Standby';
                const isAssigned = Boolean(mic.active && rawName !== 'Unassigned / Standby');
                const micId = parseInt(mic.mic_id) || 0;
                const displayName = escapeHtml(isAssigned ? rawName : 'Standby');
                const rawIem = (mic.iem_pack || `IEM ${micId}`).trim();
                const shortIem = escapeHtml(rawIem.replace(/^IEM\s+Pack\s+/i, 'IEM '));
                const iemPackAttr = escapeHtml(mic.iem_pack || '');
                const frequency = escapeHtml(mic.frequency || '—');
                const frequencyAttr = escapeHtml(mic.frequency || '');
                const avatarUrl = safeAvatarUrl(mic.avatar_url);
                const initial = escapeHtml((String(rawName || '').trim().charAt(0) || String(micId)).toUpperCase());

                const frontTile = isAssigned
                    ? `<div class="mic-flip-front mic-tile mic-tile-active">
                            <div class="mic-tile-avatar mic-tile-avatar-active"${avatarUrl ? ` style="background-image:url('${avatarUrl}');"` : ''}>
                                ${avatarUrl ? '' : `<span>${initial}</span>`}
                                <span class="mic-tile-dot" aria-hidden="true"></span>
                            </div>
                            <div class="mic-tile-name">${displayName}</div>
                            <div class="mic-tile-meta">MIC ${micId}</div>
                            <div class="mic-tile-freq">${frequency}</div>
                       </div>`
                    : `<div class="mic-flip-front mic-tile mic-tile-standby">
                            <div class="mic-tile-avatar mic-tile-avatar-standby">
                                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <circle cx="12" cy="8" r="3.5" />
                                    <path d="M5 19.5c0-3.3 3.1-5.5 7-5.5s7 2.2 7 5.5v.5H5v-.5z" />
                                </svg>
                            </div>
                            <div class="mic-tile-name">${displayName}</div>
                            <div class="mic-tile-meta">MIC ${micId}</div>
                            <div class="mic-tile-freq">${frequency}</div>
                       </div>`;

                return `<div class="mic-flip-card" data-mic-id="${micId}" onclick="dashboardModule._flipMicCard(${micId})">
                    <div class="mic-flip-inner">
                        ${frontTile}
                        <div class="mic-flip-back">
                            <div class="mic-card-header">
                                <span class="mic-label">CONFIG MIC ${micId}</span>
                            </div>
                            <div class="mic-edit-fields">
                                <div class="mic-edit-row">
                                    <label>RF Frequentie</label>
                                    <input type="text" class="mic-input edit-freq" value="${frequencyAttr}" placeholder="000.000 MHz" onclick="event.stopPropagation()">
                                </div>
                            </div>
                        </div>
                    </div>
                </div>`;
            }).join('');

            gridContainer.innerHTML = `
                <div class="mic-growth-shell">
                    <div class="mic-growth-header">
                        <h2 class="mic-growth-title">Mics</h2>
                        <div class="mic-hero-actions">
                            <button type="button" class="mic-icon-btn" title="Sync channels" onclick="event.stopPropagation(); window.dashboardWidgets.micMonitor._manualSync(this)">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                                    <path d="M3 3v5h5" />
                                    <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                                    <path d="M16 16h5v5" />
                                </svg>
                            </button>
                            <button type="button" class="mic-icon-btn" title="Reset alle kanalen naar standby" onclick="event.stopPropagation(); window.dashboardWidgets.micMonitor._resetAllStandby()">
                                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <circle cx="12" cy="5" r="1.75" />
                                    <circle cx="12" cy="12" r="1.75" />
                                    <circle cx="12" cy="19" r="1.75" />
                                </svg>
                            </button>
                        </div>
                    </div>
                    <div class="mic-hero-row">
                        <div class="mic-kpi-group">
                            <div class="mic-kpi">
                                <span class="mic-kpi-num">${activeCount}</span>
                                <span class="mic-kpi-label">Active<br>channels</span>
                            </div>
                            <div class="mic-kpi-divider" aria-hidden="true"></div>
                            <div class="mic-kpi">
                                <span class="mic-kpi-num">${standbyCount}</span>
                                <span class="mic-kpi-label">Standby /<br>unassigned</span>
                            </div>
                        </div>
                    </div>
                    <div class="mic-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${totalCount}" aria-valuenow="${activeCount}">
                        <div class="mic-progress-fill" style="width: ${percent}%;"></div>
                    </div>
                    <div class="mic-tiles-grid">
                        ${tilesHtml}
                    </div>
                </div>
            `;
        });
    },

    _resetAllStandby() {
        if (!this._micLocalCache || !Array.isArray(this._micLocalCache) || this._micLocalCache.length === 0) return;
        this._micLocalCache.forEach(ch => {
            ch.active = false;
            ch.name = 'Unassigned / Standby';
            ch.avatar_url = '';
        });
        this._renderMicCardsDOM(this._micLocalCache);
        this._postIemAssign(this._micLocalCache);
    },

    _manualSync(btn) {
        const svg = btn && btn.querySelector('svg');
        if (svg) {
            svg.classList.add('mic-spin');
            setTimeout(() => svg.classList.remove('mic-spin'), 600);
        }
        this._fetchIemStatus();
        this._syncFromWorshipTools();
    },

    _flipMicCard(micId) {
        const flipCard = document.querySelector(`#mic-monitor-grid .mic-flip-card[data-mic-id="${micId}"]`);
        if (!flipCard) return;
        
        const isCurrentlyFlipped = flipCard.classList.contains('flipped');
        
        if (isCurrentlyFlipped) {
            const frequency = flipCard.querySelector('.edit-freq')?.value?.trim() || '';
            
            if (!this._micLocalCache || !Array.isArray(this._micLocalCache)) return;
            const channel = this._micLocalCache.find(c => c.mic_id === micId);
            if (!channel) return;
            
            const changed = channel.frequency !== frequency;
            channel.frequency = frequency;
            
            if (changed) {
                this._postIemAssign(this._micLocalCache);
            }
            
            const frontMeta = flipCard.querySelector('.mic-flip-front .mic-tile-meta');
            const frontFreq = flipCard.querySelector('.mic-flip-front .mic-tile-freq');
            if (frontMeta) frontMeta.textContent = `MIC ${micId}`;
            if (frontFreq) frontFreq.textContent = frequency || '—';
            
            flipCard.classList.remove('flipped');
        } else {
            flipCard.classList.add('flipped');
        }
    },

    // ===============================
    //  ROSTER → MIC AUTO-ASSIGNMENT
    // ===============================

    _initRosterListener() {
        if (this._rosterListenerAdded) return;
        this._rosterListenerAdded = true;
        document.addEventListener('worshiptools-roster', (e) => {
            const roster = e.detail?.roster;
            if (!roster || !Array.isArray(roster)) return;
            console.log('[MIC] Received roster from extension:', roster.length, 'assignments');
            this._processRoster(roster);
        });
        document.addEventListener('ws:wt:roster', (e) => {
            const d = e.detail || {};
            if (d.source === 'server') return; // Server already updated IEM manager and broadcasted ws:iem:status
            const roster = d.roster;
            if (!roster || !Array.isArray(roster)) return;
            console.log('[MIC] Received roster via WebSocket:', roster.length, 'assignments');
            this._processRoster(roster);
        });
    },

    _getFirstName(fullName) {
        if (!fullName) return '';
        return fullName.trim().split(' ')[0];
    },

    _processRoster(roster) {
        const personRoles = {};
        const personAvatars = {};
        roster.forEach(entry => {
            const firstName = this._getFirstName(entry.name);
            if (!firstName) return;
            if (!personRoles[firstName]) personRoles[firstName] = new Set();
            if (entry.role) personRoles[firstName].add(entry.role);
            const avatar = entry.avatar_url || entry.avatarUrl || '';
            if (avatar && !personAvatars[firstName]) personAvatars[firstName] = avatar;
        });

        let wlName = null;
        const vocalists = [];

        for (const [name, roles] of Object.entries(personRoles)) {
            const rolesLower = new Set();
            roles.forEach(r => rolesLower.add(String(r).toLowerCase()));
            if (rolesLower.has('worship leader')) wlName = name;
            if (rolesLower.has('vocalist')) vocalists.push(name);
        }

        console.log('[MIC] WL:', wlName, '| Vocalists:', vocalists);

        const assignments = [];
        let micIndex = 1;

        if (wlName) {
            const wlRoles = personRoles[wlName];
            const wlRolesLower = new Set();
            wlRoles.forEach(r => wlRolesLower.add(String(r).toLowerCase()));
            if (!wlRolesLower.has('piano') && !wlRolesLower.has('keys')) {
                assignments.push({ mic_id: micIndex, name: wlName });
                micIndex++;
            } else {
                console.log('[MIC] WL', wlName, 'also on Piano/Keys — skipping mic assignment');
            }
        }

        vocalists.forEach(name => {
            if (name !== wlName && micIndex <= 4) {
                assignments.push({ mic_id: micIndex, name });
                micIndex++;
            }
        });

        console.log('[MIC] Final assignments:', assignments);

        const channels = [];
        for (let i = 1; i <= 4; i++) {
            const assigned = assignments.find(a => a.mic_id === i);
            const existing = (this._micLocalCache || []).find(c => c.mic_id === i);
            channels.push({
                mic_id: i,
                name: assigned ? assigned.name : 'Unassigned / Standby',
                iem_pack: (existing && existing.iem_pack) ? existing.iem_pack : ('IEM Pack ' + i),
                frequency: (existing && existing.frequency) ? existing.frequency : '',
                active: !!assigned,
                avatar_url: assigned ? (personAvatars[assigned.name] || (existing && existing.avatar_url) || '') : ''
            });
        }

        this._micLocalCache = channels;
        this._renderMicCardsDOM(channels);
        this._postIemAssign(channels);
    },

    // Push toewijzing naar de server; die persisteert en broadcast de
    // nieuwe status over de WebSocket hub naar alle clients.
    async _postIemAssign(channels) {
        if (window.permissions && !window.permissions.guard('mic_monitor', 'Mic/IEM toewijzen')) return;
        try {
            const resp = await fetch('/api/iem/assign', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ channels }),
            });
            if (!resp.ok) {
                console.error('[MIC] Assign POST mislukt:', resp.status);
                return;
            }
            console.log('[MIC] Mic toewijzing verstuurd naar server');
        } catch (err) {
            console.error('[MIC] Assign POST error:', err);
        }
    }
};
