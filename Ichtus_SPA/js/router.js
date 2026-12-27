// SPA Router for Ichtus Workspace
const router = {
    currentView: null,
    initialized: false,

    init() {
        if (this.initialized) return;
        this.initialized = true;

        // Sidebar mobile hamburger handling is now in assets/js/sidebar.js

        // Handle initial hash or default view
        const hash = window.location.hash.replace('#', '');
        const initialView = (hash && ['agenda', 'checklist', 'patchbay', 'analytics', 'setlist', 'dashboard', 'ndi', 'settings', 'stagebuilder', 'songidassigner', 'integration', 'profile'].includes(hash)) ? hash : 'dashboard';
        
        this.navigate(initialView);
        
        window.addEventListener('hashchange', () => {
            const hash = window.location.hash.replace('#', '');
            const view = (hash && ['agenda', 'checklist', 'patchbay', 'analytics', 'setlist', 'dashboard', 'ndi', 'settings', 'stagebuilder', 'songidassigner', 'integration', 'profile'].includes(hash)) ? hash : 'dashboard';
            if (view !== this.currentView) {
                this.navigate(view, false);
            }
        });
    },

    navigate(view, updateHash = true) {
        // Skip if already on this view and not forcing navigation
        if (view === this.currentView && updateHash === false) return;

        // Clean up Patchbay sidebar when navigating away
        if (this.currentView === 'patchbay') {
            const pbSidebar = document.getElementById('pb-sidebar');
            if (pbSidebar) pbSidebar.classList.remove('open');
            document.body.classList.remove('pb-sidebar-open');
        }

        // Clean up Analytics module when navigating away (stops polling)
        if (this.currentView === 'analytics' && typeof analyticsModule !== 'undefined' && analyticsModule.cleanup) {
            analyticsModule.cleanup();
        }

        // Clean up Checklist module when navigating away (stops timer interval)
        if (this.currentView === 'checklist' && typeof checklistModule !== 'undefined' && checklistModule.cleanup) {
            checklistModule.cleanup();
        }        // Clean up NDI module when navigating away
        if (this.currentView === 'ndi' && typeof ndiModule !== 'undefined' && ndiModule.cleanup) {
            ndiModule.cleanup();
        }

        // Clean up WorshipTools services module when navigating away (stops poll timer)
        if (this.currentView === 'setlist' && typeof wtServicesModule !== 'undefined' && wtServicesModule.cleanup) {
            wtServicesModule.cleanup();
        }

        // Clean up Stage Builder module when navigating away (frees document-level
        // drag/move listeners and clears any in-progress freeform drag).
        if (this.currentView === 'stagebuilder' && typeof stagebuilderModule !== 'undefined' && stagebuilderModule.cleanup) {
            stagebuilderModule.cleanup();
        }

        // Clean up Settings module when navigating away (stops status poll interval)
        if (this.currentView === 'settings' && typeof settingsModule !== 'undefined' && settingsModule.cleanup) {
            settingsModule.cleanup();
        }

        // Hide all views
        document.querySelectorAll('.app-view').forEach(v => v.classList.remove('active'));

        // Show target view
        const targetView = document.getElementById(`view-${view}`);
        if (targetView) {
            targetView.classList.remove('hidden');
            targetView.classList.add('active');
        }

        // Update sidebar active state (keep Settings gear active for both settings & integration)
        const navView = (view === 'integration') ? 'settings' : view;
        document.querySelectorAll('.sidebar-menu li').forEach(li => {
            li.classList.remove('active');
            if (li.dataset.view === navView) {
                li.classList.add('active');
            }
        });

        this.currentView = view;

        // Open/close the dual-panel Settings sub-sidebar
        this._syncSettingsDrawer(view);

        // Remove legacy Integraties/Instellingen top tabs (now in Settings sub-sidebar)
        this._renderIntegrationTabs();

        // Update URL hash (only if not already on correct hash)
        if (updateHash && window.location.hash !== `#${view}`) {
            window.location.hash = view;
        }

        // Initialize module for the view
        if (view === 'agenda' && typeof agendaModule !== 'undefined') {
            agendaModule.init();
        } else if (view === 'checklist' && typeof checklistModule !== 'undefined') {
            checklistModule.init();
        } else if (view === 'patchbay' && typeof patchbayModule !== 'undefined') {
            patchbayModule.init();
        } else if (view === 'analytics' && typeof analyticsModule !== 'undefined') {
            analyticsModule.init();
        } else if (view === 'setlist' && typeof setlistModule !== 'undefined') {
            setlistModule.init();
            if (typeof wtServicesModule !== 'undefined') wtServicesModule.init();
        } else if (view === 'dashboard' && typeof dashboardModule !== 'undefined') {
            dashboardModule.init();
        } else if (view === 'ndi' && typeof ndiModule !== 'undefined') {
            ndiModule.init();
        } else if (view === 'settings' && typeof settingsModule !== 'undefined') {
            settingsModule.init();
        } else if (view === 'stagebuilder' && typeof stagebuilderModule !== 'undefined') {
            stagebuilderModule.init();
        } else if (view === 'songidassigner' && typeof songidassignerModule !== 'undefined') {
            songidassignerModule.init();
        } else if (view === 'integration' && typeof integrationModule !== 'undefined') {
            integrationModule.init();
        } else if (view === 'profile' && typeof authModule !== 'undefined') {
            authModule.renderProfileView();
        }

        // Apply member read-only / feature locks for the active view
        if (typeof permissions !== 'undefined' && typeof permissions.applyViewLock === 'function') {
            permissions.applyViewLock(view);
        }
    }
};

