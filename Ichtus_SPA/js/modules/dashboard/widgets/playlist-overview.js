/**
 * Playlist Overview Widget Module
 * 
 * Shows the full playlist structure: presentation names, headers,
 * and announcements without individual slides.
 * 
 * Namespace: window.dashboardWidgets.playlistOverview
 */
window.dashboardWidgets = window.dashboardWidgets || {};
window.dashboardWidgets.playlistOverview = {

    _isFetchingOverview: false,
    _isFetchingOverviewSlides: false,
    _playlistOverviewLastSlideIdx: null,

    _proFetchSafe(endpoint, options = {}) {
        if (typeof this._proFetch === 'function') {
            return this._proFetch(endpoint, options);
        }
        if (window.dashboardWidgets?.propresenter?._proFetch) {
            return window.dashboardWidgets.propresenter._proFetch(endpoint, options);
        }
        const baseUrl = this._getProPresenterBaseUrl();
        const clean = endpoint.startsWith('/') ? endpoint : '/' + endpoint;
        return fetch(`${baseUrl}${clean}`, options);
    },

    _loadPlaylistOverview() {
        document.querySelectorAll('.widget-card[data-widget-id="playlist-overview"]').forEach(el => {
            this._fetchPlaylistOverview(el);
        });
    },

    _refreshPlaylistOverview(btn) {
        const widgetEl = btn.closest('.widget-card');
        if (widgetEl) this._fetchPlaylistOverview(widgetEl);
    },

    _startPlaylistOverviewPolling() {
        this._stopPlaylistOverviewPolling();
        this._loadPlaylistOverview();
        this._playlistOverviewInterval = setInterval(() => {
            if (!router.isDashboardActive()) return;
            this._loadPlaylistOverview();
        }, 10000);
    },

    _stopPlaylistOverviewPolling() {
        if (this._playlistOverviewInterval) {
            clearInterval(this._playlistOverviewInterval);
            this._playlistOverviewInterval = null;
        }
    },

    _fetchPlaylistOverview(widgetEl) {
        if (this._isFetchingOverview) return;
        this._isFetchingOverview = true;
        const container = widgetEl.querySelector('#playlist-overview-container') || widgetEl.querySelector('.widget-body-inner') || widgetEl.querySelector('.widget-body') || widgetEl;

        this._proFetchSafe('/v1/playlist/active', { headers: { 'Accept': 'application/json' } })
            .then(r => r.json())
            .then(activeData => {
                const pres = activeData?.presentation;
                const ann = activeData?.announcements;

                const playlists = [];
                let activeItemIds = [];
                const hasActivePresentation = !!pres?.item?.uuid;

                if (pres?.playlist?.uuid) {
                    playlists.push({ uuid: pres.playlist.uuid, name: pres.playlist.name || '', branch: 'presentation' });
                    if (pres?.item?.uuid) activeItemIds.push(pres.item.uuid);
                }
                if (ann?.playlist?.uuid) {
                    if (!playlists.find(p => p.uuid === ann.playlist.uuid)) {
                        playlists.push({ uuid: ann.playlist.uuid, name: ann.playlist.name || '', branch: 'announcements' });
                    }
                    if (ann?.item?.uuid && !hasActivePresentation && !activeItemIds.includes(ann.item.uuid)) {
                        activeItemIds.push(ann.item.uuid);
                    }
                }

                if (!playlists.length) {
                    if (!container.querySelector('.sl-shell')) {
                        this._renderEmptySetlist(container, 'Geen actieve playlist', 'Start een playlist in ProPresenter');
                    }
                    return;
                }

                const fetches = playlists.map(pl =>
                    this._proFetchSafe(`/v1/playlist/${pl.uuid}`, { headers: { 'Accept': 'application/json' } })
                        .then(r => r.json())
                        .then(data => ({ ...data, uuid: pl.uuid, branch: pl.branch, playlistName: pl.name, activeItemIds }))
                );

                return Promise.all(fetches)
                    .then(results => {
                        this._renderPlaylistOverview(container, results);
                    })
                    .catch(() => {
                        if (!container.querySelector('.sl-shell')) {
                            this._renderEmptySetlist(container, 'Fout bij ophalen playlist', 'Controleer de ProPresenter verbinding');
                        }
                    });
            })
            .catch(() => {
                if (!container.querySelector('.sl-shell')) {
                    this._renderEmptySetlist(container, 'ProPresenter offline', 'Verbind via Integraties of herlaad');
                }
            })
            .finally(() => {
                this._isFetchingOverview = false;
            });
    },

    _renderEmptySetlist(container, title, subtitle) {
        const esc = s => (typeof setlistModule !== 'undefined' && setlistModule.escapeHtml)
            ? setlistModule.escapeHtml(s)
            : String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        container.innerHTML = `
            <div class="sl-shell">
                <header class="sl-header">
                    <div class="sl-header-left">
                        <h2 class="sl-title">Setlist</h2>
                        <p class="sl-subtitle">${esc(title)}</p>
                    </div>
                    <div class="sl-header-actions">
                        <div class="sl-ring" title="Voortgang">
                            <svg viewBox="0 0 40 40" aria-hidden="true">
                                <circle class="sl-ring-track" cx="20" cy="20" r="17" />
                                <circle class="sl-ring-fill" cx="20" cy="20" r="17" stroke-dasharray="106.81" stroke-dashoffset="106.81" />
                            </svg>
                            <span class="sl-ring-label">0/0</span>
                        </div>
                        <button type="button" class="sl-icon-btn" title="Verversen" aria-label="Verversen" onclick="event.stopPropagation(); window.dashboardWidgets.playlistOverview._refreshPlaylistOverview(this)">&#x21bb;</button>
                    </div>
                </header>
                <div class="sl-empty-state">
                    <div class="sl-empty-title">${esc(title)}</div>
                    <div class="sl-empty-sub">${esc(subtitle)}</div>
                </div>
                <footer class="sl-footer">
                    <span class="sl-footer-stats">0 items</span>
                    <button type="button" class="sl-open-btn" onclick="if(typeof router!=='undefined') router.navigate('setlist')">Open Setlist →</button>
                </footer>
            </div>
        `;
    },

    _stepPlaylistItem(delta, btn) {
        const list = this._lastFlatItems || [];
        if (list.length === 0) return;
        const cur = typeof this._lastActiveFlatIdx === 'number' && this._lastActiveFlatIdx >= 0 ? this._lastActiveFlatIdx : 0;
        const nextIdx = Math.max(0, Math.min(list.length - 1, cur + delta));
        const target = list[nextIdx];
        if (!target || !target.playlistUuid) return;
        this._triggerPlaylistItem(target.playlistUuid, target.rawIndex, btn);
    },

    _renderPlaylistOverview(container, playlists) {
        const esc = s => (typeof setlistModule !== 'undefined' && setlistModule.escapeHtml)
            ? setlistModule.escapeHtml(s)
            : String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

        const flatItems = [];
        const renderNodes = [];
        let primaryPlaylistName = '';

        playlists.forEach((playlist) => {
            if (!primaryPlaylistName && playlist.playlistName) {
                primaryPlaylistName = playlist.playlistName;
            }
            const items = playlist.data?.items || playlist.items || [];
            let currentSection = '';
            items.forEach((item, rawIndex) => {
                const isHeader = item.type === 'header';
                const itemName = item.id?.name || item.name || '';
                if (isHeader) {
                    currentSection = itemName;
                    let dotColor = 'var(--ichtus-orange, #f47920)';
                    if (item.header_color) {
                        const r = Math.round((item.header_color.red || 0) * 255);
                        const g = Math.round((item.header_color.green || 0) * 255);
                        const b = Math.round((item.header_color.blue || 0) * 255);
                        if (r + g + b > 30) {
                            dotColor = `rgb(${r}, ${g}, ${b})`;
                        }
                    }
                    renderNodes.push({ kind: 'header', name: itemName, dotColor });
                    return;
                }
                const itemUuid = item.id?.uuid || item.uuid || '';
                const isActive = Boolean(itemUuid && playlist.activeItemIds?.includes(itemUuid));
                const presUuid = item.presentation_info?.presentation_uuid || item.target_uuid || '';
                const entry = {
                    kind: 'item',
                    displayIndex: flatItems.length + 1,
                    playlistUuid: playlist.uuid || playlist.id?.uuid || '',
                    rawIndex,
                    name: itemName || 'Untitled',
                    section: currentSection,
                    isActive,
                    presUuid
                };
                flatItems.push(entry);
                renderNodes.push(entry);
            });
        });

        this._lastFlatItems = flatItems;
        const totalItems = flatItems.length;
        if (totalItems === 0) {
            this._renderEmptySetlist(container, primaryPlaylistName || 'Lege playlist', 'Geen items in de actieve playlist');
            return;
        }

        let activeFlatIdx = flatItems.findIndex(it => it.isActive);
        const hasLiveActive = activeFlatIdx >= 0;
        if (activeFlatIdx < 0) activeFlatIdx = 0;
        this._lastActiveFlatIdx = activeFlatIdx;

        const current = flatItems[activeFlatIdx];
        const circumference = 2 * Math.PI * 17; // ~106.81
        const fraction = (activeFlatIdx + 1) / totalItems;
        const dashOffset = (circumference * (1 - fraction)).toFixed(2);

        let activeSlideText = '';
        if (hasLiveActive && current.presUuid && this._playlistOverviewSlidesData && this._playlistOverviewLastPresUuid === current.presUuid) {
            const slideNum = (this._proPresenterCurrentSlideIdx ?? 0) + 1;
            activeSlideText = `Slide ${slideNum}/${this._playlistOverviewSlidesData.length}`;
        }

        const metaParts = [];
        if (current.section) metaParts.push(current.section);
        if (activeSlideText) metaParts.push(activeSlideText);
        else metaParts.push(`Item ${activeFlatIdx + 1} van ${totalItems}`);
        const spotlightMeta = metaParts.join(' · ');

        const rowsHtml = renderNodes.map((node) => {
            if (node.kind === 'header') {
                return `
                    <div class="sl-section-divider" aria-hidden="true">
                        <span class="sl-section-dot" style="background:${node.dotColor};"></span>
                        <span class="sl-section-label">${esc(node.name)}</span>
                        <span class="sl-section-line"></span>
                    </div>
                `;
            }

            const it = node;
            const safePresUuid = esc(it.presUuid);
            const safePlUuid = esc(it.playlistUuid);
            let slideBadge = '';
            if (it.isActive && it.presUuid && this._playlistOverviewSlidesData && this._playlistOverviewLastPresUuid === it.presUuid) {
                const curSlide = (this._proPresenterCurrentSlideIdx ?? 0) + 1;
                slideBadge = `<span class="sl-duration plo-v2-slide-counter" data-counter-uuid="${safePresUuid}">${curSlide}/${this._playlistOverviewSlidesData.length}</span>`;
            } else {
                slideBadge = `<span class="sl-duration plo-v2-slide-counter" data-counter-uuid="${safePresUuid}" style="display:none;"></span>`;
            }

            return `
                <div class="sl-song-row plo-v2-item${it.isActive ? ' active' : ''}"
                     data-pres-uuid="${safePresUuid}"
                     onclick="window.dashboardWidgets.playlistOverview._triggerPlaylistItem('${safePlUuid}', ${it.rawIndex}, this)">
                    <span class="sl-song-index">${it.displayIndex}</span>
                    <div class="sl-song-main">
                        <div class="sl-song-title">${esc(it.name)}</div>
                    </div>
                    ${slideBadge}
                </div>
            `;
        }).join('');

        const prevListEl = container.querySelector('.sl-song-list');
        const savedScrollTop = prevListEl ? prevListEl.scrollTop : 0;

        container.innerHTML = `
            <div class="sl-shell">
                <header class="sl-header">
                    <div class="sl-header-left">
                        <h2 class="sl-title">Setlist</h2>
                        <p class="sl-subtitle">${esc(primaryPlaylistName || 'ProPresenter Playlist')}</p>
                    </div>
                    <div class="sl-header-actions">
                        <div class="sl-ring" title="Voortgang in setlist">
                            <svg viewBox="0 0 40 40" aria-hidden="true">
                                <circle class="sl-ring-track" cx="20" cy="20" r="17" />
                                <circle class="sl-ring-fill" cx="20" cy="20" r="17" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset}" />
                            </svg>
                            <span class="sl-ring-label">${activeFlatIdx + 1}/${totalItems}</span>
                        </div>
                        <button type="button" class="sl-icon-btn" title="Ververs playlist" aria-label="Ververs playlist" onclick="event.stopPropagation(); window.dashboardWidgets.playlistOverview._refreshPlaylistOverview(this)">&#x21bb;</button>
                    </div>
                </header>

                <div class="sl-spotlight">
                    <div class="sl-spotlight-info">
                        <div class="sl-spotlight-status">
                            <span class="sl-status-dot"></span>
                            <span>${hasLiveActive ? 'LIVE NOW' : 'NEXT UP'}</span>
                        </div>
                        <div class="sl-spotlight-title">${esc(current.name)}</div>
                        <div class="sl-spotlight-meta">${esc(spotlightMeta)}</div>
                    </div>
                    <div class="sl-spotlight-controls">
                        <button type="button" class="sl-nav-btn" ${activeFlatIdx === 0 ? 'disabled' : ''} aria-label="Vorige" onclick="event.stopPropagation(); window.dashboardWidgets.playlistOverview._stepPlaylistItem(-1, this)">&lsaquo;</button>
                        <button type="button" class="sl-nav-btn" ${activeFlatIdx >= totalItems - 1 ? 'disabled' : ''} aria-label="Volgende" onclick="event.stopPropagation(); window.dashboardWidgets.playlistOverview._stepPlaylistItem(1, this)">&rsaquo;</button>
                    </div>
                </div>

                <div class="sl-song-list">
                    ${rowsHtml}
                </div>

                <footer class="sl-footer">
                    <span class="sl-footer-stats">${totalItems} ${totalItems === 1 ? 'item' : 'items'}${primaryPlaylistName ? ' · ' + esc(primaryPlaylistName) : ''}</span>
                    <button type="button" class="sl-open-btn" onclick="if(typeof router!=='undefined') router.navigate('setlist')">Open Setlist →</button>
                </footer>
            </div>
        `;

        const newListEl = container.querySelector('.sl-song-list');
        if (newListEl && savedScrollTop > 0) {
            newListEl.scrollTop = savedScrollTop;
        }
    },

    _triggerPlaylistItem(playlistUuid, itemIndex, el) {
        if (el) {
            el.classList.remove('pp-triggered');
            void el.offsetWidth;
            el.classList.add('pp-triggered');
            setTimeout(() => el.classList.remove('pp-triggered'), 350);
        }
        const baseUrl = this._getProPresenterBaseUrl();
        fetch(`${baseUrl}/v1/playlist/${playlistUuid}/${itemIndex}/trigger`, { method: 'GET' })
            .then(() => { setTimeout(() => this._loadPlaylistOverview(), 150); })
            .catch(err => console.error('[PLO] Error triggering playlist item:', err));
    },

    _triggerClear(type, btn) {
        if (btn) {
            btn.classList.add('active-flash');
            setTimeout(() => btn.classList.remove('active-flash'), 400);
        }
        const baseUrl = this._getProPresenterBaseUrl();
        let endpoint = `/v1/clear/all`;
        if (type === 'slide') endpoint = `/v1/clear/slide`;
        else if (type === 'timer') endpoint = `/v1/clear/timer`;
        else if (type === 'message') endpoint = `/v1/clear/message`;
        else if (type === 'stage') endpoint = `/v1/clear/stage`;
        else if (type === 'props') endpoint = `/v1/clear/props`;
        else if (type === 'background') endpoint = `/v1/clear/background`;
        fetch(`${baseUrl}${endpoint}`, { method: 'GET' })
            .catch(err => console.error('[PLO] Error clearing:', err));
    },

    _loadPlaylistOverviewSlides(baseUrl, activePresUuid, activeSlideIdx) {
        const slidesContainer = document.getElementById('playlist-overview-slides');
        if (!slidesContainer) return;

        if (!activePresUuid) {
            if (this._playlistOverviewLastPresUuid !== null) {
                this._playlistOverviewLastPresUuid = null;
                this._playlistOverviewSlidesData = null;
                this._playlistOverviewLastSlideIdx = null;
                slidesContainer.innerHTML = '<div class="pp-offline">Geen actieve slides</div>';
            }
            return;
        }

        // Presentation hasn't changed: only update active highlight/counter without rebuilding DOM/images
        if (this._playlistOverviewLastPresUuid === activePresUuid && this._playlistOverviewSlidesData) {
            if (this._playlistOverviewLastSlideIdx !== activeSlideIdx) {
                this._updatePlaylistOverviewActiveSlide(activeSlideIdx);
            }
            return;
        }

        if (this._isFetchingOverviewSlides) return;
        this._isFetchingOverviewSlides = true;
        this._playlistOverviewLastPresUuid = activePresUuid;

        this._proFetchSafe(`/v1/presentation/${activePresUuid}`, { headers: { 'Accept': 'application/json' } })
            .then(r => r.json())
            .then(data => {
                const groups = data?.presentation?.groups || [];
                const slides = [];
                let globalSlideIndex = 0;
                groups.forEach(group => {
                    const groupSlides = group.slides || [];
                    groupSlides.forEach((slide) => {
                        slides.push({
                            uuid: activePresUuid,
                            slideIndex: globalSlideIndex,
                            label: slide.label || String(globalSlideIndex + 1),
                            groupName: group.name,
                            groupColor: group.color,
                            image: slide.image || slide.thumb_url || slide.thumbnail || null
                        });
                        globalSlideIndex++;
                    });
                });

                this._playlistOverviewSlidesData = slides;
                this._renderPlaylistOverviewSlides(activeSlideIdx);

                document.querySelectorAll('.widget-card[data-widget-id="playlist-overview"] .plo-v2-slide-counter').forEach(el => {
                    if (el.dataset.counterUuid === activePresUuid && el.closest('.plo-v2-item.active')) {
                        el.style.display = '';
                        el.textContent = `${(activeSlideIdx ?? 0) + 1}/${slides.length}`;
                    }
                });
            })
            .catch(() => {
                this._playlistOverviewLastPresUuid = null;
                this._playlistOverviewSlidesData = null;
                this._playlistOverviewLastSlideIdx = null;
            })
            .finally(() => {
                this._isFetchingOverviewSlides = false;
            });
    },

    _updatePlaylistOverviewActiveSlide(activeSlideIdx) {
        this._playlistOverviewLastSlideIdx = activeSlideIdx;
        const slidesContainer = document.getElementById('playlist-overview-slides');
        if (!slidesContainer || !this._playlistOverviewSlidesData) return;

        slidesContainer.querySelectorAll('.plo-slide-card').forEach(card => {
            card.classList.toggle('active', parseInt(card.dataset.slideIndex, 10) === activeSlideIdx);
        });

        document.querySelectorAll('.widget-card[data-widget-id="playlist-overview"]').forEach(widget => {
            const counterEl = widget.querySelector(`.plo-v2-slide-counter[data-counter-uuid="${this._playlistOverviewLastPresUuid}"]`);
            if (counterEl) counterEl.textContent = `${(activeSlideIdx ?? 0) + 1}/${this._playlistOverviewSlidesData.length}`;
        });

        const activeCard = slidesContainer.querySelector('.plo-slide-card.active');
        if (activeCard) activeCard.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    },

    _renderPlaylistOverviewSlides(activeSlideIdx) {
        const slidesContainer = document.getElementById('playlist-overview-slides');
        if (!slidesContainer || !this._playlistOverviewSlidesData) return;

        this._playlistOverviewLastSlideIdx = activeSlideIdx;
        const baseUrl = this._getProPresenterBaseUrl();
        let html = '';

        this._playlistOverviewSlidesData.forEach(slide => {
            const isActive = slide.slideIndex === activeSlideIdx;
            const activeClass = isActive ? ' active' : '';

            let groupStyle = '';
            if (slide.groupColor) {
                const r = Math.round((slide.groupColor.red || 0) * 255);
                const g = Math.round((slide.groupColor.green || 0) * 255);
                const b = Math.round((slide.groupColor.blue || 0) * 255);
                groupStyle = `background: rgb(${r}, ${g}, ${b}); color: ${this._getContrastYIQ(r, g, b)};`;
            } else {
                groupStyle = `background: var(--ichtus-orange); color: white;`;
            }

            let thumbUrl = `/api/pro/presentation/${encodeURIComponent(slide.uuid)}/thumbnail/${slide.slideIndex}?quality=250&thumbnail_type=jpeg`;
            if (slide.image) {
                if (slide.image.startsWith('data:')) thumbUrl = slide.image;
                else if (slide.image.startsWith('http')) thumbUrl = slide.image;
                else if (slide.image.startsWith('/')) thumbUrl = baseUrl + slide.image;
                else thumbUrl = 'data:image/jpeg;base64,' + slide.image;
            }

            const safeGroup = setlistModule.escapeHtml(slide.groupName || '');
            const safeUuid = setlistModule.escapeHtml(slide.uuid || '');
            const safeSlideIdx = Number(slide.slideIndex) || 0;
            const groupBadge = safeGroup ? `<div class="plo-slide-group-badge" style="${groupStyle}">${safeGroup}</div>` : '';

            html += `<div class="plo-slide-card${activeClass}" 
                          data-slide-index="${safeSlideIdx}"
                          onclick="dashboardModule._triggerPlaylistSlide('${safeUuid}', ${safeSlideIdx}, this)">
                <div class="plo-slide-num">${safeSlideIdx + 1}</div>
                ${groupBadge}
                <img class="plo-slide-thumb" src="${setlistModule.escapeHtml(thumbUrl)}" onerror="this.style.opacity=0" loading="lazy" />
                <div class="plo-slide-checkerboard"></div>
            </div>`;
        });

        slidesContainer.innerHTML = html;

        document.querySelectorAll('.widget-card[data-widget-id="playlist-overview"]').forEach(widget => {
            const counterEl = widget.querySelector(`.plo-v2-slide-counter[data-counter-uuid="${this._playlistOverviewLastPresUuid}"]`);
            if (counterEl) counterEl.textContent = `${(activeSlideIdx ?? 0) + 1}/${this._playlistOverviewSlidesData.length}`;
        });

        const activeCard = slidesContainer.querySelector('.plo-slide-card.active');
        if (activeCard) activeCard.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    },

    _getContrastYIQ(r, g, b) {
        const yiq = ((r * 299) + (g * 587) + (b * 114)) / 1000;
        return (yiq >= 128) ? '#000' : '#fff';
    }
};
