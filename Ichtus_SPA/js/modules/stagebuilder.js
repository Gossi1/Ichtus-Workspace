/* ===========================================
   STAGE BUILDER MODULE — Roster → X32 Channel Recaller
   ---------------------------------------------------------------
   Workflow:
     1. The worshiptools-sync Chrome extension extracts the
        planning roster from WorshipTools and dispatches a
        CustomEvent('worshiptools-roster') into the page DOM.
     2. Each roster assignment becomes a row in a table:
            Name | Role | Preset (auto-suggested) | Channel | Push
        The Preset column is a dropdown over all populated X32
        slots; pre-selected to the auto-suggested slot IF the
        X32 OSC bridge has populated the slot list (i.e. after
        Connect + Poll). Till then, the dropdown is disabled.
     3. Each row's Push button fires the Companion-style
        libchan-recall via the OSC bridge:

            OSC:     /load [s:"libchan", i:slot_idx, i:channel_idx, i:63]
            Bridge:  POST /api/x32/load-channel-preset
                     body = {ip, channel (1-32), slot (0-99)}

     Per-row state (channel + slot override) is keyed in
     localStorage as `ichtus.sb.assign.{name}|{role}` so an
     operator's setup persists across reloads mid-service.

   Companion-style feature preservation:
     - "Use at own risk" — known-empty slots are blocked with
       a clear toast rather than pushed blindly.
     - Empty-slot case is matched against the X32 firmware's
       silent-drop behaviour by reading `hasdata` from the
       polled slot map.
   ============================================ */