// =============================================================================
//  VIEW-ACTIVE HELPERS
//  Cheap O(1) checks used by long-running setIntervals across the app so they
//  no-op when their view isn't on screen. all five return false on a fresh
//  load (currentView is null until router.init completes).
// =============================================================================
router.isDashboardActive  = () => router.currentView === 'dashboard';
router.isChecklistActive  = () => router.currentView === 'checklist';
router.isAnalyticsActive  = () => router.currentView === 'analytics';
router.isNdiActive        = () => router.currentView === 'ndi';
router.isSettingsActive   = () => router.currentView === 'settings';
router.isAgendaActive     = () => router.currentView === 'agenda';
router.isPatchbayActive   = () => router.currentView === 'patchbay';
router.isSetlistActive    = () => router.currentView === 'setlist';
router.isWtServicesActive = () => router.currentView === 'setlist';
router.isStageBuilderActive = () => router.currentView === 'stagebuilder';
router.isSongIdAssignerActive = () => router.currentView === 'songidassigner';
router.isIntegrationActive  = () => router.currentView === 'integration';

router._syncSettingsDrawer = (view) => {
    const isSettingsArea = (view === 'settings' || view === 'integration');
    const sidebar = document.getElementById('ichtus-sidebar');

    if (isSettingsArea) {
        document.body.classList.add('settings-drawer-open');
        if (sidebar) sidebar.classList.add('collapsed');
        document.body.classList.add('sidebar-collapsed');

        const activeTab = (view === 'integration')
            ? 'integration'
            : ((typeof settingsModule !== 'undefined' && settingsModule.activeSection) || 'appearance');

        document.querySelectorAll('#settings-sub-sidebar [data-settings-tab]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.settingsTab === activeTab);
        });
    } else {
        document.body.classList.remove('settings-drawer-open');
        const savedCollapsed = localStorage.getItem('ichtus_sidebar_collapsed') === 'true';
        if (sidebar) sidebar.classList.toggle('collapsed', savedCollapsed);
        document.body.classList.toggle('sidebar-collapsed', savedCollapsed);
    }
};

// Legacy top tab switcher removed — Integraties now lives inside the Settings sub-sidebar.
router._renderIntegrationTabs = () => {
    document.querySelectorAll('.integration-tabs').forEach(el => el.remove());
};

// Initialize router when DOM is ready
document.addEventListener('DOMContentLoaded', () => router.init());