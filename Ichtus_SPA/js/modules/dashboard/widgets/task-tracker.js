/**
 * Task Tracker Dashboard Widget — Live-linked to the Checklist App
 * Reads and mutates `appState.checklist` (via `checklistModule` & `/api/commandcenter/state`)
 * so toggling, adding, or deleting tasks stays in sync with the Checklist view and LAN clients.
 *
 * Namespace: window.dashboardWidgets.taskTracker
 */
window.dashboardWidgets = window.dashboardWidgets || {};
window.dashboardWidgets.taskTracker = (function () {
    const SELECTED_CL_KEY = 'ichtus_task_tracker_checklist_id';
    const RING_CIRCUMFERENCE = 2 * Math.PI * 16.5; // ~103.67

    let selectedChecklistId = '';
    let priorityMenuOpen = false;
    let selectorMenuOpen = false;
    let listenersBound = false;
    let initialFetchDone = false;

    function escapeHtml(str) {
        return String(str ?? '').replace(/[&<>"']/g, ch => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[ch]));
    }

    function getChecklists() {
        if (typeof appState === 'undefined' || !appState.checklist || !appState.checklist.presets) {
            return [];
        }
        const presetKey = appState.checklist.currentPreset || appState.checklist.preset || Object.keys(appState.checklist.presets)[0];
        const list = appState.checklist.presets[presetKey];
        return Array.isArray(list) ? list : [];
    }

    function getActiveChecklist() {
        const lists = getChecklists();
        if (lists.length === 0) return null;

        if (!selectedChecklistId) {
            try {
                selectedChecklistId = localStorage.getItem(SELECTED_CL_KEY) || '';
            } catch (e) {}
        }

        let cl = lists.find(c => c.id === selectedChecklistId);
        if (!cl && appState.checklist && appState.checklist.activeChecklistId) {
            cl = lists.find(c => c.id === appState.checklist.activeChecklistId);
        }
        if (!cl) {
            cl = lists[0];
        }
        if (cl) selectedChecklistId = cl.id;
        return cl;
    }

    function selectChecklist(checklistId, event) {
        if (event) event.stopPropagation();
        selectedChecklistId = checklistId || '';
        try { localStorage.setItem(SELECTED_CL_KEY, selectedChecklistId); } catch (e) {}
        priorityMenuOpen = false;
        selectorMenuOpen = false;
        renderAll();
    }

    function toggleSelectorMenu(event) {
        if (event) event.stopPropagation();
        priorityMenuOpen = false;
        selectorMenuOpen = !selectorMenuOpen;
        renderAll();
    }

    function formatDueLabel(item, checklistName) {
        if (!item) return checklistName || '';
        const dueBefore = Number(item.dueBefore || 0);
        const serviceTime = (typeof appState !== 'undefined' && appState.checklist && (appState.checklist.serviceTime || appState.checklist.startTime)) || '10:00';
        if (dueBefore > 0 && /^\d{1,2}:\d{2}$/.test(serviceTime)) {
            const [h, m] = serviceTime.split(':').map(Number);
            let totalMins = h * 60 + m - dueBefore;
            if (totalMins < 0) totalMins += 24 * 60;
            const hh = String(Math.floor(totalMins / 60) % 24).padStart(2, '0');
            const mm = String(totalMins % 60).padStart(2, '0');
            return `Deadline · ${hh}:${mm}${item.assignedTo ? ' · ' + item.assignedTo : ''}`;
        }
        if (item.assignedTo) {
            return `${checklistName || 'Checklist'} · ${item.assignedTo}`;
        }
        return checklistName || 'Checklist';
    }

    function bindListeners() {
        if (listenersBound) return;
        listenersBound = true;

        document.addEventListener('click', () => {
            if (priorityMenuOpen || selectorMenuOpen) {
                priorityMenuOpen = false;
                selectorMenuOpen = false;
                renderAll();
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && (priorityMenuOpen || selectorMenuOpen)) {
                priorityMenuOpen = false;
                selectorMenuOpen = false;
                renderAll();
            }
        });

        document.addEventListener('ws:commandCenter:state', () => {
            setTimeout(() => renderAll(), 30);
        });

        document.addEventListener('ichtus:checklist-updated', () => {
            renderAll();
        });
    }

    async function hydrateFromServer() {
        if (initialFetchDone) return;
        initialFetchDone = true;
        if (typeof checklistModule !== 'undefined' && typeof checklistModule._initCommandCenterSync === 'function') {
            checklistModule._initCommandCenterSync();
        } else {
            try {
                const resp = await fetch('/api/commandcenter/state', { cache: 'no-store' });
                if (resp.ok) {
                    const data = await resp.json();
                    if (data && data.presets && typeof appState !== 'undefined' && appState.checklist) {
                        appState.checklist.presets = data.presets;
                        if (data.currentPreset) appState.checklist.currentPreset = data.currentPreset;
                    }
                }
            } catch (e) {}
        }
        renderAll();
    }

    function init() {
        bindListeners();
        renderAll();
        hydrateFromServer();
    }

    function focusAddInput(btn) {
        const root = btn && btn.closest('.tt-shell');
        const input = root ? root.querySelector('.tt-add-input') : document.querySelector('.tt-add-input');
        if (input) input.focus();
    }

    function toggleTask(checklistId, itemId) {
        if (window.permissions && !window.permissions.guard('checklist', 'Taak afvinken')) return;
        if (typeof checklistModule !== 'undefined' && typeof checklistModule.toggleItemCheck === 'function') {
            checklistModule.toggleItemCheck(checklistId, itemId);
            renderAll();
            return;
        }
        const cl = getChecklists().find(c => c.id === checklistId);
        const item = cl && Array.isArray(cl.items) ? cl.items.find(i => i.id === itemId) : null;
        if (item) {
            item.completed = !item.completed;
            if (typeof saveChecklist === 'function') saveChecklist();
            renderAll();
        }
    }

    function deleteTask(checklistId, itemId, event) {
        if (event) event.stopPropagation();
        if (window.permissions && !window.permissions.guard('checklist', 'Taak verwijderen')) return;
        if (typeof checklistModule !== 'undefined' && typeof checklistModule.deleteItem === 'function') {
            checklistModule.deleteItem(checklistId, itemId);
            renderAll();
            return;
        }
        const cl = getChecklists().find(c => c.id === checklistId);
        if (cl && Array.isArray(cl.items)) {
            cl.items = cl.items.filter(i => i.id !== itemId);
            if (typeof saveChecklist === 'function') saveChecklist();
            renderAll();
        }
    }

    function handleAddTask(event) {
        event.preventDefault();
        if (window.permissions && !window.permissions.guard('checklist', 'Taak toevoegen')) return;
        const form = event.target;
        const input = form && form.querySelector('.tt-add-input');
        if (!input) return;
        const name = input.value.trim();
        if (!name) return;

        const cl = getActiveChecklist();
        if (!cl) return;

        if (!Array.isArray(cl.items)) cl.items = [];
        const presets = JSON.parse(JSON.stringify(appState.checklist.presets));
        const presetKey = appState.checklist.currentPreset || appState.checklist.preset || Object.keys(presets)[0];
        const targetCl = (presets[presetKey] || []).find(c => c.id === cl.id);
        if (!targetCl) return;
        if (!Array.isArray(targetCl.items)) targetCl.items = [];

        targetCl.items.push({
            id: 'itm_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
            name,
            completed: false,
            assignedTo: '',
            dueBefore: 0,
            tagIds: []
        });

        appState.checklist.presets = presets;
        input.value = '';

        if (typeof checklistModule !== 'undefined' && typeof checklistModule._syncChecklistState === 'function') {
            checklistModule._syncChecklistState();
        } else if (typeof saveChecklist === 'function') {
            saveChecklist();
        }
        renderAll();
    }

    function togglePriorityMenu(event) {
        if (event) event.stopPropagation();
        priorityMenuOpen = !priorityMenuOpen;
        renderAll();
    }

    function markPriorityDone(checklistId, itemId, event) {
        if (event) event.stopPropagation();
        priorityMenuOpen = false;
        toggleTask(checklistId, itemId);
    }

    function openInChecklist(checklistId, event) {
        if (event) event.stopPropagation();
        priorityMenuOpen = false;
        if (typeof appState !== 'undefined' && appState.checklist && checklistId) {
            appState.checklist.activeChecklistId = checklistId;
        }
        if (typeof router !== 'undefined' && typeof router.navigate === 'function') {
            router.navigate('checklist');
        }
    }

    function renderAll() {
        const roots = document.querySelectorAll('.task-tracker-widget');
        if (!roots || roots.length === 0) return;

        const checklists = getChecklists();
        const activeCl = getActiveChecklist();
        const items = activeCl && Array.isArray(activeCl.items) ? activeCl.items : [];

        const total = items.length;
        const done = items.filter(t => !!t.completed).length;
        const ratio = total > 0 ? done / total : 0;
        const offset = RING_CIRCUMFERENCE * (1 - ratio);

        const clIdEsc = activeCl ? escapeHtml(activeCl.id) : '';
        const clName = activeCl ? (activeCl.name || 'Checklist') : 'Checklist';

        const selectorHtml = checklists.length > 1
            ? `<div class="tt-dropdown${selectorMenuOpen ? ' open' : ''}" onclick="event.stopPropagation()">
                    <button type="button" class="tt-dropdown-trigger" aria-expanded="${selectorMenuOpen}" aria-haspopup="listbox" onclick="window.dashboardWidgets.taskTracker.toggleSelectorMenu(event)">
                        <span class="tt-dropdown-label">${escapeHtml(clName)}</span>
                        <svg class="tt-dropdown-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>
                    </button>
                    ${selectorMenuOpen ? `<div class="tt-dropdown-menu" role="listbox">
                        ${checklists.map(c => {
                            const isSel = activeCl && c.id === activeCl.id;
                            return `<button type="button" role="option" aria-selected="${isSel}" class="tt-dropdown-option${isSel ? ' selected' : ''}" onclick="window.dashboardWidgets.taskTracker.selectChecklist('${escapeHtml(c.id)}', event)">
                                <span>${escapeHtml(c.name || 'Checklist')}</span>
                                ${isSel ? '<svg class="tt-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>' : ''}
                            </button>`;
                        }).join('')}
                    </div>` : ''}
               </div>`
            : '';

        const checklistHtml = total === 0
            ? `<div class="tt-empty">${activeCl ? 'Geen punten in deze checklist. Voeg er een toe.' : 'Geen checklist gevonden. Maak er een aan in Checklists.'}</div>`
            : items.map(item => {
                const doneClass = item.completed ? ' is-done' : '';
                const itemIdEsc = escapeHtml(item.id);
                const itemTitle = item.name || item.text || item.title || 'Taak';
                return `
                    <div class="tt-task-row${doneClass}" role="listitem" onclick="window.dashboardWidgets.taskTracker.toggleTask('${clIdEsc}', '${itemIdEsc}')">
                        <span class="tt-checkbox" aria-hidden="true">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="20 6 9 17 4 12" />
                            </svg>
                        </span>
                        <span class="tt-task-title">${escapeHtml(itemTitle)}</span>
                        <button type="button" class="tt-task-del" title="Verwijder taak" aria-label="Verwijder taak" onclick="window.dashboardWidgets.taskTracker.deleteTask('${clIdEsc}', '${itemIdEsc}', event)">&times;</button>
                    </div>
                `;
            }).join('');

        // Next uncompleted item becomes the highlighted Priority / Next Up tile
        const nextOpenItem = items.find(i => !i.completed) || null;
        let priorityHtml = '';
        if (!activeCl) {
            priorityHtml = `
                <button type="button" class="tt-pin-empty" onclick="window.dashboardWidgets.taskTracker.openInChecklist('', event)">
                    Open Checklists app →
                </button>
            `;
        } else if (!nextOpenItem && total > 0) {
            priorityHtml = `
                <article class="tt-priority-tile is-done">
                    <div class="tt-priority-top">
                        <div class="tt-priority-status">
                            <span class="tt-priority-dot" aria-hidden="true"></span>
                            <span>Voltooid</span>
                        </div>
                    </div>
                    <div class="tt-priority-body">
                        <h3 class="tt-priority-title" style="text-decoration:none;opacity:1;">Alle ${total} punten afgevinkt!</h3>
                        <p class="tt-priority-due">${escapeHtml(clName)}</p>
                    </div>
                </article>
            `;
        } else if (nextOpenItem) {
            const pIdEsc = escapeHtml(nextOpenItem.id);
            const pTitle = nextOpenItem.name || nextOpenItem.text || nextOpenItem.title || 'Taak';
            const pDue = formatDueLabel(nextOpenItem, clName);
            const menuHtml = priorityMenuOpen
                ? `
                    <div class="tt-priority-menu" role="menu" onclick="event.stopPropagation()">
                        <button type="button" role="menuitem" class="tt-menu-item" onclick="window.dashboardWidgets.taskTracker.markPriorityDone('${clIdEsc}', '${pIdEsc}', event)">
                            <span>Markeer klaar</span>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <polyline points="20 6 9 17 4 12" />
                            </svg>
                        </button>
                        <button type="button" role="menuitem" class="tt-menu-item" onclick="window.dashboardWidgets.taskTracker.openInChecklist('${clIdEsc}', event)">
                            <span>Open Checklist</span>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
                            </svg>
                        </button>
                    </div>
                `
                : '';

            priorityHtml = `
                <article class="tt-priority-tile">
                    ${menuHtml}
                    <div class="tt-priority-top">
                        <div class="tt-priority-status">
                            <span class="tt-priority-dot" aria-hidden="true"></span>
                            <span>Volgende taak</span>
                        </div>
                        <button type="button" class="tt-priority-more" aria-label="Acties" aria-expanded="${priorityMenuOpen}" onclick="window.dashboardWidgets.taskTracker.togglePriorityMenu(event)">
                            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <circle cx="5" cy="12" r="1.8" />
                                <circle cx="12" cy="12" r="1.8" />
                                <circle cx="19" cy="12" r="1.8" />
                            </svg>
                        </button>
                    </div>
                    <div class="tt-priority-body">
                        <h3 class="tt-priority-title">${escapeHtml(pTitle)}</h3>
                        <p class="tt-priority-due">${escapeHtml(pDue)}</p>
                    </div>
                </article>
            `;
        }

        roots.forEach(root => {
            const existingInput = root.querySelector('.tt-add-input');
            const draftVal = existingInput ? existingInput.value : '';
            const wasFocused = existingInput && document.activeElement === existingInput;

            root.innerHTML = `
                <div class="tt-shell">
                    <header class="tt-header">
                        <div class="tt-title-group">
                            <h2 class="tt-title">Task Tracker</h2>
                            ${selectorHtml}
                        </div>
                        <div class="tt-header-actions">
                            <div class="tt-ring-wrap" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" title="Voltooide taken">
                                <svg class="tt-ring-svg" viewBox="0 0 40 40" aria-hidden="true">
                                    <circle cx="20" cy="20" r="16.5" fill="none" stroke="#27272a" stroke-width="2.5" />
                                    <circle class="tt-ring-arc" cx="20" cy="20" r="16.5" fill="none" stroke="#f47920" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" />
                                </svg>
                                <span class="tt-ring-label">${done}/${total}</span>
                            </div>
                            <button type="button" class="tt-quick-add" title="Taak toevoegen" aria-label="Nieuwe taak toevoegen" onclick="event.stopPropagation(); window.dashboardWidgets.taskTracker.focusAddInput(this)">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                                    <path d="M12 5v14M5 12h14" />
                                </svg>
                            </button>
                        </div>
                    </header>

                    <div class="tt-checklist" role="list">
                        ${checklistHtml}
                    </div>

                    <form class="tt-add-form" onsubmit="window.dashboardWidgets.taskTracker.handleAddTask(event)">
                        <div class="tt-add-input-wrap">
                            <input type="text" class="tt-add-input" placeholder="Nieuwe taak toevoegen..." autocomplete="off" aria-label="Nieuwe taak" ${activeCl ? '' : 'disabled'} />
                        </div>
                        <button type="submit" class="tt-add-btn" ${activeCl ? '' : 'disabled'}>Add</button>
                    </form>

                    <div class="tt-priority-wrap">
                        ${priorityHtml}
                    </div>
                </div>
            `;

            if (draftVal || wasFocused) {
                const newInput = root.querySelector('.tt-add-input');
                if (newInput) {
                    newInput.value = draftVal;
                    if (wasFocused) newInput.focus();
                }
            }
        });
    }

    return {
        init,
        selectChecklist,
        toggleSelectorMenu,
        focusAddInput,
        toggleTask,
        deleteTask,
        handleAddTask,
        togglePriorityMenu,
        markPriorityDone,
        openInChecklist,
        renderAll
    };
})();
