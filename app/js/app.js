/*
 * Home Assistant for webOS — the TV app.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Plain ES5 so it runs on old webOS web engines (Chromium 38+).
 */
(function (global) {
    'use strict';

    var t = global.I18n.t;
    var icon = global.Icons.icon;

    var App = {
        status: null,
        config: null,
        notifications: [],
        unread: 0,
        hass: null,
        view: null,       // { name, param }
        history: [],
        setup: { step: 'server', server: '', insecure: false, providers: [], flow: null, error: null, busy: false },
        dialog: null,     // { type, entityId, ... }
        started: false,
        logLines: []
    };

    /* ------------------------------------------------------- helpers -- */

    function $(id) { return document.getElementById(id); }

    function esc(s) {
        return String(s === null || s === undefined ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function closest(el, attr) {
        while (el && el !== document) {
            if (el.getAttribute && el.getAttribute(attr) !== null) return el;
            el = el.parentNode;
        }
        return null;
    }

    function domainOf(id) { return id.split('.')[0]; }

    function nameOf(id) {
        var s = App.hass && App.hass.states[id];
        var e = App.hass && App.hass.entities[id];
        return (s && s.attributes && s.attributes.friendly_name) || (e && e.name) || id;
    }

    function fmtNumber(v) {
        var n = parseFloat(v);
        if (isNaN(n)) return v;
        if (Math.abs(n) >= 100) return String(Math.round(n));
        return String(Math.round(n * 10) / 10).replace('.', I18n.language() === 'ru' ? ',' : '.');
    }

    function stateText(id, s) {
        if (!s) return t('unavailable');
        var d = domainOf(id);
        var a = s.attributes || {};
        var v = s.state;
        if (v === 'unavailable') return t('unavailable');
        if (v === 'unknown') return t('unknown');
        if (d === 'sensor' || d === 'number' || d === 'input_number') {
            return fmtNumber(v) + (a.unit_of_measurement ? ' ' + a.unit_of_measurement : '');
        }
        if (d === 'scene' || d === 'script' || d === 'button' || d === 'input_button') {
            return d === 'script' && v === 'on' ? t('st_on') : t('act_activate');
        }
        if (d === 'light' && v === 'on' && a.brightness) return Math.round(a.brightness / 2.55) + '%';
        if (d === 'fan' && v === 'on' && a.percentage) return a.percentage + '%';
        if (d === 'cover' && a.current_position !== undefined && v === 'open' && a.current_position < 100) return a.current_position + '%';
        if (d === 'climate') {
            var cur = a.current_temperature !== undefined ? fmtNumber(a.current_temperature) + '° · ' : '';
            return cur + (I18n.has('st_' + v) ? t('st_' + v) : v) + (a.temperature !== undefined && v !== 'off' ? ' → ' + fmtNumber(a.temperature) + '°' : '');
        }
        if (d === 'media_player' && v === 'playing' && a.media_title) return a.media_title;
        if (d === 'binary_sensor') {
            var dc = a.device_class;
            if (dc === 'door' || dc === 'window' || dc === 'opening' || dc === 'garage_door') return v === 'on' ? t('st_open') : t('st_closed');
            if (dc === 'moisture' || dc === 'motion' || dc === 'occupancy' || dc === 'smoke' || dc === 'gas') return v === 'on' ? t('st_detected') : t('st_clear');
        }
        if (d === 'vacuum' && a.battery_level !== undefined) return (I18n.has('st_' + v) ? t('st_' + v) : v) + ' · ' + a.battery_level + '%';
        if (I18n.has('st_' + v)) return t('st_' + v);
        return v;
    }

    function isOn(id, s) {
        if (!s) return false;
        var v = s.state;
        return v === 'on' || v === 'open' || v === 'playing' || v === 'unlocked' || v === 'cleaning' ||
            v === 'home' || (domainOf(id) === 'climate' && v !== 'off' && v !== 'unavailable') ||
            v === 'triggered' || (domainOf(id) === 'alarm_control_panel' && v.indexOf('armed') === 0);
    }

    function timeAgo(ts) {
        var d = (Date.now() - ts) / 60000;
        if (d < 1) return t('time_now');
        if (d < 60) return t('time_min', { n: Math.floor(d) });
        if (d < 24 * 60) return t('time_hour', { n: Math.floor(d / 60) });
        var dt = new Date(ts);
        return dt.toLocaleDateString ? dt.toLocaleDateString() + ' ' + pad(dt.getHours()) + ':' + pad(dt.getMinutes()) : String(dt);
    }

    function pad(n) { return n < 10 ? '0' + n : String(n); }

    /* --------------------------------------------------------- toasts -- */

    function toast(text) {
        var layer = $('toasts');
        var el = document.createElement('div');
        el.className = 'toast';
        el.innerHTML = icon('bell') + '<span>' + esc(text) + '</span>';
        layer.appendChild(el);
        setTimeout(function () { el.className = 'toast show'; }, 20);
        setTimeout(function () {
            el.className = 'toast';
            setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 400);
        }, 4000);
    }

    /* -------------------------------------------------------- service -- */

    function svc(method, params, cb) {
        return Luna.service(method, params || {}, cb || function () {});
    }

    function saveConfig(patch) {
        for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) App.config[k] = patch[k];
        svc('setConfig', { config: patch }, function (err) {
            if (err) toast(t('err_generic') + ': ' + err.message);
        });
    }

    function startService() {
        svc('getConfig', {}, function (err, p) {
            App.config = (p && p.config) || {
                favorites: [], language: 'auto', notificationStyle: 'toast',
                sensorsEnabled: true, notificationsEnabled: true, ui: {}
            };
            if (!App.config.ui) App.config.ui = {};
            I18n.setLanguage(App.config.language);
            if (err && Luna.isWebOS() && !Luna.isDemo()) {
                showServiceError(err);
                return;
            }
            subscribeService();
        });
    }

    /*
     * The service can restart (idle exit, crash, elevation to root): its
     * subscriptions then end with an error. Subscribe again instead of
     * leaving the UI frozen on the last state.
     */
    var resubTimer = null;
    function resubscribeSoon() {
        if (resubTimer) return;
        resubTimer = setTimeout(function () { resubTimer = null; subscribeService(); }, 3000);
    }

    function subscribeService() {
        svc('status', { subscribe: true }, onStatus);
        svc('notifications', { subscribe: true }, function (e, n) {
                if (e || !n) return;
                var before = App.unread;
                App.notifications = n.notifications || [];
                App.unread = n.unread || 0;
                renderSidebarBadge();
                if (App.view && App.view.name === 'notifications') renderView();
                if (App.unread > before && App.view && App.view.name !== 'notifications' && App.started) {
                    // The service shows a system toast too; keep the badge fresh only.
                }
        });
    }

    function showServiceError(err) {
        $('root').innerHTML =
            '<div class="center-page"><div class="card setup-card">' +
            '<div class="setup-logo">' + icon('home') + '</div>' +
            '<h1>' + esc(t('app_name')) + '</h1>' +
            '<p class="muted">' + esc(err.message) + '</p>' +
            '<div class="row-buttons">' +
            '<button class="btn primary focusable" data-action="reload" data-autofocus>' + icon('refresh') + esc(t('retry')) + '</button>' +
            '<button class="btn focusable" data-action="setup-demo">' + icon('star') + esc(t('setup_demo')) + '</button>' +
            '</div></div></div>';
        Nav.reset();
    }

    function onStatus(err, p) {
        if (err) {
            if (!App.status) showServiceError(err);
            else resubscribeSoon();
            return;
        }
        var wasConfigured = App.status && App.status.configured;
        App.status = p;
        App.unread = p.unread || 0;
        if (!p.configured) {
            if (App.hass) { App.hass.stop(); App.hass = null; }
            App.started = false;
            if (!App.view || App.view.name !== 'setup') go('setup', null, true);
            return;
        }
        if (!App.started || !wasConfigured) {
            startHass();
            App.started = true;
            var lp = launchParams();
            var back = takeReturnView();
            App.pendingStart = true;
            if (lp && lp.view === 'notifications') { App.pendingStart = false; go('notifications', null, true); }
            else if (back) { App.pendingStart = false; App.view = back; renderView(); }
            else go('dash', '', true);
        }
        renderHeader();
        renderSidebarBadge();
        if (App.view && App.view.name === 'tv') renderView(true);
    }

    /* The view to come back to after the web UI (see openWeb). */
    function takeReturnView() {
        try {
            var r = JSON.parse(global.localStorage.getItem('hawebos-return') || 'null');
            global.localStorage.removeItem('hawebos-return');
            if (r && r.view && Date.now() - r.at < 6 * 3600000) return r.view;
        } catch (e) { /* ignore */ }
        return null;
    }

    function startDashboard() {
        var ui = App.config.ui || {};
        var last = ui.startView === 'last' && ui.lastDashboard;
        if (last && Lovelace.hasDashboard(String(last).split('|')[0])) return last;
        return Lovelace.defaultDashboard() || '';
    }

    function launchParams() {
        try {
            var lp = global.PalmSystem && global.PalmSystem.launchParams;
            if (lp) return typeof lp === 'string' ? JSON.parse(lp) : lp;
        } catch (e) { /* ignore */ }
        return null;
    }

    /* ----------------------------------------------------------- hass -- */

    function startHass() {
        if (App.hass) App.hass.stop();
        var demo = Luna.isDemo() || (App.status && App.status.demo);
        var h = demo ? new DemoHass() : new HassClient();
        App.hass = h;
        h.on('status', function () { renderHeader(); });
        h.on('ready', function () {
            Lovelace.reset();
            Lovelace.load(function () {
                var first = App.pendingStart;
                App.pendingStart = false;
                renderSidebar();
                if (App.view && App.view.name === 'dash' && !App.view.param) App.view.param = startDashboard();
                // On start, focus the dashboard rather than whatever the
                // sidebar had while it was loading (see renderView).
                if (first) App.focusContent = true;
                if (App.view && (App.view.name === 'dash' || App.view.name === 'section')) renderView(true);
            });
            renderSidebar();
            if (App.view && App.view.name === 'section') renderView(true);
        });
        h.on('state', function (id, s) { onEntityState(id, s); });
        h.start(function (force, cb) {
            svc('getAccessToken', { force: force }, function (err, p) {
                if (err) { cb(err); return; }
                cb(null, { server: p.connectUrl || p.server, accessToken: p.accessToken });
            });
        });
    }

    var SHOWN_DOMAINS = {
        light: 1, 'switch': 1, fan: 1, climate: 1, media_player: 1, cover: 1, scene: 1, script: 1,
        automation: 1, lock: 1, sensor: 1, binary_sensor: 1, person: 1, vacuum: 1, alarm_control_panel: 1,
        button: 1, input_button: 1, input_boolean: 1, input_number: 1, number: 1, input_select: 1,
        select: 1, humidifier: 1, water_heater: 1, siren: 1, weather: 1
    };
    var DOMAIN_ORDER = ['scene', 'script', 'light', 'switch', 'input_boolean', 'fan', 'cover', 'climate',
        'media_player', 'lock', 'vacuum', 'alarm_control_panel', 'humidifier', 'water_heater', 'siren',
        'button', 'input_button', 'number', 'input_number', 'select', 'input_select', 'automation',
        'person', 'weather', 'binary_sensor', 'sensor'];
    var SENSOR_DOMAINS = { sensor: 1, binary_sensor: 1, person: 1, weather: 1 };

    function entityList(section) {
        var h = App.hass;
        if (!h) return [];
        var ids = [];
        var fav = App.config.favorites || [];
        if (section === 'favorites') {
            for (var f = 0; f < fav.length; f++) if (h.states[fav[f]]) ids.push(fav[f]);
            return ids;
        }
        for (var id in h.states) {
            if (!Object.prototype.hasOwnProperty.call(h.states, id)) continue;
            if (!SHOWN_DOMAINS[domainOf(id)] || !h.isVisible(id)) continue;
            if (domainOf(id) === 'automation' && section !== 'all') continue;
            var area = h.areaOf(id);
            if (section === 'all' || (section === '_none' && !area) || area === section) ids.push(id);
        }
        ids.sort(function (a, b) {
            var da = DOMAIN_ORDER.indexOf(domainOf(a)), db = DOMAIN_ORDER.indexOf(domainOf(b));
            if (da !== db) return da - db;
            var na = nameOf(a).toLowerCase(), nb = nameOf(b).toLowerCase();
            return na < nb ? -1 : (na > nb ? 1 : 0);
        });
        return ids;
    }

    function sortedAreas() {
        var h = App.hass;
        var list = [];
        if (!h) return list;
        var used = {};
        for (var id in h.states) {
            if (Object.prototype.hasOwnProperty.call(h.states, id) && SHOWN_DOMAINS[domainOf(id)] && h.isVisible(id)) {
                var a = h.areaOf(id);
                used[a || '_none'] = true;
            }
        }
        for (var k in h.areas) if (Object.prototype.hasOwnProperty.call(h.areas, k) && used[k]) list.push(h.areas[k]);
        list.sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
        if (used._none && list.length) list.push({ area_id: '_none', name: t('nav_no_area') });
        return list;
    }

    function onEntityState(id, s) {
        if (App.view && App.view.name === 'dash') Lovelace.onState(id);
        var tiles = document.querySelectorAll('.tile[data-entity="' + id + '"]');
        for (var i = 0; i < tiles.length; i++) updateTile(tiles[i], id, s);
        if (App.dialog && App.dialog.type === 'entity' && App.dialog.entityId === id) renderDialog();
    }

    /* --------------------------------------------------------- render -- */

    function renderShell() {
        $('root').innerHTML =
            '<aside id="sidebar"><div class="brand">' + icon('home') + '<span>Home Assistant</span></div>' +
            '<nav id="nav-items" class="scroll"></nav></aside>' +
            '<main id="main"><header id="header"></header><nav id="tabs"></nav><section id="content" class="scroll"></section>' +
            '<footer id="hint"></footer></main>';
        renderSidebar();
        renderHeader();
    }

    function navItem(view, param, ic, label, extra) {
        var active = App.view && App.view.name === view && (param === null || App.view.param === param);
        return '<div class="nav-item focusable' + (active ? ' active' : '') + '" tabindex="-1" data-action="go" data-view="' + view + '"' +
            (param !== null ? ' data-param="' + esc(param) + '"' : '') + '>' + icon(ic) + '<span class="label">' + esc(label) + '</span>' + (extra || '') + '</div>';
    }

    function dashItem(d) {
        var active = App.view && App.view.name === 'dash' && String(App.view.param || '').split('|')[0] === d.urlPath;
        return '<div class="nav-item focusable' + (active ? ' active' : '') + '" tabindex="-1" data-action="go" data-view="dash" data-param="' + esc(d.urlPath) + '">' +
            Mdi.svg(d.icon, '', 'grid') + '<span class="label">' + esc(d.title) + '</span></div>';
    }

    function renderSidebar() {
        var nav = $('nav-items');
        if (!nav) return;
        var html = '';
        var dashboards = Lovelace.dashboards();
        if (dashboards && dashboards.length) {
            for (var d = 0; d < dashboards.length; d++) html += dashItem(dashboards[d]);
        } else if (dashboards) {
            // No dashboards at all (very old HA): rooms built from areas.
            html += navItem('section', 'favorites', 'star', t('nav_favorites'));
            var areas = sortedAreas();
            for (var i = 0; i < areas.length; i++) html += navItem('section', areas[i].area_id, areas[i].area_id === '_none' ? 'grid' : 'home', areas[i].name);
            html += navItem('section', 'all', 'grid', t('nav_all'));
        } else {
            html += '<div class="nav-loading"><div class="spinner small"></div></div>';
        }
        html += '<div class="nav-sep"></div>';
        html += navItem('notifications', null, 'bell', t('nav_notifications'), '<span id="badge" class="badge"></span>');
        html += navItem('tv', null, 'tv', t('nav_tv'));
        html += navItem('settings', null, 'gear', t('nav_settings'));
        html += '<div class="nav-item focusable" tabindex="-1" data-action="open-web">' + icon('globe') + '<span class="label">' + esc(t('nav_web')) + '</span></div>';
        var cur = Nav.current();
        var curKey = cur && cur.parentNode === nav ? (cur.getAttribute('data-view') + '|' + cur.getAttribute('data-param') + '|' + cur.getAttribute('data-action')) : null;
        nav.innerHTML = html;
        renderSidebarBadge();
        if (curKey) {
            var items = nav.querySelectorAll('.nav-item');
            for (var j = 0; j < items.length; j++) {
                if ((items[j].getAttribute('data-view') + '|' + items[j].getAttribute('data-param') + '|' + items[j].getAttribute('data-action')) === curKey) { Nav.focus(items[j], true); break; }
            }
        }
    }

    function renderSidebarBadge() {
        var b = $('badge');
        if (!b) return;
        b.textContent = App.unread > 0 ? String(App.unread) : '';
        b.style.display = App.unread > 0 ? '' : 'none';
    }

    function viewTitle() {
        var v = App.view;
        if (!v) return '';
        if (v.name === 'section') {
            if (v.param === 'favorites') return t('nav_favorites');
            if (v.param === 'all') return t('nav_all');
            if (v.param === '_none') return t('nav_no_area');
            var a = App.hass && App.hass.areas[v.param];
            return a ? a.name : '';
        }
        if (v.name === 'dash') return Lovelace.title(v.param);
        if (v.name === 'notifications') return t('notif_title');
        if (v.name === 'tv') return t('tv_title');
        if (v.name === 'settings') return t('set_title');
        if (v.name === 'log') return t('tv_log');
        return '';
    }

    function connectionPill() {
        var h = App.hass;
        var s = App.status;
        var cls = 'bad', text = t('disconnected');
        if (Luna.isDemo() || (s && s.demo)) { cls = 'demo'; text = t('demo_mode'); }
        else if (h && h.status === 'ready') { cls = 'good'; text = t('connected'); }
        else if (h && h.status === 'connecting') { cls = 'warn'; text = t('connecting'); }
        else if (h && h.error) { text = h.error; }
        return '<span class="pill ' + cls + '"><i></i>' + esc(text) + '</span>';
    }

    function renderHeader() {
        var hd = $('header');
        if (!hd) return;
        var now = new Date();
        hd.innerHTML = '<h1>' + esc(viewTitle()) + '</h1><div class="header-right">' + connectionPill() +
            '<span class="clock">' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + '</span></div>';
        var hint = $('hint');
        if (hint) hint.textContent = App.view && App.view.name === 'dash' ? t('keys_hint_dash') : (App.view && App.view.name === 'section' ? t('keys_hint') : '');
    }

    function tileHtml(id) {
        var s = App.hass.states[id];
        var fav = (App.config.favorites || []).indexOf(id) >= 0;
        return '<div class="tile focusable' + (isOn(id, s) ? ' on' : '') + (SENSOR_DOMAINS[domainOf(id)] ? ' sensor' : '') +
            '" tabindex="-1" data-action="tile" data-entity="' + esc(id) + '">' +
            '<div class="tile-icon">' + icon(Icons.forEntity(id, s)) + '</div>' +
            (fav ? '<div class="tile-fav">' + icon('star') + '</div>' : '') +
            '<div class="tile-name">' + esc(nameOf(id)) + '</div>' +
            '<div class="tile-state">' + esc(stateText(id, s)) + '</div></div>';
    }

    function updateTile(el, id, s) {
        var on = isOn(id, s);
        if (on) el.classList.add('on'); else el.classList.remove('on');
        var st = el.querySelector('.tile-state');
        if (st) st.textContent = stateText(id, s);
        var ic = el.querySelector('.tile-icon');
        if (ic) ic.innerHTML = icon(Icons.forEntity(id, s));
    }

    function renderSection(param) {
        var h = App.hass;
        if (!h || (h.status !== 'ready' && !Object.keys(h.states).length)) {
            return '<div class="empty">' + '<div class="spinner"></div><p>' + esc(t('connecting')) + '</p>' +
                (h && h.error ? '<p class="muted">' + esc(h.error) + '</p>' : '') + '</div>';
        }
        var ids = entityList(param);
        if (!ids.length) {
            if (param === 'favorites') {
                return '<div class="empty">' + icon('star', 'big') + '<h2>' + esc(t('fav_empty_title')) + '</h2><p class="muted">' +
                    esc(t('fav_empty_text')) + '</p><button class="btn primary focusable" data-action="go" data-view="section" data-param="all">' +
                    icon('grid') + esc(t('nav_all')) + '</button></div>';
            }
            return '<div class="empty"><p class="muted">' + esc(t('area_empty')) + '</p></div>';
        }
        var controls = [], sensors = [];
        for (var i = 0; i < ids.length; i++) {
            if (param !== 'favorites' && SENSOR_DOMAINS[domainOf(ids[i])]) sensors.push(ids[i]);
            else controls.push(ids[i]);
        }
        var html = '';
        if (controls.length) html += '<div class="grid">' + controls.map(tileHtml).join('') + '</div>';
        if (sensors.length) html += '<h3 class="group-title">' + esc(t('tv_sensors')) + '</h3><div class="grid">' + sensors.map(tileHtml).join('') + '</div>';
        return html;
    }

    function renderNotifications() {
        var list = App.notifications;
        var service = App.status ? App.status.notifyService : 'notify.mobile_app_…';
        var html = '<div class="toolbar">' +
            '<button class="btn focusable" data-action="test-notification">' + icon('bell') + esc(t('notif_test')) + '</button>' +
            (list.length ? '<button class="btn focusable" data-action="clear-notifications">' + icon('trash') + esc(t('notif_clear_all')) + '</button>' : '') +
            '</div>';
        if (!list.length) {
            return html + '<div class="empty">' + icon('bell', 'big') + '<h2>' + esc(t('notif_empty')) + '</h2><p class="muted">' +
                t('notif_empty_hint', { service: '<code>' + esc(service) + '</code>' }) + '</p></div>';
        }
        html += '<div class="notif-list">';
        for (var i = 0; i < list.length; i++) {
            var n = list[i];
            html += '<div class="notif focusable' + (n.read ? '' : ' unread') + '" tabindex="-1" data-action="notif-read" data-id="' + esc(n.id) + '">' +
                '<div class="notif-head"><span class="notif-title">' + esc(n.title || 'Home Assistant') + '</span>' +
                '<span class="notif-time">' + esc(timeAgo(n.time)) + '</span></div>' +
                '<div class="notif-msg">' + esc(n.message) + '</div></div>';
            if (n.actions && n.actions.length) {
                html += '<div class="notif-actions">';
                for (var j = 0; j < n.actions.length; j++) {
                    html += '<button class="btn small focusable" data-action="notif-action" data-id="' + esc(n.id) + '" data-act="' +
                        esc(n.actions[j].action) + '">' + esc(n.actions[j].title) + '</button>';
                }
                html += '</div>';
            }
        }
        return html + '</div>';
    }

    function row(label, value, cls) {
        return '<div class="info-row' + (cls ? ' ' + cls : '') + '"><span class="k">' + esc(label) + '</span><span class="v">' + value + '</span></div>';
    }

    function renderTv() {
        var s = App.status || {};
        var connected = s.connection === 'ready';
        var pushText = s.push === 'subscribed' ? t('tv_push_subscribed') : (s.push === 'error' ? t('tv_push_error') + (s.pushError ? ': ' + s.pushError : '') : t('tv_push_off'));
        var info = s.tvInfo || {};
        var html = '<div class="cols"><div class="col card">';
        html += row(t('tv_connection'), '<span class="dot ' + (connected ? 'good' : 'bad') + '"></span>' + esc(connected ? t('connected') : (s.lastError || t('disconnected'))));
        html += row(t('tv_server'), esc(s.server || '—'));
        html += row(t('tv_ha_version'), esc(s.haVersion || '—'));
        html += row(t('tv_registration'), esc(s.registered ? t('tv_registered') + ' · ' + s.deviceName : t('tv_not_registered')));
        html += row(t('tv_push'), '<span class="dot ' + (s.push === 'subscribed' ? 'good' : 'bad') + '"></span>' + esc(pushText));
        html += row(t('tv_notify_service'), '<code>' + esc(s.notifyService || '') + '</code>');
        html += row(t('tv_model'), esc((info.model || '—') + (info.firmware ? ' · ' + info.firmware : '')));
        html += row(t('tv_webos'), esc(info.osVersion || '—'));
        html += row(t('tv_elevated'), esc(s.elevated ? t('yes') : t('no')) + (!s.elevated && s.canElevate ? ' <span class="muted">(' + esc(t('tv_elevate_hint')) + ')</span>' : ''));
        html += row(t('tv_autostart'), esc(s.autostartInstalled ? t('yes') : t('no')));
        html += row(t('tv_storage'), esc((s.storage && s.storage.dir) || '—') + (s.storage && !s.storage.persistent ? ' <span class="warn-text">(' + esc(t('tv_not_persistent')) + ')</span>' : ''));
        html += '<div class="row-buttons">' +
            '<button class="btn focusable" data-action="svc" data-method="reconnect">' + icon('refresh') + esc(t('tv_reconnect')) + '</button>' +
            '<button class="btn focusable" data-action="svc" data-method="reregister">' + icon('check') + esc(t('tv_reregister')) + '</button>' +
            '<button class="btn focusable" data-action="test-notification">' + icon('bell') + esc(t('notif_test')) + '</button>' +
            (!s.elevated && s.canElevate ?
                '<button class="btn primary focusable" data-action="elevate">' + icon('star') + esc(t('tv_elevate')) + '</button>' : '') +
            (s.autostartInstalled ?
                '<button class="btn focusable" data-action="svc" data-method="removeAutostart">' + icon('power') + esc(t('tv_autostart_remove')) + '</button>' :
                '<button class="btn focusable" data-action="svc" data-method="installAutostart">' + icon('power') + esc(t('tv_autostart_install')) + '</button>') +
            '<button class="btn focusable" data-action="go" data-view="log">' + icon('log') + esc(t('tv_log')) + '</button>' +
            '</div></div>';

        html += '<div class="col card"><h3>' + esc(t('tv_sensors')) + '</h3><p class="muted small">' + esc(t('tv_sensors_hint')) + '</p>';
        var sensors = s.sensors || [];
        var sources = (s.tv && s.tv.sources) || {};
        var srcFor = { tv_power: 'power', tv_screen: 'power', tv_app: 'app', tv_volume: 'volume', tv_muted: 'volume', tv_sound_output: 'volume', tv_playback: 'playback', tv_channel: 'channel', tv_picture_mode: 'pictureMode' };
        for (var i = 0; i < sensors.length; i++) {
            var se = sensors[i];
            var v = se.state;
            if (se.type === 'binary_sensor') v = v ? t('on') : t('off');
            else if (v === null || v === undefined) v = '—';
            else if (v === 'unavailable' || v === 'unknown') v = t(v);
            else if (I18n.has('st_' + v)) v = t('st_' + v);
            var src = sources[srcFor[se.unique_id]];
            var note = src === 'denied' ? ' <span class="warn-text">(' + esc(t('tv_source_denied')) + ')</span>' :
                (src === 'unsupported' ? ' <span class="muted">(' + esc(t('tv_source_unsupported')) + ')</span>' :
                (src === 'error' ? ' <span class="warn-text">(' + esc(t('tv_source_error')) + ')</span>' : ''));
            html += row(I18n.has('sensor_' + se.unique_id) ? t('sensor_' + se.unique_id) : se.name, esc(v) + note, 'sensor-row');
        }
        html += '<div class="row-buttons"><button class="btn focusable" data-action="svc" data-method="updateSensors">' + icon('refresh') + esc(t('tv_update_sensors')) + '</button></div>';
        html += '</div></div>';
        return html;
    }

    function toggleRow(key, label, value) {
        return '<div class="set-row focusable" tabindex="-1" data-action="toggle-setting" data-key="' + key + '">' +
            '<span class="k">' + esc(label) + '</span><span class="switch' + (value ? ' on' : '') + '"><i></i></span></div>';
    }

    function choiceRow(key, label, value, options) {
        var html = '<div class="set-row choice"><span class="k">' + esc(label) + '</span><span class="seg">';
        for (var i = 0; i < options.length; i++) {
            html += '<button class="seg-btn focusable' + (options[i][0] === value ? ' active' : '') + '" data-action="choice-setting" data-key="' +
                key + '" data-value="' + esc(options[i][0]) + '">' + esc(options[i][1]) + '</button>';
        }
        return html + '</span></div>';
    }

    function renderSettings() {
        var c = App.config;
        var s = App.status || {};
        var ui = c.ui || {};
        var html = '<div class="cols"><div class="col card">';
        html += '<h3>' + esc(t('set_account')) + '</h3>';
        html += row(t('tv_server'), esc(s.server || '—'));
        html += '<div class="row-buttons"><button class="btn danger focusable" data-action="logout">' + icon('logout') + esc(t('set_logout')) + '</button></div>';
        html += '<h3>' + esc(t('set_device_name')) + '</h3>';
        html += '<div class="input-row"><input id="device-name" class="input focusable" type="text" value="' + esc(c.deviceName || s.deviceName || '') +
            '" data-submit="device-name-save"><button id="device-name-save" class="btn primary focusable" data-action="save-device-name">' + icon('check') + esc(t('save')) + '</button></div>';
        html += '<h3>' + esc(t('set_about')) + '</h3><p class="muted small">' + esc(t('set_about_text')) + '</p>';
        html += row(t('set_version'), esc((s.version || '1.0.0') + (s.nodeVersion ? ' · node ' + s.nodeVersion : '')));
        html += '</div><div class="col card">';
        html += toggleRow('sensorsEnabled', t('set_sensors'), c.sensorsEnabled !== false);
        html += toggleRow('notificationsEnabled', t('set_notifications'), c.notificationsEnabled !== false);
        html += choiceRow('notificationStyle', t('set_notif_style'), c.notificationStyle || 'toast', [['toast', t('set_style_toast')], ['alert', t('set_style_alert')]]);
        html += toggleRow('insecure', t('set_insecure'), !!(s.insecure || c.insecure));
        html += choiceRow('language', t('set_language'), c.language || 'auto', [['auto', t('set_lang_auto')], ['ru', 'Русский'], ['en', 'English']]);
        html += choiceRow('ui.startView', t('set_start_view'), ui.startView === 'last' ? 'last' : 'ha', [['ha', t('set_start_ha')], ['last', t('set_start_last')]]);
        html += choiceRow('ui.webMode', t('set_web_mode'), ui.webMode === 'browser' ? 'browser' : 'app', [['app', t('set_web_app')], ['browser', t('set_web_browser')]]);
        html += '</div></div>';
        return html;
    }

    function renderLog() {
        var lines = App.logLines || [];
        var html = '<div class="toolbar"><button class="btn focusable" data-action="load-log">' + icon('refresh') + esc(t('retry')) + '</button></div><div class="log">';
        for (var i = lines.length - 1; i >= 0; i--) {
            var l = lines[i];
            var d = new Date(l.t);
            html += '<div class="log-line ' + esc(l.level) + '"><span class="lt">' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
                '</span><span class="ls">' + esc(l.scope) + '</span><span class="lm">' + esc(l.msg) + '</span></div>';
        }
        return html + '</div>';
    }

    /* ---------------------------------------------------------- setup -- */

    function fieldLabel(name) {
        var map = { username: 'setup_username', password: 'setup_password', code: 'setup_code', user: 'setup_user' };
        return map[name] ? t(map[name]) : name;
    }

    function errorText(errors) {
        if (!errors) return '';
        var parts = [];
        for (var k in errors) {
            if (Object.prototype.hasOwnProperty.call(errors, k)) {
                var key = 'err_' + errors[k];
                parts.push(I18n.has(key) ? t(key) : errors[k]);
            }
        }
        return parts.join('. ');
    }

    function renderSetup() {
        var S = App.setup;
        var html = '<div class="center-page"><div class="card setup-card">' +
            '<div class="setup-logo">' + icon('home') + '</div><h1>' + esc(t('setup_title')) + '</h1>';
        if (S.error) html += '<div class="error-box">' + esc(S.error) + '</div>';

        if (S.step === 'server') {
            html += '<p class="muted">' + esc(t('setup_server_hint')) + '</p>' +
                '<label class="field"><span>' + esc(t('setup_server')) + '</span><input id="server" class="input focusable" type="url" value="' + esc(S.server || 'http://homeassistant.local:8123') + '" data-submit="btn-connect" data-autofocus></label>' +
                '<div class="set-row focusable" tabindex="-1" data-action="setup-insecure"><span class="k">' + esc(t('setup_insecure')) + '</span><span class="switch' + (S.insecure ? ' on' : '') + '"><i></i></span></div>' +
                '<div class="row-buttons"><button id="btn-connect" class="btn primary focusable" data-action="setup-connect">' + icon('next') + esc(t('setup_connect')) + '</button>' +
                '<button class="btn focusable" data-action="setup-demo">' + icon('star') + esc(t('setup_demo')) + '</button></div>';
        } else if (S.step === 'busy') {
            html += '<div class="spinner"></div><p class="muted">' + esc(t('setup_checking')) + '</p>';
        } else if (S.step === 'method') {
            html += '<p class="muted">' + esc(S.server) + '</p><h3>' + esc(t('setup_method')) + '</h3><div class="method-list">';
            for (var i = 0; i < S.providers.length; i++) {
                var p = S.providers[i];
                html += '<button class="btn wide focusable"' + (i === 0 ? ' data-autofocus' : '') + ' data-action="setup-provider" data-index="' + i + '">' + icon('person') + esc(p.name) + '</button>';
            }
            html += '<button class="btn wide focusable" data-action="setup-token-mode">' + icon('lock') + esc(t('setup_token')) + '</button>' +
                '<button class="btn wide ghost focusable" data-action="setup-back">' + icon('up') + esc(t('back')) + '</button></div>';
        } else if (S.step === 'form' && S.flow) {
            var f = S.flow;
            var err = errorText(f.errors);
            if (err) html += '<div class="error-box">' + esc(err) + '</div>';
            for (var j = 0; j < f.fields.length; j++) {
                var fd = f.fields[j];
                var last = j === f.fields.length - 1;
                if (fd.type === 'select') {
                    html += '<div class="field"><span>' + esc(fieldLabel(fd.name)) + '</span><div class="method-list">';
                    for (var o = 0; o < fd.options.length; o++) {
                        html += '<button class="btn wide focusable' + (S.values[fd.name] === fd.options[o].value ? ' active' : '') + '"' + (o === 0 && j === 0 ? ' data-autofocus' : '') +
                            ' data-action="setup-select" data-field="' + esc(fd.name) + '" data-value="' + esc(fd.options[o].value) + '">' + esc(fd.options[o].label) + '</button>';
                    }
                    html += '</div></div>';
                } else if (fd.type === 'boolean') {
                    // e.g. "remember me"; always on for a TV
                } else {
                    var type = /password/i.test(fd.name) ? 'password' : (fd.name === 'code' ? 'number' : 'text');
                    html += '<label class="field"><span>' + esc(fieldLabel(fd.name)) + '</span><input class="input focusable flow-field" data-name="' + esc(fd.name) + '" type="' + type +
                        '" value="' + esc(S.values[fd.name] || '') + '"' + (j === 0 ? ' data-autofocus' : '') + (last ? ' data-submit="btn-login"' : '') + ' autocomplete="off" autocapitalize="off"></label>';
                }
            }
            html += '<div class="row-buttons"><button id="btn-login" class="btn primary focusable" data-action="setup-submit">' + icon('check') + esc(t('setup_login')) + '</button>' +
                '<button class="btn ghost focusable" data-action="setup-back">' + esc(t('back')) + '</button></div>';
        } else if (S.step === 'token') {
            html += '<p class="muted">' + esc(t('setup_token_hint')) + '</p>' +
                '<label class="field"><span>' + esc(t('setup_token')) + '</span><textarea id="token" class="input focusable" rows="3" data-autofocus></textarea></label>' +
                '<div class="row-buttons"><button class="btn primary focusable" data-action="setup-token">' + icon('check') + esc(t('setup_login')) + '</button>' +
                '<button class="btn ghost focusable" data-action="setup-back">' + esc(t('back')) + '</button></div>';
        }
        html += '</div></div>';
        return html;
    }

    function setupError(err) {
        App.setup.error = err && err.message ? err.message : String(err);
        App.setup.step = App.setup.prevStep || 'server';
        renderView();
    }

    function setupBusy() {
        App.setup.prevStep = App.setup.step === 'busy' ? App.setup.prevStep : App.setup.step;
        App.setup.step = 'busy';
        App.setup.error = null;
        renderView();
    }

    function setupHandleStep(step, done) {
        var S = App.setup;
        if (done) {
            toast(t('setup_done'));
            S.step = 'server';
            S.flow = null;
            return;
        }
        if (step.type === 'form') {
            S.flow = step;
            S.step = 'form';
            S.prevStep = 'form';
            if (!S.values) S.values = {};
            renderView();
        } else if (step.type === 'abort') {
            setupError(new Error(t('err_invalid_login') + (step.reason ? ' (' + step.reason + ')' : '')));
        } else {
            setupError(new Error(t('err_invalid_login')));
        }
    }

    /* ---------------------------------------------------------- views -- */

    function go(name, param, replace) {
        if (App.view && !replace) App.history.push(App.view);
        if (App.history.length > 20) App.history.shift();
        App.view = { name: name, param: param === undefined ? null : param };
        if (name === 'notifications' && App.unread) {
            setTimeout(function () { svc('markRead', {}); }, 3000);
        }
        if (name === 'log') loadLog();
        if (name === 'dash' && param) rememberDashboard(param);
        renderView();
    }

    function rememberDashboard(param) {
        var ui = App.config.ui || {};
        if (ui.lastDashboard === param) return;
        var copy = {};
        for (var k in ui) if (Object.prototype.hasOwnProperty.call(ui, k)) copy[k] = ui[k];
        copy.lastDashboard = param;
        App.config.ui = copy;
        clearTimeout(rememberDashboard.timer);
        rememberDashboard.timer = setTimeout(function () { svc('setConfig', { config: { ui: App.config.ui } }); }, 3000);
    }

    function back() {
        if (App.dialog) { closeDialog(); return true; }
        if (App.view && App.view.name === 'setup') {
            var S = App.setup;
            if (S.step !== 'server') { S.step = S.step === 'form' || S.step === 'token' ? 'method' : 'server'; S.error = null; renderView(); return true; }
            return false;
        }
        if (App.history.length) {
            App.view = App.history.pop();
            renderView();
            return true;
        }
        var start = startDashboard();
        if (App.view && !(App.view.name === 'dash' && String(App.view.param || '').split('|')[0] === String(start).split('|')[0])) {
            App.view = { name: 'dash', param: start };
            renderView();
            return true;
        }
        return false;
    }

    function renderView(keepFocus) {
        var v = App.view;
        if (!v) return;
        if (v.name === 'setup') {
            $('root').innerHTML = renderSetup();
            $('root').className = 'setup';
            Nav.reset();
            return;
        }
        if (!$('content')) { renderShell(); $('root').className = ''; }
        var content = $('content');
        var focusKey = null;
        var cur = Nav.current();
        if (keepFocus && cur && content.contains(cur)) focusKey = keyOf(cur);
        var html = '';
        if (v.name !== 'dash') Lovelace.teardown();
        if (v.name === 'dash') html = renderDash(v.param);
        else if (v.name === 'section') html = renderSection(v.param);
        else if (v.name === 'notifications') html = renderNotifications();
        else if (v.name === 'tv') html = renderTv();
        else if (v.name === 'settings') html = renderSettings();
        else if (v.name === 'log') html = renderLog();
        var scroll = keepFocus ? content.scrollTop : 0;
        content.innerHTML = html;
        content.scrollTop = scroll;
        var tabs = $('tabs');
        if (tabs) {
            tabs.innerHTML = v.name === 'dash' ? Lovelace.renderTabs(v.param) : '';
            tabs.className = tabs.innerHTML ? 'show' : '';
        }
        var bg = v.name === 'dash' ? Lovelace.background() : '';
        content.style.backgroundImage = bg ? 'linear-gradient(rgba(14,18,22,0.82), rgba(14,18,22,0.82)), url("' + bg.replace(/"/g, '%22') + '")' : '';
        if (v.name === 'dash') Lovelace.mount();
        renderHeader();
        // Highlight the active sidebar entry.
        var items = document.querySelectorAll('#nav-items .nav-item');
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            var ip = it.getAttribute('data-param');
            var active = it.getAttribute('data-view') === v.name && (ip === null || ip === v.param || (v.name === 'dash' && ip === String(v.param || '').split('|')[0]));
            if (active) it.classList.add('active'); else it.classList.remove('active');
        }
        if (App.focusContent && !App.dialog) {
            var fc = content.querySelector('.focusable');
            if (fc) { App.focusContent = false; Nav.focus(fc); return; }
        }
        if (focusKey) {
            var el = findByKey(content, focusKey);
            if (el) { Nav.focus(el, true); return; }
        }
        if (keepFocus && cur && document.body.contains(cur)) return;
        var first = content.querySelector('.focusable');
        if (first && (!cur || !document.body.contains(cur) || content.contains(cur) || !keepFocus)) {
            // After switching sections from the sidebar, stay in the sidebar.
            if (cur && document.body.contains(cur) && $('sidebar') && $('sidebar').contains(cur)) return;
            Nav.focus(first);
        } else if (!first) {
            Nav.reset();
        }
    }

    function renderDash(param) {
        var h = App.hass;
        if (!h || !Lovelace.isLoaded() || !param) {
            if (h && h.status === 'ready' && !Lovelace.isLoaded()) Lovelace.load(function () { renderSidebar(); if (App.view && App.view.name === 'dash') { if (!App.view.param) App.view.param = startDashboard(); renderView(true); } });
            return '<div class="empty"><div class="spinner"></div><p>' + esc(t('connecting')) + '</p>' + (h && h.error ? '<p class="muted">' + esc(h.error) + '</p>' : '') + '</div>';
        }
        return Lovelace.render(param);
    }

    function keyOf(el) {
        return [el.getAttribute('data-action'), el.getAttribute('data-entity'), el.getAttribute('data-id'), el.getAttribute('data-key'),
            el.getAttribute('data-value'), el.getAttribute('data-method'), el.getAttribute('data-act'), el.getAttribute('data-svc'),
            el.getAttribute('data-card'), el.getAttribute('data-lv'), el.getAttribute('data-param')].join('|');
    }

    function findByKey(container, key) {
        var list = container.querySelectorAll('.focusable');
        for (var i = 0; i < list.length; i++) if (keyOf(list[i]) === key) return list[i];
        return null;
    }

    /* -------------------------------------------------------- dialogs -- */

    function openDialog(d) {
        App.dialog = d;
        App.dialog.returnFocus = Nav.current();
        renderDialog(true);
    }

    function closeDialog() {
        var layer = $('dialog');
        layer.className = 'dialog-layer';
        layer.innerHTML = '';
        var rf = App.dialog && App.dialog.returnFocus;
        App.dialog = null;
        if (rf && document.body.contains(rf)) Nav.focus(rf);
        else Nav.reset();
    }

    function ctrlBtn(label, ic, svcName, extra, cls) {
        return '<button class="btn ctrl focusable' + (cls ? ' ' + cls : '') + '" data-action="ent" data-svc="' + svcName + '"' + (extra || '') + '>' + icon(ic) + '<span>' + esc(label) + '</span></button>';
    }

    function stepper(label, value, keyName, focusAttr) {
        return '<div class="stepper"><span class="k">' + esc(label) + '</span>' +
            '<button class="btn round focusable" data-action="ent" data-svc="' + keyName + '_down">' + icon('minus') + '</button>' +
            '<span class="stepper-value">' + esc(value) + '</span>' +
            '<button class="btn round focusable" data-action="ent" data-svc="' + keyName + '_up"' + (focusAttr || '') + '>' + icon('plus') + '</button></div>';
    }

    function entityControls(id, s) {
        var d = domainOf(id);
        var a = s.attributes || {};
        var v = s.state;
        var html = '';
        var onOff = ctrlBtn(t('act_turn_on'), 'power', 'turn_on', ' data-autofocus', v === 'on' ? 'active' : '') + ctrlBtn(t('act_turn_off'), 'power', 'turn_off', '', v === 'off' ? 'active' : '');
        switch (d) {
        case 'light':
            html += '<div class="ctrl-row">' + onOff + '</div>';
            var modes = a.supported_color_modes || [];
            if (a.brightness !== undefined || modes.length && !(modes.length === 1 && modes[0] === 'onoff')) {
                html += stepper(t('act_brightness'), v === 'on' && a.brightness ? Math.round(a.brightness / 2.55) + '%' : '0%', 'brightness');
            }
            break;
        case 'fan':
            html += '<div class="ctrl-row">' + onOff + '</div>';
            if (a.percentage !== undefined) html += stepper(t('act_speed'), (v === 'on' ? (a.percentage || 0) : 0) + '%', 'speed');
            break;
        case 'switch': case 'input_boolean': case 'automation': case 'siren': case 'humidifier':
            html += '<div class="ctrl-row">' + onOff + '</div>';
            break;
        case 'cover':
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_open'), 'up', 'open_cover', ' data-autofocus') + ctrlBtn(t('act_stop'), 'stop', 'stop_cover') + ctrlBtn(t('act_close'), 'down', 'close_cover') + '</div>';
            break;
        case 'lock':
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_lock'), 'lock', 'lock', v === 'unlocked' ? ' data-autofocus' : '', v === 'locked' ? 'active' : '') +
                ctrlBtn(t('act_unlock'), 'unlock', 'unlock', v !== 'unlocked' ? ' data-autofocus' : '', v === 'unlocked' ? 'active' : '') + '</div>';
            break;
        case 'scene': case 'script':
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_activate'), 'play', 'turn_on', ' data-autofocus') + '</div>';
            break;
        case 'button': case 'input_button':
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_press'), 'button', 'press', ' data-autofocus') + '</div>';
            break;
        case 'climate':
            if (a.temperature !== undefined && a.temperature !== null) html += stepper(t('act_temp'), fmtNumber(a.temperature) + '°', 'temp', ' data-autofocus');
            var hv = a.hvac_modes || [];
            if (hv.length) {
                html += '<div class="ctrl-row wrap">';
                for (var i = 0; i < hv.length; i++) {
                    html += '<button class="btn chip focusable' + (hv[i] === v ? ' active' : '') + '" data-action="ent" data-svc="hvac" data-value="' + esc(hv[i]) + '">' +
                        icon(hv[i] === 'cool' ? 'snow' : (hv[i] === 'off' ? 'power' : (hv[i] === 'heat' ? 'flame' : 'thermo'))) + '<span>' + esc(I18n.has('st_' + hv[i]) ? t('st_' + hv[i]) : hv[i]) + '</span></button>';
                }
                html += '</div>';
            }
            break;
        case 'media_player':
            if (a.media_title) html += '<div class="media-info"><b>' + esc(a.media_title) + '</b>' + (a.media_artist ? '<span>' + esc(a.media_artist) + '</span>' : '') + '</div>';
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_prev'), 'prev', 'media_previous_track') + ctrlBtn(t('act_play_pause'), v === 'playing' ? 'pause' : 'play', 'media_play_pause', ' data-autofocus') +
                ctrlBtn(t('act_next'), 'next', 'media_next_track') + '</div>';
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_vol_down'), 'minus', 'volume_down') + ctrlBtn(t('act_vol_up'), 'plus', 'volume_up') +
                ctrlBtn(t('act_mute'), 'mute', 'mute', '', a.is_volume_muted ? 'active' : '') + ctrlBtn(v === 'off' ? t('act_turn_on') : t('act_turn_off'), 'power', 'toggle') + '</div>';
            if (a.volume_level !== undefined) html += '<div class="bar"><i style="width:' + Math.round(a.volume_level * 100) + '%"></i></div>';
            break;
        case 'vacuum':
            html += '<div class="ctrl-row">' + ctrlBtn(t('act_start'), 'play', 'start', ' data-autofocus') + ctrlBtn(t('act_stop'), 'pause', 'pause') + ctrlBtn(t('act_dock'), 'home', 'return_to_base') + '</div>';
            break;
        case 'alarm_control_panel':
            html += '<div class="ctrl-row wrap">' + ctrlBtn(t('st_disarmed'), 'unlock', 'alarm_disarm', ' data-autofocus', v === 'disarmed' ? 'active' : '') +
                ctrlBtn(t('st_armed_home'), 'home', 'alarm_arm_home', '', v === 'armed_home' ? 'active' : '') +
                ctrlBtn(t('st_armed_away'), 'shield', 'alarm_arm_away', '', v === 'armed_away' ? 'active' : '') + '</div>';
            break;
        case 'number': case 'input_number':
            html += stepper(t('act_value'), fmtNumber(v) + (a.unit_of_measurement ? ' ' + a.unit_of_measurement : ''), 'num', ' data-autofocus');
            break;
        case 'select': case 'input_select':
            var opts = a.options || [];
            html += '<div class="ctrl-row wrap">';
            for (var j = 0; j < opts.length; j++) {
                html += '<button class="btn chip focusable' + (opts[j] === v ? ' active' : '') + '"' + (opts[j] === v ? ' data-autofocus' : '') + ' data-action="ent" data-svc="select" data-value="' + esc(opts[j]) + '">' + esc(opts[j]) + '</button>';
            }
            html += '</div>';
            break;
        }
        return html;
    }

    var HIDDEN_ATTRS = { friendly_name: 1, icon: 1, entity_picture: 1, supported_features: 1, supported_color_modes: 1, hvac_modes: 1, options: 1, attribution: 1, entity_id: 1, editable: 1, restored: 1 };

    function renderDialog(initial) {
        var d = App.dialog;
        var layer = $('dialog');
        if (!d) return;
        var html = '';
        if (d.type === 'entity') {
            var id = d.entityId;
            var s = App.hass.states[id];
            if (!s) { closeDialog(); return; }
            var fav = (App.config.favorites || []).indexOf(id) >= 0;
            html += '<div class="dialog card"><div class="dialog-head"><div class="tile-icon big' + (isOn(id, s) ? ' on' : '') + '">' + Lovelace.icon(id, s) + '</div>' +
                '<div><h2>' + esc(nameOf(id)) + '</h2><div class="dialog-state">' + esc(Lovelace.stateText(id, s)) + '</div></div></div>';
            html += entityControls(id, s);
            var attrs = s.attributes || {};
            var keys = Object.keys(attrs).filter(function (k) { return !HIDDEN_ATTRS[k] && attrs[k] !== null && typeof attrs[k] !== 'object'; }).slice(0, 8);
            if (keys.length || s.last_changed) {
                html += '<div class="attrs">';
                if (s.last_changed) html += row(t('last_changed'), esc(timeAgo(new Date(s.last_changed).getTime())));
                for (var i = 0; i < keys.length; i++) html += row(keys[i].replace(/_/g, ' '), esc(attrs[keys[i]]));
                html += '</div>';
            }
            html += '<div class="row-buttons"><button class="btn ghost focusable" data-action="close-dialog">' + esc(t('close')) + '</button></div></div>';
        } else if (d.type === 'confirm') {
            html += '<div class="dialog card small"><h2>' + esc(d.text) + '</h2><div class="row-buttons">' +
                '<button class="btn danger focusable" data-action="confirm-yes" data-autofocus>' + esc(t('yes')) + '</button>' +
                '<button class="btn focusable" data-action="close-dialog">' + esc(t('no')) + '</button></div></div>';
        } else if (d.type === 'web') {
            html += '<div class="webframe"><iframe src="' + esc(d.url) + '" allow="fullscreen"></iframe><div class="webframe-hint">' + esc(t('web_opening')) + '</div></div>';
        }

        var cur = Nav.current();
        var focusKey = !initial && cur && layer.contains(cur) ? keyOf(cur) : null;
        layer.innerHTML = html;
        layer.className = 'dialog-layer open' + (d.type === 'web' ? ' web' : '');
        if (focusKey) {
            var el = findByKey(layer, focusKey);
            if (el) { Nav.focus(el, true); return; }
        }
        Nav.reset();
    }

    /* ---------------------------------------------------- entity actions */

    var TOGGLE_DOMAINS = { light: 1, 'switch': 1, fan: 1, input_boolean: 1, automation: 1, siren: 1, humidifier: 1, cover: 1 };

    function primaryAction(id) {
        var d = domainOf(id);
        var h = App.hass;
        if (TOGGLE_DOMAINS[d]) { h.callService(d, 'toggle', {}, id, actionResult); return; }
        if (d === 'scene' || d === 'script') { h.callService(d, 'turn_on', {}, id, actionResult); flash(id); return; }
        if (d === 'button' || d === 'input_button') { h.callService(d, 'press', {}, id, actionResult); flash(id); return; }
        openDialog({ type: 'entity', entityId: id });
    }

    function flash(id) {
        var tiles = document.querySelectorAll('[data-entity="' + id + '"]');
        for (var i = 0; i < tiles.length; i++) {
            (function (el) {
                el.classList.add('flash');
                setTimeout(function () { el.classList.remove('flash'); }, 600);
            })(tiles[i]);
        }
    }

    function actionResult(err) {
        if (err) toast(t('err_generic') + ': ' + err.message);
    }

    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    function entityService(id, name, value) {
        var h = App.hass;
        var s = h.states[id];
        var d = domainOf(id);
        var a = (s && s.attributes) || {};
        var cb = actionResult;
        switch (name) {
        case 'brightness_up': case 'brightness_down':
            var cur = s.state === 'on' && a.brightness ? Math.round(a.brightness / 2.55) : 0;
            var nb = clamp(Math.round((cur + (name === 'brightness_up' ? 10 : -10)) / 10) * 10, 0, 100);
            if (nb === 0) h.callService('light', 'turn_off', {}, id, cb);
            else h.callService('light', 'turn_on', { brightness_pct: nb }, id, cb);
            return;
        case 'speed_up': case 'speed_down':
            var step = a.percentage_step || 10;
            var np = clamp((s.state === 'on' ? (a.percentage || 0) : 0) + (name === 'speed_up' ? step : -step), 0, 100);
            h.callService('fan', 'set_percentage', { percentage: Math.round(np) }, id, cb);
            return;
        case 'temp_up': case 'temp_down':
            var ts = a.target_temp_step || (a.temperature_unit === '°F' ? 1 : 0.5);
            var nt = clamp((a.temperature || 20) + (name === 'temp_up' ? ts : -ts), a.min_temp || 5, a.max_temp || 35);
            h.callService('climate', 'set_temperature', { temperature: Math.round(nt * 10) / 10 }, id, cb);
            return;
        case 'num_up': case 'num_down':
            var ns = a.step || 1;
            var nv = clamp(parseFloat(s.state) + (name === 'num_up' ? ns : -ns), a.min !== undefined ? a.min : -1e9, a.max !== undefined ? a.max : 1e9);
            h.callService(d, 'set_value', { value: Math.round(nv * 1000) / 1000 }, id, cb);
            return;
        case 'hvac':
            h.callService('climate', 'set_hvac_mode', { hvac_mode: value }, id, cb);
            return;
        case 'select':
            h.callService(d, 'select_option', { option: value }, id, cb);
            return;
        case 'mute':
            h.callService('media_player', 'volume_mute', { is_volume_muted: !a.is_volume_muted }, id, cb);
            return;
        case 'alarm_disarm': case 'alarm_arm_home': case 'alarm_arm_away':
            h.callService(d, name, {}, id, cb);
            return;
        default:
            h.callService(d, name, {}, id, cb);
        }
    }

    function toggleFavorite(id) {
        var fav = (App.config.favorites || []).slice();
        var i = fav.indexOf(id);
        if (i >= 0) fav.splice(i, 1); else fav.push(id);
        saveConfig({ favorites: fav });
        toast((i >= 0 ? t('fav_remove') : t('fav_add')) + ': ' + nameOf(id));
        var tiles = document.querySelectorAll('[data-entity="' + id + '"]');
        if (App.view && App.view.name === 'section') renderView(true);
        else for (var k = 0; k < tiles.length; k++) tiles[k].outerHTML = tileHtml(id);
        if (App.dialog && App.dialog.type === 'entity') renderDialog();
    }

    /* ---------------------------------------------------------- web UI -- */

    function serverUrl() {
        return App.status && (App.status.connectUrl || App.status.server) || '';
    }

    /*
     * The real Home Assistant frontend. "app" mode loads it in this app's own
     * window: webOSUserScripts/userScript.js then hands it our token through
     * HA's external auth (as the Android companion app does), so there is no
     * second login, and Back returns here. "browser" uses the TV browser.
     */
    function openWeb(path) {
        var server = serverUrl();
        if (!server) return;
        var url = server + (path || '');
        var mode = (App.config.ui && App.config.ui.webMode) || 'app';
        if (!Luna.isWebOS() || Luna.isDemo()) { global.open(url, '_blank'); return; }
        if (mode !== 'browser') {
            svc('getAccessToken', {}, function (err, p) {
                if (err) { toast(t('err_generic') + ': ' + err.message); return; }
                try { global.localStorage.setItem('hawebos-return', JSON.stringify({ view: App.view, at: Date.now() })); } catch (e) { /* ignore */ }
                var auth = encodeURIComponent(JSON.stringify({ t: p.accessToken, e: p.expiresIn || 1800 }));
                toast(t('web_opening'));
                global.location.href = url + (url.indexOf('?') >= 0 ? '&' : '?') + 'external_auth=1#hawebos=' + auth;
            });
            return;
        }
        Luna.call('luna://com.webos.applicationManager/launch', { id: 'com.webos.app.browser', params: { target: url } }, function (err) {
            if (err) toast(t('err_generic') + ': ' + err.message);
        });
    }

    function openUrl(url) {
        if (!url) return;
        if (url.charAt(0) === '/') { openWeb(url); return; }
        if (!Luna.isWebOS() || Luna.isDemo()) { global.open(url, '_blank'); return; }
        Luna.call('luna://com.webos.applicationManager/launch', { id: 'com.webos.app.browser', params: { target: url } }, function () {});
    }

    function loadLog() {
        svc('getLog', {}, function (err, p) {
            App.logLines = (p && p.lines) || [];
            if (App.view && App.view.name === 'log') renderView(true);
        });
    }

    /* --------------------------------------------------------- actions -- */

    var actions = {
        reload: function () { global.location.reload(); },
        go: function (el) { go(el.getAttribute('data-view'), el.getAttribute('data-param')); },
        'open-web': function () { openWeb(App.view && App.view.name === 'dash' ? Lovelace.webPath() : ''); },
        lv: function (el) { Lovelace.activate(el); },
        'lv-tab': function (el) { go('dash', el.getAttribute('data-param'), true); },
        'lv-back': function () { back(); },
        'lv-web': function () { openWeb(Lovelace.webPath()); },
        tile: function (el) { primaryAction(el.getAttribute('data-entity')); },
        ent: function (el) {
            if (!App.dialog) return;
            entityService(App.dialog.entityId, el.getAttribute('data-svc'), el.getAttribute('data-value'));
        },
        fav: function (el) { toggleFavorite(el.getAttribute('data-entity-id')); },
        'close-dialog': function () { closeDialog(); },
        'confirm-yes': function () {
            var fn = App.dialog && App.dialog.onYes;
            closeDialog();
            if (fn) fn();
        },
        'test-notification': function () { svc('testNotification', {}, function (err) { if (err) toast(err.message); }); },
        'clear-notifications': function () { svc('clearNotifications', {}); },
        'notif-read': function (el) { svc('markRead', { id: el.getAttribute('data-id') }); },
        'notif-action': function (el) {
            svc('notificationAction', { id: el.getAttribute('data-id'), action: el.getAttribute('data-act') }, function (err) {
                toast(err ? err.message : '✓ ' + el.textContent);
            });
        },
        svc: function (el) {
            var m = el.getAttribute('data-method');
            el.classList.add('busy');
            svc(m, {}, function (err) {
                el.classList.remove('busy');
                toast(err ? err.message : '✓ ' + el.textContent);
                if (m === 'reconnect' && App.hass) App.hass.reconnect();
            });
        },
        elevate: function (el) {
            el.classList.add('busy');
            toast(t('tv_elevating'));
            svc('elevate', {}, function (err) {
                el.classList.remove('busy');
                // On success the service restarts as root; the status
                // subscription reconnects by itself.
                toast(err ? err.message : t('tv_elevated_ok'));
            });
        },
        'load-log': function () { loadLog(); },
        'toggle-setting': function (el) {
            var key = el.getAttribute('data-key');
            var val = key === 'insecure' ? !(App.status && App.status.insecure) : App.config[key] === false;
            var patch = {};
            patch[key] = val;
            saveConfig(patch);
            var sw = el.querySelector('.switch');
            if (sw) { if (val) sw.classList.add('on'); else sw.classList.remove('on'); }
            if (key === 'insecure' && App.status) App.status.insecure = val;
        },
        'choice-setting': function (el) {
            var key = el.getAttribute('data-key');
            var value = el.getAttribute('data-value');
            if (key.indexOf('ui.') === 0) {
                var ui = {};
                for (var k in App.config.ui) if (Object.prototype.hasOwnProperty.call(App.config.ui, k)) ui[k] = App.config.ui[k];
                ui[key.substr(3)] = value;
                saveConfig({ ui: ui });
            } else {
                var patch = {};
                patch[key] = value;
                saveConfig(patch);
            }
            if (key === 'language') {
                I18n.setLanguage(value);
                renderShell();
            }
            renderView(true);
        },
        'save-device-name': function () {
            var v = $('device-name').value;
            saveConfig({ deviceName: v });
            toast('✓ ' + v);
        },
        logout: function () {
            openDialog({
                type: 'confirm', text: t('set_logout_confirm'), onYes: function () {
                    if (Luna.isDemo() && Luna.isWebOS()) { Luna.setDemo(false); global.location.reload(); return; }
                    svc('logout', {});
                }
            });
        },

        /* setup */
        'setup-insecure': function (el) {
            App.setup.insecure = !App.setup.insecure;
            var sw = el.querySelector('.switch');
            if (sw) { if (App.setup.insecure) sw.classList.add('on'); else sw.classList.remove('on'); }
        },
        'setup-demo': function () {
            Luna.setDemo(true);
            global.location.reload();
        },
        'setup-connect': function () {
            var S = App.setup;
            S.server = $('server').value;
            setupBusy();
            svc('discover', { server: S.server, insecure: S.insecure }, function (err, p) {
                if (err) { setupError(err); return; }
                S.server = p.server;
                S.providers = (p.providers || []).filter(function (x) { return x.type !== 'command_line' || true; });
                S.step = 'method';
                S.prevStep = 'method';
                renderView();
            });
        },
        'setup-back': function () { back(); },
        'setup-token-mode': function () { App.setup.step = 'token'; App.setup.prevStep = 'token'; App.setup.error = null; renderView(); },
        'setup-provider': function (el) {
            var S = App.setup;
            var p = S.providers[parseInt(el.getAttribute('data-index'), 10)];
            S.values = {};
            setupBusy();
            svc('loginStart', { server: S.server, insecure: S.insecure, provider: { type: p.type, id: p.id } }, function (err, r) {
                if (err) { setupError(err); return; }
                setupHandleStep(r.step, false);
            });
        },
        'setup-select': function (el) {
            App.setup.values[el.getAttribute('data-field')] = el.getAttribute('data-value');
            var sibs = el.parentNode.querySelectorAll('.btn');
            for (var i = 0; i < sibs.length; i++) sibs[i].classList.remove('active');
            el.classList.add('active');
            var f = App.setup.flow;
            // Single select field (trusted networks): submit straight away.
            if (f && f.fields.length === 1) actions['setup-submit']();
        },
        'setup-submit': function () {
            var S = App.setup;
            var inputs = document.querySelectorAll('.flow-field');
            for (var i = 0; i < inputs.length; i++) S.values[inputs[i].getAttribute('data-name')] = inputs[i].value;
            var data = {};
            for (var j = 0; j < S.flow.fields.length; j++) {
                var fd = S.flow.fields[j];
                if (fd.type === 'boolean') data[fd.name] = true;
                else if (S.values[fd.name] !== undefined) data[fd.name] = S.values[fd.name];
            }
            setupBusy();
            svc('loginSubmit', { flowId: S.flow.flowId, data: data, server: S.server, insecure: S.insecure }, function (err, r) {
                if (err) { setupError(err); return; }
                if (r.step && r.step.type === 'form' && r.step.stepId === S.flow.stepId) S.values.password = '';
                setupHandleStep(r.step, r.done);
            });
        },
        'setup-token': function () {
            var S = App.setup;
            var token = $('token').value;
            setupBusy();
            svc('setToken', { server: S.server, insecure: S.insecure, token: token }, function (err) {
                if (err) { setupError(err); return; }
                toast(t('setup_done'));
            });
        }
    };

    function onClick(e) {
        var el = closest(e.target, 'data-action');
        if (!el) return;
        var fn = actions[el.getAttribute('data-action')];
        if (fn) {
            e.preventDefault();
            fn(el);
        }
    }

    function onColor(color, el) {
        var entity = el && el.getAttribute('data-entity');
        if (color === 'red') {
            if (App.hass) App.hass.reconnect();
            svc('reconnect', {});
            renderView(true);
            return true;
        }
        if (color === 'green') { go('notifications'); return true; }
        if (color === 'yellow' && App.view && App.view.name === 'dash') { openWeb(Lovelace.webPath()); return true; }
        if (!entity) return false;
        if (color === 'yellow') { toggleFavorite(entity); return true; }
        if (color === 'blue') { openDialog({ type: 'entity', entityId: entity }); return true; }
        return false;
    }

    /* ---------------------------------------------------------- start -- */

    function scale() {
        var w = global.innerWidth || 1920;
        var h = global.innerHeight || 1080;
        var s = Math.min(w / 1920, h / 1080);
        document.documentElement.style.fontSize = (16 * s) + 'px';
    }

    function init() {
        scale();
        Lovelace.init({
            app: App, esc: esc, t: t, stateText: stateText, isOn: isOn, nameOf: nameOf, toast: toast,
            entityList: entityList, sortedAreas: sortedAreas, serverUrl: serverUrl,
            result: actionResult,
            refresh: function () { if (App.view && App.view.name === 'dash') renderView(true); },
            go: function (name, param) { go(name, param); },
            openEntity: function (id) { openDialog({ type: 'entity', entityId: id }); },
            openWeb: openWeb,
            openUrl: openUrl,
            confirm: function (text, fn) { openDialog({ type: 'confirm', text: text, onYes: fn }); },
            flash: function (el) {
                if (!el) return;
                el.classList.add('flash');
                setTimeout(function () { el.classList.remove('flash'); }, 600);
            }
        });
        global.addEventListener('resize', scale);
        Nav.init();
        Nav.onBack(back);
        Nav.onColor(onColor);
        document.addEventListener('click', onClick, false);
        document.addEventListener('webOSRelaunch', function (e) {
            var p = e && e.detail;
            if (p && p.view === 'notifications' && App.status && App.status.configured) go('notifications');
        }, false);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && App.hass && App.hass.status !== 'ready') App.hass.reconnect();
        }, false);
        setInterval(renderHeader, 20000);
        $('root').innerHTML = '<div class="center-page"><div class="spinner"></div><p class="muted">' + esc(t('loading')) + '</p></div>';
        startService();
    }

    global.Ui = {
        toast: toast,
        keyAction: function (el, fn) { return Lovelace.keyAction(el, fn); },
        _app: App
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, false);
    else init();
})(window);
