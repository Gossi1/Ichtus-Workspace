/* ==========================================================================
   ICHTUS WORKSPACE — MEMBER FEATURE PERMISSIONS & VIEW-ONLY RESTRICTIONS
   Central registry for feature keys, packages, read-only view banners,
   action locking, and real-time permission refresh.
   ========================================================================== */

const permissions = (() => {
    const FEATURES = [
        {
            key: 'stagebuilder',
            label: 'Stage Builder',
            desc: 'X32 channel recall, standaard strips, Doop Mic & library opslaan',
            views: ['stagebuilder'],
        },
        {
            key: 'mic_monitor',
            label: 'Mic / IEM Monitor',
            desc: 'Microfoon/IEM toewijzingen, roster en hardware-configuratie wijzigen',
            views: [],
        },
        {
            key: 'patchbay',
            label: 'Patchbay',
            desc: 'Nodes, kabels, mappen en canvassen bewerken en opslaan',
            views: ['patchbay'],
        },
        {
            key: 'checklist',
            label: 'Command Center / Checklist',
            desc: 'Taken afvinken, presets beheren, broadcasts sturen en archiveren',
            views: ['checklist'],
        },
        {
            key: 'setlist',
            label: 'Setlist & WorshipTools',
            desc: 'Templates opslaan, songs hernoemen en WorshipTools synchroniseren',
            views: ['setlist'],
        },
        {
            key: 'propresenter',
            label: 'ProPresenter Bediening',
            desc: 'Slides triggeren, lagen wissen en timers starten/stoppen',
            views: [],
        },
        {
            key: 'agenda',
            label: 'Agenda Maker',
            desc: 'Teksten bewerken, template uploaden, overlay verplaatsen en PNG exporteren',
            views: ['agenda'],
        },
        {
            key: 'songidassigner',
            label: 'Song ID Assigner',
            desc: 'Song IDs toekennen, opslaan en bibliotheekpad wijzigen',
            views: ['songidassigner'],
        },
        {
            key: 'ndi',
            label: 'NDI Monitor',
            desc: 'NDI previews starten en bedienen',
            views: ['ndi'],
        },
        {
            key: 'integrations',
            label: 'Integraties & Systeem',
            desc: 'WorshipTools/ProPresenter koppelingen, server herstart en app-updates',
            views: ['integration'],
        },
    ];

    const FEATURE_MAP = Object.fromEntries(FEATURES.map(f => [f.key, f]));

    const PACKAGES = {
        full: {
            id: 'full',
            label: 'Volledig Pakket',
            shortLabel: 'Volledig',
            description: 'Toegang tot alle functies en acties (behalve accountbeheer)',
            features: FEATURES.map(f => f.key),
        },
        audio: {
            id: 'audio',
            label: 'Geluid / Audio',
            shortLabel: 'Audio',
            description: 'Stage Builder, Mic/IEM Monitor, Patchbay en Checklist',
            features: ['stagebuilder', 'mic_monitor', 'patchbay', 'checklist'],
        },
        beamer: {
            id: 'beamer',
            label: 'Beamer / Media',
            shortLabel: 'Beamer',
            description: 'Setlist, ProPresenter, Agenda Maker, Song ID Assigner, NDI en Checklist',
            features: ['setlist', 'propresenter', 'agenda', 'songidassigner', 'ndi', 'checklist'],
        },
        worship: {
            id: 'worship',
            label: 'Worship Team',
            shortLabel: 'Worship',
            description: 'Setlist, Checklist en Agenda Maker',
            features: ['setlist', 'checklist', 'agenda'],
        },
        viewer: {
            id: 'viewer',
            label: 'Alleen Lezen (Viewer)',
            shortLabel: 'Alleen lezen',
            description: 'Kan alle modules openen en bekijken, maar geen acties uitvoeren',
            features: [],
        },
        custom: {
            id: 'custom',
            label: 'Aangepast Pakket',
            shortLabel: 'Aangepast',
            description: 'Handmatig gekozen combinatie van functies',
            features: [],
        },
    };

    const VIEW_TO_FEATURE = {
        stagebuilder: 'stagebuilder',
        patchbay: 'patchbay',
        checklist: 'checklist',
        setlist: 'setlist',
        agenda: 'agenda',
        songidassigner: 'songidassigner',
        ndi: 'ndi',
        integration: 'integrations',
    };

    const LOCK_SVG =
        '<svg class="perm-lock-svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>' +
            '<path d="M7 11V7a5 5 0 0 1 10 0v4"></path>' +
        '</svg>';

    function getUser() {
        if (typeof window.authModule !== 'undefined' && typeof window.authModule.getCurrentUser === 'function') {
            return window.authModule.getCurrentUser();
        }
        return null;
    }

    function isAdmin(userOverride) {
        const u = userOverride !== undefined ? userOverride : getUser();
        return !!(u && u.role === 'admin');
    }

    function getFeatureLabel(featureKey) {
        return (FEATURE_MAP[featureKey] && FEATURE_MAP[featureKey].label) || featureKey;
    }

    function buildPermissionsForPackage(pkgId) {
        const pkg = PACKAGES[pkgId] || PACKAGES.full;
        const allowedSet = new Set(pkg.features);
        const map = {};
        FEATURES.forEach(f => {
            map[f.key] = allowedSet.has(f.key);
        });
        return map;
    }

    function detectPackageFromPermissions(perms) {
        if (!perms || typeof perms !== 'object') return 'full';
        const presets = ['full', 'audio', 'beamer', 'worship', 'viewer'];
        for (const id of presets) {
            const expected = buildPermissionsForPackage(id);
            const matches = FEATURES.every(f => !!perms[f.key] === !!expected[f.key]);
            if (matches) return id;
        }
        return 'custom';
    }

    function countEnabledFeatures(user) {
        if (!user) return FEATURES.length;
        if (user.role === 'admin') return FEATURES.length;
        if (!user.permissions || typeof user.permissions !== 'object') {
            return (!user.package || user.package === 'full') ? FEATURES.length : 0;
        }
        return FEATURES.reduce((acc, f) => acc + (user.permissions[f.key] ? 1 : 0), 0);
    }

    function getPackageLabel(user) {
        if (!user) return '';
        if (user.role === 'admin') return 'Admin (Alles)';
        const pkgId = user.package || detectPackageFromPermissions(user.permissions);
        if (pkgId === 'custom') {
            return `Aangepast (${countEnabledFeatures(user)}/${FEATURES.length})`;
        }
        return (PACKAGES[pkgId] && PACKAGES[pkgId].shortLabel) || 'Volledig';
    }

    function getPackageFullLabel(user) {
        if (!user) return '';
        if (user.role === 'admin') return 'Admin — Volledige toegang';
        const pkgId = user.package || detectPackageFromPermissions(user.permissions);
        if (pkgId === 'custom') {
            return `Aangepast Pakket (${countEnabledFeatures(user)}/${FEATURES.length} functies)`;
        }
        return (PACKAGES[pkgId] && PACKAGES[pkgId].label) || 'Volledig Pakket';
    }

    function getPackageBadgeClass(user) {
        if (!user) return 'pkg-full';
        if (user.role === 'admin') return 'pkg-admin';
        const pkgId = user.package || detectPackageFromPermissions(user.permissions);
        return `pkg-${PACKAGES[pkgId] ? pkgId : 'custom'}`;
    }

    function can(featureKey, userOverride) {
        const u = userOverride !== undefined ? userOverride : getUser();
        if (!u) return true; // Auth gate covers unauthenticated state
        if (u.role === 'admin') return true;
        if (u.permissions && typeof u.permissions === 'object') {
            if (Object.prototype.hasOwnProperty.call(u.permissions, featureKey)) {
                return !!u.permissions[featureKey];
            }
        }
        if (!u.package || u.package === 'full') return true;
        return false;
    }

    let _toastTimer = null;
    function showRestrictedToast(featureKey, actionLabel) {
        const featLabel = getFeatureLabel(featureKey);
        const message = actionLabel
            ? `Alleen lezen — "${actionLabel}" is vergrendeld (${featLabel} zit niet in jouw pakket).`
            : `Alleen lezen — ${featLabel} zit niet in jouw pakket.`;

        let toast = document.getElementById('ichtus-perm-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'ichtus-perm-toast';
            toast.className = 'ichtus-perm-toast';
            toast.setAttribute('role', 'status');
            toast.setAttribute('aria-live', 'polite');
            toast.innerHTML = LOCK_SVG + '<span class="ichtus-perm-toast-msg"></span>';
            document.body.appendChild(toast);
        }
        const msgEl = toast.querySelector('.ichtus-perm-toast-msg');
        if (msgEl) msgEl.textContent = message;
        toast.classList.add('visible');
        clearTimeout(_toastTimer);
        _toastTimer = setTimeout(() => toast.classList.remove('visible'), 3000);
    }

    function guard(featureKey, actionLabel) {
        if (can(featureKey)) return true;
        showRestrictedToast(featureKey, actionLabel);
        return false;
    }

    function applyElementLocks(rootEl) {
        const scope = rootEl || document;
        const els = scope.querySelectorAll('[data-requires-feature]');
        els.forEach(el => {
            const feat = el.getAttribute('data-requires-feature');
            if (!feat) return;
            const allowed = can(feat);
            const isFormCtrl = el.matches('button, input, select, textarea, fieldset');

            if (!allowed) {
                if (el.getAttribute('data-feature-locked') !== 'true') {
                    if (el.hasAttribute('title')) {
                        el.setAttribute('data-perm-orig-title', el.getAttribute('title'));
                    }
                    if (isFormCtrl) {
                        el.setAttribute('data-perm-orig-disabled', el.disabled ? '1' : '0');
                    }
                }
                el.setAttribute('data-feature-locked', 'true');
                el.setAttribute('aria-disabled', 'true');
                el.classList.add('is-feature-locked');
                el.setAttribute('title', `Alleen lezen — ${getFeatureLabel(feat)} zit niet in jouw pakket`);
                if (isFormCtrl) {
                    el.disabled = true;
                }
            } else if (el.getAttribute('data-feature-locked') === 'true') {
                el.removeAttribute('data-feature-locked');
                el.removeAttribute('aria-disabled');
                el.classList.remove('is-feature-locked');
                if (el.hasAttribute('data-perm-orig-title')) {
                    el.setAttribute('title', el.getAttribute('data-perm-orig-title'));
                    el.removeAttribute('data-perm-orig-title');
                } else {
                    el.removeAttribute('title');
                }
                if (isFormCtrl) {
                    const wasDisabled = el.getAttribute('data-perm-orig-disabled') === '1';
                    el.disabled = wasDisabled;
                    el.removeAttribute('data-perm-orig-disabled');
                }
            }
        });
    }

    function applyViewLock(viewName) {
        const feat = VIEW_TO_FEATURE[viewName];
        if (!feat) {
            applyElementLocks(document);
            return;
        }
        const viewEl = document.getElementById(`view-${viewName}`);
        if (!viewEl) return;

        const allowed = can(feat);
        viewEl.classList.toggle('view-readonly', !allowed);
        viewEl.dataset.readonlyFeature = allowed ? '' : feat;

        let banner = viewEl.querySelector(':scope > .ichtus-readonly-banner');
        if (!allowed) {
            if (!banner) {
                banner = document.createElement('div');
                banner.className = 'ichtus-readonly-banner';
                banner.setAttribute('role', 'status');
                banner.innerHTML =
                    '<span class="ichtus-readonly-banner-icon">' + LOCK_SVG + '</span>' +
                    '<div class="ichtus-readonly-banner-text">' +
                        '<strong>Alleen lezen</strong>' +
                        '<span class="ichtus-readonly-banner-desc"></span>' +
                    '</div>' +
                    '<span class="ichtus-readonly-banner-pill"></span>';
                viewEl.insertBefore(banner, viewEl.firstChild);
            }
            const descEl = banner.querySelector('.ichtus-readonly-banner-desc');
            const pillEl = banner.querySelector('.ichtus-readonly-banner-pill');
            if (descEl) {
                descEl.textContent = `Je kunt ${getFeatureLabel(feat)} bekijken, maar acties zijn vergrendeld voor jouw pakket.`;
            }
            if (pillEl) {
                pillEl.textContent = getPackageLabel(getUser());
            }
        } else if (banner) {
            banner.remove();
        }

        applyElementLocks(document);
    }

    function applyAllLocks() {
        Object.keys(VIEW_TO_FEATURE).forEach(v => applyViewLock(v));
        applyElementLocks(document);
        document.dispatchEvent(new CustomEvent('ichtus:permissions-changed', {
            detail: { user: getUser() },
        }));
    }

    // Global capture guard for locked elements (even non-button wrappers)
    document.addEventListener('click', (e) => {
        const locked = e.target && e.target.closest ? e.target.closest('[data-feature-locked="true"]') : null;
        if (!locked) return;
        e.preventDefault();
        e.stopPropagation();
        const feat = locked.getAttribute('data-requires-feature') || '';
        showRestrictedToast(feat);
    }, true);

    return {
        FEATURES,
        FEATURE_MAP,
        PACKAGES,
        VIEW_TO_FEATURE,
        getUser,
        isAdmin,
        can,
        guard,
        showRestrictedToast,
        getFeatureLabel,
        buildPermissionsForPackage,
        detectPackageFromPermissions,
        countEnabledFeatures,
        getPackageLabel,
        getPackageFullLabel,
        getPackageBadgeClass,
        applyElementLocks,
        applyViewLock,
        applyAllLocks,
    };
})();

window.permissions = permissions;