const stagebuilderModule = {
    initialized: false,

    // -------- Roster state (WorshipTools) --------
    roster: [],                  // raw WorshipTools roster entries
    rosterStatus: 'waiting',     // 'waiting' | 'received' | 'empty'
    rosterRows: [],              // [{id,name,role,slug,slot,channel,autoSlot,status,...}]
    // -------- Diensten (direct uit WorshipTools via de server) --------
    services: [],                // [{id,name,displayDate,time,isToday,isPast,cuesCount,rehearsals}]
    servicesLoaded: false,
    rosterSource: 'extension',   // 'extension' (Chrome-ext) | 'server' (direct uit WT via /api/worshiptools-services)
    rosterServiceName: '',       // naam van de dienst waarvan het roster geladen is (server-bron)

    // -------- Timers / guards --------
    _toastTimer: null,
    _ipSaveTimer: null,
    _scrubToastTimer: null,
    _x32BridgeFetchInFlight: false,
    _x32ConnectInFlight: false,
    _pushAllInFlight: false,     // gates batched pushAll(); single-row pushRow uses _x32BridgeFetchInFlight
    _x32PendingFetches: [],      // [{ctrl,label}] — per-call AbortControllers

    // -------- X32 OSC bridge --------
    _x32BridgeEndpoint: '/api/x32/load-channel-preset',
    _x32PresetDiscoveryEndpoint: '/api/x32/presets',
    DEFAULT_X32_IP: '192.168.180.198',

    _x32SessionConnected: false,
    _x32DiscoveredPresets: null,
    _x32LastPolled: null,

    // -------- Doopdienst (CH 08) & Channel Routing System --------
    isDoopdienst: false,
    standbyColorMode: 'black', // 'black' (backlight off) or 'color' (keep instrument/role color)
    DEFAULT_CHANNEL_ROUTING: {
        1:  { name: 'Zang 1', short: 'MIC 1', icon: 51, color: 6 },
        2:  { name: 'Zang 2', short: 'MIC 2', icon: 51, color: 6 },
        3:  { name: 'Zang 3', short: 'MIC 3', icon: 51, color: 6 },
        4:  { name: 'Piano Mic', short: 'PIANO MIC', icon: 50, color: 6 },
        5:  { name: 'Gitaar Mic', short: 'GTR MIC', icon: 50, color: 6 },
        6:  { name: 'Extra Mic', short: 'EXTRA MIC', icon: 50, color: 6 },
        7:  { name: 'Doop Mic', short: 'DOOP', icon: 1, isBaptism: true, color: 4 },
        8:  { name: 'Basgitaar', short: 'BASS', icon: 20, color: 3 },
        9:  { name: 'Elek Gitaar', short: 'E-GTR', icon: 19, color: 3 },
        10: { name: 'Akoust Gitaar', short: 'AcousticGTR', icon: 18, color: 3 },
        11: { name: 'Piano L', short: 'PIANO L', icon: 16, isFixed: true, color: 3 },
        12: { name: 'Piano R', short: 'PIANO R', icon: 16, isFixed: true, color: 3 },
        13: { name: 'Drums L', short: 'DRUMS L', icon: 24, isFixed: true, color: 3 },
        14: { name: 'Drums R', short: 'DRUMS R', icon: 24, isFixed: true, color: 3 }
    },

    // -------- Roster listener bookkeeping --------
    __sbRosterBound: false,
    __rosterHandler: null,
    __sbKeyBound: false,

    // Set of every first-name token in the current roster. Used by
    // _scoreMatch() to penalize cross-roster matches — a preset whose
    // name contains ANOTHER roster's first name is more likely bound
    // to the wrong person. Reset on every rebuild.
    _allFirstNames: null,
    _sbDebug: true,     // [SB] console output is ON by default; toggle via _setSbDebug(false)

    // -------- Locked-role keywords --------
    // Roles whose preset + channel the operator cannot override from
    // this view — they show read-only state blocks (auto-detected
    // preset, auto-assigned channel). Default set: drums + piano/keys
    // family, because those slots are typically 1:1 with a fixed mic
    // or instrument, not a per-service operator choice. The operator
    // can still see the auto-detected X32 slot for transparency, but
    // the dropdown is replaced with a label block. Edit this list to
    // expand/contract the locked set; the diagnose dump reflects it.
    _lockedRoleKeywords: [
        'drum', 'drums', 'drummer', 'drumstel', 'percussion', 'percussie', 'cajon',
        'piano', 'pianist', 'key', 'keys', 'keyboard', 'keyboards', 'synth', 'synthesizer', 'organ', 'orgel', 'toets', 'toetsen', 'toetsenist', 'vleugel', 'rhodes', 'nord'
    ],

    // -------- Role-keyword heuristics --------
    // Map of role-substring (lowercased, after diacritic-strip) to the
    // set of keywords that should match the preset name. Lookup logic:
    //   for each roleToken in _tokenize(role):
    //       if roleToken in _roleKeywordMap:
    //           for kw in map[roleToken]:
    //               if presetName contains kw: +20 (and break the loop)
    _roleKeywordMap: {
        'vocal':     ['vox', 'vocal', 'mic', 'zang', 'sing'],
        'vox':       ['vox', 'vocal', 'zang'],
        'zang':      ['vox', 'vocal', 'zang'],
        'sing':      ['vox', 'vocal', 'zang'],
        'lead':      ['lead'],
        'keys':      ['keys', 'piano', 'keyboard', 'toets'],
        'piano':     ['keys', 'piano', 'keyboard', 'toets'],
        'toetsen':   ['keys', 'piano', 'keyboard', 'toets'],
        'toets':     ['keys', 'piano', 'keyboard', 'toets'],
        'keyboard':  ['keys', 'piano', 'keyboard', 'toets'],
        'drum':      ['drum', 'drums', 'kick'],
        'drums':     ['drum', 'drums', 'kick'],
        'gtr':       ['gtr', 'guitar', 'git', 'acc'],
        'guitar':    ['gtr', 'guitar', 'ag', 'eg', 'git', 'acc'],
        // "Gitaar" is the Dutch word for guitar; the abbreviated
        // "Git" is the common prefix used in Dutch church X32
        // preset names (e.g. "Git Tom", "Git_Tom_Smith"). Adding
        // the gitaar role token + the "git" keyword lets auto-suggest
        // fire the role-keyword bonus when a roster role of "Gitaar"
        // or "Guitarist" matches a preset name containing "git" —
        // combined with the first-name match (+100) this gives a
        // strong signal for the typical "Git {name}" preset layout.
        // The "acc" keyword covers the "Acc Git {name}" layout
        // (Acc = acoustic guitar prefix in the operator's X32).
        'gitaar':    ['gtr', 'guitar', 'ag', 'eg', 'git', 'acc'],
        'acoustic':  ['ac', 'acoustic', 'ag', 'acc'],
        'elektro':   ['electric', 'eg'],
        'electric':  ['electric', 'eg'],
        'bass':      ['bass']
    },

    // ------------------------------------------------------------------
    //  LIFECYCLE — init / cleanup
    // ------------------------------------------------------------------

    init() {
        // Honor the localStorage override ONCE at init so the
        // operator's persisted preference (set via _setSbDebug or
        // directly via `localStorage['ichtus.sb.debug'] = '0'`)
        // actually takes effect on first view entry. Without this,
        // the field initializer's `true` default would override the
        // persisted `'0'` until the operator explicitly calls
        // _setSbDebug(false) at runtime.
        try {
            if (localStorage.getItem('ichtus.sb.debug') === '0') this._sbDebug = false;
        } catch (_) { /* private mode */ }
        // One-time migration: strip auto-saved channels from old
        // localStorage entries. Earlier revisions persisted the
        // channel alongside the slot, which made it indistinguishable
        // from an operator override. The new role-based rules need
        // to re-apply on every rebuild, so we clear the channel
        // field (keep slot) the first time the new code runs.
        this._migrateChannelOverrides();
        this._migrateSingingGuitaristDual();
        try {
            this.isDoopdienst = localStorage.getItem('ichtus.sb.isDoopdienst') === '1';
        } catch (_) {
            this.isDoopdienst = false;
        }
        try {
            const savedMode = localStorage.getItem('ichtus.sb.standbyColorMode');
            this.standbyColorMode = (savedMode === 'color') ? 'color' : 'black';
        } catch (_) {
            this.standbyColorMode = 'black';
        }
        this._sbDebugLog('init() re-entry=' + this.initialized +
            ', rosterStatus=' + this.rosterStatus +
            ', userDisconnected=' + this._isUserDisconnected() +
            ', autoConnect will fire on next line');
        // Re-init on revisit. Re-render view state (bindings stay alive
        // from the first init, so listeners don't double-attach).
        if (this.initialized) {
            this._syncX32IpDisplay();
            this._renderRosterOrEmpty();
            this._renderConnectionBadge();
            // Auto-Connect + Auto-Poll on re-entry too — the operator
            // expects the view to rehydrate to a connected state when
            // they navigate back, not require a manual click.
            this.refreshSessionStatus({ autoConnect: true });
            return;
        }
        this.initialized = true;

        if (!this.__sbKeyBound) {
            this.__sbKeyHandler = (e) => {
                if (e.key !== 'Escape') return;
                this.closeRecallAllModal();
            };
            document.addEventListener('keydown', this.__sbKeyHandler);
            this.__sbKeyBound = true;
        }

        this._scrubStaleStorage();
        this._bindStatusBar();
        this._bindRosterListener();
        this._renderRosterOrEmpty();
        this._renderConnectionBadge();
        this._signalStageBuilderReady();
        this._bindServiceDropdownListeners();
        // Vul de dienst-dropdown zodat de operator het roster van een
        // specifieke dienst direct uit WorshipTools kan laden (zonder
        // eerst de Chrome-extension te gebruiken). Best-effort — als de
        // server-diensten niet beschikbaar zijn blijft de extension-flow
        // gewoon werken.
        this.loadServices();
        // Auto-Connect + Auto-Poll on view entry. refreshSessionStatus
        // reports current bridge state; if disconnected, opts.autoConnect
        // triggers an in-background connect (which itself triggers a
        // poll on success). The result: opening Stage Builder lights
        // up the roster table with auto-suggested presets and requires
        // zero clicks from the operator.
        this.refreshSessionStatus({ autoConnect: true });
    },

    cleanup() {
        if (this._toastTimer)   { clearTimeout(this._toastTimer);   this._toastTimer   = null; }
        if (this._ipSaveTimer)   { clearTimeout(this._ipSaveTimer);   this._ipSaveTimer   = null; }
        if (this._scrubToastTimer){ clearTimeout(this._scrubToastTimer); this._scrubToastTimer = null; }
        // Cancel pending X32 fetches so a late response can't paint stale
        // state on the next view's init.
        this._x32AbortAll();
        this._x32ConnectInFlight = false;
        this._x32BridgeFetchInFlight = false;
        // Tear down the roster listener — otherwise a later re-init
        // would receive a stale CustomEvent from the bridge's cached roster.
        this._tearDownRosterListener();
        this._unbindServiceDropdownListeners();
        this.closeRecallAllModal();
        if (this.__sbKeyHandler) {
            document.removeEventListener('keydown', this.__sbKeyHandler);
            this.__sbKeyHandler = null;
        }
        this.initialized = false;
        this.__sbKeyBound = false;
    },

    // ------------------------------------------------------------------
    //  WORSHIPTOOLS PLANNING NAVIGATION
    // ------------------------------------------------------------------

    /** Open WorshipTools Planning in a new tab. The user can then
     *  navigate to the desired service and click the orange "Extract
     *  Roster" button injected by the worshiptools-sync extension. */
    openWorshipTools() {
        window.open('https://planning.worshiptools.com/app', '_blank');
    },

    // ------------------------------------------------------------------
    //  DIRECTE ROSTER-LOAD UIT WORSHIPTOOLS (via server, zonder extension)
    //  Backend: GET /api/worshiptools-services/services/:id/roster
    //  (Node-port van show_roster.py — haalt de people-subcollection van
    //   een dienst rechtstreeks uit de WorshipTools Firestore datastore.)
    // ------------------------------------------------------------------

    /** Vul de dienst-dropdown met de 10 komende + 4 afgelopen diensten. */
    async loadServices() {
        const sel = document.getElementById('sb-service-select');
        if (!sel) return;
        if (this._svcLoadInFlight) return;
        this._svcLoadInFlight = true;
        try {
            const resp = await fetch('/api/worshiptools-services/services');
            const data = await resp.json();
            if (!resp.ok || !data.success) throw new Error(data.error || 'HTTP ' + resp.status);

            const upcoming = data.upcoming || [];
            const past = data.past || [];
            this.services = [...upcoming, ...past];
            this.servicesLoaded = true;

            // Behoud de vorige selectie (als die nog in de lijst staat)
            const prev = sel.value;
            sel.innerHTML = '<option value="">— Kies dienst —</option>' +
                this.services.map(function (s) {
                    const label = s.displayDate + ' · ' + s.name;
                    return '<option value="' + stagebuilderModule.escapeAttr(s.id) + '">' +
                        stagebuilderModule.escapeHtml(label) + '</option>';
                }).join('');
            if (prev && this.services.some(s => s.id === prev)) {
                sel.value = prev;
            }
            this._updateServicePickerState();
            this._syncCustomServiceDropdown(upcoming, past);
        } catch (err) {
            console.warn('[SB] Diensten ophalen mislukt:', err.message);
            sel.innerHTML = '<option value="">— Diensten niet beschikbaar —</option>';
            this._renderCustomServiceDropdownError();
        } finally {
            this._svcLoadInFlight = false;
        }
    },

    /** Dropdown wijziging: load-knop activeren zodra een dienst gekozen is. */
    onServiceSelectChange() {
        this._updateServicePickerState();
        this._updateCustomServiceTriggerText();
        this._updateCustomServiceActiveItem();
        const sel = document.getElementById('sb-service-select');
        if (sel && sel.value) {
            this.loadRosterForService();
        }
    },

    _updateServicePickerState() {
        const sel = document.getElementById('sb-service-select');
        const btn = document.getElementById('sb-load-roster');
        if (!sel || !btn) return;
        btn.disabled = !sel.value;
    },

    /* ==========================================================================
       CUSTOM SERVICE DROPDOWN SYSTEM
       ========================================================================== */

    _bindServiceDropdownListeners() {
        this._unbindServiceDropdownListeners();
        this._svcDropdownClickHandler = (e) => {
            const wrap = document.getElementById('sb-service-dropdown-wrap');
            if (wrap && !wrap.contains(e.target)) {
                this.closeServiceDropdown();
            }
        };
        document.addEventListener('click', this._svcDropdownClickHandler);

        this._svcDropdownKeyHandler = (e) => {
            if (e.key === 'Escape') {
                this.closeServiceDropdown();
            }
        };
        document.addEventListener('keydown', this._svcDropdownKeyHandler);
    },

    _unbindServiceDropdownListeners() {
        if (this._svcDropdownClickHandler) {
            document.removeEventListener('click', this._svcDropdownClickHandler);
            this._svcDropdownClickHandler = null;
        }
        if (this._svcDropdownKeyHandler) {
            document.removeEventListener('keydown', this._svcDropdownKeyHandler);
            this._svcDropdownKeyHandler = null;
        }
        this.closeServiceDropdown();
    },

    toggleServiceDropdown(event) {
        if (event) {
            event.stopPropagation();
            event.preventDefault();
        }
        const wrap = document.getElementById('sb-service-dropdown-wrap');
        const trigger = document.getElementById('sb-service-trigger');
        if (!wrap) return;
        const isOpen = wrap.classList.toggle('open');
        if (trigger) trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    },

    closeServiceDropdown() {
        const wrap = document.getElementById('sb-service-dropdown-wrap');
        const trigger = document.getElementById('sb-service-trigger');
        if (wrap && wrap.classList.contains('open')) {
            wrap.classList.remove('open');
            if (trigger) trigger.setAttribute('aria-expanded', 'false');
        }
    },

    selectService(serviceId) {
        const sel = document.getElementById('sb-service-select');
        if (sel) {
            sel.value = serviceId || '';
        }
        this._updateServicePickerState();
        this._updateCustomServiceTriggerText();
        this._updateCustomServiceActiveItem();
        this.closeServiceDropdown();

        if (serviceId) {
            this.loadRosterForService();
        }
    },

    _updateCustomServiceTriggerText() {
        const sel = document.getElementById('sb-service-select');
        const labelEl = document.getElementById('sb-service-trigger-text');
        if (!labelEl) return;
        const val = sel ? sel.value : '';
        if (!val) {
            labelEl.textContent = '— Kies dienst —';
            labelEl.title = '— Kies dienst —';
            return;
        }
        const svc = (this.services || []).find(s => s.id === val);
        if (svc) {
            const text = (svc.displayDate || '') + ' · ' + (svc.name || '');
            labelEl.textContent = text;
            labelEl.title = text;
        } else {
            labelEl.textContent = '— Kies dienst —';
            labelEl.title = '— Kies dienst —';
        }
    },

    _updateCustomServiceActiveItem() {
        const sel = document.getElementById('sb-service-select');
        const activeId = sel ? sel.value : '';
        const items = document.querySelectorAll('#sb-service-menu .sb-service-item');
        items.forEach(el => {
            el.classList.toggle('selected', el.getAttribute('data-service-id') === activeId);
        });
    },

    _syncCustomServiceDropdown(upcoming, past) {
        const menu = document.getElementById('sb-service-menu');
        if (!menu) return;

        upcoming = upcoming || [];
        past = past || [];
        const sel = document.getElementById('sb-service-select');
        const activeId = sel ? sel.value : '';

        if (upcoming.length === 0 && past.length === 0) {
            menu.innerHTML = '<div class="sb-service-menu-empty">Geen diensten gevonden</div>';
            this._updateCustomServiceTriggerText();
            return;
        }

        let html = '';

        // Default item (unselect)
        const isNoneSelected = !activeId ? ' selected' : '';
        html += '<div class="sb-service-item' + isNoneSelected + '" data-service-id="" onclick="stagebuilderModule.selectService(\'\')">' +
            '<div class="sb-service-item-main">' +
                '<span class="sb-service-item-name" style="font-style:italic; opacity:0.8;">— Kies dienst —</span>' +
            '</div>' +
            '<span class="sb-service-item-check">' +
                '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>' +
            '</span>' +
        '</div>';

        const renderSvc = (s) => {
            const isSel = s.id === activeId ? ' selected' : '';
            const todayBadge = s.isToday ? '<span class="sb-service-item-badge today">Vandaag</span>' : '';
            const cuesBadge = (s.cuesCount && s.cuesCount > 0) ? '<span class="sb-service-item-badge" style="background:rgba(255,255,255,0.08); color:var(--text-muted);">' + s.cuesCount + ' cues</span>' : '';
            const idAttr = this.escapeAttr(s.id);
            const dateStr = this.escapeHtml(s.displayDate || '');
            const nameStr = this.escapeHtml(s.name || '');

            return '<div class="sb-service-item' + isSel + '" data-service-id="' + idAttr + '"' +
                ' onclick="stagebuilderModule.selectService(\'' + idAttr + '\')"' +
                ' title="' + dateStr + ' · ' + nameStr + '">' +
                '<div class="sb-service-item-main">' +
                    '<span class="sb-service-item-date">' + dateStr + '</span>' +
                    '<span class="sb-service-item-name">' + nameStr + '</span>' +
                '</div>' +
                '<div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">' +
                    todayBadge +
                    cuesBadge +
                    '<span class="sb-service-item-check">' +
                        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>' +
                    '</span>' +
                '</div>' +
            '</div>';
        };

        if (upcoming.length > 0) {
            html += '<div class="sb-service-menu-header">Komende diensten</div>';
            html += upcoming.map(renderSvc).join('');
        }

        if (past.length > 0) {
            if (upcoming.length > 0) {
                html += '<div class="sb-service-menu-divider"></div>';
            }
            html += '<div class="sb-service-menu-header">Afgelopen</div>';
            html += past.map(renderSvc).join('');
        }

        menu.innerHTML = html;
        this._updateCustomServiceTriggerText();
    },

    _renderCustomServiceDropdownError() {
        const menu = document.getElementById('sb-service-menu');
        if (menu) {
            menu.innerHTML = '<div class="sb-service-menu-empty" style="color:#f87171;">⚠️ Diensten ophalen mislukt</div>';
        }
        this._updateCustomServiceTriggerText();
    },

    /** Laad het roster van de geselecteerde dienst en render het als rijen. */
    async loadRosterForService() {
        const sel = document.getElementById('sb-service-select');
        const btn = document.getElementById('sb-load-roster');
        if (!sel || !sel.value) {
            this.showToast('Kies eerst een dienst in de dropdown.', 'error');
            return;
        }
        if (this._rosterLoadInFlight) return;
        this._rosterLoadInFlight = true;
        if (btn) btn.disabled = true;

        const serviceId = sel.value;
        const service = this.services.find(s => s.id === serviceId);
        if (service && service.name) {
            const sNameLow = String(service.name).toLowerCase();
            if (sNameLow.includes('doop') || sNameLow.includes('baptism')) {
                this.toggleDoopdienst(true);
            }
        }

        try {
            const resp = await fetch('/api/worshiptools-services/services/' + encodeURIComponent(serviceId) + '/roster');
            const data = await resp.json();
            if (!resp.ok || !data.success) throw new Error(data.error || 'HTTP ' + resp.status);

            // Server-entries → dezelfde vorm als de extension-roster
            // ({name, role, ...}); declined toewijzingen zijn al door de
            // server eruit gefilterd. De bestaande filterpijplijn
            // (_onRosterReceived → _isExcludedRole) blijft actief.
            this.rosterSource = 'server';
            this.rosterServiceName = (data.service && (data.service.name || '')) || (service && service.name) || '';
            const counts = data.counts || {};

            const entries = (data.roster || []).map(function (r) {
                return {
                    name: r.name,
                    role: r.role,
                    team: r.team,
                    status: r.status,
                    userId: r.userId,
                    avatar_url: r.avatarUrl || r.avatar_url || '',
                };
            });
            try { localStorage.setItem('wt_selected_service', serviceId); } catch (e) {}
            this._onRosterReceived(entries);
            document.dispatchEvent(new CustomEvent('worshiptools-roster', { detail: { roster: entries } }));

            const total = entries.length;
            const pending = counts.pending || 0;
            const declined = counts.declined || 0;
            let msg = 'Roster geladen: ' + total + ' toewijzingen' +
                (pending > 0 ? ' (' + pending + ' in afwachting)' : '');
            if (declined > 0) msg += ' · ' + declined + ' afgewezen overgeslagen';
            this.showToast(msg, 'success');

            const unknownCount = entries.filter(e => !e.name || e.name.startsWith('Onbekend')).length;
            if (unknownCount > 0) {
                setTimeout(() => {
                    this.showToast('💡 ' + unknownCount + ' teamlid' + (unknownCount === 1 ? '' : 'en') + ' nog zonder naam. Klik op \"🔑 WorshipTools Inloggen\" om namen op te halen.', 'info', 6000);
                }, 1200);
            }
        } catch (err) {
            console.warn('[SB] Roster ophalen mislukt:', err.message);
            this.showToast('Roster laden mislukt: ' + (err.message || 'onbekende fout'), 'error');
        } finally {
            this._rosterLoadInFlight = false;
            this._updateServicePickerState();
        }
    },

    _signalStageBuilderReady() {
        // The spa-bridge listens for this and re-dispatches the cached
        // roster — same idiom as setlistModule's ichtus-setlist-ready.
        document.dispatchEvent(new CustomEvent('ichtus-stagebuilder-ready', {
            bubbles: true, composed: true
        }));
    },

    _scrubStaleStorage() {
        // Wipe keys the previous gear/library modals wrote. Best-effort
        // wipe with one-time ack'd notice — see prior review feedback
        // for the rationale (firestore-synced mappings would be lost
        // silently otherwise).
        const ackKey = 'ichtus.stageBuilder._scrubNoticeAck';
        let alreadyAcked = false;
        try { alreadyAcked = localStorage.getItem(ackKey) === '1'; } catch (_) {}
        const stale = [
            'ichtus.stageBuilder.channels',         // gear-icon channel-editor
            'ichtus.stageBuilder.x32LibraryRows',   // Library Map editor
            'ichtus.stageBuilder.presetFilter'      // 3-card preset filter
        ];
        let removedCount = 0;
        for (const k of stale) {
            try {
                if (localStorage.getItem(k) != null) {
                    localStorage.removeItem(k);
                    removedCount++;
                }
            } catch (_) { /* storage disabled */ }
        }
        if (removedCount > 0 && !alreadyAcked) {
            try { localStorage.setItem(ackKey, '1'); } catch (_) {}
            const n = removedCount;
            const self = this;
            this._scrubToastTimer = setTimeout(function () {
                self._scrubToastTimer = null;
                if (!self.initialized) return;
                self.showToast(
                    'Oud opgeschoond: ' + n + ' verlaten LocalStorage-key' + (n === 1 ? '' : 's') +
                    ' verwijderd (kanaal-editor + Library Map-editor + filter hoorden bij de oude flow).',
                    'success'
                );
            }, 600);
        }
    },

    // ------------------------------------------------------------------
    //  PER-CALL ABORTCONTROLLER MANAGEMENT
    //  Each fetch creates its own controller so concurrent calls don't
    //  abort each other; cleanup() walks the list and aborts all.
    // ------------------------------------------------------------------

    _x32AddPending(label) {
        if (typeof AbortController === 'undefined') return null;
        const ctrl = new AbortController();
        this._x32PendingFetches.push({ ctrl: ctrl, label: label || 'x32' });
        return ctrl;
    },

    _x32RemovePending(ctrl) {
        if (!ctrl) return;
        const i = this._x32PendingFetches.findIndex(p => p.ctrl === ctrl);
        if (i >= 0) this._x32PendingFetches.splice(i, 1);
    },

    _x32AbortAll() {
        while (this._x32PendingFetches.length) {
            const p = this._x32PendingFetches.pop();
            try { p.ctrl.abort(); } catch (_) {}
        }
    },

    // ------------------------------------------------------------------
    //  ROSTER LISTENER (CustomEvent from worshiptools-sync/spa-bridge.js)
    // ------------------------------------------------------------------

    _bindRosterListener() {
        if (this.__sbRosterBound) return;
        this.__sbRosterBound = true;
        this.__rosterHandler = (e) => {
            const detail = (e && e.detail) || {};
            const data = Array.isArray(detail.roster) ? detail.roster : [];
            this.rosterSource = 'extension';
            this.rosterServiceName = '';
            this._onRosterReceived(data);
        };
        document.addEventListener('worshiptools-roster', this.__rosterHandler);

        // WebSocket broadcast from server hub
        this.__wsRosterHandler = (e) => {
            const d = (e && e.detail) || {};
            const data = Array.isArray(d.roster) ? d.roster : [];
            if (data.length) {
                this.rosterSource = 'extension';
                this.rosterServiceName = '';
                this._onRosterReceived(data);
            }
        };
        document.addEventListener('ws:wt:roster', this.__wsRosterHandler);

        this.__wsTokenUpdatedHandler = (e) => {
            const d = (e && e.detail) || {};
            const count = d.count || 0;
            this.showToast('✅ WorshipTools succesvol gekoppeld! ' + count + ' namen gesynchroniseerd.', 'success', 6000);
            if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
                window.__TAURI__.core.invoke('close_worshiptools_login').catch(() => {});
            }
            const sel = document.getElementById('sb-service-select');
            if (sel && sel.value) {
                this.loadRosterForService();
            }
        };
        document.addEventListener('ws:worshiptools:token_updated', this.__wsTokenUpdatedHandler);

        // X32 live status updates (liveness loss + background auto-reconnect)
        this.__wsX32StatusHandler = (e) => {
            const d = (e && e.detail) || {};
            const wasConnected = this._x32SessionConnected;
            this._x32SessionConnected = !!d.connected;
            if (d.connected) {
                this._x32ConsoleInfo = {
                    model: d.model || d.consoleName || 'X32',
                    firmware: d.firmware,
                    consoleName: d.consoleName
                };
                this._renderConnectionBadge();
                if (!wasConnected) {
                    const ip = d.ip || this._getX32Ip();
                    this._setStatus('✓ Herverbonden met ' + this._x32ConsoleInfo.model + ' op ' + ip);
                    if (!this._x32DiscoveredPresets) {
                        this.pollX32Presets();
                    }
                }
            } else {
                this._setStatus(d.connectionError || 'Niet verbonden');
                this._renderConnectionBadge();
            }
        };
        document.addEventListener('ws:x32:status', this.__wsX32StatusHandler);
    },

    _tearDownRosterListener() {
        if (!this.__sbRosterBound) return;
        if (this.__rosterHandler) {
            document.removeEventListener('worshiptools-roster', this.__rosterHandler);
        }
        if (this.__wsRosterHandler) {
            document.removeEventListener('ws:wt:roster', this.__wsRosterHandler);
        }
        if (this.__wsTokenUpdatedHandler) {
            document.removeEventListener('ws:worshiptools:token_updated', this.__wsTokenUpdatedHandler);
            this.__wsTokenUpdatedHandler = null;
        }
        if (this.__wsX32StatusHandler) {
            document.removeEventListener('ws:x32:status', this.__wsX32StatusHandler);
            this.__wsX32StatusHandler = null;
        }
        this.__sbRosterBound = false;
        this.__rosterHandler = null;
        this.__wsRosterHandler = null;
    },

    _onRosterReceived(data) {
        // Defensive shape validation: roster entries must have a name
        // (WorshipTools declines are filtered upstream by content.js).
        // Stream + Beamer + Audio assignments are also dropped here —
        // they have no stage mic/channel, so they'd only pollute the
        // stage table, the role-based channel rules and the slot
        // auto-suggest with people nobody can recall. See
        // _isExcludedRole() for the matching rules.
        const clean = (Array.isArray(data) ? data : []).filter(function (r) {
            if (!r || typeof r !== 'object' ||
                typeof r.name !== 'string' || r.name.trim().length === 0) return false;
            return !stagebuilderModule._isExcludedRole(r.role);
        });
        const excluded = (Array.isArray(data) ? data : []).length - clean.length;
        if (excluded > 0) {
            this._sbDebugLog('roster filter: ' + excluded +
                ' stream/beamer/audio toewijzing' + (excluded === 1 ? '' : 'en') + ' overgeslagen');
        }
        // Fingerprint signature — re-render only if changed.
        // (The bridge dispatches roster on each page navigation; sometimes
        //  identical arrays arrive. Skip render in that case for free perf.)
        const fp = clean.map(function (r) { return (r.name||'') + '\u0001' + (r.role||''); }).join('\u0002');
        if (fp === this._lastRosterFp && this.rosterRows.length > 0) return;
        this._lastRosterFp = fp;

        this.roster = clean;
        this.rosterStatus = clean.length > 0 ? 'received' : 'empty';
        this._rebuildRows();
        this._sbDebugLog('roster received: ' + clean.length + ' entries' +
            (clean.length > 0 ? ' — sample: [' + this.rosterRows.slice(0, 3).map(function (r) {
                return r.name + '/' + r.role;
            }).join(', ') + ']' : ''));
        this._renderRosterOrEmpty();
        if (this.rosterStatus === 'received') {
            this.showToast(
                'Roster ontvangen: ' + this.rosterRows.length + ' toewijzingen geladen uit WorshipTools.',
                'success'
            );
        }
    },

    _rosterSlug(name, role) {
        const n = (this._normalizeName(name) || 'unnamed');
        const r = (this._normalizeName(role) || 'nole');
        return n + '|' + r;
    },

    _loadRowMapping(slug) {
        try {
            const raw = localStorage.getItem('ichtus.sb.assign.' + slug);
            if (!raw) return null;
            const obj = JSON.parse(raw);
            if (!obj || typeof obj !== 'object') return null;
            const slot = (Number.isInteger(obj.slot) && obj.slot >= 0 && obj.slot <= 99)
                ? obj.slot : null;
            const ch = (Number.isInteger(obj.channel) && obj.channel >= 1 && obj.channel <= 32)
                ? obj.channel : null;
            // `sings` marks a guitarist who also sings (set via the
            // per-row "Zingt mee" toggle). Absent / non-boolean
            // values come back as null so _rebuildRows can derive
            // the default from the role string instead.
            const sings = (typeof obj.sings === 'boolean') ? obj.sings : null;
            // Dual recall: a singing guitarist keeps the guitar part
            // (slot + channel) AND has a separate vocal part
            // (voxSlot + voxChannel) for his mic.
            const voxSlot = (Number.isInteger(obj.voxSlot) && obj.voxSlot >= 0 && obj.voxSlot <= 99)
                ? obj.voxSlot : null;
            const voxCh = (Number.isInteger(obj.voxChannel) && obj.voxChannel >= 1 && obj.voxChannel <= 32)
                ? obj.voxChannel : null;
            return { slot: slot, channel: ch, sings: sings, voxSlot: voxSlot, voxChannel: voxCh };
        } catch (_) { return null; }
    },

    _saveRowMapping(slug, patch) {
        // Full/partial save — used by rowChange (operator override)
        // and toggleSings. `patch` is a subset of row fields; every
        // field present in the patch is written as-is (an explicit
        // null clears the stored value). Missing fields are left
        // untouched so a caller that doesn't know about a field
        // can't wipe it.
        try {
            const payload = { ts: Date.now() };
            if (patch.slot !== undefined) payload.slot = patch.slot;
            if (patch.sings !== undefined) payload.sings = !!patch.sings;
            if (patch.voxSlot !== undefined) payload.voxSlot = patch.voxSlot;
            if (patch.voxChannel !== undefined) payload.voxChannel = patch.voxChannel;
            localStorage.setItem('ichtus.sb.assign.' + slug, JSON.stringify(payload));
        } catch (_) { /* private mode — silently no-op */ }
    },

    _saveSlotMapping(slug, slot, voxSlot) {
        // Slot-only save — used by _autoSuggestPending. Preserves
        // the operator's sings / vox-channel state so the
        // auto-suggest re-save never clobbers it. Channel is always
        // derived from role rules (never persisted).
        try {
            const existing = this._loadRowMapping(slug) || {};
            const payload = { ts: Date.now() };
            if (slot != null) payload.slot = slot;
            if (voxSlot != null) payload.voxSlot = voxSlot;
            // Channel is NOT persisted — always derived from role rules.
            if (existing.sings != null) payload.sings = existing.sings;
            if (existing.voxChannel != null) payload.voxChannel = existing.voxChannel;
            localStorage.setItem('ichtus.sb.assign.' + slug, JSON.stringify(payload));
        } catch (_) { /* private mode — silently no-op */ }
    },

    _migrateSingingGuitaristDual() {
        // One-time migration for the dual-recall rewrite. The earlier
        // "Zingt mee" toggle moved the whole row onto a vocal channel
        // (CH 1-3) and stored {sings:true, channel:<vocal>} with no
        // vox fields. The new behaviour KEEPS the guitar channel and
        // adds a separate vocal part, so those rows must have their
        // channel re-derived (Pass 2 → CH 10, Pass 3 → voxChannel).
        // Only rows whose stored channel is a vocal-pool channel
        // (1-3) AND have no vox fields yet are touched — operator
        // manual picks on other channels are left alone.
        const flagKey = 'ichtus.sb.singingGuitaristDual.v1';
        try {
            if (localStorage.getItem(flagKey) === '1') return;
        } catch (_) { return; }
        let migrated = 0;
        try {
            for (let i = localStorage.length - 1; i >= 0; i--) {
                const k = localStorage.key(i);
                if (!k || k.indexOf('ichtus.sb.assign.') !== 0) continue;
                try {
                    const obj = JSON.parse(localStorage.getItem(k));
                    if (!obj || typeof obj !== 'object') continue;
                    if (obj.sings === true && obj.voxSlot == null && obj.voxChannel == null &&
                        Number.isInteger(obj.channel) && obj.channel >= 1 && obj.channel <= 3) {
                        delete obj.channel;
                        localStorage.setItem(k, JSON.stringify(obj));
                        migrated++;
                    }
                } catch (_) { /* skip malformed entries */ }
            }
        } catch (_) { /* storage disabled — abort */ }
        try { localStorage.setItem(flagKey, '1'); } catch (_) {}
        if (migrated > 0) {
            console.log('[SB] Migration: ' + migrated +
                ' oude zingende-gitarist-mapping(s) aangepast — dubbele recall (gitaar + zang-mic) actief');
        }
    },

    _rebuildRows() {
        if (!this.roster || this.roster.length === 0) {
            this.rosterRows = [];
            this._allFirstNames = null;
            this.channelStates = {};
            return;
        }
        this.channelStates = {};
        // Channel defaulting:
        //  - If the operator has manually set one (localStorage), use it.
        //  - Otherwise leave the channel null and let _assignChannelsByRole
        //    apply the role-based rules (WL only-singing → 1, WL+keys → 4,
        //    non-singing guitarist → 10, singing guitarist → 10 + vocal
        //    voxChannel 1-3, other vocalists → 1-3, fallback roster
        //    order). Rows that still end up null after the rules
        //    (e.g. idx >= 32, past the X32's 32-input limit) show
        //    "—" in the channel block.
        this.rosterRows = this.roster.map(function (entry, idx) {
            const slug = stagebuilderModule._rosterSlug(entry.name, entry.role);
            const isFixedRole = stagebuilderModule._isLockedRole(entry.role);
            const restored = isFixedRole ? { slot: null, channel: null, sings: null, voxSlot: null, voxChannel: null }
                : (stagebuilderModule._loadRowMapping(slug) || {
                    slot: null, channel: null, sings: null, voxSlot: null, voxChannel: null
                });
            // Id-based DOM id — sanitize the slug so it's HTML-safe and
            // unique even when the same name has two role assignments.
            const safeSlug = slug.replace(/[^a-z0-9]/g, '');
            // Locked roles (drums / piano / keys / synth / organ)
            // expose read-only state blocks instead of <select>
            // dropdowns — see _isLockedRole + _renderRow branch.
            return {
                id: 'row-' + idx + '-' + safeSlug.slice(0, 32),
                name: String(entry.name).trim(),
                role: String(entry.role || '').trim(),
                userId: entry.userId || entry.user_id || entry.user || '',
                avatar: entry.avatar_url || '',
                slug: slug,
                slot: restored.slot,
                // Channel is ALWAYS derived from role rules — never restore from
                // localStorage so the role-based assignment (CH 8 for bass,
                // CH 10 for guitar, etc.) always wins. Manual changes via the
                // dropdown apply during the session but don't persist across reloads.
                channel: null,
                autoSlot: null,
                // Dual-recall vocal part (singing guitarists only):
                // a second preset + channel for the mic, besides the
                // guitar part. Restored from storage; the channel
                // rules fill voxChannel when null.
                voxSlot: restored.voxSlot,
                voxChannel: restored.voxChannel,
                voxAutoSlot: null,
                locked: stagebuilderModule._isLockedRole(entry.role),
                // Singing guitarists keep their guitar channel AND
                // get a vocal-mic part. Defaults to the role string
                // saying so ("Gitarist + Zang"); a stored toggle from
                // a previous session always wins.
                // 'sings' enables dual recall (vocal mic channel in addition
                // to the instrument channel). Only singing GUITARISTS need this;
                // pure vocalists have a single channel. Default to true only
                // when the role is BOTH vocalist AND guitarist.
                sings: restored.sings != null
                    ? restored.sings
                    : (stagebuilderModule._detectRoles(entry.role).isVocalist &&
                       stagebuilderModule._detectRoles(entry.role).isGuitarist &&
                       !stagebuilderModule._detectRoles(entry.role).isBassist),
                status: 'idle',  // 'idle' | 'pushing' | 'ok' | 'err'
                lastPushedAt: null,
                lastPushedSummary: ''
            };
        });
        // Apply role-based channel rules to rows without an operator
        // override. Runs after the map (so all rows exist) and before
        // _autoSuggestPending (so the slot auto-suggest sees the
        // final channels for any conflict-detection it does).
        this._assignChannelsByRole();

        // Pre-compute the roster-wide first-name set BEFORE auto-suggest
        // so _scoreMatch can penalize cross-roster matches. (Earlier
        // revisions had a self-penalty bug: when the row's slot was
        // still null, the row's own first-name got counted as a
        // "cross" offender, depressing the score by 40 for what was
        // actually the right slot. The new approach compares against
        // every other row's first-name only.)
        this._buildAllFirstNames();
        // Run auto-suggest for null-slot rows only.
        this._autoSuggestPending();
    },

    _buildAllFirstNames() {
        // Collect every first-name token across the roster. Used by
        // _scoreMatch to detect cross-roster collisions. Rebuilding
        // this on every roster change is O(N) and cheap (N ≤ ~25).
        const set = new Set();
        for (const r of this.rosterRows) {
            const fnTokens = this._tokenize(r.name);
            if (fnTokens.length > 0) set.add(fnTokens[0]);
        }
        this._allFirstNames = set;
    },

    _isLockedRole(role) {
        // Substring match on the normalized role name. Returns true
        // when the role is in the locked set (drums / piano / keys /
        // synth / organ). Empty / null roles are NOT locked — a
        // blank role falls through to the editable path.
        const norm = this._normalizeName(role);
        if (!norm) return false;
        for (const kw of this._lockedRoleKeywords) {
            if (norm.indexOf(kw) !== -1) return true;
        }
        return false;
    },

    _isExcludedRole(role) {
        // Roles that never appear in the Stage Builder table: stream
        // (livestream/opnames), beamer (projection) and audio (sound
        // desk) operators have no stage mic/channel of their own, so
        // assigning them a slot + channel is meaningless. Substring
        // match on the normalized role name, so "Stream",
        // "Livestream", "Beamer Team", "Audio" etc. all match.
        // Empty / null roles are NOT excluded — a blank role falls
        // through to the editable path.
        const norm = this._normalizeName(role);
        if (!norm) return false;
        return norm.indexOf('stream') !== -1 ||
               norm.indexOf('beamer') !== -1 ||
               norm.indexOf('audio') !== -1;
    },

    _isRowRecallReady(row) {
        // Fixed console patches (piano CH 11-12, drums CH 13-14) are permanent on the mixer and never recalled.
        if (this._isPianistRow(row) || this._isDrummerRow(row) || (row && row.locked)) return false;
        // A row can be recalled when the preset + channel are set —
        // and for singing guitarists (dual recall) the vocal part
        // (vox preset + vox channel) must be set too, otherwise the
        // mic would silently be skipped. Shared by the Push button,
        // Recall All, the meta line and the badge count.
        if (row.slot == null || row.channel == null) return false;
        if (row.sings && (row.voxSlot == null || row.voxChannel == null)) return false;
        return true;
    },

    _matchesAny(s, keywords) {
        // Small helper: substring match against any of the keywords.
        // Returns false for empty / null input so the caller doesn't
        // have to guard separately.
        if (!s) return false;
        for (const kw of keywords) {
            if (s.indexOf(kw) !== -1) return true;
        }
        return false;
    },

    _detectRoles(role) {
        // Role-detection helper for the channel assignment rules.
        // Returns a flat object of booleans so the caller can branch
        // on any combination (e.g. "WL AND pianist", "guitarist
        // AND vocalist", etc.). All checks are substring matches on
        // the NFD-normalized role name.
        const norm = this._normalizeName(role);
        return {
            isWL:        this._matchesAny(norm, ['worship leader', 'worshipleider', 'worship leider', 'wl']),
            isVocalist:  this._matchesAny(norm, ['vocal', 'vox', 'zang', 'singer', 'sing']),
            isPianist:   this._matchesAny(norm, ['piano', 'pianist', 'key', 'keys', 'keyboard', 'keyboards', 'synth', 'synthesizer', 'organ', 'orgel', 'toets', 'toetsen', 'toetsenist', 'vleugel', 'rhodes', 'nord']),
            isGuitarist: this._matchesAny(norm, ['guitar', 'gtr', 'gitaar', 'gitar', 'gitarist']),
            isBassist:   this._matchesAny(norm, ['bass', 'bas', 'bassist', 'basgitaar']),
            isDrummer:   this._matchesAny(norm, ['drum', 'drums', 'drummer', 'drumstel', 'percussion', 'percussie', 'cajon'])
        };
    },

    _isPianistRow(row) {
        if (!row) return false;
        if (row.channel === 11 || row.channel === 12) return true;
        const roleDr = this._detectRoles(row.role);
        if (roleDr.isPianist) return true;
        const nameDr = this._detectRoles(row.name);
        if (nameDr.isPianist) return true;
        if (row.slot != null && this._x32DiscoveredPresets) {
            const slotKey = String(row.slot + 1).padStart(3, '0');
            const p = this._x32DiscoveredPresets[slotKey];
            if (p && p.name && this._detectRoles(p.name).isPianist) return true;
        }
        return false;
    },

    _isDrummerRow(row) {
        if (!row) return false;
        if (row.channel === 13 || row.channel === 14) return true;
        const roleDr = this._detectRoles(row.role);
        if (roleDr.isDrummer) return true;
        const nameDr = this._detectRoles(row.name);
        if (nameDr.isDrummer) return true;
        if (row.slot != null && this._x32DiscoveredPresets) {
            const slotKey = String(row.slot + 1).padStart(3, '0');
            const p = this._x32DiscoveredPresets[slotKey];
            if (p && p.name && this._detectRoles(p.name).isDrummer) return true;
        }
        return false;
    },

    _assignChannelsByRole() {
        // Role-based channel assignment per the operator's spec.
        // Priority order (5 passes):
        //   1. WL rules (special — overrides piano/drum blank):
        //      - WL with any instrument → CH 4
        //      - WL only-singing (no instrument) → CH 1
        //   2. Guitarist → CH 10 (guitar channel, kept for ALL guitarists)
        //   2b. Bassist → CH 8 (any bassist, regardless of vocalist)
        //   3. Vocalists → CH 1, 2, 3 in order, skipping taken;
        //      singing guitarists get their mic in row.voxChannel
        //      from the same pool
        //   4. Everyone else → roster order (idx+1, skipping taken)
        // Piano/drum rows (non-WL) get a blank channel — the
        // keyboard/drum inputs are on separate X32 channels that
        // this table doesn't track. WL rows are special: even if
        // the WL plays piano or drums, the WL's vocal-mic channel
        // is assigned per the WL rules above.
        // Rows with an operator-set channel (from localStorage) are
        // skipped entirely — the operator's manual override always
        // wins.
        if (!this.rosterRows || this.rosterRows.length === 0) return;
        // `self` alias for closures (tryAssign + the cross-row
        // detection loop). Declared FIRST so the instrumentNames
        // Set builder below can call self._detectRoles /
        // self._normalizeName. Earlier revisions declared `self`
        // AFTER the Set builder, which threw a ReferenceError
        // ("Cannot access 'self' before initialization") and
        // silently killed the entire _assignChannelsByRole
        // function — leaving every row with row.channel == null
        // and the channel column rendering the disabled "—"
        // select. The order matters.
        const self = this;
        // Mark channels already taken (by operator overrides on
        // the first pass — they have row.channel set from localStorage).
        const taken = new Set();
        // CH 7 is permanently reserved for Doop Microfoon so no band role steals it
        taken.add(7);
        for (const row of this.rosterRows) {
            // Both the main channel and (for singing guitarists) the
            // vocal-mic channel occupy the shared 1..32 pool — a mic
            // channel can't double as someone's guitar channel.
            if (row.channel != null) taken.add(row.channel);
            if (row.voxChannel != null) taken.add(row.voxChannel);
        }
        // Build a set of FULL normalized names for everyone in
        // the roster who has an instrument role. A WL row whose
        // person also has a separate instrument row (e.g.
        // "Worship Leader" + "Piano" for the same person)
        // should be treated as WL+instrument → CH 4. Without
        // this cross-row check, the WL row would only see its
        // own role string ("Worship Leader") and incorrectly
        // fall through to the CH 1 branch. Keyed on the FULL
        // normalized name (not the first-name token) so two
        // roster entries that share a first name — common in
        // church rosters, e.g. "John Smith" + "John Doe" — are
        // not conflated. Earlier revisions used the first-name
        // token here, which would false-positive a second
        // John's WL row to CH 4 just because the first John
        // plays piano.
        const instrumentNames = new Set();
        for (const row of this.rosterRows) {
            const dr = self._detectRoles(row.role);
            if (dr.isPianist || dr.isGuitarist || dr.isBassist || dr.isDrummer) {
                const normName = self._normalizeName(row.name);
                if (normName) instrumentNames.add(normName);
            }
        }
        // tryAssign: claim ch for row if not already taken. Updates
        // the taken set so subsequent rows in the same / later
        // pass can skip over it.
        const tryAssign = function (row, ch) {
            if (taken.has(ch)) return false;
            row.channel = ch;
            taken.add(ch);
            return true;
        };
        // Same as tryAssign but for the vocal-mic part of a singing
        // guitarist — fills row.voxChannel instead of row.channel.
        const tryAssignVox = function (row, ch) {
            if (taken.has(ch)) return false;
            row.voxChannel = ch;
            taken.add(ch);
            return true;
        };
        // Pass 1: WL rules (special — no piano/drum skip).
        //   WL with any instrument (pianist / guitarist / bassist
        //   / drummer) → CH 4. WL only-singing (no instrument)
        //   → CH 1. The WL is implicitly a vocalist (that's the
        //   role), so the "only-singing" check does NOT require
        //   isVocalist — a role string like "Worship Leader" or
        //   "WL" alone should still match. Non-WL rows are
        //   skipped here and handled by the later passes.
        //   "Instrument" is matched on EITHER the row's own
        //   role string OR a cross-row check: if the same
        //   person's first name appears in any other roster
        //   row with an instrument role, this WL row counts
        //   as WL+instrument (e.g. "Worship Leader" + "Piano"
        //   for Rafael → WL row gets CH 4, Piano row stays
        //   blank per the piano/drum skip in passes 2-4).
        for (const row of this.rosterRows) {
            if (row.channel != null) continue;
            const r = self._detectRoles(row.role);
            if (!r.isWL) continue; // non-WL handled by later passes
            const ownFull = self._normalizeName(row.name);
            const hasInstrumentRow = ownFull && instrumentNames.has(ownFull);
            if (r.isPianist || r.isGuitarist || r.isBassist || r.isDrummer ||
                hasInstrumentRow) {
                tryAssign(row, 4);
            } else {
                tryAssign(row, 1);
            }
        }
        // Pass 2: Guitarists → CH 9 (E-GTR) or CH 10 (AcousticGTR).
        // If role indicates electric, assign CH 9 first (fallback 10).
        // Otherwise assign acoustic CH 10 first (fallback 9).
        for (const row of this.rosterRows) {
            if (row.channel != null) continue;
            const r = self._detectRoles(row.role);
            if (r.isPianist || r.isDrummer) continue; // blank per spec
            if (r.isBassist) continue; // handled by Pass 2b (CH 8)
            if (r.isGuitarist) {
                const normRole = self._normalizeName(row.role);
                const isElectric = self._matchesAny(normRole, ['elec', 'elek', 'electric', 'elektrisch', 'eg', 'lead']);
                if (isElectric) {
                    if (!tryAssign(row, 9)) tryAssign(row, 10);
                } else {
                    if (!tryAssign(row, 10)) tryAssign(row, 9);
                }
            }
        }
        // Pass 2b: Bassist → CH 8 (per operator spec: "ch 8 is bass").
        for (const row of this.rosterRows) {
            if (row.channel != null) continue;
            const r = self._detectRoles(row.role);
            if (r.isPianist || r.isDrummer) continue; // blank per spec
            if (r.isBassist) tryAssign(row, 8);
        }
        // Pass 3: Vocal pool → CH 1, 2, 3 in order, skipping taken.
        // (WL-only-singing already claimed CH 1 in pass 1, so the
        // first non-WL vocalist will go to CH 2 if WL is present,
        // otherwise CH 1.) Plain vocalists get their MAIN channel
        // here. A singing guitarist already has the guitar channel
        // (Pass 2) and gets the vocal mic in row.voxChannel on CH 5
        // (operator spec: singing guitarists default to CH 5).
        // Piano/drum rows are skipped (blank channel per spec).
        for (const row of this.rosterRows) {
            const r = self._detectRoles(row.role);
            if (r.isPianist || r.isDrummer) continue; // blank per spec
            if (r.isGuitarist) {
                if (row.sings && row.voxChannel == null && !r.isWL) {
                    for (const ch of [5, 1, 2, 3]) {
                        if (tryAssignVox(row, ch)) break;
                    }
                }
                continue; // guitarists are done — the guitar channel came from Pass 2
            }
            if (row.channel != null) continue;
            if (r.isVocalist) {
                for (const ch of [1, 2, 3]) {
                    if (tryAssign(row, ch)) break;
                }
            }
        }
        // Pass 4: Everyone else → roster order (idx+1, skipping taken,
        // up to idx 31 — past that the X32 has no input strip).
        // Piano/drum rows are skipped (blank channel per spec).
        // A singing guitarist whose vox pool (CH 5 first, then 1-3)
        // was exhausted still gets a free channel for his mic here.
        for (let i = 0; i < this.rosterRows.length; i++) {
            const row = this.rosterRows[i];
            if (i >= 32) continue;
            const r = self._detectRoles(row.role);
            if (r.isPianist || r.isDrummer) continue; // blank per spec
            if (r.isGuitarist) {
                if (row.sings && row.voxChannel == null && !r.isWL) {
                    if (!taken.has(5)) {
                        tryAssignVox(row, 5);
                    }
                    if (row.voxChannel == null) {
                        for (let ch = i + 1; ch <= 32; ch++) {
                            if (tryAssignVox(row, ch)) break;
                        }
                    }
                }
                // Guitarist whose guitar channel (CH 10) was already
                // taken by another guitarist falls through to the
                // roster-order fallback below, like any other row.
                if (row.channel != null) continue;
                for (let ch = i + 1; ch <= 32; ch++) {
                    if (tryAssign(row, ch)) break;
                }
                continue;
            }
            if (row.channel != null) continue;
            for (let ch = i + 1; ch <= 32; ch++) {
                if (tryAssign(row, ch)) break;
            }
        }
        // [SB] summary: log the channel-usage histogram so the
        // operator can verify the rules fired correctly.
        const hist = {};
        for (const row of this.rosterRows) {
            if (row.channel != null) {
                hist[row.channel] = (hist[row.channel] || 0) + 1;
            }
            if (row.voxChannel != null) {
                hist[row.voxChannel] = (hist[row.voxChannel] || 0) + 1;
            }
        }
        const histStr = Object.keys(hist)
            .sort(function (a, b) { return Number(a) - Number(b); })
            .map(function (ch) { return 'CH ' + String(ch).padStart(2, '0') + '×' + hist[ch]; })
            .join(' ');
        this._sbDebugLog('role-based channels: ' +
            this.rosterRows.length + ' rows → ' +
            Object.keys(hist).length + ' channels used [' + histStr + ']');
    },

    _migrateChannelOverrides() {
        // One-time migration: strip the `channel` field from any
        // pre-existing `ichtus.sb.assign.*` entries. Earlier
        // revisions wrote the channel alongside the slot in
        // _autoSuggestPending, which made it indistinguishable
        // from an operator-set override. The new role-based rules
        // need to re-apply on every rebuild, so we clear the
        // channel field (keep slot + ts) the first time the new
        // code runs. Gated by a flag so the work is idempotent.
        const flagKey = 'ichtus.sb.roleBasedChannels.v1';
        try {
            if (localStorage.getItem(flagKey) === '1') return;
        } catch (_) { return; }
        let cleared = 0;
        try {
            for (let i = localStorage.length - 1; i >= 0; i--) {
                const k = localStorage.key(i);
                if (!k || k.indexOf('ichtus.sb.assign.') !== 0) continue;
                try {
                    const raw = localStorage.getItem(k);
                    if (!raw) continue;
                    const obj = JSON.parse(raw);
                    if (obj && typeof obj === 'object' && obj.channel != null) {
                        delete obj.channel;
                        localStorage.setItem(k, JSON.stringify(obj));
                        cleared++;
                    }
                } catch (_) { /* skip malformed entries */ }
            }
        } catch (_) { /* storage disabled — abort */ }
        try { localStorage.setItem(flagKey, '1'); } catch (_) {}
        if (cleared > 0) {
            console.log('[SB] Migration: cleared ' + cleared +
                ' auto-saved channels — role-based rules now apply on every rebuild');
            const self = this;
            setTimeout(function () {
                if (!self.initialized) return;
                self.showToast(
                    'Kanaal-toewijzing: ' + cleared + ' oude kanalen vrijgemaakt — ' +
                    'nieuwe regels (piano/drum → blanco, WL alleen zang → CH 1, WL met instrument → CH 4, gitaar → CH 10, bas → CH 8, overige → roster-volgorde) actief.',
                    'success'
                );
            }, 2000);
        }
    },

    _buildOccupiedSlots() {
        // Only slots with hasdata=true are auto-suggest candidates. Empty
        // slots are still selectable via the dropdown (and the bridge
        // will reject with a clear error if operator fires into them).
        const presets = this._x32DiscoveredPresets;
        if (!presets) return [];
        const out = [];
        for (let slot = 0; slot < 100; slot++) {
            const key = String(slot + 1).padStart(3, '0');
            const info = presets[key];
            if (info && info.hasdata) {
                out.push({
                    slot: slot,
                    name: (info.name || '').trim()
                });
            }
        }
        return out;
    },

    _autoSuggestPending() {
        const presets = this._buildOccupiedSlots();
        if (presets.length === 0) return;
        // Greedy assignment: highest-scoring (row, slot) wins, then
        // ties broken by lower slot index. Once a row OR slot is bound,
        // both skip subsequent iterations.
        // `let` (NOT `const`) — reassigned by the filter line below.
        // Earlier revisions used `const` here and the function
        // threw "TypeError: Assignment to constant variable" on
        // every run, which is why auto-detect silently did nothing.
        let candidates = [];
        for (const row of this.rosterRows) {
            if (row.slot != null) continue; // operator set this — keep sticky
            // Fixed patches (piano and drums) are set on the console — do not suggest or assign presets!
            if (this._isPianistRow(row) || this._isDrummerRow(row) || row.locked) continue;
            // Locked roles (drums / piano / keys / synth / organ):
            // ONLY consider presets whose name contains a role keyword
            // (e.g. "piano", "drums"). Name-only matches are ignored
            // so the instrument preset is never displaced by a slot
            // that just happens to contain the person's first name.
            const lockedKws = row.locked ? this._roleKeywords(row.role) : null;
            for (const p of presets) {
                if (lockedKws) {
                    const slotLower = this._normalizeName(p.name);
                    let found = false;
                    for (const kw of lockedKws) {
                        if (slotLower.indexOf(kw) >= 0) { found = true; break; }
                    }
                    if (!found) continue;
                }
                candidates.push({ row: row, slot: p, score: this._scoreMatch(row, p) });
            }
        }
        // Drop zero/negative scores — auto-suggest should only fire when
        // there's a real signal.
        candidates = candidates.filter(function (c) { return c.score >= 20; });
        candidates.sort(function (a, b) {
            if (b.score !== a.score) return b.score - a.score;
            // Prefer lower slot index on tie; among same score, prefer the
            // first roster row.
            if (a.slot.slot !== b.slot.slot) return a.slot.slot - b.slot.slot;
            return 0;
        });
        const boundSlots = new Set(this.rosterRows
            .filter(function (r) { return r.slot != null; })
            .map(function (r) { return r.slot; }));
        const matches = []; // collected for the [SB] log + toast at the end
        for (const c of candidates) {
            if (c.row.slot != null) continue;
            if (boundSlots.has(c.slot.slot)) continue;
            c.row.slot = c.slot.slot;
            c.row.autoSlot = c.slot.slot;
            boundSlots.add(c.slot.slot);
            matches.push({
                rowName: c.row.name,
                role: c.row.role,
                slot: c.slot.slot,
                slotName: c.slot.name,
                score: c.score
            });
        }
        // Vocal-preset pass for singing guitarists: same greedy
        // matching, but writes row.voxSlot instead of row.slot and
        // shares the boundSlots set so the mic preset never collides
        // with a preset already claimed by the guitar pass.
        const voxCandidates = [];
        for (const row of this.rosterRows) {
            if (!row.sings || row.voxSlot != null) continue; // not singing / keep sticky
            for (const p of presets) {
                if (boundSlots.has(p.slot)) continue; // already claimed
                const score = this._scoreMatch(row, p);
                if (score < 20) continue;
                voxCandidates.push({ row: row, slot: p, score: score });
            }
        }
        voxCandidates.sort(function (a, b) {
            if (b.score !== a.score) return b.score - a.score;
            if (a.slot.slot !== b.slot.slot) return a.slot.slot - b.slot.slot;
            return 0;
        });
        const voxMatches = [];
        for (const c of voxCandidates) {
            if (c.row.voxSlot != null) continue;
            if (boundSlots.has(c.slot.slot)) continue;
            c.row.voxSlot = c.slot.slot;
            c.row.voxAutoSlot = c.slot.slot;
            boundSlots.add(c.slot.slot);
            voxMatches.push({
                rowName: c.row.name,
                role: c.row.role,
                slot: c.slot.slot,
                slotName: c.slot.name,
                score: c.score
            });
        }
        // Persist auto-suggest results so future re-init keeps them.
        // Use _saveSlotMapping (not _saveRowMapping) so the channel
        // field is preserved as-is — the role-based rules in
        // _assignChannelsByRole will re-apply on the next rebuild,
        // and any operator-set channel override (from rowChange) is
        // left untouched.
        for (const r of this.rosterRows) {
            this._saveSlotMapping(r.slug, r.slot, r.voxSlot);
        }
        // Build the [SB] summary + on-screen toast. The toast is the
        // most important one for the operator — it surfaces
        // auto-suggest feedback in the UI even when the dev console
        // isn't open. If everything matched, the green "N presets
        // ontdekt" toast from pollX32Presets already conveys that,
        // so we stay quiet here to avoid double-toasting.
        const matched = this.rosterRows.filter(function (r) {
            return r.autoSlot != null;
        });
        const unmatched = this.rosterRows.filter(function (r) {
            return r.slot == null;
        });
        this._sbDebugLog('auto-suggest complete: ' +
            matched.length + '/' + this.rosterRows.length + ' rows auto-assigned' +
            (matches.length > 0 ? ' — ' + matches.map(function (m) {
                return m.rowName + ' → #' + String(m.slot + 1).padStart(3, '0') +
                    ' "' + m.slotName + '" (score ' + m.score + ')';
            }).join('; ') : '') +
            (unmatched.length > 0 ? ' — UNMATCHED: [' + unmatched.map(function (r) {
                return r.name + '/' + (r.role || '—');
            }).join(', ') + '] (no X32 slot name contained the roster name)' : ''));
        if (voxMatches.length > 0) {
            this._sbDebugLog('vocal auto-suggest: ' + voxMatches.length + ' zang-preset(s) — ' +
                voxMatches.map(function (m) {
                    return m.rowName + ' → #' + String(m.slot + 1).padStart(3, '0') + ' "' + m.slotName + '"';
                }).join('; '));
        }
        if (this.rosterRows.length > 0 && unmatched.length > 0) {
            this.showToast(
                'Auto-suggest: ' + matched.length + '/' + this.rosterRows.length +
                ' herkend — ' + unmatched.length +
                ' zonder match (controleer of X32-slot-namen de teamled-namen bevatten).',
                unmatched.length === this.rosterRows.length ? 'error' : 'success'
            );
        }
    },

    _roleKeywords(role) {
        // Combine the curated exact-token map (_roleKeywordMap) with a
        // substring-category fallback that mirrors _detectRoles. The
        // map alone missed suffixed role names: "Pianist" tokenizes to
        // "pianist" (no map key), so a piano row never searched the
        // preset list for "piano". The category fallback closes that
        // gap for every instrument/vocal role.
        const norm = this._normalizeName(role);
        const out = [];
        if (!norm) return out;
        const add = function (kw) {
            if (out.indexOf(kw) === -1) out.push(kw);
        };
        const tokens = norm.split(/[^a-z0-9]+/).filter(function (t) { return t.length > 0; });
        for (const t of tokens) {
            const arr = this._roleKeywordMap[t];
            if (arr) for (const kw of arr) add(kw);
        }
        const dr = this._detectRoles(norm);
        if (dr.isPianist)   ['piano', 'keys', 'keyboard'].forEach(add);
        if (dr.isDrummer)   ['drum', 'drums', 'kick'].forEach(add);
        if (dr.isGuitarist) ['gtr', 'guitar', 'gitaar', 'git', 'acc'].forEach(add);
        if (dr.isBassist)   ['bass'].forEach(add);
        if (dr.isVocalist)  ['vox', 'vocal', 'zang', 'sing', 'mic'].forEach(add);
        return out;
    },

    _scoreMatch(row, preset) {
        // Threshold-driven fit score. Returns 0 if the preset name is
        // empty (don't auto-suggest to bare-but-occupied slots — they
        // are still selectable manually).
        const slotName = this._normalizeName(preset.name);
        if (!slotName) return 0;
        const rowNameTokens = this._tokenize(row.name);
        const slotTokens = slotName.split(/[^a-z0-9]+/).filter(function (t) { return t.length > 0; });
        if (rowNameTokens.length === 0) return 0;
        const roleNorm = this._normalizeName(row.role);

        let score = 0;

        // Strongest: roster first-name token is in preset name.
        const firstName = rowNameTokens[0];
        if (firstName && slotName.indexOf(firstName) >= 0) score += 100;

        // Last-name token (skip if equal to first).
        const lastName = rowNameTokens[rowNameTokens.length - 1];
        if (lastName && lastName !== firstName && lastName.length > 1 &&
            slotName.indexOf(lastName) >= 0) score += 50;

        // Role-keyword heuristic — only if role is non-trivial. Uses
        // _roleKeywords so suffixed / Dutch role names ("Pianist",
        // "Pianiste", "Toetsen", "Gitarist", "Drummer", ...) still
        // trigger their instrument keywords — the same substring
        // category logic _detectRoles uses for the channel rules.
        // Locked roles (drums / piano / keys / synth / organ) get a
        // large bonus (+110 vs +20) so their instrument preset always
        // outranks a name-only match — the instrument is fixed and
        // shouldn't be displaced just because a slot happens to
        // contain the person's first name.
        if (roleNorm) {
            const kwList = this._roleKeywords(roleNorm);
            const isLocked = this._isLockedRole(roleNorm);
            for (const kw of kwList) {
                if (slotName.indexOf(kw) >= 0) { score += isLocked ? 110 : 20; break; }
            }
        }

        // Weaker: any other roster name token (>=4 chars) appears in slot.
        // Skipped for short names to avoid bogus collisions on first names.
        for (let i = 1; i < rowNameTokens.length - 1; i++) {
            const tok = rowNameTokens[i];
            if (tok && tok.length >= 4 && slotName.indexOf(tok) >= 0) {
                score += 15;
                break;
            }
        }

        // Fuzzy Levenshtein fallback (catches typos & near-matches).
        let foundFuzzy = false;
        for (const a of rowNameTokens) {
            if (a.length < 3) continue;
            for (const b of slotTokens) {
                if (this._levenshtein(a, b) <= 1) { foundFuzzy = true; break; }
            }
            if (foundFuzzy) break;
        }
        if (foundFuzzy) score += 25;

        // Penalty: slot name includes ANOTHER roster's first name —
        // reduces false-binding to someone else's mic. Skip the row's
        // OWN first-name so the score isn't penalised when scoring
        // against its own match.
        if (this._allFirstNames && rowNameTokens.length > 0) {
            const ownFirst = rowNameTokens[0];
            for (const other of this._allFirstNames) {
                if (other === ownFirst) continue;
                if (slotName.indexOf(other) >= 0) {
                    score -= 40;
                    break;
                }
            }
        }

        return score;
    },

    _normalizeName(s) {
        if (s == null) return '';
        try {
            return String(s).normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase()
                .trim();
        } catch (_) {
            return String(s).toLowerCase().trim();
        }
    },

    _tokenize(s) {
        return this._normalizeName(s).split(/[^a-z0-9]+/).filter(function (t) {
            return t && t.length > 0;
        });
    },

    _levenshtein(a, b) {
        if (a === b) return 0;
        const la = a.length, lb = b.length;
        if (la === 0) return lb;
        if (lb === 0) return la;
        const prev = new Array(lb + 1);
        const curr = new Array(lb + 1);
        for (let j = 0; j <= lb; j++) prev[j] = j;
        for (let i = 1; i <= la; i++) {
            curr[0] = i;
            for (let j = 1; j <= lb; j++) {
                const c = (a.charAt(i - 1) === b.charAt(j - 1)) ? 0 : 1;
                curr[j] = Math.min(
                    prev[j] + 1,        // deletion
                    curr[j - 1] + 1,    // insertion
                    prev[j - 1] + c     // substitution
                );
            }
            // swap rows
            for (let j = 0; j <= lb; j++) {
                prev[j] = curr[j];
                curr[j] = 0;
            }
        }
        return prev[lb];
    },

    // ------------------------------------------------------------------
    //  STATUS BAR (X32 IP + connect-state pill + Connect/Poll/Disconnect)
    // ------------------------------------------------------------------

    _bindStatusBar() {
        this._syncX32IpDisplay();
    },

    _syncX32IpDisplay() {
        const el = document.getElementById('sb-x32-ip-display');
        if (el) el.textContent = this._getX32Ip();
    },

    openX32IntegrationSettings() {
        if (typeof router !== 'undefined' && typeof router.navigate === 'function') {
            router.navigate('integration');
        }
        if (typeof integrationModule !== 'undefined' && typeof integrationModule.openX32Modal === 'function') {
            integrationModule.openX32Modal();
        }
    },

    _getX32Ip() {
        try {
            const stored = localStorage.getItem('x32:x32ip');
            if (typeof stored === 'string' && stored.trim()) return stored.trim();
        } catch (_) {}
        return this.DEFAULT_X32_IP;
    },

    async connectToX32(opts) {
        if (!opts || !opts.silent) {
            if (window.permissions && !window.permissions.guard('stagebuilder', 'X32 Connect')) return;
        } else if (window.permissions && !window.permissions.can('stagebuilder')) {
            return;
        }
        // `opts.silent`: suppress the success toast. The auto-connect
        // path on view entry sets this so the operator — who didn't
        // ask for a connect — isn't spammed with a confirmation.
        // The connection-badge flip is enough visual feedback, and the
        // status bar's "Verbonden met …" line carries the IP + occupancy.
        // The error toast still fires (actionable: operator needs to
        // know the bridge is unreachable).
        const silent = !!(opts && opts.silent);
        // A manual Connect (silent === false) clears the disconnect-
        // intent flag so future view re-entries auto-connect again. A
        // silent (auto) connect leaves the flag alone — the operator
        // never asked for that, so we don't pretend they did.
        if (!silent) this._setUserDisconnectedFlag(false);
        if (this._x32ConnectInFlight) {
            this._setStatus('Bezig met verbinden…');
            return;
        }
        this._x32ConnectInFlight = true;
        this._setStatus('Verbinden met X32…');
        const ip = this._getX32Ip();
        const ctrl = this._x32AddPending('connect');
        try {
            const r = await fetch(this._x32PresetDiscoveryEndpoint + '/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ip }),
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!r.ok) {
                const err = await r.json().catch(() => ({}));
                throw new Error(err.error || ('HTTP ' + r.status));
            }
            const data = await r.json();
            this._x32SessionConnected = true;
            this._x32ConsoleInfo = {
                model: (data && data.model) || (data && data.consoleName) || 'X32',
                firmware: data && data.firmware,
                consoleName: data && data.consoleName
            };
            const modelLabel = this._x32ConsoleInfo.model + (this._x32ConsoleInfo.firmware ? ' (v' + this._x32ConsoleInfo.firmware + ')' : '');
            const occ = (data && data.occupiedSlots != null) ? data.occupiedSlots : '?';
            this._setStatus('✓ Verbonden met ' + modelLabel + ' op ' + ip + ' — presets worden geladen…');
            this._renderConnectionBadge();
            this._renderRosterOrEmpty();
            this._sbDebugLog('connectToX32 OK: ip=' + ip + ', model=' + modelLabel + ', occupied=' + occ + ', silent=' + silent);
            if (!silent) {
                this.showToast('Verbonden met ' + modelLabel + ' (' + ip + ')', 'success');
            }
            await this.pollX32Presets();
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            this._x32SessionConnected = false;
            this._x32DiscoveredPresets = null;
            this._setStatus('✗ Verbinding mislukt: ' + err.message);
            this._renderConnectionBadge();
            this._renderRosterOrEmpty();
            this.showToast('X32 verbinding mislukt: ' + err.message, 'error');
            this._sbDebugLog('connectToX32 FAILED: ' + err.message);
        } finally {
            this._x32ConnectInFlight = false;
            this._x32RemovePending(ctrl);
        }
    },

    async pollX32Presets() {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'X32 Poll')) return;
        this._setStatus('Presets ophalen van X32…');
        const ctrl = this._x32AddPending('poll');
        try {
            const r = await fetch(this._x32PresetDiscoveryEndpoint + '/poll', {
                method: 'POST',
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!r.ok) {
                const err = await r.json().catch(() => ({}));
                throw new Error(err.error || ('HTTP ' + r.status));
            }
            const data = await r.json();
            this._x32DiscoveredPresets = (data && data.presets) || {};
            this._x32LastPolled = (data && data.lastPolled) || null;
            const occ = (data && data.occupied) || 0;
            const ts = this._x32LastPolled
                ? new Date(this._x32LastPolled).toLocaleTimeString('nl-NL')
                : '';
            this._setStatus(
                '✓ ' + occ + '/100 slots bezet' +
                (ts ? ' (laatst: ' + ts + ')' : '')
            );
            this._renderConnectionBadge();
            // Refresh row state — re-run auto-suggest for null-slot rows.
            this._buildAllFirstNames();
            this._autoSuggestPending();
            this._renderRosterOrEmpty();
            const occupiedSlots = Object.entries(this._x32DiscoveredPresets || {})
                .filter(function (e) { return e[1] && e[1].hasdata; });
            this._sbDebugLog('pollX32Presets OK: occupied=' + occupiedSlots.length + '/100' +
                (occupiedSlots.length > 0 ? ' — sample: [' + occupiedSlots.slice(0, 5).map(function (e) {
                    return e[0] + '="' + (e[1].name || '(naamloos)') + '"';
                }).join(', ') + ']' : ' (NO occupied slots on X32 — auto-suggest will match nothing)'));
            if (occ === 0) {
                this.showToast(
                    'Geen presets gevonden op de X32 — sla ze eerst op via Setup → Library.',
                    'error'
                );
            } else {
                this.showToast(occ + ' presets ontdekt op X32', 'success');
            }
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            this._setStatus('✗ Pollen mislukt: ' + err.message);
            this.showToast('X32 poll mislukt: ' + err.message, 'error');
        } finally {
            this._x32RemovePending(ctrl);
        }
    },

    async disconnectFromX32() {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'X32 Disconnect')) return;
        const ctrl = this._x32AddPending('disconnect');
        try {
            await fetch(this._x32PresetDiscoveryEndpoint + '/disconnect', {
                method: 'POST',
                signal: ctrl ? ctrl.signal : undefined
            });
        } catch (err) {
            if (err && err.name !== 'AbortError') {
                // Bridge offline is fine; just clear local state.
            }
        } finally {
            this._x32RemovePending(ctrl);
        }
        this._x32SessionConnected = false;
        this._x32DiscoveredPresets = null;
        this._x32LastPolled = null;
        this._allFirstNames = null;
        // Persist the operator's intent to be disconnected so a future
        // view re-entry doesn't silently re-connect. Cleared on the
        // next manual Connect (see connectToX32). Tied to localStorage
        // rather than a module field because cleanup() resets module
        // state — the operator's disconnect-intent should survive
        // navigation away and back.
        this._setUserDisconnectedFlag(true);
        // Drop auto-suggested slots so the dropdowns revert to the
        // "Poll X32 om presets te laden..." disabled state. Operator
        // manual assigns also cleared? No — they're keyed in
        // localStorage and respected on reconnect; we just don't
        // surface them till the next poll.
        for (const row of this.rosterRows) {
            if (row.slot === row.autoSlot) {
                row.slot = null;
                row.autoSlot = null;
            }
            if (row.voxSlot === row.voxAutoSlot) {
                row.voxSlot = null;
                row.voxAutoSlot = null;
            }
        }
        this._setStatus('Losgekoppeld');
        this._renderConnectionBadge();
        this._renderRosterOrEmpty();
        this.showToast('Losgekoppeld van X32', 'success');
    },

    /**
     * Pull current session state. Used on view entry so an already-
     * connected bridge lights up the rows without operator re-click.
     *
     * `opts.autoConnect`: when true AND the status check comes back
     * disconnected, fire `connectToX32({ silent: true })` so the
     * operator doesn't have to click Connect themselves. The manual
     * refresh button (sb-btn-refresh-status) calls WITHOUT this flag,
     * so a "just check" click never triggers a connect.
     */
    async refreshSessionStatus(opts) {
        const autoConnect = !!(opts && opts.autoConnect);
        const ctrl = this._x32AddPending('status');
        try {
            const r = await fetch(this._x32PresetDiscoveryEndpoint + '/status', {
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!r.ok) {
                this._x32SessionConnected = false;
                this._x32DiscoveredPresets = null;
                this._renderConnectionBadge();
                this._renderRosterOrEmpty();
                this._sbDebugLog('status check !ok: HTTP ' + r.status + ' — autoConnect=' + autoConnect);
                this._maybeAutoConnect(autoConnect);
                return;
            }
            const data = await r.json();
            this._x32SessionConnected = !!(data && data.connected);
            if (this._x32SessionConnected) {
                // Use a SEPARATE AbortController for the inner preset
                // fetch. Sharing the outer ctrl.signal would mean the
                // outer finally's _x32RemovePending(ctrl) aborts the
                // still-in-flight inner request, leaving
                // _x32DiscoveredPresets stale. See review #2.
                const innerCtrl = this._x32AddPending('status-presets');
                try {
                    const pr = await fetch(this._x32PresetDiscoveryEndpoint, {
                        signal: innerCtrl ? innerCtrl.signal : undefined
                    });
                    if (pr.ok) {
                        const pd = await pr.json();
                        this._x32DiscoveredPresets = (pd && pd.presets) || {};
                        this._x32LastPolled = (pd && pd.lastPolled) || null;
                    }
                } finally {
                    this._x32RemovePending(innerCtrl);
                }
                this._buildAllFirstNames();
                this._autoSuggestPending();
            }
            this._renderConnectionBadge();
            this._renderRosterOrEmpty();
            this._sbDebugLog('status check OK: connected=' + this._x32SessionConnected +
                ', presets cache=' + (this._x32DiscoveredPresets ?
                    Object.keys(this._x32DiscoveredPresets).length + ' slot entries (incl. empty)' :
                    'empty') +
                ', autoConnect=' + autoConnect);
            this._maybeAutoConnect(autoConnect);
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            // Bridge offline — keep current state to avoid hip-flips
            // on transient wifi blips.
            this._sbDebugLog('status check FAILED: ' + err.message +
                ' — autoConnect NOT fired (bridge offline). Click Connect manually.');
        } finally {
            this._x32RemovePending(ctrl);
        }
    },

    /**
     * Auto-connect helper — fires only when refreshSessionStatus was
     * called with opts.autoConnect AND we're not already connected
     * AND a connect isn't already in flight. Used by the
     * init/re-entry paths so the operator doesn't need to click
     * Connect; the manual refresh button (no opts) skips this.
     */
    _maybeAutoConnect(autoConnect) {
        if (!autoConnect) return;
        if (this._x32SessionConnected) return;
        if (this._x32ConnectInFlight) return;
        // Respect an explicit prior Disconnect: the operator walked
        // away from a connected session and clicked Disconnect, so
        // they don't want the next view re-entry to silently reconnect.
        // They can always click Connect themselves when ready.
        if (this._isUserDisconnected()) return;
        // Suppress the success toast — the connection-badge flip to
        // "Verbonden" is enough visual confirmation. The error toast
        // still fires (actionable: operator needs to know the bridge
        // is unreachable).
        this.connectToX32({ silent: true });
    },

    _renderConnectionBadge() {
        const badge = document.getElementById('sb-x32-connection-badge');
        const text = document.getElementById('sb-x32-connection-text');
        const meta = document.getElementById('sb-x32-connection-meta');
        const connectBtn = document.getElementById('sb-x32-connect');
        if (!badge || !text) return;
        if (this._x32SessionConnected) {
            badge.className = 'sb-conn-badge connected';
            text.textContent = 'Verbonden';
            if (connectBtn) {
                connectBtn.textContent = 'Disconnect';
                connectBtn.title = 'Verbreek verbinding met de X32';
                connectBtn.onclick = () => this.disconnectFromX32();
            }
            const occ = (this._x32DiscoveredPresets
                ? Object.values(this._x32DiscoveredPresets).filter(function (p) { return p && p.hasdata; }).length
                : 0);
            const ts = this._x32LastPolled
                ? 'laatst: ' + new Date(this._x32LastPolled).toLocaleTimeString('nl-NL')
                : '';
            const occStr = occ + '/' + 100 + ' slots';
            const modelStr = (this._x32ConsoleInfo && this._x32ConsoleInfo.model) ? (this._x32ConsoleInfo.model + ' · ') : '';
            if (meta) meta.textContent = modelStr + (ts ? (occStr + ' · ' + ts) : occStr);
        } else {
            badge.className = 'sb-conn-badge disconnected';
            text.textContent = 'Niet verbonden';
            if (connectBtn) {
                connectBtn.textContent = 'Connect';
                connectBtn.title = 'Open OSC-verbinding met de X32 console';
                connectBtn.onclick = () => this.connectToX32();
            }
            if (meta) meta.textContent = 'klik Connect om te koppelen';
        }
    },

    _setStatus(text) {
        const meta = document.getElementById('sb-x32-connection-meta');
        if (meta) meta.textContent = text;
    },

    // ------------------------------------------------------------------
    //  RENDERERS — roster table (per-musician rows)
    // ------------------------------------------------------------------

    _renderRosterOrEmpty() {
        const body = document.getElementById('sb-roster-table-body');
        const empty = document.getElementById('sb-roster-empty');
        this._renderChannelStrip();
        if (!body || !empty) return;
        this._updateRosterMeta();

        if (this.rosterStatus === 'waiting' || this.rosterRows.length === 0 && this.rosterStatus === 'empty') {
            this._renderEmptyState(empty);
            body.innerHTML = '';
            return;
        }
        empty.style.display = 'none';

        const hasPoll = !!this._x32DiscoveredPresets;
        // Detect slot conflicts (multiple rows on same slot) so we can
        // mark them amber.
        const slotCounts = {};
        for (const row of this.rosterRows) {
            if (row.slot != null) slotCounts[row.slot] = (slotCounts[row.slot] || 0) + 1;
        }
        const rowsHtml = this.rosterRows.map(function (row) {
            return stagebuilderModule._renderRow(row, hasPoll, (slotCounts[row.slot] || 0) > 1);
        });
        body.innerHTML = rowsHtml.join('');
    },

    _renderEmptyState(empty) {
        empty.style.display = '';
        if (this.rosterStatus === 'waiting') {
            empty.innerHTML =
                '<div class="sb-roster-empty-icon">' +
                '   <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
                '       <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>' +
                '       <line x1="16" y1="2" x2="16" y2="6"/>' +
                '       <line x1="8" y1="2" x2="8" y2="6"/>' +
                '       <line x1="3" y1="10" x2="21" y2="10"/>' +
                '   </svg>' +
                '</div>' +
                '<div class="sb-roster-empty-title">Geen dienst geselecteerd</div>' +
                '<p class="sb-roster-empty-hint">' +
                '   Kies hierboven een dienst bij <strong>Kies dienst</strong> om het roster direct uit WorshipTools te laden.' +
                '</p>';
            return;
        }
        // rosterStatus === 'empty'
        empty.innerHTML =
            '<div class="sb-roster-empty-icon">' +
            '   <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
            '       <line x1="8" y1="6" x2="21" y2="6"/>' +
            '       <line x1="8" y1="12" x2="21" y2="12"/>' +
            '       <line x1="8" y1="18" x2="21" y2="18"/>' +
            '       <circle cx="4" cy="6" r="1"/>' +
            '       <circle cx="4" cy="12" r="1"/>' +
            '       <circle cx="4" cy="18" r="1"/>' +
            '   </svg>' +
            '</div>' +
            '<div class="sb-roster-empty-title">Geen teamleden geladen</div>' +
            '<p class="sb-roster-empty-hint">Deze dienst heeft geen rol-toewijzingen voor het podium. Kies hierboven een andere dienst.</p>';
    },

    _updateRosterMeta() {
        // Sync the Recall All button's (N) badge with the current
        // ready count. Cheap O(N) scan; roster size is bounded by
        // a typical service (≤ ~25). Idempotent — safe to call
        // from every render path.
        this._refreshRecallAllButton();
    },

    _renderRow(row, hasPoll, hasConflict) {
        const idAttr = ' data-row-id="' + this.escapeAttr(row.id) + '"';
        const baseRowClass =
            row.status === 'ok'  ? ' class="sb-pushed-ok"' :
            row.status === 'err' ? ' class="sb-pushed-err"' : '';

        // Auto-suggest hint (only when poll has run AND a slot landed).
        // For locked roles, the slot can ONLY be auto-suggested (no
        // override possible), so the "handmatig" override case is
        // unreachable — only the "auto" hint fires.
        const isAutoOriginal = hasPoll && row.autoSlot != null && row.slot === row.autoSlot;
        const isAutoOverridden = row.slot != null && row.autoSlot != null && row.slot !== row.autoSlot;
        const hintHtml = isAutoOriginal
            ? '<div class="sb-row-auto-hint">auto-suggest</div>'
            : (isAutoOverridden
                ? '<div class="sb-row-auto-hint sb-auto-override">handmatig (auto was #' + String(row.autoSlot + 1).padStart(3, '0') + ')</div>'
                : '');

        const isUnknown = !row.name || row.name.startsWith('Onbekend');
        const nameCell = '<td>' +
            '<div class="sb-row-name' + (isUnknown ? ' sb-row-name--unknown' : '') + '">' + this.escapeHtml(row.name) + '</div>' +
            hintHtml +
            '</td>';

        // Singing-guitarist toggle — some guitarists sing AND play
        // (they need a vocal-mic channel so their preset can be
        // recalled on a mic), others only play (guitar channel).
        // Hidden for locked roles (never guitarists) and worship
        // leaders (the WL channel rules always win regardless).
        const dr = this._detectRoles(row.role);
        const showsSingsToggle = dr.isGuitarist && !dr.isBassist && !row.locked && !dr.isWL;
        // When singing, the row gets a SECOND preset + channel for
        // the mic (dual recall) — the guitar part stays untouched.
        const isSingingGuitarist = showsSingsToggle && row.sings;
        const singsBtn = showsSingsToggle
            ? '<button type="button" class="sb-row-sings' + (row.sings ? ' sb-row-sings--on' : '') + '"' +
              ' onclick="stagebuilderModule.toggleSings(\'' + this.escapeAttr(row.id) + '\')"' +
              ' aria-pressed="' + (row.sings ? 'true' : 'false') + '"' +
              ' title="' + (row.sings
                  ? 'Zingt mee — gitaar blijft op het gitaarkanaal, zang-mic krijgt een eigen preset + kanaal. Klik om de zang-mic uit te zetten.'
                  : 'Klik als deze gitarist ook (mee)zingt — hij houdt zijn gitaarkanaal en krijgt er een extra zang-mic-preset + kanaal bij.') + '">' +
              '🎤' +
              '</button>'
            : '';
        const roleCell = '<td><span class="sb-row-role">' + this.escapeHtml(row.role || '—') + '</span>' + singsBtn + '</td>';

        // Locked roles (drums / piano / keys / synth / organ) get
        // read-only state blocks — the operator can SEE the auto-
        // detected preset + auto-assigned channel but cannot change
        // them. Everyone else gets an editable <select> dropdown.
        const slotCell   = '<td>' + (row.locked
            ? this._renderSlotLabel(row, hasPoll, hasConflict)
            : this._renderSlotSelect(row, hasPoll, hasConflict, isSingingGuitarist)) + '</td>';
        const channelCell = '<td>' + (row.locked
            ? this._renderChannelLabel(row)
            : this._renderChannelSelect(row, isSingingGuitarist)) + '</td>';

        // Push button enabled iff a slot was assigned AND the
        // row has a channel. Channel is auto-assigned by roster
        // order (idx+1) up to idx 31, so past the 32nd row it
        // stays null — the Push button is disabled there until
        // the roster is trimmed or a second X32 scene is used.
        const isSbAllowed = !window.permissions || window.permissions.can('stagebuilder');
        const isFixed = this._isPianistRow(row) || this._isDrummerRow(row) || (row && row.locked);
        const canPush = isSbAllowed &&
                        !isFixed &&
                        this._isRowRecallReady(row) &&
                        hasPoll &&
                        (row.status !== 'pushing');
        const btnText =
            isFixed                  ? 'Vaste patch' :
            row.status === 'pushing' ? 'Bezig…' :
            row.status === 'ok'      ? '✓ Recall' :
            row.status === 'err'     ? '✗ Probeer' :
                                       'Recall';
        const btnClass = 'sb-row-push' +
            (isFixed                 ? ' sb-row-push--fixed' :
             row.status === 'pushing' ? ' sb-row-push--pushing' :
             row.status === 'ok'      ? ' sb-row-push--ok' :
             row.status === 'err'     ? ' sb-row-push--err' : '') +
            (!isSbAllowed && !isFixed ? ' is-feature-locked' : '');
        const pushCell = '<td>' +
            '<button type="button" data-requires-feature="stagebuilder" class="' + btnClass + '"' +
            idAttr +
            (canPush ? '' : ' disabled') +
            ' onclick="stagebuilderModule.pushRow(\'' + this.escapeAttr(row.id) + '\')">' +
            btnText +
            '</button></td>';

        return '<tr' + idAttr + baseRowClass + '>' +
            nameCell + roleCell + slotCell + channelCell + pushCell +
            '</tr>';
    },

    _renderSlotLabel(row, hasPoll, hasConflict) {
        // Fixed patches (piano and drums) are managed directly on the console
        if (this._isPianistRow(row) || this._isDrummerRow(row) || (row && row.locked)) {
            return '<div class="sb-row-slot-block sb-row-slot-block--fixed">' +
                '<span class="sb-row-slot-block__placeholder" style="color: #94a3b8; font-style: italic;">Vaste console preset</span>' +
                '</div>';
        }
        if (!hasPoll) {
            return '<div class="sb-row-slot-block sb-row-slot-block--waiting">' +
                '<span class="sb-row-slot-block__hint">Wacht op Poll…</span>' +
                '</div>';
        }
        if (row.slot == null) {
            return '<div class="sb-row-slot-block sb-row-slot-block--empty">' +
                '<span class="sb-row-slot-block__placeholder">— geen match —</span>' +
                '</div>';
        }
        const presets = this._x32DiscoveredPresets || {};
        const k = String(row.slot + 1).padStart(3, '0');
        const info = presets[k];
        const name = (info && info.name) ? String(info.name).trim() : '';
        const isEmpty = info && info.hasdata === false;
        const isAuto = row.autoSlot != null && row.slot === row.autoSlot;
        const extraClass = hasConflict ? ' sb-conflict-amber' : '';
        return '<div class="sb-row-slot-block' + extraClass + '">' +
            '<span class="sb-row-slot-block__num">' + k + '</span>' +
            (name ?
                '<span class="sb-row-slot-block__name">' + this.escapeHtml(name) + (isEmpty ? ' <em>(leeg)</em>' : '') + '</span>' :
                '<span class="sb-row-slot-block__name">(naamloos)</span>') +
            (isAuto ? '<span class="sb-row-slot-block__auto">auto</span>' : '') +
            '</div>';
    },

    _renderChannelLabel(row) {
        if (this._isPianistRow(row)) {
            return '<div class="sb-row-channel-block" style="color: #fbbf24;">CH 11–12 (Vast)</div>';
        }
        if (this._isDrummerRow(row)) {
            return '<div class="sb-row-channel-block" style="color: #fbbf24;">CH 13–14 (Vast)</div>';
        }
        if (row.channel == null) {
            return '<div class="sb-row-channel-block sb-row-channel-block--empty">—</div>';
        }
        return '<div class="sb-row-channel-block">CH ' +
            String(row.channel).padStart(2, '0') + '</div>';
    },

    _renderSlotSelect(row, hasPoll, hasConflict, withVox) {
        // Editable preset dropdowns for non-locked roles. `withVox`
        // (singing guitarist) renders a SECOND dropdown below for
        // the vocal-mic preset (dual recall) — the guitar preset
        // stays in the main dropdown. Until the X32 has been
        // polled, render the same waiting block the locked branch
        // uses (the operator has no list to pick from yet —
        // surfacing an empty <select> would be confusing).
        if (!hasPoll) {
            const mainWaiting = '<div class="sb-row-slot-block sb-row-slot-block--waiting">' +
                '<span class="sb-row-slot-block__hint">Wacht op Poll…</span>' +
                '</div>';
            const voxWaiting = withVox
                ? '<div class="sb-row-vox"><span class="sb-row-vox-label">🎤 zang-preset</span>' + mainWaiting + '</div>'
                : '';
            return mainWaiting + voxWaiting;
        }
        const presets = this._x32DiscoveredPresets || {};
        const buildOptions = function (selectedSlot) {
            let o = '<option value="">— geen preset —</option>';
            // Iterate every slot the X32 reports. The 1-based slot
            // key matches the X32's /libslot indexing (1..100).
            // Empty slots are still listed (with "(leeg)" suffix)
            // so the operator can intentionally aim at them; the
            // bridge rejects empties with a clear toast at Push.
            for (let i = 0; i < 100; i++) {
                const k = String(i + 1).padStart(3, '0');
                const info = presets[k];
                if (!info) continue;
                const isEmpty = info.hasdata === false;
                const name = (info.name || '').trim() || ('(slot ' + k + ')');
                const selected = (selectedSlot === i) ? ' selected' : '';
                const label = k + ' · ' + name + (isEmpty ? ' (leeg)' : '');
                o += '<option value="' + i + '"' + selected + '>' +
                    stagebuilderModule.escapeHtml(label) + '</option>';
            }
            return o;
        };
        const extraClass = hasConflict ? ' sb-conflict-amber' : '';
        const idAttr = this.escapeAttr(row.id);
        const mainSelect = '<select class="sb-row-slot' + extraClass + '"' +
            ' data-row-id="' + idAttr + '"' +
            ' onchange="stagebuilderModule.rowChange(\'' + idAttr +
            '\', \'slot\', this.value)">' + buildOptions(row.slot) + '</select>';
        const voxSelect = withVox
            ? '<div class="sb-row-vox">' +
              '<span class="sb-row-vox-label">🎤 zang-preset</span>' +
              '<select class="sb-row-slot sb-row-vox-slot"' +
              ' data-row-id="' + idAttr + '"' +
              ' onchange="stagebuilderModule.rowChange(\'' + idAttr +
              '\', \'voxSlot\', this.value)">' + buildOptions(row.voxSlot) + '</select>' +
              '</div>'
            : '';
        return mainSelect + voxSelect;
    },

    _renderChannelSelect(row, withVox) {
        // Editable channel dropdowns for non-locked roles. Channels
        // 1..32 mirror the X32's input strips. The selected value
        // is the row's current channel assignment (auto-assigned by
        // the role rules in _assignChannelsByRole, or restored from
        // a previous operator override via localStorage). Rows past
        // idx 31 (the 32nd entry) stay null — the X32 has only 32
        // input strips — and render a disabled "—" placeholder; the
        // canPush gate disables Push until the channel is set.
        // `withVox` (singing guitarist) adds a SECOND dropdown for
        // the vocal-mic channel (dual recall).
        const buildOptions = function (selectedCh) {
            if (selectedCh == null) {
                return '<option selected>—</option>';
            }
            let o = '';
            for (let ch = 1; ch <= 32; ch++) {
                const selected = (selectedCh === ch) ? ' selected' : '';
                const label = 'CH ' + String(ch).padStart(2, '0');
                o += '<option value="' + ch + '"' + selected + '>' + label + '</option>';
            }
            return o;
        };
        const idAttr = this.escapeAttr(row.id);
        const mainSelect = '<select class="sb-row-channel"' + (row.channel == null ? ' disabled' : '') +
            ' data-row-id="' + idAttr + '"' +
            ' onchange="stagebuilderModule.rowChange(\'' + idAttr +
            '\', \'channel\', this.value)">' + buildOptions(row.channel) + '</select>';
        const voxSelect = withVox
            ? '<div class="sb-row-vox">' +
              '<span class="sb-row-vox-label">🎤 zang-kanaal</span>' +
              '<select class="sb-row-channel sb-row-vox-channel"' + (row.voxChannel == null ? ' disabled' : '') +
              ' data-row-id="' + idAttr + '"' +
              ' onchange="stagebuilderModule.rowChange(\'' + idAttr +
              '\', \'voxChannel\', this.value)">' + buildOptions(row.voxChannel) + '</select>' +
              '</div>'
            : '';
        return mainSelect + voxSelect;
    },

    rowChange(rowId, field, value) {
        // <select onchange="…"> handler. Updates row.slot or
        // row.channel in place, persists to localStorage, and
        // re-renders so the conflict-amber indicator (for slot
        // collisions) and the Push-button enabled state stay
        // current. Locked roles never expose the dropdown, but
        // the safety check below keeps this defensive — if a
        // future UI change ever wires an editable control on a
        // locked row, the write is still rejected.
        const row = this.rosterRows.find(function (r) { return r.id === rowId; });
        if (!row || row.locked) return;
        if (field === 'slot') {
            if (value === '' || value == null) {
                row.slot = null;
            } else {
                const n = parseInt(value, 10);
                row.slot = (Number.isInteger(n) && n >= 0 && n <= 99) ? n : null;
            }
            // Manual override clears the auto-suggest "auto" badge —
            // the next render will flip isAutoOriginal off and
            // isAutoOverridden on, showing the "handmatig (auto was
            // #XXX)" hint instead.
        } else if (field === 'channel') {
            const n = parseInt(value, 10);
            row.channel = (Number.isInteger(n) && n >= 1 && n <= 32) ? n : null;
        } else if (field === 'voxSlot') {
            // Vocal-mic preset (singing guitarist, dual recall).
            if (value === '' || value == null) {
                row.voxSlot = null;
            } else {
                const n = parseInt(value, 10);
                row.voxSlot = (Number.isInteger(n) && n >= 0 && n <= 99) ? n : null;
            }
        } else if (field === 'voxChannel') {
            const n = parseInt(value, 10);
            row.voxChannel = (Number.isInteger(n) && n >= 1 && n <= 32) ? n : null;
        } else {
            return;
        }
        // Persist the full row mapping (patch semantics — explicit
        // nulls clear stored values).
        this._saveRowMapping(row.slug, {
            slot: row.slot,
            sings: row.sings,
            voxSlot: row.voxSlot,
            voxChannel: row.voxChannel
        });
        this._renderRosterOrEmpty();
    },

    toggleSings(rowId) {
        // Per-row fallback for guitarists who sing AND play. The
        // role rules give every guitarist the guitar channel
        // (CH 10); a guitarist who also sings gets an ADDITIONAL
        // vocal-mic part (dual recall): a second preset + channel
        // for his mic. Turning the toggle off removes the vocal
        // part again — the guitar channel is untouched either way.
        // The operator can still pick any exact channel with the
        // channel dropdowns afterwards; those picks persist.
        const row = this.rosterRows.find(function (r) { return r.id === rowId; });
        if (!row || row.locked) return;
        row.sings = !row.sings;
        if (row.sings) {
            // On: keep the guitar channel, add a mic part. Reset the
            // vox channel so the rules re-pick it; keep the operator's
            // vox preset choice if they had one from before.
            row.voxChannel = null;
        } else {
            // Off: drop the vocal part entirely.
            row.voxSlot = null;
            row.voxAutoSlot = null;
            row.voxChannel = null;
        }
        this._saveRowMapping(row.slug, {
            slot: row.slot,
            sings: row.sings,
            voxSlot: row.voxSlot,
            voxChannel: row.voxChannel
        });
        this._assignChannelsByRole();
        this._renderRosterOrEmpty();
        const chStr = row.channel != null
            ? 'CH ' + String(row.channel).padStart(2, '0')
            : '';
        const voxStr = row.voxChannel != null
            ? ' + zang CH ' + String(row.voxChannel).padStart(2, '0')
            : '';
        this.showToast(
            row.sings
                ? '✓ ' + row.name + ' zingt mee — ' + chStr + voxStr + '. Kies de zang-preset en druk op Recall.'
                : '✓ ' + row.name + ' speelt alleen — ' + chStr + ' (gitaar).',
            'success'
        );
    },

    async pushRow(rowId, opts) {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Channel Recall')) return;
        const silent = !!(opts && opts.silent);
        const row = this.rosterRows.find(function (r) { return r.id === rowId; });
        if (!row) return;
        if (this._isPianistRow(row) || this._isDrummerRow(row) || (row && row.locked)) {
            if (!silent) this.showToast(row.name + ' (' + row.role + ') is een vaste console patch — preset wordt niet overschreven.', 'info');
            return;
        }
        // Dual recall: a singing guitarist pushes BOTH the guitar
        // preset (guitar channel) AND the vocal preset (mic channel).
        // Build the part list up front so validation covers both.
        const parts = [{ slot: row.slot, channel: row.channel }];
        if (row.sings && row.voxSlot != null && row.voxChannel != null) {
            parts.push({ slot: row.voxSlot, channel: row.voxChannel });
        }
        // Gate on the same recall-ready rule as the Push button and
        // Recall All: a singing guitarist needs BOTH the guitar part
        // AND the vocal part, otherwise a silent half-recall would
        // leave the mic without a preset.
        if (!this._isRowRecallReady(row)) {
            if (!silent) {
                this.showToast(
                    row.sings
                        ? 'Vul voor ' + row.name + ' eerst de zang-preset én het zang-kanaal in (naast gitaar-preset + kanaal) — dan volgen beide recalls.'
                        : 'Kies eerst een kanaal én een preset voor ' + row.name + '.',
                    'error'
                );
            }
            return;
        }
        if (!this._x32DiscoveredPresets) {
            if (!silent) this.showToast('X32 niet gepolld — klik Poll.', 'error');
            return;
        }
        // Reject empty X32 slots up front, before any recall fires —
        // the same silent-drop guard as before, now per part.
        for (const p of parts) {
            const slotKey = String(p.slot + 1).padStart(3, '0');
            const info = this._x32DiscoveredPresets[slotKey] || null;
            if (info && info.hasdata === false) {
                if (!silent) this.showToast('Slot ' + slotKey + ' is leeg op de X32 — recall geannuleerd.', 'error');
                return;
            }
        }
        if (this._x32BridgeFetchInFlight) {
            if (!silent) this.showToast('Push al bezig — wacht even.', 'error');
            return;
        }

        row.status = 'pushing';
        this._renderRosterOrEmpty();

        this._x32BridgeFetchInFlight = true;
        const ip = this._getX32Ip();
        const ctrl = this._x32AddPending('recall');
        try {
            const presets = this._x32DiscoveredPresets || {};
            const fired = []; // [{channel, slotKey, name}]
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                const r = await fetch(this._x32BridgeEndpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ip: ip, channel: p.channel, slot: p.slot }),
                    signal: ctrl ? ctrl.signal : undefined
                });
                if (!r.ok) {
                    const errData = await r.json().catch(function () { return {}; });
                    throw new Error(errData.error || ('HTTP ' + r.status));
                }
                // CH 10 always shows "AcousticGTR" on the X32 scribble strip,
                // overriding any name stored inside the recalled channel preset.
                if (p.channel === 10) {
                    await new Promise(function (resolve) { setTimeout(resolve, 40); });
                    await fetch('/api/x32/send', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            ip: ip,
                            address: '/ch/10/config/name',
                            args: [{ type: 's', value: 'AcousticGTR' }]
                        }),
                        signal: ctrl ? ctrl.signal : undefined
                    }).catch(function (err) {
                        console.warn('[SB] Failed to set AcousticGTR strip label on CH 10:', err);
                    });
                }
                const slotKey = String(p.slot + 1).padStart(3, '0');
                const info = presets[slotKey] || null;
                const baseName = (info && info.name) ? String(info.name).trim() : '';
                fired.push({ channel: p.channel, slotKey: slotKey, name: baseName });
                // Small delay between the two recalls of a dual push
                // so the X32 doesn't drop the second /libchan round-trip.
                if (i < parts.length - 1) {
                    await new Promise(function (resolve) { setTimeout(resolve, 80); });
                }
            }
            row.status = 'ok';
            row.lastPushedAt = Date.now();
            row.lastPushedSummary = fired.map(function (f) {
                return f.slotKey + ' · ' + (f.name || '(naamloos)');
            }).join(' + ');
            const self = this;
            setTimeout(function () {
                if (row.status === 'ok') {
                    row.status = 'idle';
                    self._renderRosterOrEmpty();
                }
            }, 2400);
            if (!silent) {
                this.showToast(
                    '✓ ' + row.name + ' → ' + fired.map(function (f) {
                        return 'CH ' + String(f.channel).padStart(2, '0') +
                            ' (' + (f.name || f.slotKey) + ')';
                    }).join(' + '),
                    'success'
                );
            }
            console.log('[SB] Recall row', row.id, fired.map(function (f) {
                return { channel: f.channel, slot: f.slotKey };
            }), { ip: ip });
            this._renderRosterOrEmpty();
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            row.status = 'err';
            if (!silent) this.showToast('✗ Recall mislukt voor ' + row.name + ': ' + err.message, 'error');
            console.error('[SB] Recall failed', err);
            const self = this;
            setTimeout(function () {
                if (row.status === 'err') {
                    row.status = 'idle';
                    self._renderRosterOrEmpty();
                }
            }, 2400);
            this._renderRosterOrEmpty();
        } finally {
            this._x32BridgeFetchInFlight = false;
            this._x32RemovePending(ctrl);
        }
    },

    /**
     * Collect unused channels in CH 1-14 (excluding fixed console patches
     * CH 11-12 Piano and CH 13-14 Drums) that are currently not active.
     */
    _getUnassignedChannels() {
        const unassigned = [];
        for (let ch = 1; ch <= 14; ch++) {
            // NEVER wipe fixed console patches (CH 11-12 Piano, CH 13-14 Drums) with Preset 100!
            if (ch >= 11 && ch <= 14) continue;
            if (this.isChannelActive(ch)) continue;
            unassigned.push(ch);
        }
        return unassigned;
    },

    /**
     * Open the Recall All confirmation popup asking the operator whether
     * unused channels should be turned off (muted + fader -inf + Preset 100)
     * after recalling all ready roster rows.
     */
    openRecallAllModal() {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Recall All')) return;
        if (this._pushAllInFlight) {
            this.showToast('Recall All is al bezig — wacht even.', 'error');
            return;
        }
        if (!this._x32DiscoveredPresets) {
            this.showToast('X32 niet gepolld — klik Poll eerst.', 'error');
            return;
        }
        const ready = this.rosterRows.filter(function (r) {
            return stagebuilderModule._isRowRecallReady(r);
        });
        if (ready.length === 0) {
            this.showToast(
                'Geen recall-klare rijen — wijs eerst presets + kanalen toe.',
                'error'
            );
            this._refreshRecallAllButton();
            return;
        }

        const modal = document.getElementById('sb-recall-all-modal');
        if (!modal) {
            // Fallback if modal element is absent
            this.pushAll({ muteUnused: true });
            return;
        }

        const unassigned = this._getUnassignedChannels();
        const descEl = document.getElementById('sb-recall-modal-desc');
        const chEl = document.getElementById('sb-recall-modal-channels');

        if (descEl) {
            const rowWord = ready.length === 1 ? 'kanaal' : 'kanalen';
            descEl.textContent = 'Er ' + (ready.length === 1 ? 'wordt ' : 'worden ') +
                ready.length + ' ' + rowWord + ' gerecalled. Wil je ongebruikte kanalen uitschakelen (mute, -∞, Preset 100), of ze standaard verlicht houden?';
        }

        if (chEl) {
            if (unassigned.length === 0) {
                chEl.innerHTML = '<span class="sb-recall-ch-empty">Alle kanalen (CH 01–10) zijn momenteel actief.</span>';
            } else {
                const self = this;
                chEl.innerHTML = '<div class="sb-recall-ch-label">Ongebruikte kanalen (' + unassigned.length + '):</div>' +
                    '<div class="sb-recall-ch-list">' +
                    unassigned.map(function (ch) {
                        const chStr = String(ch).padStart(2, '0');
                        const routing = self.DEFAULT_CHANNEL_ROUTING[ch];
                        const shortName = routing ? routing.short : ('CH ' + chStr);
                        return '<span class="sb-recall-ch-pill">CH ' + chStr + ' · ' + self.escapeHtml(shortName) + '</span>';
                    }).join('') +
                    '</div>';
            }
        }

        modal.classList.remove('hidden');
    },

    closeRecallAllModal() {
        const modal = document.getElementById('sb-recall-all-modal');
        if (modal) modal.classList.add('hidden');
    },

    confirmRecallAll(muteUnused) {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Recall All')) return;
        this.closeRecallAllModal();
        this.pushAll({ muteUnused: !!muteUnused });
    },

    /**
     * Batched "Recall All" — iterates every row that has a slot +
     * channel assigned and a polled X32 preset list, and fires a
     * recall for each one in sequence. Runs through the same
     * _x32BridgeFetchInFlight gate as a single pushRow, so a
     * simultaneous manual recall can't race against the batch.
     *
     * Gated by a SEPARATE flag (_pushAllInFlight) so a user who
     * clicks a single row's Recall button mid-batch isn't blocked
     * by the batch lock — they just queue up in the bridge gate
     * behind whichever row is currently in flight.
     *
     * Each row is pushed via pushRow({ silent: true }) so the
     * batch produces ONE summary toast at the end, not one toast
     * per row. Row status still flips per-row so the operator
     * sees live progress (pushing → ok/err) in the table.
     *
     * Edge case: rows that conflict (multiple rows on the same
     * X32 slot) are still pushed — the X32 will only honor the
     * last one, and the operator can see the conflict in the
     * amber indicator + the summary toast's ok/err counts.
     */
    async pushAll(options) {
        const opts = options || {};
        const muteUnused = opts.muteUnused !== false;
        if (this._pushAllInFlight) {
            this.showToast('Recall All is al bezig — wacht even.', 'error');
            return;
        }
        if (!this._x32DiscoveredPresets) {
            this.showToast('X32 niet gepolld — klik Poll eerst.', 'error');
            return;
        }
        // Eligible rows: preset + channel set (and for singing
        // guitarists the vocal part too — see _isRowRecallReady).
        // Locked-role rows (drums / piano / keys) ARE eligible —
        // they have auto-assigned channels via _assignChannelsByRole.
        // The X32 will simply not have a preset on their slot if the
        // operator didn't save one, and the bridge will reject with
        // a clear error (counted as 'err' in the summary).
        const ready = this.rosterRows.filter(function (r) {
            return stagebuilderModule._isRowRecallReady(r);
        });
        if (ready.length === 0) {
            this.showToast(
                'Geen recall-klare rijen — wijs eerst presets + kanalen toe.',
                'error'
            );
            this._refreshRecallAllButton();
            return;
        }
        this._pushAllInFlight = true;
        this._refreshRecallAllButton();
        const self = this;
        const summary = { ok: 0, err: 0, total: ready.length, skipped: 0 };
        const startTs = Date.now();
        // Update the button label as we go so the operator sees
        // "Recalling 3/7…" live. Done via textContent so we don't
        // fight any CSS class transitions on the button.
        const btn = document.getElementById('sb-x32-recall-all');
        const baseLabel = 'Recall All';
        const setProgress = function (i, total) {
            if (!btn) return;
            btn.textContent = 'Recalling ' + (i + 1) + '/' + total + '…';
        };
        for (let i = 0; i < ready.length; i++) {
            const row = ready[i];
            setProgress(i, ready.length);
            const statusBefore = row.status;
            try {
                await this.pushRow(row.id, { silent: true });
                // pushRow flips row.status to 'ok' or 'err' on
                // completion; 'idle' means the row was rejected
                // (e.g. hasdata=false slot). Treat 'idle' as
                // skipped so the summary distinguishes it from
                // 'ok' / 'err'.
                if (row.status === 'ok') summary.ok++;
                else if (row.status === 'err') summary.err++;
                else summary.skipped++;
            } catch (_) {
                // pushRow swallows its own errors (logs to console,
                // flips row.status). The catch here is a defensive
                // belt — a thrown AbortError or unexpected
                // exception should still let the batch continue.
                summary.err++;
            }
            // Small delay between rows so we don't hammer the
            // bridge. 80ms is empirically enough to avoid OSC
            // /libchan drops on the X32 when firing 7 recalls in
            // a row; shorter (e.g. 0ms) can produce silent
            // round-trip loss on the X32's part. Last row skips
            // the delay — no point waiting once the work is done.
            if (i < ready.length - 1) {
                await new Promise(function (resolve) { setTimeout(resolve, 80); });
            }
        }
        // Either mute & reset unassigned CH 1-10, OR actively restore their
        // standard lit scribble strips (name, color, icon) so any channel left
        // dark from a previous service is reliably lit back up.
        let muteResult = { count: 0, channels: [] };
        let restoreResult = { count: 0, channels: [] };
        if (muteUnused) {
            if (btn) btn.textContent = 'Muting ongebruikt…';
            // Explicit "Ja, uitschakelen" always turns unused channels dark/off
            // regardless of the previous Standby kanalen toggle state.
            this.setStandbyColorMode('black', { skipX32: true });
            muteResult = await this.muteUnassignedChannels({ forceDark: true });
        } else {
            this.setStandbyColorMode('color', { skipX32: true });
            const unassigned = this._getUnassignedChannels();
            if (unassigned.length > 0) {
                if (btn) btn.textContent = 'Standaard strips…';
                restoreResult = await this.restoreStandardScribbleStrips(unassigned);
            }
        }

        const elapsed = ((Date.now() - startTs) / 1000).toFixed(1);
        this._pushAllInFlight = false;
        this._refreshRecallAllButton();
        const parts = [];
        parts.push(summary.ok + '/' + summary.total + ' ok');
        if (summary.err > 0) parts.push(summary.err + ' mislukt');
        if (summary.skipped > 0) parts.push(summary.skipped + ' overgeslagen');
        if (muteUnused && muteResult && muteResult.count > 0) {
            parts.push(muteResult.count + ' gemute + P100');
        } else if (!muteUnused && restoreResult && restoreResult.count > 0) {
            parts.push(restoreResult.count + ' standaard verlicht');
        } else if (!muteUnused) {
            parts.push('standaard verlicht');
        }
        parts.push(elapsed + 's');
        const variant = summary.err > 0 ? 'error' : 'success';
        this.showToast('Recall All klaar: ' + parts.join(' · '), variant);
        // Keep the silent flag from leaking: the per-row pushRow
        // calls also set row.lastPushedAt / lastPushedSummary, so
        // the diagnose dump will reflect the batch. console.group
        // gives the operator a clean log of which rows hit which
        // status without needing to re-run _diagnose.
        console.log('[SB] Recall All complete', {
            duration: elapsed + 's',
            ok: summary.ok,
            err: summary.err,
            skipped: summary.skipped,
            total: summary.total,
            muteUnused: muteUnused,
            unassignedMuted: muteResult ? muteResult.count : 0,
            unassignedRestored: restoreResult ? restoreResult.count : 0,
            rows: ready.map(function (r) { return r.name + ' / ' + r.role + ' → ' + r.status; })
        });
    },

    /**
     * Restore standard lit scribble strips (name, color, icon from
     * DEFAULT_CHANNEL_ROUTING) on the given channels via OSC.
     * NEVER touches fixed channels (CH 11-14 Piano & Drums) and NEVER
     * touches audio settings (EQ, gains, bus sends, faders, or mute state).
     */
    async restoreStandardScribbleStrips(channels) {
        const list = Array.isArray(channels)
            ? channels.filter(function (ch) { return ch >= 1 && ch <= 10; })
            : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        if (list.length === 0) return { count: 0, channels: [] };

        const messages = [];
        for (const ch of list) {
            const chStr = String(ch).padStart(2, '0');
            const routing = this.DEFAULT_CHANNEL_ROUTING[ch];
            if (!routing) continue;
            messages.push({
                address: '/ch/' + chStr + '/config/name',
                args: [{ type: 's', value: routing.short }]
            });
            messages.push({
                address: '/ch/' + chStr + '/config/color',
                args: [{ type: 'i', value: routing.color || 2 }]
            });
            messages.push({
                address: '/ch/' + chStr + '/config/icon',
                args: [{ type: 'i', value: routing.icon || 1 }]
            });
        }
        if (messages.length === 0) return { count: 0, channels: [] };

        const ctrl = this._x32AddPending('restore-strips');
        try {
            const r = await fetch('/api/x32/session/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messages: messages }),
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!r.ok) {
                const errData = await r.json().catch(function () { return {}; });
                throw new Error(errData.error || ('HTTP ' + r.status));
            }
            console.log('[SB] restoreStandardScribbleStrips complete:', { channels: list });
            return { count: list.length, channels: list };
        } catch (ex) {
            if (ex && ex.name === 'AbortError') return { count: 0, channels: [] };
            this.showToast('✗ Standaard strips herstellen mislukt: ' + ex.message, 'error');
            return { count: 0, channels: [], error: ex.message };
        } finally {
            this._x32RemovePending(ctrl);
        }
    },

    /**
     * One-click action to restore standard lit scribble strips on all
     * non-fixed channels (CH 01-10) without touching audio/EQ/faders.
     */
    async restoreAllStandardStrips() {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Standaard strips')) return;
        if (!this._x32SessionConnected && !this._x32DiscoveredPresets) {
            this.showToast('Niet verbonden met de X32 — klik eerst op Connect.', 'error');
            return;
        }
        const res = await this.restoreStandardScribbleStrips([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        if (res && res.count > 0) {
            this.showToast('Standaard strips hersteld op CH 01–10 (' + res.count + ' kanalen verlicht)', 'success');
        }
    },

    /**
     * Mute unassigned channels (CH 1-14) by setting their main-mix
     * fader to -inf via OSC and engaging the channel MUTE button (/mix/on 0),
     * and load Preset 100 onto each unassigned channel. Channels that ARE
     * assigned to a roster row (main channel or singing-guitarist vox channel)
     * are left untouched. Used before a service to reset and silence unused inputs.
     */
    async muteUnassignedChannels(opts) {
        const forceDark = !!(opts && opts.forceDark);
        if (!this._x32DiscoveredPresets) {
            this.showToast('X32 niet gepolld — klik Poll.', 'error');
            return { count: 0, channels: [] };
        }
        // Collect every channel that a roster row currently owns.
        const assigned = new Set();
        let hasPianist = false;
        let hasDrummer = false;
        for (const row of this.rosterRows) {
            if (row.channel != null) assigned.add(row.channel);
            if (row.voxChannel != null) assigned.add(row.voxChannel);
            const r = this._detectRoles(row.role);
            if (r.isPianist) hasPianist = true;
            if (r.isDrummer) hasDrummer = true;
        }
        // Build the list of CH 1-14 that nobody is using. CH 11 and
        // 12 are reserved for piano; CH 13 and 14 for drums. The
        // locked-role channel rules leave piano/drum rows BLANK
        // (per operator spec), so those rows don't claim the
        // reserved channels via the normal assignment path — we
        // skip them here when the corresponding role is present.
        const unassigned = this._getUnassignedChannels();
        if (unassigned.length === 0) {
            return { count: 0, channels: [] };
        }
        const ip = this._getX32Ip();
        const ctrl = this._x32AddPending('mute-unassigned');
        try {
            // 1. Recall Preset 100 (slot 99, 0-indexed) to each unassigned channel.
            // Throttle 80ms between calls to avoid OSC drop.
            let preset100Ok = 0;
            for (let i = 0; i < unassigned.length; i++) {
                const ch = unassigned[i];
                try {
                    const rPreset = await fetch(this._x32BridgeEndpoint, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ ip: ip, channel: ch, slot: 99 }),
                        signal: ctrl ? ctrl.signal : undefined
                    });
                    if (rPreset.ok) preset100Ok++;
                } catch (pEx) {
                    if (pEx && pEx.name === 'AbortError') return { count: 0, channels: [] };
                    console.warn('[SB] Preset 100 recall failed for CH ' + ch, pEx);
                }
                if (i < unassigned.length - 1) {
                    await new Promise(function (resolve) { setTimeout(resolve, 80); });
                }
            }

            // 2. Mute channels: pull faders to -inf (0.0), engage console MUTE button (/mix/on = 0),
            // and send Ghost scribble strip labels (black backlight, bracketed routing name).
            const messages = [];
            for (const ch of unassigned) {
                if (ch >= 11 && ch <= 14) continue; // NEVER overwrite icon, name or color of fixed channels (Piano & Drums)
                const chStr = String(ch).padStart(2, '0');
                const routing = this.DEFAULT_CHANNEL_ROUTING[ch];
                const rawShort = routing ? routing.short : ('CH ' + chStr);
                const ghostName = rawShort.length > 10 ? rawShort.substring(0, 12) : ('[' + rawShort + ']');
                const ghostIcon = (routing && routing.icon) || 0;

                const standbyColor = forceDark ? 0 : this._getChannelStandbyColor(ch, null);

                messages.push({
                    address: '/ch/' + chStr + '/mix/fader',
                    args: [{ type: 'f', value: 0.0 }]
                });
                messages.push({
                    address: '/ch/' + chStr + '/mix/on',
                    args: [{ type: 'i', value: 0 }]
                });
                messages.push({
                    address: '/ch/' + chStr + '/config/name',
                    args: [{ type: 's', value: ghostName }]
                });
                messages.push({
                    address: '/ch/' + chStr + '/config/color',
                    args: [{ type: 'i', value: standbyColor }]
                });
                messages.push({
                    address: '/ch/' + chStr + '/config/icon',
                    args: [{ type: 'i', value: ghostIcon }]
                });
            }

            // Activate any channels that are manually active or role-fixed but not assigned via roster rows
            // Note: Fixed channels 11-14 (Piano and Drums) are never activated via preset recall
            for (let ch = 1; ch <= 14; ch++) {
                if (ch >= 11 && ch <= 14) continue;
                if (this.isChannelActive(ch) && !assigned.has(ch)) {
                    await this._activateChannelOnX32(ch);
                }
            }
            const r = await fetch('/api/x32/session/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messages: messages }),
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!r.ok) {
                const errData = await r.json().catch(function () { return {}; });
                throw new Error(errData.error || ('HTTP ' + r.status));
            }
            const label = unassigned.map(function (c) {
                return 'CH ' + String(c).padStart(2, '0');
            }).join(', ');
            console.log('[SB] muteUnassignedChannels complete:', {
                channels: unassigned,
                ip: ip,
                preset100Recalled: preset100Ok,
                muted: true
            });
            return { count: unassigned.length, channels: unassigned, label: label, preset100Ok: preset100Ok };
        } catch (ex) {
            if (ex && ex.name === 'AbortError') return { count: 0, channels: [] };
            this.showToast('\u2717 Mute ongebruikt mislukt: ' + ex.message, 'error');
            return { count: 0, channels: [], error: ex.message };
        } finally {
            this._x32RemovePending(ctrl);
        }
    },

    /**
     * Refresh the Recall All button — counts recall-ready rows and
     * sets the (N/M) badge + dynamic title. Called from
     * _updateRosterMeta (so any roster / poll change reflects in
     * the count) and from pushAll (so the button label can flip
     * to "Recalling N/M…" during the batch and back to the
     * count when the batch finishes).
     *
     * The button is ALWAYS enabled — never disabled when 0 rows
     * are ready. Rationale: the operator's intent is "send
     * whatever IS ready". A disabled button reads as "broken"
     * when the roster is partially filled. The (N/M) badge
     * + dynamic title explain the state; clicking with 0 ready
     * shows a helpful toast via pushAll's existing 0-ready
     * branch ("Geen recall-klare rijen — wijs eerst presets +
     * kanalen toe.").
     */
    _refreshRecallAllButton() {
        const btn = document.getElementById('sb-x32-recall-all');
        const countEl = document.getElementById('sb-x32-recall-all-count');
        if (!btn || !countEl) return;
        if (this._pushAllInFlight) {
            // pushAll is mutating the label directly with
            // "Recalling N/M…" — leave it alone. The button
            // is disabled at the top of pushAll and re-enabled
            // in _refreshRecallAllButton at the end. So nothing
            // to do here except skip the count update.
            return;
        }
        const ready = this.rosterRows.filter(function (r) {
            return stagebuilderModule._isRowRecallReady(r);
        });
        const readyCount = ready.length;
        const totalCount = this.rosterRows.length;
        btn.textContent = 'Recall All';
        // Show "Recall All (N)" when no roster yet, or
        // "Recall All (N/M)" when there's a roster — the
        // fraction makes it obvious how many are still
        // missing preset/channel without forcing the
        // operator to count rows in the table.
        countEl.textContent = totalCount > 0
            ? '(' + readyCount + '/' + totalCount + ')'
            : '(' + readyCount + ')';
        // Always enabled — clicking with 0 ready shows a
        // helpful toast via pushAll. The dynamic title
        // explains what will happen so the operator isn't
        // surprised.
        const sbAllowed = !window.permissions || window.permissions.can('stagebuilder');
        if (!sbAllowed) {
            btn.disabled = true;
            btn.classList.add('is-feature-locked');
            btn.title = 'Alleen lezen — Stage Builder zit niet in jouw pakket';
            return;
        }
        btn.classList.remove('is-feature-locked');
        btn.disabled = false;
        if (readyCount === 0) {
            btn.title = totalCount > 0
                ? 'Geen recall-klare rijen (' + totalCount + ' totaal) — wijs presets en kanalen toe. Klik om de status te controleren.'
                : 'Geen roster geladen — wacht op WorshipTools of klik om te verversen.';
        } else {
            const missing = totalCount - readyCount;
            btn.title = 'Stuur ' + readyCount + ' recall' + (readyCount === 1 ? '' : 's') +
                ' naar de X32' + (missing > 0 ? ' (' + missing + ' rij' + (missing === 1 ? '' : 'en') + ' nog niet klaar)' : '') + '.';
        }
    },

    /**
     * Auto Assign — destructive reset + re-run. Wipes every operator
     * override (the per-row slot/channel edits made via the dropdowns)
     * AND every persisted `ichtus.sb.assign.*` mapping in localStorage,
     * then re-runs the role-based channel rules AND the slot auto-
     * suggest in one shot. Use this when the operator wants to start
     * clean: clear all the manual picks and let the algorithm re-pick
     * everything from the current WorshipTools roster + X32 polled
     * state. Pairs naturally with `pushAll()` as a "start clean,
     * then send" flow.
     *
     * Behavior:
     *  - Always enabled (matches the Recall-All "always clickable"
     *    philosophy — clicking with no roster shows a helpful toast).
     *  - Synchronous (channel rules + auto-suggest are pure CPU work).
     *  - Preserves the one-time migration flag
     *    `ichtus.sb.roleBasedChannels.v1` so we don't re-fire the
     *    legacy-migration toast after the wipe.
     *  - Preserves other stage-builder localStorage keys (x32 IP,
     *    disconnect-intent, debug-mode, _scrubNoticeAck) — only
     *    touches the `sb.assign.*` namespace.
     *  - Does NOT touch `_x32DiscoveredPresets` or the bridge
     *    connection state — those are owned by connect/poll/disconnect.
     *  - Does NOT refetch the roster — the operator wants the
     *    CURRENT roster re-assigned against the CURRENT X32 cache.
     */
    autoAssignAll() {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Auto Assign')) return;
        if (!this.rosterRows || this.rosterRows.length === 0) {
            this.showToast(
                'Auto Assign: wacht op WorshipTools-roster — geen rijen om toe te wijzen.',
                'error'
            );
            return;
        }
        if (this._x32ConnectInFlight || this._x32BridgeFetchInFlight) {
            this.showToast(
                'Auto Assign: X32 is bezig met verbinden/recallen — probeer zo dadelijk opnieuw.',
                'error'
            );
            return;
        }
        // 1. Wipe persisted `ichtus.sb.assign.*` mappings — the
        //    operator's manual picks. Iterating in reverse keeps
        //    indices valid while removeItem() shrinks the bag.
        //    Other Stage-Builder localStorage keys (migration flag,
        //    disconnect-intent, debug toggle, scrub-ack) live under
        //    different prefixes and are naturally left alone.
        let wiped = 0;
        try {
            for (let i = localStorage.length - 1; i >= 0; i--) {
                const k = localStorage.key(i);
                if (!k || k.indexOf('ichtus.sb.assign.') !== 0) continue;
                try {
                    localStorage.removeItem(k);
                    wiped++;
                } catch (_) { /* private mode — silently stop */ }
            }
        } catch (_) { /* storage disabled — quietly continue */ }

        // 2. Reset every row's transient + persisted state. Locked
        //    roles keep their `locked: true` flag and their
        //    read-only UI in `_renderRow`; we just throw away their
        //    auto-assigned slot so the auto-suggest can re-pick.
        for (const row of this.rosterRows) {
            row.slot = null;
            row.autoSlot = null;
            row.channel = null;
            row.voxSlot = null;
            row.voxAutoSlot = null;
            row.voxChannel = null;
            row.status = 'idle';
            row.lastPushedAt = null;
            row.lastPushedSummary = '';
        }

        // 3. Re-run the role-based channel rules against the wiped
        //    rows. Same call `_rebuildRows` makes on roster changes
        //    — brings the channels back to WL/keys/gtr/bass/vocalist
        //    order so the auto-suggest sees the right conflict map.
        this._assignChannelsByRole();

        // 4. Re-build the cross-roster first-name set (cheap O(N))
        //    so `_scoreMatch` can penalize same-wrong-person matches,
        //    then re-run the slot auto-suggest. Skipped silently if
        //    no X32 prefs cache yet — the channel column will already
        //    reflect the role rules and the slot column shows "—" /
        //    shows the dropdown with no row selected, exactly like
        //    a fresh init before the X32 has been polled. After the
        //    reset above every row.slot is null, so the post-suggest
        //    count is simply "how many THIS call matched".
        this._buildAllFirstNames();
        this._autoSuggestPending();
        const slotMatched = this.rosterRows.filter(function (r) {
            return r.slot != null;
        }).length;

        // 5. Re-render so the table reflects the cleared state +
        //    re-applied rules. (autoSuggestPending already persists
        //    its slot choices to localStorage via _saveSlotMapping,
        //    so a reload mid-session keeps the new picks.)
        this._renderRosterOrEmpty();

        // 6. Toast feedback. Two numbers (slot-matched vs slot-still-
        //    empty) so the operator immediately sees whether the X32
        //    data was rich enough to cover the roster.
        const total = this.rosterRows.length;
        const channelsSet = this.rosterRows.filter(function (r) {
            return r.channel != null;
        }).length;
        const slotsEmpty = total - slotMatched;
        const variants = [];
        variants.push(slotMatched + '/' + total + ' slots auto-matched');
        variants.push(channelsSet + '/' + total + ' channels');
        if (slotsEmpty > 0) variants.push(slotsEmpty + ' zonder preset match');
        if (wiped > 0) variants.push(wiped + ' overschrijvingen gewist');
        const variant = (slotMatched === 0 && this._x32DiscoveredPresets)
            ? 'error'
            : 'success';
        this.showToast('Auto Assign: ' + variants.join(' · '), variant);
        this._sbDebugLog('autoAssignAll: wiped=' + wiped +
            ', channels set=' + channelsSet + '/' + total +
            ', slot-matched delta=' + slotMatched + '/' + total +
            ', slots-still-empty=' + slotsEmpty +
            ', presets available=' + !!this._x32DiscoveredPresets);
    },

    // ------------------------------------------------------------------
    //  HELPERS — toast, escape utilities
    // ------------------------------------------------------------------

    showToast(msg, variant /* 'success' | 'error' */) {
        const toast = document.getElementById('sb-hud-alert');
        const text = document.getElementById('sb-hud-message');
        if (!toast || !text) return;
        text.textContent = msg;
        toast.classList.remove('sb-toast-error');
        if (variant === 'error') toast.classList.add('sb-toast-error');
        toast.classList.add('sb-toast-active');
        if (this._toastTimer) clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(function () {
            toast.classList.remove('sb-toast-active');
        }, 3500);
    },

    escapeHtml(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    },

    escapeAttr(s) {
        return this.escapeHtml(s);
    },

    // -------- Disconnect-intent persistence --------
    // When the operator clicks Disconnect, we want the next view
    // re-entry to NOT auto-reconnect. Stash the intent in localStorage
    // so it survives view navigations + page reloads. Manual Connect
    // clears it. Auto-connect (silent) leaves it alone — the operator
    // never asked for that, so we don't pretend they did.

    _setUserDisconnectedFlag(value) {
        try {
            if (value) {
                localStorage.setItem('ichtus.sb.userDisconnected', '1');
            } else {
                localStorage.removeItem('ichtus.sb.userDisconnected');
            }
        } catch (_) { /* private mode — silently no-op */ }
    },

    _isUserDisconnected() {
        try {
            return localStorage.getItem('ichtus.sb.userDisconnected') === '1';
        } catch (_) { return false; }
    },

    // -------- Debug logging --------
    // `_sbDebugLog` is the single funnel for [SB] console output. By
    // default it only logs high-level events (init/roster/status/
    // connect/poll/auto-suggest summary) — enough to see the chain
    // end-to-end without spamming the console. When verbose mode is
    // enabled (via `_setSbDebug(true)` or
    // `localStorage['ichtus.sb.debug'] = '1'`, then reload), the
    // per-row scoring in `_scoreMatch` also logs every (row, slot)
    // pair so the operator can see WHY a specific name didn't match.
    _sbDebugLog(msg) {
        // Gated on `this._sbDebug` so the operator can silence the
        // high-level [SB] events at runtime via
        // `stagebuilderModule._setSbDebug(false)` or by setting
        // `localStorage['ichtus.sb.debug'] = '0'` and reloading. The
        // diagnose function below still works regardless of this flag
        // because it logs via `console.group` directly.
        if (!this._sbDebug) return;
        try { console.log('[SB] ' + msg); } catch (_) { /* no console */ }
    },

    _setSbDebug(on) {
        this._sbDebug = !!on;
        try {
            if (on) localStorage.setItem('ichtus.sb.debug', '1');
            else    localStorage.removeItem('ichtus.sb.debug');
        } catch (_) {}
        console.log('[SB] verbose debug = ' + this._sbDebug +
            ' — call stagebuilderModule._diagnose() from the dev console to dump the full state.');
    },

    /**
     * Print the full Stage Builder state to the console. Use from
     * devtools when auto-detection is misbehaving:
     *   > stagebuilderModule._diagnose()
     * Returns the same data so it can be inspected programmatically.
     */
    _diagnose() {
        const occ = (this._x32DiscoveredPresets || {});
        const occupied = Object.entries(occ)
            .filter(function (e) { return e[1] && e[1].hasdata; })
            .map(function (e) { return e[0] + '="' + (e[1].name || '(naamloos)') + '"'; });
        const grouped = {
            'Connection': {
                'session connected': this._x32SessionConnected,
                'connect in flight': this._x32ConnectInFlight,
                'bridge fetch in flight': this._x32BridgeFetchInFlight,
                'X32 IP': this._getX32Ip(),
                'user disconnected (intent)': this._isUserDisconnected()
            },
            'Roster': {
                'rosterStatus': this.rosterStatus,
                'rosterRows count': this.rosterRows.length,
                'roster raw count': (this.roster || []).length,
                'roster sample (first 3)': (this.roster || []).slice(0, 3).map(function (r) {
                    return r.name + ' / ' + (r.role || '—');
                })
            },
            'Presets (X32)': {
                'cached presets total': Object.keys(occ).length,
                'occupied (hasdata=true)': occupied.length,
                'lastPolled': this._x32LastPolled,
                'first 10 occupied': occupied.slice(0, 10)
            },
            'Per-row state': this.rosterRows.map(function (r) {
                return {
                    name: r.name,
                    role: r.role,
                    sings: r.sings === true,
                    slot: r.slot == null ? '—' : '#' + String(r.slot + 1).padStart(3, '0'),
                    autoSlot: r.autoSlot == null ? '—' : '#' + String(r.autoSlot + 1).padStart(3, '0'),
                    channel: r.channel == null ? '—' : 'CH ' + String(r.channel).padStart(2, '0'),
                    voxSlot: r.voxSlot == null ? '—' : '#' + String(r.voxSlot + 1).padStart(3, '0'),
                    voxChannel: r.voxChannel == null ? '—' : 'CH ' + String(r.voxChannel).padStart(2, '0'),
                    status: r.status
                };
            }),
            'Auto-suggest internals': {
                '_allFirstNames (every roster first-name)': this._allFirstNames ?
                    Array.from(this._allFirstNames) : null,
                'localStorage mapping keys': (function () {
                    const out = [];
                    try {
                        for (let i = 0; i < localStorage.length; i++) {
                            const k = localStorage.key(i);
                            if (k && k.indexOf('ichtus.sb.assign.') === 0) out.push(k);
                        }
                    } catch (_) {}
                    return out;
                })()
            }
        };
        try {
            console.group('[SB] DIAGNOSE — stage builder state dump');
            for (const [section, data] of Object.entries(grouped)) {
                console.groupCollapsed(section);
                console.log(data);
                console.groupEnd();
            }
            console.groupEnd();
        } catch (_) { /* no console */ }
        return grouped;
    },


    async openWorshipToolsLogin() {
        this.showToast('WorshipTools inlogvenster wordt geopend…', 'info');
        try {
            const resp = await fetch('/api/worshiptools/open-login', { method: 'POST' });
            const data = await resp.json();
            if (!resp.ok || !data.success) {
                window.open('https://planning.worshiptools.com/app/', '_blank');
                this.showToast(data.error || 'Inlogvenster geopend in browser.', 'info');
            }
        } catch (err) {
            window.open('https://planning.worshiptools.com/app/', '_blank');
            this.showToast('Inlogvenster geopend in browser.', 'info');
        }
    },

    async promptEditPersonName(rowId) {
        const row = this.rosterRows.find(r => r.id === rowId);
        if (!row) return;

        const currentName = row.name.startsWith('Onbekend') ? '' : row.name;
        const promptLabel = 'Voer de echte naam in voor ' + (row.role ? row.role + ' ' : '') + (currentName ? '(' + currentName + ')' : '') + ':';
        const entered = window.prompt(promptLabel, currentName);
        if (entered === null) return;
        const newName = entered.trim();
        if (!newName) return;

        const oldName = row.name;
        const userId = row.userId;

        // 1. Update in-memory row & roster
        row.name = newName;
        const entry = (this.roster || []).find(r => (userId && (r.userId === userId || r.user_id === userId)) || r.name === oldName);
        if (entry) {
            entry.name = newName;
        }

        // 2. Rebuild rows to immediately trigger auto-suggest / preset matching with the new name!
        this._rebuildRows();
        this._renderRosterOrEmpty();
        this.showToast('✓ Naam bijgewerkt naar: ' + newName, 'success');

        // 3. Persist to server people_cache.json if userId is known
        if (userId) {
            try {
                const resp = await fetch('/api/worshiptools-services/people', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId: userId, name: newName })
                });
                if (resp.ok) {
                    this._sbDebugLog('Persoon opgeslagen in people_cache.json: ' + userId + ' -> ' + newName);
                }
            } catch (err) {
                console.warn('[SB] Opslaan in people_cache.json mislukt:', err);
            }
        }
    },

    // ------------------------------------------------------------------
    //  CHANNEL STRIP BAR & MANUAL CHANNEL TOGGLE CONTROLS (CH 01 - 14)
    // ------------------------------------------------------------------

    channelStates: {},

    isChannelActive(ch) {
        if (this.channelStates && this.channelStates[ch] !== undefined) {
            return Boolean(this.channelStates[ch]);
        }
        // Default logic when not explicitly overridden by operator click:
        if (ch === 7) return Boolean(this.isDoopdienst);

        // Check if assigned in roster
        for (const row of (this.rosterRows || [])) {
            if (row.channel === ch || row.voxChannel === ch) return true;
        }

        // Fixed channels (Piano 11-12, Drums 13-14) if role or instrument detected in roster
        if (ch === 11 || ch === 12) {
            return (this.rosterRows || []).some(r => this._isPianistRow(r));
        }
        if (ch === 13 || ch === 14) {
            return (this.rosterRows || []).some(r => this._isDrummerRow(r));
        }

        return false;
    },

    async toggleChannel(ch) {
        if (ch < 1 || ch > 14) return;
        const curActive = this.isChannelActive(ch);
        const nextActive = !curActive;

        if (!this.channelStates) this.channelStates = {};
        this.channelStates[ch] = nextActive;

        if (ch === 7) {
            this.isDoopdienst = nextActive;
            try {
                localStorage.setItem('ichtus.sb.isDoopdienst', this.isDoopdienst ? '1' : '0');
            } catch (_) {}
            this._updateDoopdienstButton();
        }

        // Re-render UI immediately
        this._renderChannelStrip();

        const chStr = String(ch).padStart(2, '0');
        const routing = this.DEFAULT_CHANNEL_ROUTING[ch] || { name: 'CH ' + chStr, short: 'CH ' + chStr };
        const label = routing.short || ('CH ' + chStr);

        if (nextActive) {
            this.showToast('🟢 CH ' + chStr + ' (' + label + ') ingeschakeld (LIVE)', 'success');
            if (this._x32SessionConnected || this._getX32Ip()) {
                await this._activateChannelOnX32(ch);
            }
        } else {
            this.showToast('⚪ CH ' + chStr + ' (' + label + ') uitgeschakeld (STANDBY / GEMUTE)', 'info');
            if (this._x32SessionConnected || this._getX32Ip()) {
                await this._standbyChannelOnX32(ch);
            }
        }
    },

    toggleDoopdienst(forceVal) {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Doop Mic')) return;
        const nextVal = (typeof forceVal === 'boolean') ? forceVal : !this.isChannelActive(7);
        if (!this.channelStates) this.channelStates = {};
        this.channelStates[7] = nextVal;
        this.isDoopdienst = nextVal;
        try {
            localStorage.setItem('ichtus.sb.isDoopdienst', this.isDoopdienst ? '1' : '0');
        } catch (_) {}

        this._updateDoopdienstButton();
        this._renderChannelStrip();

        if (nextVal) {
            this.showToast('Doop Mic actief — CH 07 staat aan', 'success');
            if (this._x32SessionConnected || this._getX32Ip()) {
                this._activateChannelOnX32(7);
            }
        } else {
            this.showToast('Doop Mic standby — CH 07 gemute', 'info');
            if (this._x32SessionConnected || this._getX32Ip()) {
                this._standbyChannelOnX32(7);
            }
        }
    },

    _updateDoopdienstButton() {
        const btn = document.getElementById('sb-doop-toggle-btn');
        if (!btn) return;
        const active = this.isChannelActive(7);
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-checked', active ? 'true' : 'false');
        btn.title = active
            ? 'Doop Mic (CH 07): AAN — klik om te muten'
            : 'Doop Mic (CH 07): UIT — klik om in te schakelen';
    },

    getStandbyColorMode() {
        if (this.standbyColorMode) return this.standbyColorMode;
        try {
            const val = localStorage.getItem('ichtus.sb.standbyColorMode');
            if (val === 'color' || val === 'black') return val;
        } catch (_) {}
        return 'black';
    },

    setStandbyColorMode(mode, opts) {
        this.standbyColorMode = (mode === 'color') ? 'color' : 'black';
        try {
            localStorage.setItem('ichtus.sb.standbyColorMode', this.standbyColorMode);
        } catch (_) {}
        this._updateStandbyColorModeButton();
        this._renderChannelStrip();
        if (!opts || !opts.skipX32) {
            this._applyStandbyColorModeToX32();
        }
    },

    toggleStandbyColorMode() {
        if (window.permissions && !window.permissions.guard('stagebuilder', 'Standby weergave')) return;
        const current = this.getStandbyColorMode();
        const next = (current === 'black') ? 'color' : 'black';
        this.setStandbyColorMode(next);
        if (next === 'color') {
            this.showToast('Standby kanalen: Kleur behouden (alleen tekst tussen haken)', 'info');
        } else {
            this.showToast('Standby kanalen: Zwart scherm met tekst', 'info');
        }
    },

    _updateStandbyColorModeButton() {
        const btn = document.getElementById('sb-standby-mode-btn');
        if (!btn) return;
        const mode = this.getStandbyColorMode();
        if (mode === 'color') {
            btn.classList.add('mode-color');
            btn.classList.remove('mode-black');
            btn.setAttribute('aria-pressed', 'true');
            btn.title = 'Standby kanalen: Kleur behouden. Klik om te wisselen naar Zwart met tekst.';
        } else {
            btn.classList.add('mode-black');
            btn.classList.remove('mode-color');
            btn.setAttribute('aria-pressed', 'false');
            btn.title = 'Standby kanalen: Zwart met tekst. Klik om te wisselen naar Kleur behouden.';
        }
    },

    _getChannelStandbyColor(ch, owner) {
        const mode = this.getStandbyColorMode();
        if (mode === 'black') return 0; // 0 = backlight off / black on X32

        // mode === 'color': use the standard color from DEFAULT_CHANNEL_ROUTING
        const routing = this.DEFAULT_CHANNEL_ROUTING[ch];
        if (routing && routing.color != null) return routing.color;
        return 6;
    },

    async _applyStandbyColorModeToX32() {
        if (!this._x32SessionConnected && !this._getX32Ip()) return;
        const messages = [];

        // Build owner map
        const channelOwners = {};
        for (const row of (this.rosterRows || [])) {
            if (row.channel != null) channelOwners[row.channel] = { isVox: false };
            if (row.voxChannel != null) channelOwners[row.voxChannel] = { isVox: true };
        }

        for (let ch = 1; ch <= 14; ch++) {
            if (ch >= 11 && ch <= 14) continue; // NEVER send config to Piano / Drums
            if (this.isChannelActive(ch)) continue; // Keep live channels active

            const chStr = String(ch).padStart(2, '0');
            const owner = channelOwners[ch];
            const color = this._getChannelStandbyColor(ch, owner);

            messages.push({
                address: '/ch/' + chStr + '/config/color',
                args: [{ type: 'i', value: color }]
            });
        }

        if (messages.length > 0) {
            fetch('/api/x32/session/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messages: messages })
            }).catch(function (e) {
                console.warn('[SB] Failed to apply standby color mode to X32:', e);
            });
        }
    },

    async _activateChannelOnX32(ch) {
        const ip = this._getX32Ip();
        const chStr = String(ch).padStart(2, '0');
        const routing = this.DEFAULT_CHANNEL_ROUTING[ch] || { name: 'CH ' + chStr, short: 'CH ' + chStr, icon: 1 };

        let liveName = routing.short;
        let color = 2; // Default green
        let icon = routing.icon || 1;
        let targetSlot = null;

        // Check if roster row owns this channel
        const owner = (this.rosterRows || []).find(r => r.channel === ch || r.voxChannel === ch);
        if (owner) {
            const isVox = (owner.voxChannel === ch);
            if (ch === 10 && !isVox) {
                liveName = 'AcousticGTR';
                color = 3; // Yellow for Acoustic Guitar
            } else {
                liveName = isVox ? (owner.name.substring(0, 8) + ' MIC') : owner.name.substring(0, 12);
                color = isVox ? 2 : 5; // Vox: green (2), Instrument: cyan/teal (5)
            }
            targetSlot = isVox ? owner.voxSlot : owner.slot;
            icon = isVox ? 1 : (routing.icon || 1);
        } else if (ch === 7) {
            liveName = 'DOOP';
            color = 4; // Blue
            icon = 1;
        } else if (ch === 8) {
            color = 3; // Yellow for Bass
            icon = 20;
        } else if (ch === 9) {
            color = 6; // Magenta for Elec Guitar
            icon = 19;
        } else if (ch === 10) {
            color = 3; // Yellow for Acoustic Guitar
            icon = 18;
        } else if (ch === 11 || ch === 12) {
            color = 3; // Yellow for Piano
            icon = 16;
        } else if (ch === 13 || ch === 14) {
            color = 1; // Red for Drums
            icon = 24;
        }

        // If targetSlot wasn't found from an owner, search discovered presets for a keyword match
        if (targetSlot == null && this._x32DiscoveredPresets) {
            const searchTerms = [routing.short.toLowerCase(), routing.name.toLowerCase()];
            if (ch === 7) searchTerms.push('doop', 'baptism');
            if (ch === 8) searchTerms.push('bass', 'bas');
            if (ch === 9) searchTerms.push('elec', 'electric', 'egtr', 'lead');
            if (ch === 10) searchTerms.push('acoust', 'acoustic', 'agtr', 'a-gtr');
            if (ch >= 1 && ch <= 6) searchTerms.push('vox', 'zang', 'vocal');
            // Piano and Drums are fixed patches: no search terms

            for (let s = 0; s < 100; s++) {
                const k = String(s + 1).padStart(3, '0');
                const info = this._x32DiscoveredPresets[k];
                if (info && info.hasdata && info.name) {
                    const norm = String(info.name).toLowerCase();
                    if (searchTerms.some(term => norm.includes(term))) {
                        targetSlot = s;
                        break;
                    }
                }
            }
        }

        // 1. Recall preset if available and IP present (NEVER for fixed channels 11-14)
        if (targetSlot != null && ip && (ch < 11 || ch > 14)) {
            try {
                await fetch(this._x32BridgeEndpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ip: ip, channel: ch, slot: targetSlot })
                });
                await new Promise(function (resolve) { setTimeout(resolve, 40); });
            } catch (_) {}
        }

        // 2. Fader to unity (0.75 = 0 dB), unmute (/mix/on = 1), scribble strip config
        const isFixedChannel = (ch >= 11 && ch <= 14);
        const messages = [
            { address: '/ch/' + chStr + '/mix/fader',    args: [{ type: 'f', value: 0.75 }] },
            { address: '/ch/' + chStr + '/mix/on',       args: [{ type: 'i', value: 1 }] }
        ];

        // NEVER send name, color or icon to fixed channels (CH 11-14 Piano & Drums) — their config is fixed on the console!
        if (!isFixedChannel) {
            messages.push({ address: '/ch/' + chStr + '/config/name',  args: [{ type: 's', value: liveName }] });
            messages.push({ address: '/ch/' + chStr + '/config/color', args: [{ type: 'i', value: color }] });
            messages.push({ address: '/ch/' + chStr + '/config/icon',  args: [{ type: 'i', value: icon }] });
        }

        fetch('/api/x32/session/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: messages })
        }).catch(function (e) {
            console.warn('[SB] Failed to activate CH ' + chStr + ' on X32:', e);
        });
    },

    async _standbyChannelOnX32(ch) {
        const ip = this._getX32Ip();
        const chStr = String(ch).padStart(2, '0');
        const routing = this.DEFAULT_CHANNEL_ROUTING[ch] || { name: 'CH ' + chStr, short: 'CH ' + chStr, icon: 0 };

        // 1. Reset channel with Preset 100 (slot 99) - NEVER for fixed channels 11-14!
        if (ip && (ch < 11 || ch > 14)) {
            try {
                await fetch(this._x32BridgeEndpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ip: ip, channel: ch, slot: 99 })
                });
            } catch (_) {}
        }

        const owner = (this.rosterRows || []).find(r => r.channel === ch || r.voxChannel === ch);
        let ghostLabel;
        if (ch === 10) {
            ghostLabel = 'AcousticGTR';
        } else if (owner) {
            ghostLabel = '[' + owner.name.substring(0, 10) + ']';
        } else {
            ghostLabel = routing.short.length > 10 ? routing.short.substring(0, 12) : ('[' + routing.short + ']');
        }

        // 2. Fader to -inf, mute on, ghost name, backlight off
        const isFixedChannel = (ch >= 11 && ch <= 14);
        const messages = [
            { address: '/ch/' + chStr + '/mix/fader',    args: [{ type: 'f', value: 0.0 }] },
            { address: '/ch/' + chStr + '/mix/on',       args: [{ type: 'i', value: 0 }] }
        ];

        // NEVER send ghost name, color or icon to fixed channels (CH 11-14 Piano & Drums) — their config is fixed on the console!
        if (!isFixedChannel) {
            const standbyColor = this._getChannelStandbyColor(ch, owner);
            messages.push({ address: '/ch/' + chStr + '/config/name',  args: [{ type: 's', value: ghostLabel }] });
            messages.push({ address: '/ch/' + chStr + '/config/color', args: [{ type: 'i', value: standbyColor }] });
            messages.push({ address: '/ch/' + chStr + '/config/icon',  args: [{ type: 'i', value: routing.icon || 0 }] });
        }

        fetch('/api/x32/session/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: messages })
        }).catch(function (e) {
            console.warn('[SB] Failed to standby CH ' + chStr + ' on X32:', e);
        });
    },

    async _activateDoopChannelOnX32() {
        return this._activateChannelOnX32(7);
    },

    async _standbyDoopChannelOnX32() {
        return this._standbyChannelOnX32(7);
    },

    _renderChannelStrip() {
        const grid = document.getElementById('sb-channel-strip-grid');
        if (!grid) return;
        this._updateDoopdienstButton();
        this._updateStandbyColorModeButton();

        const colorMode = this.getStandbyColorMode();
        const pianistRow = (this.rosterRows || []).find(r => this._isPianistRow(r));
        const drummerRow = (this.rosterRows || []).find(r => this._isDrummerRow(r));
        const channelOwners = {};
        for (const row of this.rosterRows) {
            if (row.channel != null) {
                channelOwners[row.channel] = {
                    name: row.name,
                    role: row.role,
                    slot: row.slot,
                    isVox: false
                };
            }
            if (row.voxChannel != null) {
                channelOwners[row.voxChannel] = {
                    name: row.name + ' (Zang)',
                    role: 'Zang',
                    slot: row.voxSlot,
                    isVox: true
                };
            }
        }

        let html = '';
        for (let ch = 1; ch <= 14; ch++) {
            const chStr = String(ch).padStart(2, '0');
            const routing = this.DEFAULT_CHANNEL_ROUTING[ch] || { name: 'CH ' + chStr, short: 'CH ' + chStr };
            const owner = channelOwners[ch];
            const isActive = this.isChannelActive(ch);
            const isDoop = (ch === 7);

            let tileClass = 'sb-strip-tile' + (isActive ? ' live' : ' standby');
            if (!isActive) {
                tileClass += (colorMode === 'color' ? ' mode-color' : ' mode-black');
            }
            if (isDoop && isActive) tileClass += ' doop-active';

            let colorAttr = '';
            if (!isActive && colorMode === 'color') {
                const x32ToCssColor = {
                    1: 'red',
                    2: 'green',
                    3: 'yellow',
                    4: 'blue',
                    5: 'magenta',
                    6: 'cyan',
                    7: 'white'
                };
                const stdColor = routing && routing.color != null ? routing.color : 6;
                const colorName = (ch === 11 || ch === 12) ? 'amber' : (x32ToCssColor[stdColor] || 'cyan');
                colorAttr = ' data-color="' + colorName + '"';
            }

            let statusBadge = '';
            let displayName = '';
            let subText = '';

            if (isActive) {
                if (isDoop) {
                    statusBadge = '<span class="sb-tile-badge doop">DOOP LIVE</span>';
                    displayName = 'DOOP';
                    subText = 'Doopmicrofoon';
                } else if (ch === 10) {
                    statusBadge = '<span class="sb-tile-badge live">LIVE</span>';
                    displayName = routing.short;
                    subText = owner ? owner.name : (routing.name + ' (Aan)');
                } else if (owner) {
                    statusBadge = '<span class="sb-tile-badge live">LIVE</span>';
                    displayName = owner.name;
                    subText = owner.role;
                } else if (ch === 11 || ch === 12) {
                    statusBadge = '<span class="sb-tile-badge fixed">PIANO</span>';
                    displayName = routing.short;
                    subText = pianistRow ? pianistRow.name : 'Vaste patch';
                } else if (ch === 13 || ch === 14) {
                    statusBadge = '<span class="sb-tile-badge fixed">DRUMS</span>';
                    displayName = routing.short;
                    subText = drummerRow ? drummerRow.name : 'Vaste patch';
                } else {
                    statusBadge = '<span class="sb-tile-badge live">LIVE</span>';
                    displayName = routing.short;
                    subText = routing.name + ' (Aan)';
                }
            } else {
                if (isDoop) {
                    statusBadge = '<span class="sb-tile-badge doop-off">DOOP MUTE</span>';
                    displayName = '[DOOP]';
                    subText = 'Alleen bij doop';
                } else if (ch === 10) {
                    statusBadge = '<span class="sb-tile-badge standby">' + (owner ? 'MUTED' : 'STANDBY') + '</span>';
                    displayName = '[' + routing.short + ']';
                    subText = owner ? (owner.name + ' (Gedempt)') : routing.name;
                } else if (owner) {
                    statusBadge = '<span class="sb-tile-badge standby">MUTED</span>';
                    displayName = '[' + owner.name + ']';
                    subText = owner.role + ' (Gedempt)';
                } else if (ch === 11 || ch === 12) {
                    statusBadge = '<span class="sb-tile-badge standby">STANDBY</span>';
                    displayName = '[' + routing.short + ']';
                    subText = pianistRow ? pianistRow.name : routing.name;
                } else if (ch === 13 || ch === 14) {
                    statusBadge = '<span class="sb-tile-badge standby">STANDBY</span>';
                    displayName = '[' + routing.short + ']';
                    subText = drummerRow ? drummerRow.name : routing.name;
                } else {
                    statusBadge = '<span class="sb-tile-badge standby">STANDBY</span>';
                    displayName = '[' + routing.short + ']';
                    subText = routing.name;
                }
            }

            const nameClass = 'sb-tile-name' + (displayName.length > 9 ? ' sb-tile-name--compact' : '');
            const actionHint = isActive ? 'uitschakelen (standby / mute)' : 'inschakelen (live)';
            const clickAttr = ' onclick="stagebuilderModule.toggleChannel(' + ch + ')" style="cursor:pointer;" title="Klik om CH ' + chStr + ' (' + stagebuilderModule.escapeAttr(routing.short) + ') ' + actionHint + '"';

            html += '<div class="' + tileClass + '"' + colorAttr + clickAttr + '>' +
                '<div class="sb-tile-top">' +
                    '<span class="sb-tile-ch">CH ' + chStr + '</span>' +
                    statusBadge +
                '</div>' +
                '<div class="sb-tile-screen">' +
                    '<span class="' + nameClass + '" title="' + stagebuilderModule.escapeAttr(displayName) + '">' + stagebuilderModule.escapeHtml(displayName) + '</span>' +
                    '<span class="sb-tile-sub">' + stagebuilderModule.escapeHtml(subText) + '</span>' +
                '</div>' +
                '<div class="sb-tile-indicator"></div>' +
            '</div>';
        }
        grid.innerHTML = html;
    }
};

// Expose for inline onclick handlers in the rendered HTML above.
window.stagebuilderModule = stagebuilderModule;
