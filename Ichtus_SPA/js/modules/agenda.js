/* ============================================
   AGENDA MODULE
   Agenda Maker functionality for SPA
   ============================================ */

const agendaModule = {
    img: new Image(),
    initialized: false,

    init() {
        // Skip if already initialized for this view
        if (this.initialized && this._lastView === 'agenda') return;
        this._lastView = 'agenda';

        const canvas = document.getElementById('canvas');
        const ctx = canvas ? canvas.getContext('2d') : null;
        const agendaGroup = document.getElementById('agenda-group');
        const pxDisplay = document.getElementById('px-display');
        const status = document.getElementById('status');
        const fileInput = document.getElementById('fileInput');

        // Logical position of the agenda-group in 1920px-coordinate
        // space. Driven by appState so cross-laptop persistence via
        // saveAgenda() carries the operator's chosen place. Fall back to
        // 110/290 so users upgrading from a pre-positioning localStorage
        // blob get the same starting layout they had before.
        if (typeof appState.agenda.logicalX !== 'number') {
            appState.agenda.logicalX = 110;
        }
        if (typeof appState.agenda.logicalY !== 'number') {
            appState.agenda.logicalY = 290;
        }

        // Restore saved image
        const savedImage = localStorage.getItem('ichtus_template');
        if (savedImage) {
            this.img.src = savedImage;
            if (status) status.innerText = __('agenda_template_restored');
        }

        // Wire up the editable X/Y position inputs. They drive
        // appState.agenda.logicalX/Y directly (which then becomes
        // style.left/top via updateElementPercentPosition), so what
        // the operator types here is exactly what shows up in the PNG
        // export. Falls through silently if the markup hasn't been
        // updated yet so older HTML doesn't crash.
        const inputX = document.getElementById('input-x');
        const inputY = document.getElementById('input-y');
        if (inputX) {
            inputX.value = appState.agenda.logicalX;
            inputX.addEventListener('input', () => {
                const v = parseInt(inputX.value, 10);
                appState.agenda.logicalX = Number.isFinite(v) ? v : 0;
                this.updateElementPercentPosition();
                this.updateAdvancedSummary();
                saveAgenda();
            });
        }
        if (inputY) {
            inputY.value = appState.agenda.logicalY;
            inputY.addEventListener('input', () => {
                const v = parseInt(inputY.value, 10);
                appState.agenda.logicalY = Number.isFinite(v) ? v : 0;
                this.updateElementPercentPosition();
                this.updateAdvancedSummary();
                saveAgenda();
            });
        }

        // Mirror the logical position into the legacy text-only display
        // when the new X/Y inputs aren't present. With the inputs in
        // place this text is replaced by the editable controls.
        if (pxDisplay && !inputX && !inputY) {
            pxDisplay.innerText = `Positie: X=${appState.agenda.logicalX}, Y=${appState.agenda.logicalY}`;
        }

        // Position the agenda-group: convert the logical px position to
        // a CSS percentage of the canvas's intrinsic dimensions, then
        // let applyScaleForCanvas() handle the visual scale. The
        // percentage anchor means the group sits at the SAME
        // proportional spot regardless of how big the canvas is
        // rendered on screen.
        this.updateElementPercentPosition();

        // Make the agenda-group scale to fit the displayed canvas. Without
        // this, the columns (font-size 34px + 25px gap + nowrap) total
        // ~1065px wide for 6 typical events and the rightmost portion is
        // clipped by `#container`'s `overflow: hidden` once CSS scales the
        // 1920px canvas down to its ~768-800px display width. Pure scale
        // now -- no translate() nudge -- because percent positioning makes
        // the visual position proportional to the logical position
        // directly (WYSIWYG; what you see here matches the PNG export).
        this.applyScaleForCanvas();

        // Image load handler
        this.img.onload = () => {
            if (!canvas || !ctx) return;
            canvas.width = 1920;
            canvas.height = this.img.height * (1920 / this.img.width);
            ctx.drawImage(this.img, 0, 0, canvas.width, canvas.height);

            // Re-anchor the agenda-group's percent-based left/top against
            // the REAL nativeHeight now that the image has loaded (so
            // non-1080-tall templates like 16:10 at 1200px get the
            // correct vertical percentage, not the pre-load 1080 fallback
            // used when this.img.height was still 0).
            this.updateElementPercentPosition();

            // Re-scale the agenda-group now that the canvas has its
            // intrinsic 1920px width; offsetWidth updates from the prior
            // (likely empty/placeholder) value to the new display width.
            this.applyScaleForCanvas();
        };

        // Restore template name badge if a custom template was uploaded
        const tplNameEl = document.getElementById('agenda-template-name');
        if (tplNameEl) {
            const savedName = localStorage.getItem('ichtus_template_name');
            if (savedName && localStorage.getItem('ichtus_template')) {
                tplNameEl.textContent = savedName;
            }
        }

        // File input handler
        if (fileInput) {
            fileInput.addEventListener('change', (e) => {
                const file = e.target.files && e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = (ev) => {
                    this.img.src = ev.target.result;
                    if (tplNameEl) tplNameEl.textContent = file.name;
                    try {
                        localStorage.setItem('ichtus_template', ev.target.result);
                        localStorage.setItem('ichtus_template_name', file.name);
                    } catch (err) {
                        console.warn(__('agenda_image_too_large'));
                    }
                };
                reader.readAsDataURL(file);
            });
        }

        // Restore form values from appState (single source of truth owned by
        // state.js). Defaults match the appState.agenda defaults so the box
        // is never in an undefined state. Preference changes are then wired
        // to dedicated handlers (onHideSpeakersChange / onCustomLabelInput)
        // so each user edit mutates appState + saves once — render() itself
        // never writes localStorage.
        const hideSpeakersInput = document.getElementById('hideSpeakers');
        const customLabelInput = document.getElementById('customLabel');
        if (hideSpeakersInput) {
            hideSpeakersInput.checked = appState.agenda.hideSpeakers !== false;
            hideSpeakersInput.addEventListener('change', () => this.onHideSpeakersChange());
        }
        if (customLabelInput && typeof appState.agenda.customLabel === 'string') {
            customLabelInput.value = appState.agenda.customLabel;
        }
        if (customLabelInput) {
            customLabelInput.addEventListener('input', () => this.onCustomLabelInput());
        }

        // Make draggable
        this.makeDraggable(agendaGroup);

        // Auto-fetch on init
        this.fetchTockify();

        // Keep the agenda-group scaled to fit the displayed canvas as the
        // user resizes the browser window or collapses/expands the sidebar.
        window.addEventListener('resize', () => this.applyScaleForCanvas());
        if (typeof ResizeObserver !== 'undefined' && canvas) {
            this._canvasResizeObserver = new ResizeObserver(() => this.applyScaleForCanvas());
            this._canvasResizeObserver.observe(canvas);
        }

        // Custom caret overlay — see CSS `.custom-caret`. Native caret is
        // hidden via caret-color: transparent; this JS caret sits at the
        // exact caret rectangle derived from getBoundingClientRect().
        // Tunable via CSS custom properties --caret-w / --caret-h.
        this._installCustomCaret();

        // Wire up custom filename input
        const filenameInput = document.getElementById('agenda-filename');
        if (filenameInput) {
            filenameInput.addEventListener('input', () => {
                filenameInput.dataset.userEdited = filenameInput.value.trim().length > 0 ? 'true' : 'false';
            });
            filenameInput.addEventListener('blur', () => {
                if (!filenameInput.value.trim()) {
                    filenameInput.dataset.userEdited = 'false';
                    this.updateFilenameField();
                }
            });
        }
        this.updateFilenameField();
        this.updateWeekDisplay();
        this.updateAdvancedSummary();

        this.initialized = true;
    },

    /**
     * Create one black rectangle (`.custom-caret`) inside #agenda-group
     * and re-position it on every selection change inside any
     * contentEditable column. Native caret is hidden in CSS
     * (`caret-color: transparent`); this overlay is what the user sees.
     *
     * Why custom: `caret-color`/`caret-shape` only give us bar /
     * underscore / block — no in-between widths. We want a thin stripe
     * that's clearly visible without dominating the cell.
     */
    _installCustomCaret() {
        if (this._customCaretInstalled) return;
        this._customCaretInstalled = true;

        const group = document.getElementById('agenda-group');
        if (!group) return;

        const caret = document.createElement('div');
        caret.className = 'custom-caret';
        caret.style.transform = 'translate(-9999px, -9999px)';
        group.appendChild(caret);

        // Read --caret-w / --caret-h so changing the CSS knobs updates
        // the caret without touching JS. Defaults match the CSS
        // baseline so this still works even if the rule isn't loaded.
        const readCaretSize = () => {
            const cs = window.getComputedStyle(caret);
            const w = parseFloat(cs.getPropertyValue('--caret-w')) || 3;
            const h = parseFloat(cs.getPropertyValue('--caret-h')) || 20;
            return { w, h };
        };

        const positionCaret = () => {
            const sel = window.getSelection();
            if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) {
                caret.style.opacity = '0';
                return;
            }
            const range = sel.getRangeAt(0);
            const node = range.startContainer;
            // Only show inside one of our agenda cells, never in any
            // other contentEditable on the page (event-selector labels,
            // customLabel input, etc.).
            let editableHost = null;
            if (node && node.nodeType === 1) editableHost = node;
            else if (node && node.parentElement) editableHost = node.parentElement;
            if (!editableHost ||
                !(editableHost.closest && editableHost.closest('#col-date, #col-time, #col-event'))) {
                caret.style.opacity = '0';
                return;
            }

            // The caret's visual position in viewport coordinates.
            const rect = range.getBoundingClientRect();
            if (!rect || (rect.left === 0 && rect.top === 0 && rect.width === 0 && rect.height === 0)) {
                caret.style.opacity = '0';
                return;
            }

            // Translate the viewport rect into agenda-group-local
            // coordinates because the overlay is positioned absolutely
            // relative to that parent (which is itself scaled by
            // `transform: scale(N)`). To compensate, divide the
            // delta by the current visual scale read from the group.
            const scaleStr = (group.style.transform || '').match(/scale\(([^)]+)\)/);
            const scale = scaleStr ? parseFloat(scaleStr[1]) : 1;
            const groupRect = group.getBoundingClientRect();
            const left = (rect.left - groupRect.left) / scale;
            // Anchor the caret at the rendered font's baseline-ish area:
            // halfway down the line-height cell, which matches where
            // Chrome's native bar sits.
            const top = (rect.top - groupRect.top) / scale + ((rect.height || 0) - readCaretSize().h) / 2;

            const { w, h } = readCaretSize();
            // Compensate the agenda-group's CSS scale so the caret's
            // visual width stays constant regardless of canvas-fit
            // scaling. At scale=1 we render `w N x h N` pixels visually
            // (= w x h logical), and at scale=0.4 we render
            // (w/0.4) x (h/0.4) logical pixels (= w x h visual again).
            caret.style.width = (w / scale) + 'px';
            caret.style.height = (h / scale) + 'px';
            caret.style.transform = `translate(${left}px, ${top}px)`;
            caret.style.opacity = '1';
        };

        document.addEventListener('selectionchange', positionCaret);
        // Keep the overlay glued while the user types, drags the
        // agenda-group, or resizes the window.
        ['keyup', 'mouseup', 'click', 'focusin', 'focusout'].forEach((evt) =>
            document.addEventListener(evt, positionCaret, true)
        );
        window.addEventListener('resize', positionCaret);
    },

    /**
     * Scale the agenda-group so its logical 1920px-coordinate layout fits
     * inside the visually-scaled canvas. Scale = canvas.offsetWidth / 1920,
     * so a 768px-wide display yields scale = 0.4 — making a 1065px-wide
     * logical group render at ~426px and stay inside `#container` instead
     * of being clipped by `overflow: hidden`. `transform-origin: top left`
     * is set in CSS so the group's own top-left corner is the anchor; the
     * default (110, 290) pixel offsets land at the visually equivalent
     * position within the rendered image.
     *
     * Called from init() (initial draw), img.onload (canvas dimensions
     * change), and on window resize. Idempotent and safe to re-run.
     */
    applyScaleForCanvas() {
        const canvas = document.getElementById('canvas');
        const agendaGroup = document.getElementById('agenda-group');
        if (!canvas || !agendaGroup) return;
        const displayW = canvas.offsetWidth;
        if (!displayW) return;
        const scale = displayW / 1920;
        // Pure scale: percent positioning on style.left/top (set by
        // updateElementPercentPosition) carries the WYSIWYG relationship
        // between logicalX/Y and the on-screen position. A previous
        // revision used `translate(0px, -210px) scale(N)` to visually
        // nudge the text up the template, but that workaround is no
        // longer needed once the agenda-group's left/top are expressed as
        // percentage of the canvas's intrinsic dimensions -- WYSIWYG is
        // achieved by direct logical-to-pixel mapping, so pure `scale(N)`
        // (no translate) is correct here.
        agendaGroup.style.transform = `scale(${scale})`;
    },

    /**
     * Convert the persisted logicalX/Y (intrinsic-canvas px) to CSS
     * percentage, then write them to style.left/top. Anchors the
     * agenda-group at the SAME proportional spot regardless of how the
     * browser has scaled the canvas for display, so dragging the group
     * (which stores native px back into appState.agenda.logicalX/Y)
     * immediately moves it visually without any rect math, and the PNG
     * export can read logicalX/Y directly without undoing a transform.
     *
     * Falls back to 1920x1080 dims when the image hasn't loaded yet so
     * the first paint sits at the user's stored coordinates; the
     * onload handler re-runs this method with the REAL nativeHeight so
     * non-1080-tall templates (e.g. 16:10 at 1200px) re-anchor their
     * percentages correctly.
     */
    updateElementPercentPosition() {
        const agendaGroup = document.getElementById('agenda-group');
        if (!agendaGroup) return;
        const logicalX = appState.agenda.logicalX;
        const logicalY = appState.agenda.logicalY;
        const nativeWidth = 1920;
        const nativeHeight = (this.img && this.img.height)
            ? this.img.height * (nativeWidth / this.img.width)
            : 1080;
        const pctX = (logicalX / nativeWidth)  * 100;
        const pctY = (logicalY / nativeHeight) * 100;
        agendaGroup.style.left = pctX + '%';
        agendaGroup.style.top  = pctY + '%';
    },

    updateWeekDisplay() {
        const offset = (typeof appState !== 'undefined' && appState.agenda && typeof appState.agenda.weekOffset === 'number')
            ? appState.agenda.weekOffset
            : 0;
        const weekLabel = document.getElementById('week-label');
        if (weekLabel) {
            if (offset === 0) {
                weekLabel.innerText = __('agenda_this_week');
            } else if (offset === 1) {
                weekLabel.innerText = 'Volgende week';
            } else if (offset === -1) {
                weekLabel.innerText = 'Vorige week';
            } else {
                const sign = offset > 0 ? `+${offset}` : `${offset}`;
                weekLabel.innerText = `${__('agenda_week')} ${sign}`;
            }
        }

        const rangeEl = document.getElementById('week-range-label');
        if (rangeEl) {
            const now = new Date();
            const day = now.getDay();
            const diffToMon = now.getDate() - day + (day === 0 ? -6 : 1);
            const mon = new Date(now.getFullYear(), now.getMonth(), diffToMon + offset * 7);
            const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
            const months = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
            const weekNum = this.getISOWeek(mon);
            const rangeStr = mon.getMonth() === sun.getMonth()
                ? `${mon.getDate()}–${sun.getDate()} ${months[sun.getMonth()]}`
                : `${mon.getDate()} ${months[mon.getMonth()]}–${sun.getDate()} ${months[sun.getMonth()]}`;
            rangeEl.textContent = `Week ${weekNum} · ${rangeStr}`;
        }
    },

    toggleAdvancedPanel() {
        const acc = document.getElementById('ag-advanced-accordion');
        if (!acc) return;
        const isOpen = acc.classList.toggle('open');
        const btn = acc.querySelector('.ag-accordion-header');
        if (btn) btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    },

    updateAdvancedSummary() {
        const el = document.getElementById('ag-advanced-summary');
        if (!el) return;
        const x = appState.agenda.logicalX;
        const y = appState.agenda.logicalY;
        const hide = appState.agenda.hideSpeakers !== false;
        el.textContent = `X: ${x}, Y: ${y} · Sprekers verbergen: ${hide ? 'Aan' : 'Uit'}`;
    },

    setAllVisible(visible) {
        if (!Array.isArray(appState.agenda.allEvents)) return;
        appState.agenda.allEvents.forEach(e => { e.visible = !!visible; });
        appState.agenda.hiddenEvents = appState.agenda.allEvents
            .filter(e => !e.visible)
            .map(e => e.id);
        saveAgenda();
        this.render();
    },

    startInlineRename(eventId, chipEl, titleSpan) {
        const event = appState.agenda.allEvents.find(e => e.id === eventId);
        if (!event || chipEl.querySelector('.ag-chip-input')) return;

        const currentText = event.currentDisplayTitle || event.summary || '';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'ag-chip-input';
        input.value = currentText;
        input.setAttribute('aria-label', 'Hernoem agenda-item');

        let finished = false;
        const commit = (save) => {
            if (finished) return;
            finished = true;
            if (save) {
                const next = input.value.trim();
                if (!appState.agenda.customTitles) appState.agenda.customTitles = {};
                if (!next || next === event.summary) {
                    delete event.customTitle;
                    delete appState.agenda.customTitles[eventId];
                } else {
                    event.customTitle = next;
                    appState.agenda.customTitles[eventId] = next;
                }
                saveAgenda();
            }
            this.render();
        };

        input.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            if (ev.key === 'Enter') {
                ev.preventDefault();
                commit(true);
            } else if (ev.key === 'Escape') {
                ev.preventDefault();
                commit(false);
            }
        });
        input.addEventListener('click', (ev) => ev.stopPropagation());
        input.addEventListener('blur', () => commit(true));

        titleSpan.replaceWith(input);
        input.focus();
        input.select();
    },

    changeWeek(direction) {
        appState.agenda.weekOffset += direction;
        this.updateWeekDisplay();
        saveAgenda();
        this.fetchTockify();
    },

    getFeedUrl() {
        let url = (typeof appState !== 'undefined' && appState.agenda && appState.agenda.icsUrl) ||
                  (window.settingsModule && typeof settingsModule.getSetting === 'function' && settingsModule.getSetting('calendarIcsUrl')) ||
                  'https://tockify.com/api/feeds/ics/ichtus';
        url = (url || '').trim();
        if (url.toLowerCase().startsWith('webcal://')) {
            url = 'https://' + url.substring('webcal://'.length);
        }
        return url || 'https://tockify.com/api/feeds/ics/ichtus';
    },

    openFeedModal() {
        const modal = document.getElementById('agenda-feed-modal');
        const input = document.getElementById('agenda-feed-url-input');
        if (!modal) return;
        if (input) {
            input.value = this.getFeedUrl();
        }
        modal.classList.remove('hidden');
    },

    closeFeedModal() {
        const modal = document.getElementById('agenda-feed-modal');
        if (modal) modal.classList.add('hidden');
    },

    saveFeedUrl() {
        if (window.permissions && !window.permissions.guard('agenda', 'Agenda feed opslaan')) return;
        const input = document.getElementById('agenda-feed-url-input');
        if (!input) return;
        let url = input.value.trim();
        if (url.toLowerCase().startsWith('webcal://')) {
            url = 'https://' + url.substring('webcal://'.length);
        }
        if (!url) {
            url = 'https://tockify.com/api/feeds/ics/ichtus';
        }
        if (typeof appState !== 'undefined' && appState.agenda) {
            appState.agenda.icsUrl = url;
            if (typeof saveAgenda === 'function') saveAgenda();
        }
        if (window.settingsModule && typeof settingsModule.setSetting === 'function') {
            settingsModule.setSetting('calendarIcsUrl', url);
        }
        this.closeFeedModal();
        this.fetchTockify();
    },

    resetFeedUrl() {
        const defaultUrl = 'https://tockify.com/api/feeds/ics/ichtus';
        const input = document.getElementById('agenda-feed-url-input');
        if (input) input.value = defaultUrl;
        if (typeof appState !== 'undefined' && appState.agenda) {
            appState.agenda.icsUrl = defaultUrl;
            if (typeof saveAgenda === 'function') saveAgenda();
        }
        if (window.settingsModule && typeof settingsModule.setSetting === 'function') {
            settingsModule.setSetting('calendarIcsUrl', defaultUrl);
        }
        this.closeFeedModal();
        this.fetchTockify();
    },

    async fetchTockify() {
        const status = document.getElementById('status');
        const icsUrl = this.getFeedUrl();
        const defaultUrl = 'https://tockify.com/api/feeds/ics/ichtus';
        const isDefault = (icsUrl === defaultUrl);

        // CORS proxies — server-side proxy first (most reliable), then public proxies as fallback
        const corsProxies = [
            '/api/calendar/ics?url=' + encodeURIComponent(icsUrl),
            '/api/tockify/ics?url=' + encodeURIComponent(icsUrl),
        ];
        if (isDefault) {
            corsProxies.push('/api/tockify/ics');
        }
        corsProxies.push(
            'https://corsproxy.io/?' + encodeURIComponent(icsUrl),
            'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(icsUrl),
            'https://api.allorigins.win/raw?url=' + encodeURIComponent(icsUrl)
        );
        const PROXY_TIMEOUT = 6000; // 6s per proxy attempt
        
        if (status) status.innerText = __('agenda_fetching');
        
        try {
            // Debug: check ICAL is loaded
            if (typeof ICAL === 'undefined') {
                throw new Error('ICAL library not loaded!');
            }
            if (typeof ICAL.parse !== 'function') {
                throw new Error('ICAL.parse not defined!');
            }
            
            // Try each CORS proxy until one succeeds
            let icsData = null;
            for (const proxyUrl of corsProxies) {
                try {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), PROXY_TIMEOUT);
                    const response = await fetch(proxyUrl, { signal: controller.signal });
                    clearTimeout(timeout);
                    if (!response.ok) continue;
                    icsData = await response.text();
                    if (icsData && icsData.includes('BEGIN:VCALENDAR')) break;
                    icsData = null;
                } catch (e) {
                    continue; // Try next proxy
                }
            }
            if (!icsData) {
                throw new Error('Kon agenda niet ophalen — alle proxies faalden.');
            }
            
            if (status) status.innerText = `ICS ontvangen (${icsData.length} bytes), parseren...`;
            
            const jcalData = ICAL.parse(icsData);
            const comp = new ICAL.Component(jcalData);
            const vevents = comp.getAllSubcomponents('vevent');
            
            if (status) status.innerText = `${vevents.length} ${__('agenda_events_found')}`;

            const now = new Date();
            const limit = new Date(now);
            limit.setMonth(now.getMonth() + 1);

            let day = now.getDay();
            let diff = now.getDate() - day + (day === 0 ? -6 : 1);
            const start = new Date(now);
            start.setDate(diff + (appState.agenda.weekOffset * 7));
            start.setHours(0, 0, 0, 0);
            const end = new Date(start);
            end.setDate(start.getDate() + 6);
            end.setHours(23, 59, 59, 999);

            // Hidden/swapped flags come from appState — populated by state.js
            // loadState() (with legacy-key migration on first run).
            const hiddenEvents = Array.isArray(appState.agenda.hiddenEvents) ? appState.agenda.hiddenEvents : [];
            const swappedEvents = Array.isArray(appState.agenda.swappedEvents) ? appState.agenda.swappedEvents : [];

            appState.agenda.allEvents = [];

            vevents.forEach((vevent) => {
                const e = new ICAL.Event(vevent);
                const s = e.startDate.toJSDate();
                if (s >= start && s <= end && s <= limit) {
                    const evtId = e.summary.replace(/[^a-zA-Z0-9]/g, '').substring(0, 15) + s.getTime();
                    appState.agenda.allEvents.push({
                        id: evtId,
                        visible: !hiddenEvents.includes(evtId),
                        isOverridden: swappedEvents.includes(evtId),
                        date: s,
                        dateStr: (() => {
                            const dayName = s.toLocaleDateString(i18n.getLocale(), { weekday: 'short' }).replace('.', '');
                            const capitalizedDay = dayName.charAt(0).toUpperCase() + dayName.slice(1);
                            const month = s.toLocaleDateString(i18n.getLocale(), { month: 'short' }).replace('.', '');
                            return `${capitalizedDay} ${s.getDate()} ${month}`;
                        })(),
                        timeStr: `${s.toLocaleTimeString(i18n.getLocale(), { hour:'2-digit', minute:'2-digit' })} - ${e.endDate.toJSDate().toLocaleTimeString(i18n.getLocale(), { hour:'2-digit', minute:'2-digit' })}`,
                        // Strip any stray whitespace the iCal feed might
                        // carry. Some calendars prefix event titles with a
                        // single space — without this trim the leading
                        // space propagates into col-event as an offset
                        // relative to customLabel-derived titles like
                        // 'EREDIENST' (which never has whitespace), making
                        // the column look misaligned.
                        summary: (typeof e.summary === 'string' ? e.summary : '').trim()
                    });
                }
            });

            appState.agenda.allEvents.sort((a, b) => a.date - b.date);
            this.render();

        } catch (err) {
            console.error('fetchTockify error:', err);
            if (status) {
                if (err.message.includes('ICAL')) {
                    status.innerText = __('agenda_ical_error') + err.message;
                } else if (err.message.includes('Failed to fetch') || err.message.includes('NetworkError') || err.message.includes('Load failed')) {
                    status.innerText = __('agenda_network_error');
                } else if (err.message.includes('HTTP')) {
                    status.innerText = __('agenda_server_error') + err.message;
                } else {
                    status.innerText = __('agenda_error') + err.message;
                }
            }
        }
    },

    toggleEvent(id) {
        const event = appState.agenda.allEvents.find(e => e.id === id);
        if (event) {
            event.visible = !event.visible;
            appState.agenda.hiddenEvents = appState.agenda.allEvents
                .filter(e => !e.visible)
                .map(e => e.id);
            saveAgenda();
        }
        this.render();
    },

    manualSwap(id) {
        const event = appState.agenda.allEvents.find(e => e.id === id);
        if (event) {
            event.isOverridden = !event.isOverridden;
            appState.agenda.swappedEvents = appState.agenda.allEvents
                .filter(e => e.isOverridden)
                .map(e => e.id);
            saveAgenda();
        }
        this.render();
    },

    // User-input handlers — each owns its own appState mutation + saveAgenda
    // call so saveAgenda() never fires from render() (which can run many
    // times in a row, e.g. on every keystroke if wired to oninput).
    onHideSpeakersChange() {
        const hideSpeakersEl = document.getElementById('hideSpeakers');
        if (!hideSpeakersEl) return;
        appState.agenda.hideSpeakers = hideSpeakersEl.checked;
        saveAgenda();
        this.render();
    },

    onCustomLabelInput() {
        const customLabelEl = document.getElementById('customLabel');
        if (!customLabelEl) return;
        appState.agenda.customLabel = customLabelEl.value;
        saveAgenda();
        this.render();
    },

    /**
     * Render the pipe column as explicit DOM children instead of
     * relying on innerText + \n, which can be unreliable in a
     * flex-direction:column container after programmatic updates.
     */
    _setPipeColumn(el, count) {
        el.innerHTML = '';
        for (let i = 0; i < count; i++) {
            const span = document.createElement('div');
            span.textContent = '|';
            el.appendChild(span);
        }
    },

    /**
     * Render an arbitrary column as one <div> row per line. We avoid
     * `el.innerText = "\n"-joined-string` because the column inherits
     * `white-space: nowrap` from its grandparent and would collapse all
     * newlines into a single horizontal line if the input ever ends up
     * as a flat text node (which Chrome's contentEditable can produce
     * after a native Enter + Backspace cycle). Explicit <div>
     * children stack vertically in the `flex-direction: column`
     * container regardless of white-space, so the rows are guaranteed
     * to render one per line in every state.
     *
     * Empty rows get a single zero-width-space so:
     *   1. Chrome renders them with the same line-height as content
     *      rows (an empty <div></div> with no character would be
     *      visually height-0).
     *   2. The pipe-counting field stays in lockstep with the visible
     *      row count: `countRows` uses Range.getClientRects with
     *      distinct `top` coordinates, so each <div> — even an empty
     *      one — contributes exactly one row. Without the ZWSP the
     *      empty rows would still get one row each (Chrome inserts a
     *      placeholder <br> at focus time) but the column's height
     *      would be 0 until the user starts typing.
     */
    _setColumnRows(el, lines) {
        if (!el) return;
        el.innerHTML = '';
        for (const line of lines) {
            const row = document.createElement('div');
            row.textContent = line || '\u200b';
            el.appendChild(row);
        }
    },

    /**
     * Keep the pipe column in sync with the other columns while the
     * operator edits contentEditable text. Without this, adding a new
     * line in date/time/event via Enter only creates a row in that
     * column — the pipe column keeps its original row count and the
     * downloaded PNG is the only place where extra pipes appear.
     */
    _wirePipeSync() {
        const colPipe = document.getElementById('col-pipe');
        if (!colPipe) return;
        const doSync = () => {
            // Count rows as the number of <div> children in each editable
            // column. With `_setColumnRows` the agenda module itself
            // creates exactly one <div> per visible row, so the pipe
            // count = max(children) tracks the longest column 1:1.
            // Counting via Range.getClientRects / innerText.split was
            // sensitive to Chrome's contentEditable DOM quirks (extra
            // placeholder rects, double-counted anonymous lines), which
            // could leave the pipe column with one or two extra rows
            // even after refresh. Counting element children directly is
            // a flat, deterministic count of division boundaries.
            const d = (this.colDate && this.colDate.children.length)  || 0;
            const t = (this.colTime && this.colTime.children.length)  || 0;
            const e = (this.colEvent && this.colEvent.children.length) || 0;
            const maxRows = Math.max(d, t, e);
            const currentRows = colPipe.children.length || 0;
            if (maxRows > 0 && maxRows !== currentRows) {
                agendaModule._setPipeColumn(colPipe, maxRows);
            }
        };

        const sync = () => {
            doSync();
            // The editable columns have `transition: all 0.2s`, so after
            // a line is removed the column's height animates over 200ms.
            // Measuring immediately (and even one frame later) still sees
            // the old height, which is why deleted lines' pipes "hang".
            // Re-measure after the transition completes so the pipes
            // shrink to match what the operator actually sees.
            if (this._pipeSyncRaf) cancelAnimationFrame(this._pipeSyncRaf);
            this._pipeSyncRaf = requestAnimationFrame(() => {
                this._pipeSyncRaf = null;
                doSync();
            });
            if (this._pipeSyncTimer) clearTimeout(this._pipeSyncTimer);
            this._pipeSyncTimer = setTimeout(() => {
                this._pipeSyncTimer = null;
                doSync();
            }, 250);
        };
        // Disconnect any previous observer so we don't stack them
        // across render() calls.
        if (this._pipeObserver) this._pipeObserver.disconnect();

        // Use a MutationObserver to detect ANY DOM change in the
        // editable columns (Enter, paste, cut, undo, etc.) and
        // immediately update the pipe column. This is more reliable
        // than input/keyup events which don't always fire on
        // contentEditable in every browser.
        const editableCols = [this.colDate, this.colTime, this.colEvent].filter(Boolean);
        this._pipeObserver = new MutationObserver(sync);
        editableCols.forEach(col => {
            this._pipeObserver.observe(col, { childList: true, subtree: true, characterData: true });
        });

        // While a column is focused, poll at a slow interval. Chrome's
        // contentEditable sometimes performs line cleanup outside any
        // mutation we observe, so periodic re-measuring while the
        // operator is typing guarantees pipes stay in sync in BOTH
        // directions (add AND remove).
        const startPolling = () => {
            if (this._pipePoll) return;
            this._pipePoll = setInterval(doSync, 150);
        };
        const stopPolling = () => {
            if (this._pipePoll) {
                clearInterval(this._pipePoll);
                this._pipePoll = null;
            }
        };
        editableCols.forEach(col => {
            col.addEventListener('focus', startPolling);
            col.addEventListener('blur', () => { stopPolling(); doSync(); });
        });

        // Bind the Backspace/Delete-on-empty-line cleanup once. Chrome's
        // contentEditable often leaves an empty <div> behind when you
        // press Enter in the middle of a line, and its own Backspace
        // sometimes "skips" that line — so it stays as a leftover row
        // with only a pipe. We intercept Backspace/Delete and remove
        // empty lines ourselves, including the line directly above/below
        // the caret that Chrome skips.
        if (!this._pipeKeyBound) {
            this._pipeKeyBound = true;
            const onKeydown = (e) => {
                // ---- Enter: split the line OURSELVES so Chrome never
                // gets to insert its phantom empty <div><br></div>.
                // Pressing Enter in the middle of a line then creates
                // exactly ONE new line (the split), not an extra one.
                // We only touch the line under the caret — the column is
                // NEVER rebuilt, so leftover empty divs/<br>s can't get
                // duplicated into extra lines.
                if (e.key === 'Enter' && !e.shiftKey) {
                    // Delegate entirely to Chrome's native Enter. Native
                    // splitting reliably produces one new line without
                    // disrupting the editor's internal undo/redo state --
                    // critical: when we manually mutate the DOM
                    // (lineEl.textContent + appendChild new div),
                    // Chrome's contentEditable bookkeeping gets confused
                    // and subsequent Enter presses either swipe the caret
                    // above the current row or stop working entirely.
                    // The MutationObserver-driven pipe sync in
                    // _wirePipeSync (immediate, next animation frame, and
                    // again 250ms after the 200ms height transition)
                    // keeps the pipe column in lockstep with whatever
                    // Chrome actually renders.
                    return;
                }

                if (e.key !== 'Backspace' && e.key !== 'Delete') return;
                const col = e.currentTarget;
                const sel = window.getSelection();
                if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return;
                const range = sel.getRangeAt(0);
                // Find the direct-child line element of this column
                // that contains the caret.
                let node = range.startContainer;
                let lineEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
                while (lineEl && lineEl.parentElement && lineEl.parentElement !== col) {
                    lineEl = lineEl.parentElement;
                }
                if (!lineEl || !lineEl.parentElement || lineEl.parentElement !== col) return;
                const children = Array.prototype.slice.call(col.children);
                const idx = children.indexOf(lineEl);
                if (idx < 0) return;
                // Use Range probes to detect AT-START / AT-END relative
                // to lineEl itself rather than to a possibly-nested
                // startContainer. Works when the caret sits in a text
                // node, in the lineEl element directly, or inside any
                // nested child like Chrome's auto-inserted <br></br>
                // placeholder in an empty line.
                const caretAtStartOfLine = () => {
                    const probe = document.createRange();
                    probe.selectNodeContents(lineEl);
                    probe.setEnd(range.startContainer, range.startOffset);
                    return probe.toString().length === 0;
                };
                const caretAtEndOfLine = () => {
                    const probe = document.createRange();
                    probe.selectNodeContents(lineEl);
                    probe.setStart(range.startContainer, range.startOffset);
                    return probe.toString().length ===
                        (lineEl.textContent || '').length;
                };
                // True for a line with no usable content -- counts an
                // auto-inserted <br> as empty (Chrome's contentEditable
                // inserts <br><br></br> placeholders so empty divs stay
                // focusable, and we must not count those placeholder tags
                // as content).
                const isEmpty = (el) => {
                    if (!el) return false;
                    const txt = (el.textContent || '');
                    return txt.replace(/\u200b/g, '').trim() === '';
                };

                if (e.key === 'Backspace') {
                    // Case A: caret is INSIDE an empty line → remove it.
                    if (isEmpty(lineEl)) {
                        e.preventDefault();
                        const prev = idx > 0 && col.contains(children[idx - 1]) ? children[idx - 1] : null;
                        lineEl.remove();
                        if (prev) {
                            const r = document.createRange();
                            r.selectNodeContents(prev);
                            r.collapse(false);
                            sel.removeAllRanges();
                            sel.addRange(r);
                        }
                        doSync();
                        // Belt-and-braces: schedule a delayed sync so the
                        // pipe column definitely converges even if the
                        // MutationObserver + transition delay race.
                        requestAnimationFrame(doSync);
                        return;
                    }
                    // Case B: caret at the START of a non-empty line and
                    // the line ABOVE is empty → Chrome's own Backspace
                    // skips it, so remove that empty line first.
                    if (caretAtStartOfLine() && idx > 0 && isEmpty(children[idx - 1])) {
                        e.preventDefault();
                        children[idx - 1].remove();
                        // Keep caret at start of the same line.
                        const r = document.createRange();
                        r.selectNodeContents(lineEl);
                        r.collapse(true);
                        sel.removeAllRanges();
                        sel.addRange(r);
                        doSync();
                        requestAnimationFrame(doSync);
                    }
                    return;
                }

                // Delete key.
                if (e.key === 'Delete') {
                    // Case C: caret is INSIDE an empty line → remove it.
                    if (isEmpty(lineEl)) {
                        e.preventDefault();
                        const next = idx < children.length - 1 && col.contains(children[idx + 1]) ? children[idx + 1] : null;
                        lineEl.remove();
                        if (next) {
                            const r = document.createRange();
                            r.selectNodeContents(next);
                            r.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(r);
                        }
                        doSync();
                        requestAnimationFrame(doSync);
                        return;
                    }
                    // Case D: caret at the END of a non-empty line and
                    // the line BELOW is empty → remove that empty line.
                    if (caretAtEndOfLine() && idx < children.length - 1 && isEmpty(children[idx + 1])) {
                        e.preventDefault();
                        children[idx + 1].remove();
                        // Keep caret at end of the same line.
                        const r = document.createRange();
                        r.selectNodeContents(lineEl);
                        r.collapse(false);
                        sel.removeAllRanges();
                        sel.addRange(r);
                        doSync();
                        requestAnimationFrame(doSync);
                    }
                }
            };
            editableCols.forEach(col => col.addEventListener('keydown', onKeydown));
        }

        // Initial sync in case columns already differ in row count
        doSync();
    },

    render() {
        const status = document.getElementById('status');
        const agendaGroup = document.getElementById('agenda-group');
        const hideSpeakersEl = document.getElementById('hideSpeakers');
        const customLabelEl = document.getElementById('customLabel');
        const hideSpeakers = hideSpeakersEl ? hideSpeakersEl.checked : (appState.agenda.hideSpeakers !== false);
        const customLabel = customLabelEl ? customLabelEl.value : (appState.agenda.customLabel || 'Dienst');

        // render() is purely re-rendering from appState + DOM. Preference
        // persistence lives in onHideSpeakersChange() / onCustomLabelInput()
        // so each user edit saves exactly once. No saveState() here.

        // Populate event-selector with toggle chips + pencil edit buttons
        const container = document.getElementById('event-selector');
        if (container) {
            container.innerHTML = '';
            const customTitles = (appState.agenda && appState.agenda.customTitles) || {};

            appState.agenda.allEvents.forEach(e => {
                const isSunday = e.date.getDay() === 0;
                const hour = e.date.getHours();
                const minute = e.date.getMinutes();
                const timeVal = hour + (minute / 60);

                const excludedNames = ['Ichtus Kids', 'Ichtus Kids & Junior', 'Ichtus Kids & junior'];
                const isExcluded = excludedNames.some(name => e.summary.includes(name));

                let displayTitle = e.summary;
                const isTargetService = isSunday && (timeVal >= 9.5 && timeVal <= 10.5) && !isExcluded;

                if (e.customTitle || customTitles[e.id]) {
                    displayTitle = e.customTitle || customTitles[e.id];
                    e.customTitle = displayTitle;
                } else if (e.isOverridden || (hideSpeakers && isTargetService)) {
                    displayTitle = (customLabel || '').trim();
                }

                e.currentDisplayTitle = displayTitle;

                const chip = document.createElement('div');
                chip.className = 'toggle-item' + (e.visible ? '' : ' is-hidden');

                const mainBtn = document.createElement('label');
                mainBtn.className = 'ag-chip-main';

                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.checked = e.visible;
                checkbox.addEventListener('change', () => agendaModule.toggleEvent(e.id));

                const span = document.createElement('span');
                span.className = 'ag-chip-title';
                span.textContent = displayTitle;
                if (e.isOverridden || e.customTitle) span.style.color = 'var(--ichtus-orange)';

                mainBtn.appendChild(checkbox);
                mainBtn.appendChild(span);

                const editBtn = document.createElement('button');
                editBtn.type = 'button';
                editBtn.className = 'ag-chip-edit';
                editBtn.title = 'Hernoem item';
                editBtn.setAttribute('aria-label', `Hernoem ${displayTitle}`);
                editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
                editBtn.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    agendaModule.startInlineRename(e.id, chip, span);
                });

                chip.appendChild(mainBtn);
                chip.appendChild(editBtn);
                container.appendChild(chip);
            });
        }

        // Render visible events to columns. Column element refs are stashed
        // on `this` so downloadImage() can read innerText without re-querying
        // the DOM by id.
        const activeEvents = appState.agenda.allEvents.filter(e => e.visible);
        this.colDate = document.getElementById('col-date');
        const colPipe = document.getElementById('col-pipe');
        this.colTime = document.getElementById('col-time');
        this.colEvent = document.getElementById('col-event');

        if (activeEvents.length > 0) {
            let last = '';
            let fD = [], fP = [];

            activeEvents.forEach(e => {
                if (e.dateStr === last) {
                    fD.push('');
                    fP.push('|');
                } else {
                    fD.push(e.dateStr);
                    fP.push('|');
                    last = e.dateStr;
                }
            });

            // col-event gets the title verbatim — no leading '  ' indent.
            // Earlier the indent was added to "give breathing room between
            // time and title", but on short titles (especially the
            // `customLabel` value 'EREDIENST' that hideSpeakers swaps in)
            // it pushed the text visibly further right than the rest of
            // the rows. Visual spacing between columns is already handled
            // by the `gap: 25px` on #view-agenda, so a hard text-prefix
            // is what made column 4 misalign.
            if (this.colDate)  agendaModule._setColumnRows(this.colDate, fD);
            if (colPipe)       agendaModule._setPipeColumn(colPipe, fP.length);
            if (this.colTime)  agendaModule._setColumnRows(this.colTime, activeEvents.map(e => e.timeStr));
            if (this.colEvent) agendaModule._setColumnRows(this.colEvent, activeEvents.map(e => (e.currentDisplayTitle || '').trim()));

            [this.colDate, this.colTime, this.colEvent].forEach(col => {
                if (col) col.contentEditable = 'true';
            });

            // Sync the pipe column whenever any editable column changes
            // (e.g. the operator presses Enter to add a new row). Without
            // this, only the PNG export draws pipes for extra rows.
            this._wirePipeSync();

            if (agendaGroup) agendaGroup.style.display = 'flex';
            if (status) status.innerText = `${activeEvents.length} ${__('agenda_items_visible')}`;
        } else {
            if (agendaGroup) agendaGroup.style.display = 'none';
            if (status) status.innerText = `0 ${__('agenda_items_visible')}`;
        }
        this.updateFilenameField();
        this.updateWeekDisplay();
        this.updateAdvancedSummary();
    },

    downloadImage() {
        if (window.permissions && !window.permissions.guard('agenda', 'Agenda exporteren')) return;
        if (!this.img.src) return;

        // Column refs are stashed on `this` during render(). If the user
        // hits "Download PNG" before the first render() has run (e.g. ICS
        // fetch still resolving), look them up here so we don't crash.
        if (!this.colDate)  this.colDate  = document.getElementById('col-date');
        if (!this.colTime)  this.colTime  = document.getElementById('col-time');
        if (!this.colEvent) this.colEvent = document.getElementById('col-event');
        if (!this.colDate || !this.colTime || !this.colEvent) return;

        const canvas = document.getElementById('canvas');
        const agendaGroup = document.getElementById('agenda-group');
        const tC = document.createElement('canvas');
        const tX = tC.getContext('2d');

        tC.width = canvas.width;
        tC.height = canvas.height;
        tX.drawImage(this.img, 0, 0, canvas.width, canvas.height);

        const computedStyle = window.getComputedStyle(agendaGroup);
        const colStyle = window.getComputedStyle(agendaGroup.querySelector('.column'));

        const fontSize = parseInt(colStyle.fontSize);
        const paddingLeft = parseInt(computedStyle.paddingLeft);
        const paddingTop = parseInt(computedStyle.paddingTop);
        
        tX.font = `${fontSize}px IchtusFont`;
        tX.fillStyle = 'white';
        tX.textBaseline = 'top';

        // Read the PNG draw position straight from the persisted
        // logical coordinates (the same numbers the X/Y input shows the
        // operator and that drag updates). With percent-based
        // style.left/top + pure scale (no translate() nudge), the visual
        // on-screen position is exactly logicalX/Y * scale, so when
        // scaled back to intrinsic px we land at logicalX/Y + the
        // agenda-group's own padding. WYSIWYG: what the operator sees
        // moving while they drag is what the PNG export will draw.
        const x = appState.agenda.logicalX + paddingLeft;
        const y = appState.agenda.logicalY + paddingTop;

        // Reuse the element refs cached on `this` by render() instead of
        // re-querying the DOM by id.
        const dates = this.colDate.innerText.split('\n');
        const times = this.colTime.innerText.split('\n');
        const events = this.colEvent.innerText.split('\n');

        // Use the LONGEST column so every line the operator sees on
        // screen also appears in the downloaded PNG. Missing values in
        // shorter columns render as empty (safe because fillText('') is
        // a no-op).
        const rowCount = Math.max(dates.length, times.length, events.length);

        let maxD = 0;
        let maxT = 0;
        for (let i = 0; i < rowCount; i++) {
            const d = dates[i] || '';
            if (d !== '') maxD = Math.max(maxD, tX.measureText(d).width);
            const t = times[i] || '';
            if (t !== '') maxT = Math.max(maxT, tX.measureText(t).width);
        }

        const columnGap = 25;
        const LINE_HEIGHT = 1.6;

        const timeX = x + maxD + columnGap + tX.measureText('|').width + columnGap;
        const eventX = timeX + maxT + columnGap;

        for (let i = 0; i < rowCount; i++) {
            const rowY = y + (i * (fontSize * LINE_HEIGHT));

            const dateStr = dates[i] || '';
            if (dateStr !== '') {
                tX.fillText(dateStr, x + (maxD - tX.measureText(dateStr).width), rowY);
            }

            tX.fillText('|', x + maxD + columnGap, rowY);

            const timeStr = times[i] || '';
            tX.fillText(timeStr, timeX, rowY);

            const eventStr = events[i] || '';
            tX.fillText(eventStr, eventX, rowY);
        }

        const link = document.createElement('a');
        link.download = this.getDownloadFilename(true);
        link.href = tC.toDataURL('image/png');
        link.click();
    },

    /**
     * Compute ISO week number for a given date.
     */
    getISOWeek(d) {
        const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
        const dayNr = (target.getUTCDay() + 6) % 7;
        target.setUTCDate(target.getUTCDate() - dayNr + 3);
        const firstThursday = target.getTime();
        target.setUTCMonth(0, 1);
        if (target.getUTCDay() !== 4) {
            target.setUTCMonth(0, 1 + ((4 - target.getUTCDay()) + 7) % 7);
        }
        return 1 + Math.ceil((firstThursday - target) / 604800000);
    },

    /**
     * Compute a smart filename for the agenda image based on the week number
     * (e.g. Agenda_week_34.png).
     * If the operator has entered a custom name in #agenda-filename,
     * use that instead.
     */
    getDownloadFilename(withExt = true) {
        const input = document.getElementById('agenda-filename');
        if (input && input.value && input.value.trim() && input.dataset.userEdited === 'true') {
            let clean = input.value.trim().replace(/[<>:"/\\|?*]/g, '_');
            clean = clean.replace(/\.png$/i, '');
            return withExt ? `${clean}.png` : clean;
        }

        const activeEvents = (typeof appState !== 'undefined' && appState.agenda && Array.isArray(appState.agenda.allEvents))
            ? appState.agenda.allEvents.filter(e => e && e.visible)
            : [];

        let targetDate = null;
        // Priority 1: Event on Sunday (traditional main service day)
        const sundayEvent = activeEvents.find(e => e.date instanceof Date && e.date.getDay() === 0);
        if (sundayEvent) {
            targetDate = sundayEvent.date;
        } else if (activeEvents.length > 0 && activeEvents[0].date instanceof Date) {
            // Priority 2: First visible event date
            targetDate = activeEvents[0].date;
        } else {
            // Priority 3: Sunday of the active weekOffset
            const now = new Date();
            const day = now.getDay();
            const diff = now.getDate() - day + (day === 0 ? -6 : 1);
            const weekOffset = (typeof appState !== 'undefined' && appState.agenda && typeof appState.agenda.weekOffset === 'number')
                ? appState.agenda.weekOffset
                : 0;
            const sunday = new Date(now);
            sunday.setDate(diff + (weekOffset * 7) + 6);
            targetDate = sunday;
        }

        const weekNum = this.getISOWeek(targetDate);
        const baseName = `Agenda_week_${weekNum}`;
        return withExt ? `${baseName}.png` : baseName;
    },

    /**
     * Synchronize the editable filename input field with the auto-computed
     * service date name, unless the operator has typed a custom override.
     */
    updateFilenameField() {
        const input = document.getElementById('agenda-filename');
        if (!input) return;
        if (input.dataset.userEdited === 'true' && input.value.trim()) {
            return;
        }
        input.value = this.getDownloadFilename(false);
    },

    makeDraggable(el) {
        if (!el) return;
        let dragging = false;
        let shiftX = 0, shiftY = 0;
        const inputXEl = document.getElementById('input-x');
        const inputYEl = document.getElementById('input-y');
        const pxDisplayEl = document.getElementById('px-display');

        // applyScaleForCanvas() sets `el.style.transform = scale(N)`,
        // where N = canvas.offsetWidth / 1920. Visual-to-logical must
        // divide the same factor so the persisted logical pixel stays
        // in the 1920px-coordinate space (i.e. the same space
        // downloadImage() reads back when rendering the PNG AND the
        // same space the X/Y input shows the operator). Without this
        // division, the drag would only operate on the visually-scaled
        // pixel delta and the agenda-group would visually drift as the
        // user drags.
        const currentScale = () => {
            const canvas = document.getElementById('canvas');
            if (!canvas || !canvas.offsetWidth) return 1;
            return canvas.offsetWidth / 1920;
        };

        const nativeHeightForDrag = () => (agendaModule.img && agendaModule.img.height)
            ? agendaModule.img.height * (1920 / agendaModule.img.width)
            : 1080;

        const startDrag = (clientX, clientY) => {
            dragging = true;
            // Visual feedback during drag (opacity 0.85 on .column via
            // the `#view-agenda #agenda-group.dragging .column` rule).
            // The standalone toggles this class; the SPA's makeDraggable
            // dropped it -- restoring here so the operator sees the
            // dragged state.
            el.classList.add('dragging');
            const scale = currentScale();
            shiftX = (clientX - el.getBoundingClientRect().left) / scale;
            shiftY = (clientY - el.getBoundingClientRect().top) / scale;
        };

        const drag = (clientX, clientY) => {
            if (!dragging) return;
            const scale = currentScale();
            const rect = document.getElementById('container').getBoundingClientRect();
            let x = Math.round((clientX - rect.left) / scale - shiftX);
            let y = Math.round((clientY - rect.top) / scale - shiftY);

            // Clamp to the canvas's intrinsic bounds so a wild drag
            // can't park the group off-canvas. The right/bottom clamps
            // leave about 50 / 30 px of breathing room so the user can
            // still see the bottom-right corner of the group.
            const nativeWidth = 1920;
            const h = nativeHeightForDrag();
            x = Math.max(0, Math.min(x, nativeWidth - 50));
            y = Math.max(0, Math.min(y, h - 30));

            // Persist to appState so downloadImage() and the X/Y inputs
            // see the same value, then mirror to DOM (percent anchor via
            // updateElementPercentPosition + the live X/Y input fields).
            // No localStorage write on every mousemove: chunked drag can
            // fire dozens of px-per-second; the stop handler is the
            // single canonical save point (the X/Y input "input" handler
            // handles the keystroke case separately).
            appState.agenda.logicalX = x;
            appState.agenda.logicalY = y;
            agendaModule.updateElementPercentPosition();
            if (inputXEl) inputXEl.value = x;
            if (inputYEl) inputYEl.value = y;
            agendaModule.updateAdvancedSummary();
            if (pxDisplayEl && !inputXEl && !inputYEl) {
                pxDisplayEl.innerText = `Positie: X=${x}, Y=${y}`;
            }
        };

        const stopDrag = () => {
            // Cleanup FIRST (and unconditionally) so a throw bubbling out
            // of saveAgenda() below cannot strand the drag handler in a
            // half-state: a throw previously skipped both
            // `el.classList.remove('dragging')` (cursor stuck at
            // 'grabbing', columns stuck at opacity 0.85) and the four
            // removeEventListener calls (next mousedown then compounded
            // a fresh pair of mousemove/mouseup listeners on top of
            // the un-removed pair until reload). removeEventListener is
            // idempotent against unregistered listeners, so the always-
            // run path is safe even on re-entry (a stray second stopDrag
            // after the first has already cleaned up).
            el.classList.remove('dragging');
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup',   onMouseUp);
            document.removeEventListener('touchmove', onTouchMove);
            document.removeEventListener('touchend',  onTouchUp);

            // Nothing to persist if we weren't actually dragging (the
            // cleanup above already did its job on a re-entry).
            if (!dragging) return;
            dragging = false;

            // Persist at the canonical stop point (not on every
            // mousemove; the keystroke "input" handler is a separate
            // path that already persists on its own). Wrapped in
            // try/catch so a localStorage quota throw (or any other
            // save failure) is absorbed rather than bubbling up the
            // browser's mouseup handler chain.
            try {
                saveAgenda();
            } catch (e) {
                console.warn('saveAgenda failed at drag stop:', e);
            }
        };

        const onMouseMove = (e) => drag(e.clientX, e.clientY);
        const onMouseUp   = () => stopDrag();
        const onTouchMove = (ev) => {
            drag(ev.touches[0].clientX, ev.touches[0].clientY);
            ev.preventDefault();
        };
        const onTouchUp   = () => stopDrag();

        el.onmousedown = (e) => {
            if (e.target.contentEditable === 'true') return;
            startDrag(e.clientX, e.clientY);
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup',   onMouseUp);
        };

        // Touch support
        el.ontouchstart = (e) => {
            if (e.target.isContentEditable) return;
            startDrag(e.touches[0].clientX, e.touches[0].clientY);
            document.addEventListener('touchmove', onTouchMove, { passive: false });
            document.addEventListener('touchend',  onTouchUp);
            e.preventDefault();
        };
    }
};

// Auto-initialize when view is shown - handled by router
