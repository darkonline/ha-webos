/*
 * Home Assistant for webOS — the user's own dashboards, drawn for the TV.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Reads the dashboards, views and cards configured in Home Assistant
 * (lovelace/config) and renders them with native, remote-friendly cards:
 * the same layout (sections grid, masonry, panel), names, icons, actions
 * and conditions as the web UI. Cards it does not know (custom:*) fall back
 * to plain tiles of the entities they use. Plain ES5.
 */
(function (global) {
    'use strict';

    var api = null;            // helpers from app.js, see init()
    var t = global.I18n.t;

    var ROW = 5;               // rem — one grid row of a sections view
    var GAP = 1;               // rem
    var COL_MIN = 27;          // rem — narrowest section column

    var D = {
        loaded: false,
        loading: false,
        waiting: [],
        error: null,
        panels: [],            // ordered sidebar dashboards [{ urlPath, title, icon }]
        allPanels: {},         // urlPath -> panel
        defaultPanel: null,
        user: null,
        configs: {},           // urlPath -> { config } | { error } | { loading }
        tr: {},                // translation key -> text
        trLang: null,
        icComp: {},            // frontend/get_icons entity_component
        icEnt: {}              // frontend/get_icons entity (by integration)
    };

    var cards = {};            // cid -> { cfg, size, ctx }
    var deps = {};             // entity_id -> { cid: true }
    var data = {};             // cid -> async card data
    var toMount = [];
    var current = null;        // { urlPath, viewIndex }
    var updateQueue = {};
    var updateTimer = null;
    var lovelaceSub = null;

    /* ------------------------------------------------------- helpers -- */

    function H() { return api.app.hass; }
    function S(id) { var h = H(); return h && id ? h.states[id] : null; }
    function esc(s) { return api.esc(s); }
    function domainOf(id) { return String(id).split('.')[0]; }
    function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
    function isEntityId(v) { return typeof v === 'string' && /^[a-z_]+\.[a-z0-9_]+$/.test(v); }
    function remPx() { return parseFloat(document.documentElement.style.fontSize) || 16; }
    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
    function lang() { return global.I18n.language(); }

    function asList(v) {
        if (v === undefined || v === null) return [];
        return Object.prototype.toString.call(v) === '[object Array]' ? v : [v];
    }

    function serverUrl() { return api.serverUrl() || ''; }
    function absUrl(u) {
        if (!u || typeof u !== 'string') return '';
        if (/^https?:\/\//i.test(u) || /^data:image\//.test(u)) return u;
        if (u.charAt(0) === '/') return serverUrl() + u;
        return u;
    }

    function fmtNum(v, dp) {
        var n = parseFloat(v);
        if (isNaN(n)) return String(v);
        // Without a precision HA formats like Intl does by default:
        // at most three decimals and no trailing zeros ("703.0" -> "703").
        var s = dp !== null && dp !== undefined ? n.toFixed(dp) : String(Math.round(n * 1000) / 1000);
        if (/e/i.test(s)) s = n.toFixed(dp || 0);
        var neg = s.charAt(0) === '-';
        if (neg) s = s.substr(1);
        var parts = s.split('.');
        var ru = lang() === 'ru';
        if (parts[0].length > 3) parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ru ? ' ' : ',');
        return (neg ? '−' : '') + parts[0] + (parts.length > 1 ? (ru ? ',' : '.') + parts[1] : '');
    }

    function withUnit(num, unit) {
        if (!unit) return num;
        return num + (unit === '%' && lang() !== 'ru' ? '' : ' ') + unit;
    }

    function timeText(iso) {
        var d = new Date(iso);
        if (isNaN(d.getTime())) return String(iso);
        var diff = (d.getTime() - Date.now()) / 60000;
        var a = Math.abs(diff);
        var ru = lang() === 'ru';
        var txt;
        if (a < 1) return ru ? 'сейчас' : 'now';
        if (a < 60) txt = Math.round(a) + (ru ? ' мин' : ' min');
        else if (a < 48 * 60) txt = Math.round(a / 60) + (ru ? ' ч' : ' h');
        else txt = Math.round(a / 1440) + (ru ? ' дн' : ' d');
        return diff < 0 ? (ru ? txt + ' назад' : txt + ' ago') : (ru ? 'через ' + txt : 'in ' + txt);
    }

    function hhmm(d) { return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes(); }

    function dayName(d, long) {
        try { return d.toLocaleDateString(lang(), long ? { weekday: 'long', day: 'numeric', month: 'long' } : { weekday: 'short' }); } catch (e) { return d.toDateString().substr(0, 3); }
    }

    /* ---------------------------------------------- states and icons -- */

    function trState(id, s) {
        var d = domainOf(id);
        var e = (H().entities || {})[id] || {};
        var st = s.state;
        var a = s.attributes || {};
        var r;
        if (e.platform && e.translationKey) {
            r = D.tr['component.' + e.platform + '.entity.' + d + '.' + e.translationKey + '.state.' + st];
            if (r) return r;
        }
        if (a.device_class) {
            r = D.tr['component.' + d + '.entity_component.' + a.device_class + '.state.' + st];
            if (r) return r;
        }
        return D.tr['component.' + d + '.entity_component._.state.' + st] || null;
    }

    var NUMERIC = { sensor: 1, number: 1, input_number: 1, counter: 1 };

    function stateText(id, s) {
        if (!s) return t('unavailable');
        var d = domainOf(id);
        var a = s.attributes || {};
        var v = s.state;
        if (v === 'unavailable') return t('unavailable');
        if (v === 'unknown') return t('unknown');
        var e = (H().entities || {})[id] || {};
        if (NUMERIC[d] && a.device_class !== 'enum' && v !== '' && !isNaN(Number(v))) {
            return withUnit(fmtNum(v, e.precision), a.unit_of_measurement);
        }
        if (a.device_class === 'timestamp' || (d === 'input_datetime' && a.has_date && a.has_time)) return timeText(v);
        if (d === 'light' && v === 'on' && a.brightness) return Math.round(a.brightness / 2.55) + '%';
        if (d === 'cover' && v === 'open' && a.current_position !== undefined && a.current_position < 100) return a.current_position + '%';
        if (d === 'fan' && v === 'on' && a.percentage) return a.percentage + '%';
        if (d === 'media_player' && (v === 'playing' || v === 'paused') && a.media_title) return a.media_title;
        if (d === 'climate') {
            var cur = a.current_temperature !== undefined && a.current_temperature !== null ? fmtNum(a.current_temperature) + '° · ' : '';
            var mode = trState(id, s) || v;
            return cur + mode + (a.temperature !== undefined && a.temperature !== null && v !== 'off' ? ' → ' + fmtNum(a.temperature) + '°' : '');
        }
        if (d === 'weather') {
            return (trState(id, s) || v) + (a.temperature !== undefined ? ' · ' + withUnit(fmtNum(a.temperature), a.temperature_unit) : '');
        }
        var tr = trState(id, s);
        if (tr) return tr;
        return api.stateText(id, s);
    }

    function pickIcon(r, s) {
        if (!r) return null;
        var st = s ? s.state : null;
        if (r.state && st !== null && own(r.state, st)) return r.state[st];
        if (r.range && s && !isNaN(parseFloat(st))) {
            var n = parseFloat(st), best = null, bestK = -Infinity;
            for (var k in r.range) if (own(r.range, k) && parseFloat(k) <= n && parseFloat(k) > bestK) { bestK = parseFloat(k); best = r.range[k]; }
            if (best) return best;
        }
        return r['default'] || null;
    }

    function entityIconName(id, s) {
        if (!id) return null;
        var a = (s && s.attributes) || {};
        if (a.icon) return a.icon;
        var e = (H().entities || {})[id] || {};
        if (e.icon) return e.icon;
        var d = domainOf(id);
        if (e.platform && e.translationKey) {
            var ei = D.icEnt[e.platform] && D.icEnt[e.platform][d] && D.icEnt[e.platform][d][e.translationKey];
            var v = pickIcon(ei, s);
            if (v) return v;
        }
        var comp = D.icComp[d];
        if (comp) {
            var r = (a.device_class && comp[a.device_class]) || comp._;
            var v2 = pickIcon(r, s);
            if (v2) return v2;
        }
        return null;
    }

    function iconHtml(name, id, s, cls) {
        return global.Mdi.svg(name || entityIconName(id, s), cls, id ? global.Icons.forEntity(id, s) : 'info');
    }

    function entityName(id, cfgName) {
        if (typeof cfgName === 'string' && cfgName !== '') return cfgName;
        return id ? api.nameOf(id) : '';
    }

    function isActive(id, s) {
        if (!s || !id) return false;
        return api.isOn(id, s);
    }

    var COLORS = { light: 'amber', 'switch': 'amber', input_boolean: 'amber', automation: 'amber', siren: 'red', fan: 'cyan', cover: 'purple',
        media_player: 'blue', vacuum: 'teal', person: 'green', device_tracker: 'green', humidifier: 'blue', water_heater: 'orange',
        binary_sensor: 'amber', script: 'blue', remote: 'blue', camera: 'blue', valve: 'blue', lawn_mower: 'green' };

    function colorOf(id, s, cfgColor) {
        if (cfgColor && cfgColor !== 'state' && /^[a-z-]+$/.test(cfgColor)) return 'c-' + cfgColor;
        var d = domainOf(id);
        if (d === 'climate') return s.state === 'cool' ? 'c-blue' : (s.state === 'heat' ? 'c-orange' : (s.state === 'fan_only' ? 'c-cyan' : 'c-amber'));
        if (d === 'lock') return s.state === 'unlocked' ? 'c-red' : 'c-green';
        if (d === 'alarm_control_panel') return s.state === 'triggered' ? 'c-red' : 'c-green';
        return 'c-' + (COLORS[d] || 'amber');
    }

    function serviceName(cfg) { return cfg && (cfg.perform_action || cfg.service); }

    /* ------------------------------------------------------ loading -- */

    function sendP(msg, cb) { H().send(msg, function (err, res) { cb(err, res); }); }

    function load(cb) {
        var h = H();
        if (!h || !h.send || h.status !== 'ready') { if (cb) cb(); return; }
        if (cb) D.waiting.push(cb);
        if (D.loading) return;
        D.loading = true;
        var left = 7;
        var r = {};
        function done() {
            if (--left > 0) return;
            buildPanels(r);
            D.loading = false;
            D.loaded = true;
            loadIntegrationData(function () {
                var list = D.waiting;
                D.waiting = [];
                for (var i = 0; i < list.length; i++) list[i]();
            });
        }
        sendP({ type: 'get_panels' }, function (e, x) { r.panels = x || {}; done(); });
        sendP({ type: 'lovelace/dashboards/list' }, function (e, x) { r.dashboards = x || []; done(); });
        sendP({ type: 'frontend/get_user_data', key: 'sidebar' }, function (e, x) { r.sidebar = (x && x.value) || {}; done(); });
        sendP({ type: 'frontend/get_user_data', key: 'core' }, function (e, x) { r.userCore = (x && x.value) || {}; done(); });
        sendP({ type: 'frontend/get_system_data', key: 'core' }, function (e, x) { r.sysCore = (x && x.value) || {}; done(); });
        sendP({ type: 'auth/current_user' }, function (e, x) { D.user = x || null; done(); });
        sendP({ type: 'frontend/get_icons', category: 'entity_component' }, function (e, x) { D.icComp = (x && x.resources) || {}; done(); });
        // Live reload when a dashboard is edited in the web UI.
        if (lovelaceSub) lovelaceSub.unsubscribe();
        lovelaceSub = h.subscribe ? h.subscribe({ type: 'subscribe_events', event_type: 'lovelace_updated' }, function (ev) {
            var u = ev && ev.data && ev.data.url_path;
            var key = u || 'lovelace';
            delete D.configs[key];
            if (u === null || u === undefined) delete D.configs.lovelace;
            if (current && (current.urlPath === key || (!u && current.urlPath === 'lovelace'))) api.refresh();
        }) : null;
    }

    function loadIntegrationData(cb) {
        var ents = H().entities || {};
        var pl = {};
        for (var id in ents) if (own(ents, id) && ents[id].platform) pl[ents[id].platform] = true;
        var list = Object.keys(pl);
        var left = 2;
        function done() { if (--left === 0) cb(); }
        var language = lang();
        sendP({ type: 'frontend/get_translations', language: language, category: 'entity_component' }, function (e, x) {
            var res = (x && x.resources) || {};
            for (var k in res) if (own(res, k)) D.tr[k] = res[k];
            if (!list.length) { D.trLang = language; done(); return; }
            sendP({ type: 'frontend/get_translations', language: language, category: 'entity', integration: list }, function (e2, y) {
                var res2 = (y && y.resources) || {};
                for (var k2 in res2) if (own(res2, k2)) D.tr[k2] = res2[k2];
                D.trLang = language;
                done();
            });
        });
        if (!list.length) { done(); return; }
        sendP({ type: 'frontend/get_icons', category: 'entity', integration: list }, function (e, x) {
            D.icEnt = (x && x.resources) || {};
            done();
        });
    }

    function buildPanels(r) {
        var panels = r.panels || {};
        var dash = {};
        var i;
        for (i = 0; i < (r.dashboards || []).length; i++) dash[r.dashboards[i].url_path] = r.dashboards[i];
        var order = (r.sidebar && r.sidebar.panelOrder) || [];
        var hidden = (r.sidebar && r.sidebar.hiddenPanels) || [];
        var admin = !D.user || D.user.is_admin;
        var list = [];
        D.allPanels = {};
        for (var k in panels) {
            if (!own(panels, k)) continue;
            var p = panels[k];
            if (p.component_name !== 'lovelace') continue;
            var meta = dash[k];
            var item = {
                urlPath: k,
                title: p.title || (meta && meta.title) || (k === 'lovelace' ? t('lv_overview') : k),
                icon: p.icon || (meta && meta.icon) || 'mdi:view-dashboard',
                order: order.indexOf(k)
            };
            D.allPanels[k] = item;
            if (hidden.indexOf(k) >= 0) continue;
            if (meta && meta.show_in_sidebar === false) continue;
            if (p.require_admin && !admin) continue;
            list.push(item);
        }
        var def = (r.userCore && r.userCore.default_panel) || (r.sysCore && r.sysCore.default_panel) || 'lovelace';
        list.sort(function (a, b) {
            if (a.order >= 0 && b.order >= 0) return a.order - b.order;
            if (a.order >= 0) return -1;
            if (b.order >= 0) return 1;
            if (a.urlPath === def) return -1;
            if (b.urlPath === def) return 1;
            return a.title.toLowerCase() < b.title.toLowerCase() ? -1 : 1;
        });
        D.panels = list;
        D.defaultPanel = D.allPanels[def] ? def : (list[0] && list[0].urlPath) || null;
    }

    function loadConfig(urlPath) {
        var c = D.configs[urlPath];
        if (c) return c;
        c = D.configs[urlPath] = { loading: true };
        sendP({ type: 'lovelace/config', url_path: urlPath === 'lovelace' ? null : urlPath }, function (err, res) {
            if (err && urlPath === 'lovelace') {
                // Not configured yet: HA shows an auto-generated dashboard.
                D.configs[urlPath] = { config: { strategy: { type: 'original-states' } } };
            } else if (err) {
                D.configs[urlPath] = { error: err.message };
            } else {
                D.configs[urlPath] = { config: res || {} };
            }
            if (current && current.urlPath === urlPath) api.refresh();
        });
        return D.configs[urlPath];
    }

    /* ---------------------------------------------------- conditions -- */

    function checkCondition(c) {
        if (!c) return true;
        var type = c.condition || (c.entity ? 'state' : null);
        var i;
        if (type === 'and') { for (i = 0; i < (c.conditions || []).length; i++) if (!checkCondition(c.conditions[i])) return false; return true; }
        if (type === 'or') { for (i = 0; i < (c.conditions || []).length; i++) if (checkCondition(c.conditions[i])) return true; return !(c.conditions || []).length; }
        if (type === 'not') { for (i = 0; i < (c.conditions || []).length; i++) if (checkCondition(c.conditions[i])) return false; return true; }
        if (type === 'screen') {
            try { return !c.media_query || global.matchMedia(c.media_query).matches; } catch (e) { return true; }
        }
        if (type === 'user') return !D.user || asList(c.users).indexOf(D.user.id) >= 0;
        var s = S(c.entity);
        var value = s ? (c.attribute ? (s.attributes || {})[c.attribute] : s.state) : 'unavailable';
        if (type === 'numeric_state') {
            var n = parseFloat(value);
            if (isNaN(n)) return false;
            var above = typeof c.above === 'string' && S(c.above) ? parseFloat(S(c.above).state) : c.above;
            var below = typeof c.below === 'string' && S(c.below) ? parseFloat(S(c.below).state) : c.below;
            if (above !== undefined && above !== null && !(n > parseFloat(above))) return false;
            if (below !== undefined && below !== null && !(n < parseFloat(below))) return false;
            return true;
        }
        if (type === 'state') {
            var str = value === undefined || value === null ? '' : String(value);
            if (c.state !== undefined) {
                var ok = false, list = asList(c.state);
                for (i = 0; i < list.length; i++) {
                    var target = isEntityId(list[i]) && S(list[i]) ? S(list[i]).state : String(list[i]);
                    if (target === str) ok = true;
                }
                if (!ok) return false;
            }
            if (c.state_not !== undefined) {
                var nl = asList(c.state_not);
                for (i = 0; i < nl.length; i++) {
                    var tn = isEntityId(nl[i]) && S(nl[i]) ? S(nl[i]).state : String(nl[i]);
                    if (tn === str) return false;
                }
            }
            return true;
        }
        return true;
    }

    function checkAll(list) {
        list = asList(list);
        for (var i = 0; i < list.length; i++) if (!checkCondition(list[i])) return false;
        return true;
    }

    /* Entities a config refers to (for live updates). Nested cards are not
     * included: they register themselves. */
    function collectEntities(cfg, out, depth) {
        out = out || {};
        depth = depth || 0;
        if (!cfg || depth > 6) return out;
        if (typeof cfg === 'string') { if (isEntityId(cfg)) out[cfg] = true; return out; }
        if (typeof cfg !== 'object') return out;
        for (var k in cfg) {
            if (!own(cfg, k)) continue;
            if (k === 'cards' || k === 'card' || k === 'content') continue;
            var v = cfg[k];
            if (typeof v === 'string') { if (isEntityId(v) && (k === 'entity' || k === 'entity_id' || k === 'entities' || S(v))) out[v] = true; }
            else if (v && typeof v === 'object') collectEntities(v, out, depth + 1);
        }
        return out;
    }

    /* ------------------------------------------------------- actions -- */

    var TOGGLE = { light: 1, 'switch': 1, fan: 1, input_boolean: 1, automation: 1, siren: 1, humidifier: 1, cover: 1, valve: 1, climate: 0, media_player: 0, lock: 0 };

    function defaultAction(id) {
        if (!id) return { action: 'none' };
        var d = domainOf(id);
        if (TOGGLE[d]) return { action: 'toggle' };
        if (d === 'scene' || d === 'script') return { action: 'perform-action', perform_action: d + '.turn_on', target: { entity_id: id } };
        if (d === 'button' || d === 'input_button') return { action: 'perform-action', perform_action: d + '.press', target: { entity_id: id } };
        if (d === 'lock') return { action: 'more-info' };
        return { action: 'more-info' };
    }

    function runAction(a, id, el) {
        a = a || defaultAction(id);
        if (a.confirmation) {
            var text = (a.confirmation && a.confirmation.text) || t('lv_confirm');
            api.confirm(text, function () { var b = {}; for (var k in a) if (own(a, k) && k !== 'confirmation') b[k] = a[k]; runAction(b, id, el); });
            return;
        }
        var h = H();
        var type = a.action || 'more-info';
        if (a.entity) id = a.entity;
        switch (type) {
        case 'none':
            return;
        case 'toggle':
            if (!id) return;
            var d = domainOf(id);
            h.callService(TOGGLE[d] || d === 'climate' || d === 'media_player' ? d : 'homeassistant', 'toggle', {}, id, api.result);
            api.flash(el);
            return;
        case 'more-info':
            if (id && S(id)) api.openEntity(id);
            return;
        case 'call-service':
        case 'perform-action':
            var svc = serviceName(a);
            if (!svc || svc.indexOf('.') < 0) return;
            var msg = { type: 'call_service', domain: svc.split('.')[0], service: svc.split('.').slice(1).join('.'), service_data: a.data || a.service_data || {} };
            if (a.target) msg.target = a.target;
            h.send(msg, api.result);
            api.flash(el);
            return;
        case 'navigate':
            navigate(a.navigation_path || '');
            return;
        case 'url':
            if (a.url_path) api.openUrl(a.url_path);
            return;
        case 'assist':
            api.toast(t('lv_no_assist'));
            return;
        default:
            api.toast(t('lv_action_unsupported') + ': ' + type);
        }
    }

    function navigate(path) {
        if (!path) return;
        if (path.charAt(0) === '#') return;          // popups of custom cards
        var m = /^\/([^\/?#]+)(?:\/([^\/?#]+))?/.exec(path);
        if (m && D.allPanels[m[1]]) {
            api.go('dash', m[1] + (m[2] ? '|' + decodeURIComponent(m[2]) : ''));
            return;
        }
        api.openWeb(path);
    }

    /* --------------------------------------------------- card layout -- */

    var DEFAULT_COLS = { tile: 6, button: 3, gauge: 6, sensor: 6, clock: 6, 'entity': 6, 'light': 6, thermostat: 6, 'alarm-panel': 6, 'picture-entity': 6, 'area': 12 };

    function sizeOf(cfg, span) {
        if (!span) return '';
        var total = 12 * span;
        var go = cfg.grid_options || {};
        var lo = cfg.layout_options || {};
        var cols = go.columns;
        if (cols === undefined && lo.grid_columns !== undefined) cols = lo.grid_columns === 'full' ? 'full' : lo.grid_columns * 3;
        if (cols === 'full' || cols === undefined && (cfg.type === 'heading' || !DEFAULT_COLS[cfg.type])) cols = total;
        if (cols === undefined) cols = DEFAULT_COLS[cfg.type];
        cols = clamp(parseFloat(cols) || total, 1, total);
        var rows = go.rows;
        if (rows === undefined && lo.grid_rows !== undefined) rows = lo.grid_rows;
        if (rows === undefined || rows === null) {
            if (cfg.type === 'tile') rows = (cfg.vertical ? 2 : 1) + (cfg.features ? asList(cfg.features).length : 0);
            else if (cfg.type === 'button') rows = 2;
            else rows = 'auto';
        }
        var style = 'width:calc(' + (Math.round(cols / total * 100000) / 1000) + '% - ' + GAP + 'rem);';
        if (rows !== 'auto' && !isNaN(parseFloat(rows))) {
            var r = parseFloat(rows);
            style += 'height:' + (r * ROW + (r - 1) * GAP) + 'rem;';
        }
        return style;
    }

    var uid = 0;

    /* renderCard(cfg, cid, span) — span: section columns, or 0 inside stacks. */
    function renderCard(cfg, cid, span) {
        if (!cfg || typeof cfg !== 'object') return '';
        cards[cid] = { cfg: cfg, span: span };
        var ents = collectEntities(cfg);
        if (cfg.visibility) collectEntities(cfg.visibility, ents);
        for (var e in ents) if (own(ents, e)) (deps[e] = deps[e] || {})[cid] = true;
        if (!data[cid]) toMount.push(cid);
        var hidden = cfg.visibility && !checkAll(cfg.visibility);
        var inner = '';
        if (!hidden) {
            try { inner = renderInner(cfg, cid); } catch (err) {
                if (global.console) console.error(err);
                inner = '<div class="lv-card lv-error">' + esc(cfg.type) + ': ' + esc(err.message) + '</div>';
            }
        }
        if (cfg.type === 'conditional' && !inner) hidden = true;
        return '<div class="lv-c lv-t-' + esc(String(cfg.type || '').replace(/[^a-z0-9-]/gi, '')) + (hidden ? ' lv-hidden' : '') + '" data-croot="' + cid + '" style="' + sizeOf(cfg, span) + '">' + inner + '</div>';
    }

    function renderInner(cfg, cid) {
        var type = cfg.type || '';
        var fn = RENDER[type];
        if (fn) return fn(cfg, cid);
        return renderFallback(cfg, cid);
    }

    function attrs(cid, lv, id, extra) {
        return ' data-action="lv" data-card="' + cid + '" data-lv="' + esc(lv) + '"' + (id ? ' data-entity="' + esc(id) + '"' : '') + (extra || '');
    }

    function cardTitle(cfg) {
        return cfg.title ? '<div class="lv-title">' + (cfg.icon ? global.Mdi.svg(cfg.icon, 'lv-title-icon') : '') + esc(cfg.title) + '</div>' : '';
    }

    function unavailable(id) {
        return '<div class="lv-card lv-warning">' + esc(t('lv_entity_missing')) + ': <code>' + esc(id || '?') + '</code></div>';
    }

    /* ------------------------------------------------------- cards -- */

    var RENDER = {};

    RENDER.tile = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var on = isActive(id, s);
        var color = on ? colorOf(id, s, cfg.color) : '';
        var state = stateContent(cfg, id, s);
        var html = '<div class="lv-card lv-tile focusable' + (cfg.vertical ? ' vertical' : '') + (on ? ' on' : '') + '" tabindex="-1"' + attrs(cid, 'tap', id) + '>' +
            '<div class="lv-tile-main"><div class="lv-ic ' + color + '">' + iconHtml(cfg.icon, id, s) + '</div>' +
            '<div class="lv-txt">' + (cfg.hide_state ? '' : '') + '<div class="lv-name">' + esc(entityName(id, cfg.name)) + '</div>' +
            (cfg.hide_state ? '' : '<div class="lv-state">' + esc(state) + '</div>') + '</div></div>';
        var feats = asList(cfg.features);
        if (feats.length) {
            html += '<div class="lv-features">';
            for (var i = 0; i < feats.length; i++) html += renderFeature(feats[i], cid, id, s, i);
            html += '</div>';
        }
        return html + '</div>';
    };

    function stateContent(cfg, id, s) {
        var sc = cfg.state_content;
        if (!sc) return stateText(id, s);
        var parts = [];
        var list = asList(sc);
        for (var i = 0; i < list.length; i++) {
            var k = list[i];
            if (k === 'state') parts.push(stateText(id, s));
            else if (k === 'last_changed' || k === 'last-changed') parts.push(timeText(s.last_changed));
            else if (k === 'last_updated' || k === 'last-updated') parts.push(timeText(s.last_updated));
            else if (s.attributes && s.attributes[k] !== undefined && s.attributes[k] !== null) {
                var v = s.attributes[k];
                parts.push(typeof v === 'number' ? fmtNum(v) : String(v));
            }
        }
        return parts.join(' · ') || stateText(id, s);
    }

    function bar(cid, key, id, pct, label, left, right, cls) {
        return '<div class="lv-bar focusable' + (cls ? ' ' + cls : '') + '" tabindex="-1"' + attrs(cid, key, id, ' data-left="' + left + '" data-right="' + right + '"') + '>' +
            '<i style="width:' + clamp(Math.round(pct), 0, 100) + '%"></i><span>' + esc(label) + '</span></div>';
    }

    function renderFeature(f, cid, id, s, i) {
        var a = s.attributes || {};
        var type = f && f.type;
        var k = 'f' + i;
        switch (type) {
        case 'toggle':
            var on = s.state === 'on';
            return '<div class="lv-seg"><button class="btn chip focusable' + (!on ? ' active' : '') + '"' + attrs(cid, k + ':off', id) + '>' + esc(t('act_turn_off')) + '</button>' +
                '<button class="btn chip focusable' + (on ? ' active' : '') + '"' + attrs(cid, k + ':on', id) + '>' + esc(t('act_turn_on')) + '</button></div>';
        case 'light-brightness':
            var b = s.state === 'on' && a.brightness ? a.brightness / 2.55 : 0;
            return bar(cid, k + ':bright', id, b, Math.round(b) + '%', 'bright-', 'bright+');
        case 'light-color-temp':
            var minK = a.min_color_temp_kelvin || 2000, maxK = a.max_color_temp_kelvin || 6500;
            var kv = a.color_temp_kelvin || minK;
            return bar(cid, k + ':ct', id, (kv - minK) / (maxK - minK) * 100, kv + ' K', 'ct-', 'ct+', 'ct');
        case 'media-player-volume-slider':
            var vol = (a.volume_level || 0) * 100;
            return bar(cid, k + ':vol', id, vol, Math.round(vol) + '%' + (a.is_volume_muted ? ' · ' + t('act_mute') : ''), 'vol-', 'vol+');
        case 'numeric-input':
            return '<div class="lv-seg"><button class="btn chip focusable"' + attrs(cid, k + ':num-', id) + '>' + global.Icons.icon('minus') + '</button>' +
                '<span class="lv-seg-v">' + esc(stateText(id, s)) + '</span>' +
                '<button class="btn chip focusable"' + attrs(cid, k + ':num+', id) + '>' + global.Icons.icon('plus') + '</button></div>';
        case 'target-temperature':
            return '<div class="lv-seg"><button class="btn chip focusable"' + attrs(cid, k + ':temp-', id) + '>' + global.Icons.icon('minus') + '</button>' +
                '<span class="lv-seg-v">' + esc(a.temperature !== undefined ? fmtNum(a.temperature) + '°' : '—') + '</span>' +
                '<button class="btn chip focusable"' + attrs(cid, k + ':temp+', id) + '>' + global.Icons.icon('plus') + '</button></div>';
        case 'cover-open-close':
            return '<div class="lv-seg"><button class="btn chip focusable"' + attrs(cid, k + ':open', id) + '>' + global.Icons.icon('up') + '</button>' +
                '<button class="btn chip focusable"' + attrs(cid, k + ':stop', id) + '>' + global.Icons.icon('stop') + '</button>' +
                '<button class="btn chip focusable"' + attrs(cid, k + ':close', id) + '>' + global.Icons.icon('down') + '</button></div>';
        case 'select-options':
        case 'climate-hvac-modes':
        case 'climate-preset-modes':
        case 'fan-speed':
        case 'vacuum-commands':
        case 'alarm-modes':
            var label = type === 'select-options' ? (trState(id, s) || s.state) : t('lv_more');
            return '<div class="lv-seg"><button class="btn chip focusable wide"' + attrs(cid, k + ':more', id) + '>' + global.Icons.icon('list') + '<span>' + esc(label) + '</span></button></div>';
        default:
            return '';
        }
    }

    RENDER.button = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        var on = s && isActive(id, s);
        var color = on && (cfg.state_color !== false) ? colorOf(id, s, cfg.color) : '';
        var html = '<div class="lv-card lv-button focusable' + (on ? ' on' : '') + '" tabindex="-1"' + attrs(cid, 'tap', id) + '>';
        if (cfg.show_icon !== false) html += '<div class="lv-bicon ' + color + '">' + iconHtml(cfg.icon, id, s) + '</div>';
        if (cfg.show_name !== false) html += '<div class="lv-name">' + esc(entityName(id, cfg.name)) + '</div>';
        if (cfg.show_state && s) html += '<div class="lv-state">' + esc(stateText(id, s)) + '</div>';
        return html + '</div>';
    };

    RENDER.entity = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var val = cfg.attribute ? String((s.attributes || {})[cfg.attribute]) : stateText(id, s);
        return '<div class="lv-card lv-entity focusable" tabindex="-1"' + attrs(cid, 'tap', id) + '><div class="lv-entity-head"><span class="lv-name">' + esc(entityName(id, cfg.name)) + '</span>' +
            '<span class="lv-ic">' + iconHtml(cfg.icon, id, s) + '</span></div><div class="lv-big">' + esc(val) + (cfg.unit ? ' ' + esc(cfg.unit) : '') + '</div></div>';
    };

    RENDER.heading = function (cfg, cid) {
        var sub = cfg.heading_style === 'subtitle';
        var tap = cfg.tap_action && cfg.tap_action.action && cfg.tap_action.action !== 'none';
        var html = '<div class="lv-heading' + (sub ? ' sub' : '') + (tap ? ' focusable' : '') + '"' + (tap ? ' tabindex="-1"' + attrs(cid, 'tap') : '') + '>' +
            (cfg.icon ? global.Mdi.svg(cfg.icon, 'lv-hicon') : '') + '<span>' + esc(cfg.heading || '') + '</span>';
        var badges = asList(cfg.badges);
        if (badges.length) {
            html += '<span class="lv-hbadges">';
            for (var i = 0; i < badges.length; i++) {
                var b = typeof badges[i] === 'string' ? { entity: badges[i] } : badges[i];
                var s = S(b.entity);
                if (!s || (b.visibility && !checkAll(b.visibility))) continue;
                html += '<span class="lv-hbadge">' + (b.show_icon !== false ? iconHtml(b.icon, b.entity, s) : '') + (b.show_state !== false ? '<span>' + esc(stateText(b.entity, s)) + '</span>' : '') + '</span>';
            }
            html += '</span>';
        }
        return html + '</div>';
    };

    RENDER.markdown = function (cfg, cid) {
        var content = String(cfg.content || '');
        var templ = /\{\{|\{%/.test(content);
        var d = data[cid] || {};
        var body;
        if (!templ) body = markdown(content);
        else if (d.html !== undefined) body = d.html;
        else if (d.error) body = '<p class="warn-text">' + esc(d.error) + '</p>';
        else body = '<div class="lv-skeleton"></div>';
        return '<div class="lv-card lv-markdown focusable soft" tabindex="-1"' + attrs(cid, 'none') + '>' + cardTitle(cfg) + '<div class="lv-md">' + body + '</div></div>';
    };

    RENDER.entities = function (cfg, cid) {
        var rows = asList(cfg.entities);
        var html = '<div class="lv-card lv-entities">' + cardTitle(cfg);
        for (var i = 0; i < rows.length; i++) html += renderRow(typeof rows[i] === 'string' ? { entity: rows[i] } : rows[i], cid, i, cfg);
        return html + '</div>';
    };

    function renderRow(r, cid, i, cardCfg) {
        if (!r) return '';
        var type = r.type;
        if (type === 'section') return '<div class="lv-row-section">' + esc(r.label || '') + '</div>';
        if (type === 'divider') return '<div class="lv-row-divider"></div>';
        if (type === 'conditional') return checkAll(r.conditions) ? renderRow(r.row, cid, i, cardCfg) : '';
        if (type === 'weblink') return '<div class="lv-row focusable" tabindex="-1"' + attrs(cid, 'row' + i) + '><span class="lv-ic">' + global.Mdi.svg(r.icon || 'mdi:link', '', 'globe') + '</span><span class="lv-row-name">' + esc(r.name || r.url) + '</span></div>';
        if (type === 'button' || type === 'call-service' || type === 'perform-action') {
            return '<div class="lv-row focusable" tabindex="-1"' + attrs(cid, 'row' + i, r.entity) + '><span class="lv-ic">' + iconHtml(r.icon, r.entity, S(r.entity)) + '</span><span class="lv-row-name">' + esc(entityName(r.entity, r.name)) + '</span>' +
                '<span class="lv-row-btn">' + esc(r.action_name || t('act_press')) + '</span></div>';
        }
        if (type && type !== 'simple-entity' && type !== 'attribute' && !r.entity) return '';
        var id = r.entity;
        var s = S(id);
        if (!s) return '<div class="lv-row"><span class="lv-ic">' + global.Icons.icon('info') + '</span><span class="lv-row-name muted">' + esc(id) + '</span><span class="lv-row-state muted">' + esc(t('unavailable')) + '</span></div>';
        var on = isActive(id, s);
        var colorize = cardCfg.state_color !== false && (cardCfg.state_color || TOGGLE[domainOf(id)] || domainOf(id) === 'light');
        var right;
        if (type === 'attribute') {
            var av = (s.attributes || {})[r.attribute];
            right = (r.prefix || '') + (typeof av === 'number' ? fmtNum(av) : (av === undefined ? '—' : String(av))) + (r.suffix || '');
            right = esc(right);
        } else if (TOGGLE[domainOf(id)] && domainOf(id) !== 'cover' && type !== 'simple-entity' && s.state !== 'unavailable') {
            right = '<span class="switch' + (s.state === 'on' ? ' on' : '') + '"><i></i></span>';
        } else {
            var sec = r.secondary_info === 'last-changed' ? timeText(s.last_changed) : '';
            right = esc(stateText(id, s)) + (sec ? '<small>' + esc(sec) + '</small>' : '');
        }
        return '<div class="lv-row focusable" tabindex="-1"' + attrs(cid, 'row' + i, id) + '><span class="lv-ic ' + (on && colorize ? colorOf(id, s, null) : '') + '">' + iconHtml(r.icon, id, s) + '</span>' +
            '<span class="lv-row-name">' + esc(entityName(id, r.name)) + '</span><span class="lv-row-state">' + right + '</span></div>';
    }

    RENDER.glance = function (cfg, cid) {
        var list = asList(cfg.entities);
        var html = '<div class="lv-card lv-glance">' + cardTitle(cfg) + '<div class="lv-glance-row">';
        for (var i = 0; i < list.length; i++) {
            var r = typeof list[i] === 'string' ? { entity: list[i] } : list[i];
            var s = S(r.entity);
            html += '<div class="lv-glance-item focusable" tabindex="-1"' + attrs(cid, 'row' + i, r.entity) + '>' + (cfg.show_name !== false ? '<span class="lv-name">' + esc(entityName(r.entity, r.name)) + '</span>' : '') +
                (cfg.show_icon !== false ? '<span class="lv-ic">' + iconHtml(r.icon, r.entity, s) + '</span>' : '') + (cfg.show_state !== false ? '<span class="lv-state">' + esc(stateText(r.entity, s)) + '</span>' : '') + '</div>';
        }
        return html + '</div></div>';
    };

    RENDER.gauge = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var raw = cfg.attribute ? (s.attributes || {})[cfg.attribute] : s.state;
        var v = parseFloat(raw);
        var min = cfg.min !== undefined ? parseFloat(cfg.min) : 0;
        var max = cfg.max !== undefined ? parseFloat(cfg.max) : 100;
        var ratio = isNaN(v) ? 0 : clamp((v - min) / ((max - min) || 1), 0, 1);
        var color = gaugeColor(cfg, v);
        var L = Math.PI * 40;
        var arc = 'M 10 50 A 40 40 0 0 1 90 50';
        var svg = '<svg class="lv-gauge-svg" viewBox="0 0 100 58"><path d="' + arc + '" class="lv-gauge-bg"/>';
        if (cfg.needle) {
            var segs = gaugeSegments(cfg, min, max);
            for (var i = 0; i < segs.length; i++) {
                var a0 = segs[i][0], a1 = segs[i][1];
                svg += '<path d="' + arc + '" stroke="' + segs[i][2] + '" stroke-dasharray="0 ' + (a0 * L) + ' ' + ((a1 - a0) * L) + ' ' + L + '" class="lv-gauge-seg"/>';
            }
            var ang = Math.PI * (1 - ratio);
            svg += '<line x1="50" y1="50" x2="' + (50 + 34 * Math.cos(ang)) + '" y2="' + (50 - 34 * Math.sin(ang)) + '" class="lv-gauge-needle"/><circle cx="50" cy="50" r="3.5" class="lv-gauge-hub"/>';
        } else {
            svg += '<path d="' + arc + '" stroke="' + color + '" stroke-dasharray="' + (ratio * L) + ' ' + L + '" class="lv-gauge-val"/>';
        }
        svg += '</svg>';
        var unit = cfg.unit || (s.attributes || {}).unit_of_measurement || '';
        var e = (H().entities || {})[id] || {};
        return '<div class="lv-card lv-gauge focusable" tabindex="-1"' + attrs(cid, 'tap', id) + '>' + svg +
            '<div class="lv-gauge-value">' + esc(isNaN(v) ? stateText(id, s) : withUnit(fmtNum(v, e.precision), unit)) + '</div>' +
            '<div class="lv-name">' + esc(entityName(id, cfg.name)) + '</div></div>';
    };

    var SEV = { green: '#43a047', yellow: '#fdd835', red: '#e53935', normal: '#18bcf2' };

    function gaugeColor(cfg, v) {
        if (cfg.segments && cfg.segments.length) {
            var c = SEV.normal;
            for (var i = 0; i < cfg.segments.length; i++) if (v >= cfg.segments[i].from) c = cfg.segments[i].color || c;
            return c;
        }
        var sv = cfg.severity;
        if (!sv || isNaN(v)) return SEV.normal;
        var list = [];
        for (var k in sv) if (own(sv, k) && SEV[k]) list.push([parseFloat(sv[k]), SEV[k]]);
        list.sort(function (a, b) { return a[0] - b[0]; });
        var col = SEV.normal;
        for (var j = 0; j < list.length; j++) if (v >= list[j][0]) col = list[j][1];
        return col;
    }

    function gaugeSegments(cfg, min, max) {
        var span = (max - min) || 1;
        var pts = [];
        if (cfg.segments && cfg.segments.length) {
            for (var i = 0; i < cfg.segments.length; i++) pts.push([parseFloat(cfg.segments[i].from), cfg.segments[i].color]);
        } else if (cfg.severity) {
            for (var k in cfg.severity) if (own(cfg.severity, k) && SEV[k]) pts.push([parseFloat(cfg.severity[k]), SEV[k]]);
        }
        pts.sort(function (a, b) { return a[0] - b[0]; });
        if (!pts.length) return [[0, 1, SEV.normal]];
        var out = [];
        for (var j = 0; j < pts.length; j++) {
            var from = clamp((pts[j][0] - min) / span, 0, 1);
            var to = j + 1 < pts.length ? clamp((pts[j + 1][0] - min) / span, 0, 1) : 1;
            if (j === 0 && from > 0) out.push([0, from, SEV.normal]);
            if (to > from) out.push([from, to, pts[j][1]]);
        }
        return out;
    }

    RENDER.sensor = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var d = data[cid] || {};
        var graph = cfg.graph === 'line' && d.series ? lineChart(d.series, d.start, d.end, { spark: true }) : '';
        return '<div class="lv-card lv-sensor focusable" tabindex="-1"' + attrs(cid, 'tap', id) + '><div class="lv-entity-head"><span class="lv-name">' + esc(entityName(id, cfg.name)) + '</span>' +
            '<span class="lv-ic">' + iconHtml(cfg.icon, id, s) + '</span></div><div class="lv-big">' + esc(stateText(id, s)) + '</div>' + (graph ? '<div class="lv-spark">' + graph + '</div>' : '') + '</div>';
    };

    RENDER.clock = function (cfg) {
        var now = new Date();
        return '<div class="lv-card lv-clock ' + esc(cfg.clock_size || 'small') + '"><div class="lv-clock-time" data-clock="1">' + hhmm(now) + '</div>' +
            (cfg.show_date !== false ? '<div class="lv-clock-date" data-clock-date="1">' + esc(dayName(now, true)) + '</div>' : '') + '</div>';
    };

    RENDER['weather-forecast'] = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var a = s.attributes || {};
        var html = '<div class="lv-card lv-weather focusable" tabindex="-1"' + attrs(cid, 'tap', id) + '>';
        if (cfg.show_current !== false) {
            html += '<div class="lv-weather-now"><span class="lv-weather-icon">' + global.Mdi.svg(weatherIcon(s.state), '', 'sun') + '</span>' +
                '<div><div class="lv-big">' + esc(a.temperature !== undefined ? withUnit(fmtNum(a.temperature), a.temperature_unit) : '—') + '</div>' +
                '<div class="lv-state">' + esc((trState(id, s) || s.state) + ' · ' + entityName(id, cfg.name)) + '</div></div>' +
                '<div class="lv-weather-extra">' + (a.humidity !== undefined ? '<span>' + global.Mdi.svg('mdi:water-percent', '', 'drop') + esc(fmtNum(a.humidity)) + '%</span>' : '') +
                (a.wind_speed !== undefined ? '<span>' + global.Mdi.svg('mdi:weather-windy', '', 'fan') + esc(withUnit(fmtNum(a.wind_speed), a.wind_speed_unit)) + '</span>' : '') + '</div></div>';
        }
        var d = data[cid] || {};
        if (cfg.show_forecast !== false && d.forecast && d.forecast.length) {
            var hourly = d.type === 'hourly';
            html += '<div class="lv-forecast">';
            for (var i = 0; i < Math.min(d.forecast.length, 7); i++) {
                var f = d.forecast[i];
                var dt = new Date(f.datetime);
                html += '<div class="lv-fc"><span class="lv-fc-day">' + esc(hourly ? hhmm(dt) : dayName(dt)) + '</span>' + global.Mdi.svg(weatherIcon(f.condition), '', 'sun') +
                    '<span class="lv-fc-hi">' + esc(f.temperature !== undefined ? fmtNum(Math.round(f.temperature)) + '°' : '') + '</span>' +
                    (f.templow !== undefined && f.templow !== null ? '<span class="lv-fc-lo">' + esc(fmtNum(Math.round(f.templow)) + '°') + '</span>' : '') + '</div>';
            }
            html += '</div>';
        }
        return html + '</div>';
    };

    var WEATHER_ICONS = { 'clear-night': 'weather-night', cloudy: 'weather-cloudy', exceptional: 'alert-circle-outline', fog: 'weather-fog', hail: 'weather-hail',
        lightning: 'weather-lightning', 'lightning-rainy': 'weather-lightning-rainy', partlycloudy: 'weather-partly-cloudy', pouring: 'weather-pouring',
        rainy: 'weather-rainy', snowy: 'weather-snowy', 'snowy-rainy': 'weather-snowy-rainy', sunny: 'weather-sunny', windy: 'weather-windy', 'windy-variant': 'weather-windy-variant' };
    function weatherIcon(c) { return 'mdi:' + (WEATHER_ICONS[c] || 'weather-cloudy'); }

    RENDER['media-control'] = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var a = s.attributes || {};
        var art = a.entity_picture_local || a.entity_picture;
        var playing = s.state === 'playing';
        var off = s.state === 'off' || s.state === 'unavailable' || s.state === 'standby';
        var html = '<div class="lv-card lv-media' + (art ? ' has-art' : '') + '">' + (art ? '<div class="lv-media-art" style="background-image:url(\'' + esc(absUrl(art)) + '\')"></div>' : '') +
            '<div class="lv-media-body"><div class="lv-media-head">' + iconHtml(cfg.icon, id, s) + '<span>' + esc(entityName(id, cfg.name)) + '</span>' + (a.app_name ? '<small>' + esc(a.app_name) + '</small>' : '') + '</div>' +
            '<div class="lv-media-title">' + esc(off ? stateText(id, s) : (a.media_title || stateText(id, s))) + '</div>' +
            '<div class="lv-media-artist">' + esc(off ? '' : (a.media_artist || a.media_series_title || '')) + '</div>';
        if (a.media_duration && a.media_position !== undefined) {
            html += '<div class="lv-progress"><i style="width:' + clamp(a.media_position / a.media_duration * 100, 0, 100) + '%"></i></div>';
        }
        html += '<div class="lv-media-ctrls">' +
            '<button class="btn round focusable"' + attrs(cid, 'm:media_previous_track', id) + '>' + global.Icons.icon('prev') + '</button>' +
            '<button class="btn round focusable primary"' + attrs(cid, 'm:media_play_pause', id) + '>' + global.Icons.icon(playing ? 'pause' : 'play') + '</button>' +
            '<button class="btn round focusable"' + attrs(cid, 'm:media_next_track', id) + '>' + global.Icons.icon('next') + '</button>' +
            '<button class="btn round focusable"' + attrs(cid, 'm:toggle', id) + '>' + global.Icons.icon('power') + '</button>' +
            '<button class="btn round focusable"' + attrs(cid, 'more', id) + '>' + global.Icons.icon('dots') + '</button></div>';
        return html + '</div></div>';
    };

    RENDER['picture-entity'] = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var a = s.attributes || {};
        var cam = domainOf(id) === 'camera';
        var src = absUrl(cfg.image || (cam ? a.entity_picture : a.entity_picture));
        var overlay = '';
        if (cfg.show_name !== false || cfg.show_state !== false) {
            overlay = '<div class="lv-pic-bar">' + (cfg.show_name !== false ? '<span>' + esc(entityName(id, cfg.name)) + '</span>' : '<span></span>') +
                (cfg.show_state !== false ? '<span>' + esc(stateText(id, s)) + '</span>' : '') + '</div>';
        }
        return '<div class="lv-card lv-picture focusable" tabindex="-1"' + attrs(cid, 'tap', id) + '>' +
            (src ? '<img' + (cam ? ' class="lv-cam" data-src="' + esc(src) + '"' : '') + ' src="' + esc(src) + '" alt="">' : '<div class="lv-pic-empty">' + iconHtml(null, id, s, 'big') + '</div>') + overlay + '</div>';
    };

    RENDER['picture'] = function (cfg, cid) {
        return '<div class="lv-card lv-picture' + (cfg.tap_action ? ' focusable" tabindex="-1"' + attrs(cid, 'tap') : '"') + '><img src="' + esc(absUrl(cfg.image)) + '" alt=""></div>';
    };

    RENDER['history-graph'] = function (cfg, cid) {
        var d = data[cid] || {};
        var body;
        if (d.error) body = '<p class="warn-text">' + esc(d.error) + '</p>';
        else if (!d.series && !d.timelines) body = '<div class="lv-skeleton tall"></div>';
        else body = (d.series && d.series.length ? lineChart(d.series, d.start, d.end) : '') + (d.timelines && d.timelines.length ? timeline(d.timelines, d.start, d.end) : '');
        return '<div class="lv-card lv-graph focusable soft" tabindex="-1"' + attrs(cid, 'graph', firstEntity(cfg)) + '>' + cardTitle(cfg) + body + '</div>';
    };

    RENDER['statistics-graph'] = function (cfg, cid) {
        var d = data[cid] || {};
        var body;
        if (d.error) body = '<p class="warn-text">' + esc(d.error) + '</p>';
        else if (!d.series) body = '<div class="lv-skeleton tall"></div>';
        else body = d.series.length ? lineChart(d.series, d.start, d.end, { bars: cfg.chart_type === 'bar' }) : '<p class="muted">' + esc(t('lv_no_data')) + '</p>';
        return '<div class="lv-card lv-graph focusable soft" tabindex="-1"' + attrs(cid, 'graph', firstEntity(cfg)) + '>' + cardTitle(cfg) + body + '</div>';
    };

    RENDER.logbook = function (cfg, cid) {
        var d = data[cid] || {};
        var html = '<div class="lv-card lv-logbook focusable soft" tabindex="-1"' + attrs(cid, 'none') + '>' + cardTitle(cfg);
        if (d.error) html += '<p class="warn-text">' + esc(d.error) + '</p>';
        else if (!d.items) html += '<div class="lv-skeleton tall"></div>';
        else if (!d.items.length) html += '<p class="muted">' + esc(t('lv_no_events')) + '</p>';
        else {
            for (var i = 0; i < Math.min(d.items.length, 12); i++) {
                var ev = d.items[i];
                var id = ev.entity_id;
                var s = S(id);
                var stText = ev.state !== undefined && id ? stateText(id, { entity_id: id, state: ev.state, attributes: (s && s.attributes) || {} }) : (ev.message || '');
                html += '<div class="lv-log-row"><span class="lv-log-time">' + esc(hhmm(new Date(ev.when * 1000))) + '</span>' +
                    '<span class="lv-log-name">' + esc(ev.name || (id ? api.nameOf(id) : '')) + '</span><span class="lv-log-state">' + esc(stText) + '</span></div>';
            }
        }
        return html + '</div>';
    };

    RENDER['todo-list'] = function (cfg, cid) {
        var id = cfg.entity;
        var d = data[cid] || {};
        var html = '<div class="lv-card lv-todo">' + '<div class="lv-title">' + esc(cfg.title || entityName(id)) + '</div>';
        if (!d.items) return html + '<div class="lv-skeleton"></div></div>';
        var items = d.items.slice();
        if (cfg.hide_completed) items = items.filter(function (x) { return x.status !== 'completed'; });
        if (cfg.display_order === 'alpha_asc' || cfg.display_order === 'alpha_desc') {
            items.sort(function (a, b) { var r = a.summary.toLowerCase() < b.summary.toLowerCase() ? -1 : 1; return cfg.display_order === 'alpha_desc' ? -r : r; });
        }
        var open = items.filter(function (x) { return x.status !== 'completed'; });
        var done = items.filter(function (x) { return x.status === 'completed'; });
        if (!items.length) html += '<p class="muted">' + esc(t('lv_todo_empty')) + '</p>';
        var all = open.concat(done);
        for (var i = 0; i < all.length; i++) {
            var it = all[i];
            html += '<div class="lv-row lv-todo-row focusable' + (it.status === 'completed' ? ' done' : '') + '" tabindex="-1"' + attrs(cid, 'todo:' + it.uid, null) + '>' +
                '<span class="lv-check">' + (it.status === 'completed' ? global.Icons.icon('check') : '') + '</span><span class="lv-row-name">' + esc(it.summary) + '</span>' +
                (it.due ? '<span class="lv-row-state">' + esc(String(it.due).substr(0, 10)) + '</span>' : '') + '</div>';
        }
        return html + '</div>';
    };

    RENDER.calendar = function (cfg, cid) {
        var d = data[cid] || {};
        var html = '<div class="lv-card lv-calendar focusable soft" tabindex="-1"' + attrs(cid, 'none') + '>' + cardTitle(cfg);
        if (d.error) return html + '<p class="warn-text">' + esc(d.error) + '</p></div>';
        if (!d.events) return html + '<div class="lv-skeleton tall"></div></div>';
        if (!d.events.length) return html + '<p class="muted">' + esc(t('lv_no_events')) + '</p></div>';
        var lastDay = '';
        for (var i = 0; i < Math.min(d.events.length, 14); i++) {
            var ev = d.events[i];
            var day = dayName(ev.start, true);
            if (day !== lastDay) { html += '<div class="lv-row-section">' + esc(day) + '</div>'; lastDay = day; }
            html += '<div class="lv-log-row"><span class="lv-log-time">' + esc(ev.allDay ? t('lv_all_day') : hhmm(ev.start)) + '</span><span class="lv-log-name">' + esc(ev.summary || '') + '</span>' +
                (ev.location ? '<span class="lv-log-state">' + esc(ev.location) + '</span>' : '') + '</div>';
        }
        return html + '</div>';
    };

    RENDER.distribution = function (cfg, cid) {
        var list = asList(cfg.entities);
        var vals = [], total = 0, i;
        for (i = 0; i < list.length; i++) {
            var r = typeof list[i] === 'string' ? { entity: list[i] } : list[i];
            var s = S(r.entity);
            var v = s ? Math.abs(parseFloat(s.state)) : NaN;
            if (!isNaN(v)) { vals.push([r, s, v]); total += v; }
        }
        var palette = ['#18bcf2', '#ffb74d', '#66bb6a', '#ef5350', '#ab47bc', '#26a69a', '#8d6e63', '#78909c'];
        var html = '<div class="lv-card lv-distribution focusable soft" tabindex="-1"' + attrs(cid, 'none') + '>' + cardTitle(cfg) + '<div class="lv-dist-bar">';
        for (i = 0; i < vals.length; i++) html += '<i style="width:' + (total ? vals[i][2] / total * 100 : 0) + '%;background:' + palette[i % palette.length] + '"></i>';
        html += '</div><div class="lv-dist-legend">';
        for (i = 0; i < vals.length; i++) {
            html += '<span><b style="background:' + palette[i % palette.length] + '"></b>' + esc(entityName(vals[i][0].entity, vals[i][0].name)) + ' · ' + esc(stateText(vals[i][0].entity, vals[i][1])) + '</span>';
        }
        return html + '</div></div>';
    };

    RENDER.thermostat = function (cfg, cid) {
        var id = cfg.entity;
        var s = S(id);
        if (!s) return unavailable(id);
        var a = s.attributes || {};
        return '<div class="lv-card lv-thermostat"><div class="lv-name">' + esc(entityName(id, cfg.name)) + '</div>' +
            '<div class="lv-big">' + esc(a.temperature !== undefined && a.temperature !== null ? fmtNum(a.temperature) + '°' : stateText(id, s)) + '</div>' +
            '<div class="lv-state">' + esc(stateText(id, s)) + '</div>' +
            '<div class="lv-seg"><button class="btn chip focusable"' + attrs(cid, 'f0:temp-', id) + '>' + global.Icons.icon('minus') + '</button>' +
            '<button class="btn chip focusable"' + attrs(cid, 'more', id) + '>' + global.Icons.icon('dots') + '</button>' +
            '<button class="btn chip focusable"' + attrs(cid, 'f0:temp+', id) + '>' + global.Icons.icon('plus') + '</button></div></div>';
    };

    RENDER.light = function (cfg, cid) { return RENDER.tile({ entity: cfg.entity, name: cfg.name, icon: cfg.icon, features: [{ type: 'light-brightness' }] }, cid); };
    RENDER['alarm-panel'] = function (cfg, cid) { return RENDER.tile({ entity: cfg.entity, name: cfg.name, features: [{ type: 'alarm-modes' }] }, cid); };

    RENDER.grid = function (cfg, cid) {
        var list = asList(cfg.cards);
        var cols = parseInt(cfg.columns, 10) || Math.min(list.length, 3) || 1;
        var square = cfg.square !== false;
        var html = cardTitle(cfg) + '<div class="lv-subgrid">';
        for (var i = 0; i < list.length; i++) {
            var inner = renderCard(list[i], cid + 'g' + i, 0);
            html += '<div class="lv-gcell" style="width:' + (100 / cols) + '%">' + (square ? '<div class="lv-sq"><div class="lv-sq-in">' + inner + '</div></div>' : inner) + '</div>';
        }
        return html + '</div>';
    };

    RENDER['vertical-stack'] = function (cfg, cid) {
        var list = asList(cfg.cards);
        var html = cardTitle(cfg) + '<div class="lv-vstack">';
        for (var i = 0; i < list.length; i++) html += renderCard(list[i], cid + 'v' + i, 0);
        return html + '</div>';
    };

    RENDER['horizontal-stack'] = function (cfg, cid) {
        var list = asList(cfg.cards);
        var html = cardTitle(cfg) + '<div class="lv-hstack">';
        for (var i = 0; i < list.length; i++) html += '<div class="lv-hcell">' + renderCard(list[i], cid + 'h' + i, 0) + '</div>';
        return html + '</div>';
    };

    RENDER.conditional = function (cfg, cid) {
        if (!checkAll(cfg.conditions)) return '';
        return renderCard(cfg.card, cid + 'k', 0);
    };

    RENDER['entity-filter'] = function (cfg, cid) {
        var list = asList(cfg.entities).map(function (r) { return typeof r === 'string' ? { entity: r } : r; });
        var conds = asList(cfg.conditions || cfg.state_filter);
        var shown = list.filter(function (r) {
            if (!conds.length) return true;
            for (var i = 0; i < conds.length; i++) {
                var c = conds[i];
                if (typeof c === 'string' || typeof c === 'number') c = { state: String(c) };
                c = { condition: c.condition || 'state', entity: r.entity, state: c.state, state_not: c.state_not, above: c.above, below: c.below };
                if (checkCondition(c)) return true;
            }
            return false;
        });
        if (!shown.length && cfg.show_empty === false) return '';
        var card = cfg.card || {};
        var cc = {};
        for (var k in card) if (own(card, k)) cc[k] = card[k];
        cc.type = cc.type || 'entities';
        cc.entities = shown;
        return renderInner(cc, cid);
    };

    RENDER.area = function (cfg, cid) {
        var h = H();
        var area = h.areas[cfg.area] || { name: cfg.area };
        var ids = api.entityList(cfg.area).slice(0, 8);
        var html = '<div class="lv-card lv-entities"><div class="lv-title">' + esc(area.name) + '</div>';
        for (var i = 0; i < ids.length; i++) html += renderRow({ entity: ids[i] }, cid, i, { state_color: true });
        return html + '</div>';
    };

    RENDER.iframe = function (cfg, cid) {
        return '<div class="lv-card lv-fallback focusable" tabindex="-1"' + attrs(cid, 'web') + '>' + global.Icons.icon('globe') + '<span>' + esc(cfg.title || t('lv_iframe')) + '</span></div>';
    };

    RENDER.map = function (cfg, cid) {
        var list = asList(cfg.entities).map(function (r) { return typeof r === 'string' ? { entity: r } : r; });
        return RENDER.entities({ title: cfg.title || t('lv_map'), entities: list }, cid);
    };

    function firstEntity(cfg) {
        var list = asList(cfg.entities);
        var f = list[0];
        return f ? (typeof f === 'string' ? f : f.entity) : cfg.entity;
    }

    /* Custom cards: plain tiles of the entities they use. */
    function renderFallback(cfg, cid) {
        var found = collectEntities(cfg);
        var ids = Object.keys(found).filter(function (x) { return !!S(x); });
        var label = String(cfg.type || '').replace(/^custom:/, '');
        if (!ids.length) {
            return '<div class="lv-card lv-fallback focusable soft" tabindex="-1"' + attrs(cid, 'web') + '>' + global.Icons.icon('grid') + '<span>' + esc(label) + '</span><small>' + esc(t('lv_unsupported')) + '</small></div>';
        }
        var html = '<div class="lv-card lv-entities"><div class="lv-title muted small">' + esc(label) + '</div>';
        for (var i = 0; i < ids.length && i < 8; i++) html += renderRow({ entity: ids[i] }, cid, i, { state_color: true });
        return html + '</div>';
    }

    /* ------------------------------------------------------- charts -- */

    var PALETTE = ['#18bcf2', '#ffb74d', '#66bb6a', '#ef5350', '#ab47bc', '#26a69a', '#ffee58', '#8d6e63'];

    function lineChart(series, start, end, opts) {
        opts = opts || {};
        var W = 600, Hh = opts.spark ? 120 : 220;
        var vmin = Infinity, vmax = -Infinity, i, j;
        for (i = 0; i < series.length; i++) {
            for (j = 0; j < series[i].points.length; j++) {
                var v = series[i].points[j][1];
                if (v < vmin) vmin = v;
                if (v > vmax) vmax = v;
            }
        }
        if (vmin === Infinity) return '<p class="muted">' + esc(t('lv_no_data')) + '</p>';
        if (opts.bars && vmin > 0) vmin = 0;
        if (vmax === vmin) { vmax += 1; vmin -= 1; }
        var pad = (vmax - vmin) * 0.08;
        var lo = vmin - (opts.bars ? 0 : pad), hi = vmax + pad;
        var t0 = start, t1 = end || Date.now();
        function x(tm) { return (tm - t0) / ((t1 - t0) || 1) * W; }
        function y(v) { return Hh - (v - lo) / ((hi - lo) || 1) * Hh; }
        var svg = '<svg class="lv-chart" viewBox="0 0 ' + W + ' ' + Hh + '" preserveAspectRatio="none">';
        if (!opts.spark) for (i = 1; i < 4; i++) svg += '<line x1="0" x2="' + W + '" y1="' + (Hh * i / 4) + '" y2="' + (Hh * i / 4) + '" class="lv-grid-line"/>';
        for (i = 0; i < series.length; i++) {
            var color = series[i].color || PALETTE[i % PALETTE.length];
            var pts = series[i].points;
            if (opts.bars) {
                var bw = Math.max(2, W / Math.max(pts.length, 1) * 0.7 / series.length);
                for (j = 0; j < pts.length; j++) {
                    var bx = x(pts[j][0]) + i * bw, by = y(Math.max(0, pts[j][1])), b0 = y(0);
                    svg += '<rect x="' + bx.toFixed(1) + '" y="' + Math.min(by, b0).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.abs(b0 - by).toFixed(1) + '" fill="' + color + '"/>';
                }
            } else {
                var d = '';
                for (j = 0; j < pts.length; j++) {
                    var px = x(pts[j][0]).toFixed(1), py = y(pts[j][1]).toFixed(1);
                    // Sensors hold their value until the next change: draw steps.
                    if (j === 0) d += 'M' + px + ' ' + py;
                    else d += 'H' + px + 'V' + py;
                }
                if (pts.length) d += 'H' + W;
                svg += '<path d="' + d + '" stroke="' + color + '" class="lv-line' + (opts.spark ? ' spark' : '') + '"/>';
            }
        }
        svg += '</svg>';
        if (opts.spark) return svg;
        var unit = series[0].unit || '';
        var html = '<div class="lv-chart-wrap"><span class="lv-axis top">' + esc(withUnit(fmtNum(Math.round(hi * 10) / 10), unit)) + '</span>' +
            '<span class="lv-axis bottom">' + esc(withUnit(fmtNum(Math.round(lo * 10) / 10), unit)) + '</span>' + svg + '</div>' +
            '<div class="lv-axis-x"><span>' + esc(timeLabel(t0, t1)) + '</span><span>' + esc(timeLabel(t1, t1)) + '</span></div>';
        if (series.length > 1 || series[0].name) {
            html += '<div class="lv-legend">';
            for (i = 0; i < series.length; i++) html += '<span><b style="background:' + (series[i].color || PALETTE[i % PALETTE.length]) + '"></b>' + esc(series[i].name || '') + (series[i].last !== undefined ? ' · ' + esc(series[i].last) : '') + '</span>';
            html += '</div>';
        }
        return html;
    }

    function timeLabel(tm, ref) {
        var d = new Date(tm);
        return ref - tm > 20 * 3600000 ? dayName(d) + ' ' + hhmm(d) : hhmm(d);
    }

    function stateColor(st, idx) {
        if (st === 'on' || st === 'open' || st === 'home' || st === 'playing') return '#ffb74d';
        if (st === 'off' || st === 'closed' || st === 'not_home' || st === 'idle') return '#37474f';
        if (st === 'unavailable' || st === 'unknown') return '#212121';
        var hsh = 0;
        for (var i = 0; i < st.length; i++) hsh = (hsh * 31 + st.charCodeAt(i)) % 997;
        return PALETTE[(hsh + idx) % PALETTE.length];
    }

    function timeline(rows, start, end) {
        var t1 = end || Date.now();
        var html = '<div class="lv-timeline">';
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            html += '<div class="lv-tl-row"><span class="lv-tl-name">' + esc(r.name) + '</span><div class="lv-tl-bar">';
            for (var j = 0; j < r.points.length; j++) {
                var a = Math.max(r.points[j][0], start), b = j + 1 < r.points.length ? r.points[j + 1][0] : t1;
                var w = (b - a) / ((t1 - start) || 1) * 100;
                if (w <= 0) continue;
                html += '<i style="left:' + ((a - start) / ((t1 - start) || 1) * 100) + '%;width:' + w + '%;background:' + stateColor(String(r.points[j][1]), j) + '"></i>';
            }
            var lastS = r.points.length ? r.points[r.points.length - 1][1] : '';
            html += '</div><span class="lv-tl-state">' + esc(r.lastText || lastS) + '</span></div>';
        }
        return html + '</div>';
    }

    /* ------------------------------------------------- async loading -- */

    function mountCard(cid) {
        var c = cards[cid];
        if (!c || data[cid]) return;
        var cfg = c.cfg;
        var d = data[cid] = { subs: [] };
        var h = H();
        if (!h || !h.send) return;
        switch (cfg.type) {
        case 'markdown':
            if (!/\{\{|\{%/.test(String(cfg.content || ''))) return;
            d.subs.push(h.subscribe({ type: 'render_template', template: String(cfg.content), variables: { config: cfg, user: D.user ? D.user.name : '' }, strict: false, report_errors: false }, function (ev) {
                if (ev.result !== undefined) { d.html = markdown(String(ev.result)); d.error = null; } else if (ev.error) d.error = ev.error;
                rerender(cid);
            }, function (err) { if (err) { d.error = err.message; rerender(cid); } }));
            return;
        case 'history-graph':
            loadHistory(cid, cfg, (parseFloat(cfg.hours_to_show) || 24) * 3600000, asList(cfg.entities));
            return;
        case 'sensor':
            if (cfg.graph === 'line') loadHistory(cid, cfg, (parseFloat(cfg.hours_to_show) || 24) * 3600000, [cfg.entity]);
            return;
        case 'statistics-graph':
            loadStatistics(cid, cfg);
            return;
        case 'logbook':
            loadLogbook(cid, cfg);
            return;
        case 'weather-forecast':
            var s = S(cfg.entity);
            var sf = s && s.attributes ? s.attributes.supported_features || 0 : 0;
            var ft = cfg.forecast_type || ((sf & 1) ? 'daily' : ((sf & 2) ? 'hourly' : ((sf & 4) ? 'twice_daily' : 'daily')));
            d.subs.push(h.subscribe({ type: 'weather/subscribe_forecast', entity_id: cfg.entity, forecast_type: ft }, function (ev) {
                d.forecast = ev.forecast || [];
                d.type = ev.type || ft;
                rerender(cid);
            }));
            return;
        case 'todo-list':
            d.subs.push(h.subscribe({ type: 'todo/item/subscribe', entity_id: cfg.entity }, function (ev) {
                d.items = ev.items || [];
                rerender(cid);
            }, function (err) {
                if (!err) return;
                h.send({ type: 'todo/item/list', entity_id: cfg.entity }, function (e2, res) { d.items = (res && res.items) || []; rerender(cid); });
            }));
            return;
        case 'calendar':
            loadCalendar(cid, cfg);
            return;
        }
    }

    function entityIds(list) {
        return asList(list).map(function (r) { return typeof r === 'string' ? r : r && r.entity; }).filter(function (x) { return !!x; });
    }

    function loadHistory(cid, cfg, span, list) {
        var ids = entityIds(list);
        var d = data[cid];
        var end = Date.now(), start = end - span;
        d.reload = function () { loadHistory(cid, cfg, span, list); };
        d.loadedAt = Date.now();
        if (!ids.length) { d.series = []; rerender(cid); return; }
        H().send({ type: 'history/history_during_period', start_time: new Date(start).toISOString(), end_time: new Date(end).toISOString(),
            entity_ids: ids, minimal_response: true, no_attributes: true, significant_changes_only: false }, function (err, res) {
            if (err) { d.error = err.message; rerender(cid); return; }
            var series = [], tl = [];
            for (var i = 0; i < ids.length; i++) {
                var hist = (res || {})[ids[i]] || [];
                var s = S(ids[i]);
                var pts = [], numeric = true, j;
                for (j = 0; j < hist.length; j++) {
                    var tm = Math.max(start, (hist[j].lu || hist[j].lc || start / 1000) * 1000);
                    pts.push([tm, hist[j].s]);
                    if (hist[j].s !== 'unavailable' && hist[j].s !== 'unknown' && isNaN(parseFloat(hist[j].s))) numeric = false;
                }
                var listItem = asList(list)[i];
                var name = (listItem && listItem.name) || api.nameOf(ids[i]);
                if (numeric && (!s || !s.attributes || s.attributes.device_class !== 'enum')) {
                    var np = pts.filter(function (p) { return !isNaN(parseFloat(p[1])); }).map(function (p) { return [p[0], parseFloat(p[1])]; });
                    series.push({ name: name, unit: s && s.attributes ? s.attributes.unit_of_measurement : '', points: np, last: s ? stateText(ids[i], s) : '' });
                } else {
                    tl.push({ name: name, points: pts, lastText: s ? stateText(ids[i], s) : '' });
                }
            }
            d.series = series;
            d.timelines = tl;
            d.start = start;
            d.end = end;
            d.error = null;
            rerender(cid);
        });
    }

    function loadStatistics(cid, cfg) {
        var ids = entityIds(cfg.entities);
        var d = data[cid];
        var days = parseFloat(cfg.days_to_show) || 30;
        var end = Date.now(), start = end - days * 86400000;
        var types = asList(cfg.stat_types || ['mean', 'min', 'max', 'sum', 'state', 'change']);
        d.reload = function () { loadStatistics(cid, cfg); };
        d.loadedAt = Date.now();
        H().send({ type: 'recorder/statistics_during_period', start_time: new Date(start).toISOString(), end_time: new Date(end).toISOString(),
            statistic_ids: ids, period: cfg.period || 'hour', types: types }, function (err, res) {
            if (err) { d.error = err.message; rerender(cid); return; }
            var series = [];
            var pref = ['mean', 'state', 'change', 'sum', 'max', 'min'];
            for (var i = 0; i < ids.length; i++) {
                var rows = (res || {})[ids[i]] || [];
                var key = null;
                for (var p = 0; p < pref.length && !key; p++) if (types.indexOf(pref[p]) >= 0 && rows.length && rows[0][pref[p]] !== undefined && rows[0][pref[p]] !== null) key = pref[p];
                if (!key) continue;
                var s = S(ids[i]);
                var listItem = asList(cfg.entities)[i];
                series.push({
                    name: (listItem && listItem.name) || api.nameOf(ids[i]),
                    unit: (s && s.attributes && s.attributes.unit_of_measurement) || cfg.unit || '',
                    points: rows.map(function (r) { return [typeof r.start === 'number' ? r.start : new Date(r.start).getTime(), r[key]]; }).filter(function (q) { return q[1] !== null && q[1] !== undefined; }),
                    last: s ? stateText(ids[i], s) : ''
                });
            }
            d.series = series;
            d.start = start;
            d.end = end;
            d.error = null;
            rerender(cid);
        });
    }

    function loadLogbook(cid, cfg) {
        var ids = entityIds(cfg.entities || cfg.target && cfg.target.entity_id);
        var d = data[cid];
        var end = Date.now(), start = end - (parseFloat(cfg.hours_to_show) || 24) * 3600000;
        d.reload = function () { loadLogbook(cid, cfg); };
        d.loadedAt = Date.now();
        var msg = { type: 'logbook/get_events', start_time: new Date(start).toISOString(), end_time: new Date(end).toISOString() };
        if (ids.length) msg.entity_ids = ids;
        H().send(msg, function (err, res) {
            if (err) { d.error = err.message; rerender(cid); return; }
            d.items = (res || []).slice().reverse();
            d.error = null;
            rerender(cid);
        });
    }

    function loadCalendar(cid, cfg) {
        var ids = entityIds(cfg.entities);
        var d = data[cid];
        var start = new Date(); start.setHours(0, 0, 0, 0);
        var end = new Date(start.getTime() + 14 * 86400000);
        var left = ids.length;
        var events = [];
        d.reload = function () { loadCalendar(cid, cfg); };
        d.loadedAt = Date.now();
        if (!left) { d.events = []; rerender(cid); return; }
        for (var i = 0; i < ids.length; i++) {
            global.Luna.service('haGet', { path: '/api/calendars/' + ids[i] + '?start=' + encodeURIComponent(start.toISOString()) + '&end=' + encodeURIComponent(end.toISOString()) }, function (err, p) {
                if (err) d.error = err.message;
                var list = (p && p.body && typeof p.body.length === 'number') ? p.body : [];
                for (var j = 0; j < list.length; j++) {
                    var ev = list[j];
                    var allDay = !!(ev.start && ev.start.date && !ev.start.dateTime);
                    var st = new Date(allDay ? ev.start.date + 'T00:00:00' : (ev.start && ev.start.dateTime) || ev.start);
                    events.push({ summary: ev.summary, location: ev.location, start: st, allDay: allDay });
                }
                if (--left === 0) {
                    events.sort(function (a, b) { return a.start - b.start; });
                    d.events = events;
                    if (events.length) d.error = null;
                    rerender(cid);
                }
            });
        }
    }

    /* ------------------------------------------------------ markdown -- */

    function inline(s) {
        return s
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, '<img alt="$1" src="$2">')
            .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, '<a>$1</a>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/__([^_]+)__/g, '<strong>$1</strong>')
            .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
            .replace(/(^|[^_\w])_([^_\n]+)_(?!_)/g, '$1<em>$2</em>')
            .replace(/~~([^~]+)~~/g, '<s>$1</s>');
    }

    function markdown(src) {
        var lines = String(src).replace(/\r\n?/g, '\n').split('\n');
        var out = [];
        var para = [];
        var list = null;   // { tag, items }
        var i, m;
        function flushPara() { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } }
        function flushList() { if (list) { out.push('<' + list.tag + '>' + list.items.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</' + list.tag + '>'); list = null; } }
        for (i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (/^\s*```/.test(line)) {
                flushPara(); flushList();
                var code = [];
                for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(esc(lines[i]));
                out.push('<pre><code>' + code.join('\n') + '</code></pre>');
                continue;
            }
            if (/^\s*$/.test(line)) { flushPara(); flushList(); continue; }
            if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line))) { flushPara(); flushList(); out.push('<h' + m[1].length + '>' + inline(m[2]) + '</h' + m[1].length + '>'); continue; }
            if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); flushList(); out.push('<hr>'); continue; }
            if ((m = /^\s{0,3}>\s?(.*)$/.exec(line))) { flushPara(); flushList(); out.push('<blockquote>' + inline(m[1]) + '</blockquote>'); continue; }
            if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
                flushPara(); flushList();
                var tbl = '<table><thead><tr>' + cells(line).map(function (c) { return '<th>' + inline(c) + '</th>'; }).join('') + '</tr></thead><tbody>';
                for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) tbl += '<tr>' + cells(lines[i]).map(function (c) { return '<td>' + inline(c) + '</td>'; }).join('') + '</tr>';
                i--;
                out.push(tbl + '</tbody></table>');
                continue;
            }
            if ((m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line))) {
                flushPara();
                var tag = /\d/.test(m[1]) ? 'ol' : 'ul';
                if (list && list.tag !== tag) flushList();
                if (!list) list = { tag: tag, items: [] };
                list.items.push(inline(m[2]));
                continue;
            }
            if (/^\s*</.test(line) && !para.length) { flushList(); out.push(line); continue; }
            flushList();
            para.push(inline(line));
        }
        flushPara(); flushList();
        return sanitize(out.join('\n'));
    }

    function cells(line) {
        return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.replace(/^\s+|\s+$/g, ''); });
    }

    var ALLOWED = { B: 1, I: 1, U: 1, S: 1, EM: 1, STRONG: 1, SMALL: 1, BIG: 1, SUB: 1, SUP: 1, BR: 1, P: 1, DIV: 1, SPAN: 1, CENTER: 1, FONT: 1,
        H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, UL: 1, OL: 1, LI: 1, TABLE: 1, THEAD: 1, TBODY: 1, TR: 1, TD: 1, TH: 1, CODE: 1, PRE: 1,
        BLOCKQUOTE: 1, HR: 1, A: 1, IMG: 1, DEL: 1, INS: 1, MARK: 1, DETAILS: 1, SUMMARY: 1 };
    var DROP = { SCRIPT: 1, STYLE: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1, FORM: 1, INPUT: 1, BUTTON: 1, TEXTAREA: 1, SELECT: 1, svg: 1, SVG: 1 };
    var ATTRS = { color: 1, align: 1, width: 1, height: 1, colspan: 1, rowspan: 1, alt: 1, title: 1, style: 1, src: 1 };

    var sanitizeDoc = null;
    function sanitize(html) {
        if (!sanitizeDoc) sanitizeDoc = document.implementation.createHTMLDocument('');
        var box = sanitizeDoc.createElement('div');
        box.innerHTML = html;
        clean(box);
        return box.innerHTML.replace(/<i data-ha-icon="([^"]*)"><\/i>/g, function (all, ic) { return global.Mdi.svg(ic, 'lv-inline-icon'); });
    }

    function clean(node) {
        var kids = [].slice.call(node.childNodes);
        for (var i = 0; i < kids.length; i++) {
            var n = kids[i];
            if (n.nodeType === 3) continue;
            if (n.nodeType !== 1) { node.removeChild(n); continue; }
            var tag = n.tagName.toUpperCase();
            if (tag === 'HA-ICON') {
                var ic = n.ownerDocument.createElement('i');
                ic.setAttribute('data-ha-icon', n.getAttribute('icon') || '');
                node.replaceChild(ic, n);
                continue;
            }
            if (tag === 'HA-ALERT') {
                var al = n.ownerDocument.createElement('div');
                al.className = 'lv-alert ' + String(n.getAttribute('alert-type') || 'info').replace(/[^a-z]/g, '');
                while (n.firstChild) al.appendChild(n.firstChild);
                node.replaceChild(al, n);
                clean(al);
                continue;
            }
            if (DROP[tag] || DROP[n.tagName]) { node.removeChild(n); continue; }
            if (!ALLOWED[tag]) {
                clean(n);
                while (n.firstChild) node.insertBefore(n.firstChild, n);
                node.removeChild(n);
                continue;
            }
            var at = [].slice.call(n.attributes);
            for (var j = 0; j < at.length; j++) {
                var name = at[j].name.toLowerCase();
                var val = at[j].value;
                if (!ATTRS[name]) { n.removeAttribute(at[j].name); continue; }
                if (name === 'style' && /url\s*\(|expression|javascript|behavior|position\s*:\s*fixed/i.test(val)) n.removeAttribute(at[j].name);
                if (name === 'src') {
                    if (tag !== 'IMG' || !/^(https?:\/\/|\/|data:image\/)/i.test(val)) n.removeAttribute(at[j].name);
                    else n.setAttribute('src', absUrl(val));
                }
            }
            clean(n);
        }
    }

    /* ------------------------------------------------------- updates -- */

    function rerender(cid) {
        updateQueue[cid] = true;
        if (!updateTimer) updateTimer = setTimeout(flushUpdates, 40);
    }

    function flushUpdates() {
        updateTimer = null;
        var list = Object.keys(updateQueue);
        updateQueue = {};
        for (var i = 0; i < list.length; i++) rerenderNow(list[i]);
        mountPending();
    }

    function rerenderNow(cid) {
        var c = cards[cid];
        if (!c) return;
        var el = document.querySelector('[data-croot="' + cid + '"]');
        if (!el) return;
        var cur = global.Nav.current();
        var key = cur && el.contains(cur) ? cur.getAttribute('data-lv') : null;
        var keyCard = cur && el.contains(cur) ? cur.getAttribute('data-card') : null;
        var html = renderCard(c.cfg, cid, c.span);
        var tmp = document.createElement('div');
        tmp.innerHTML = html;
        var fresh = tmp.firstChild;
        el.parentNode.replaceChild(fresh, el);
        if (key !== null) {
            var target = fresh.querySelector('[data-card="' + keyCard + '"][data-lv="' + key + '"]') || (fresh.getAttribute('data-lv') === key ? fresh : null);
            if (target) global.Nav.focus(target, true);
            else global.Nav.reset();
        }
    }

    function mountPending() {
        var list = toMount;
        toMount = [];
        for (var i = 0; i < list.length; i++) if (document.querySelector('[data-croot="' + list[i] + '"]')) mountCard(list[i]);
    }

    function onState(id) {
        var list = deps[id];
        if (!list) return;
        for (var cid in list) {
            if (!own(list, cid)) continue;
            var d = data[cid];
            // History and statistics follow the live state between reloads.
            if (d && d.series && cards[cid] && (cards[cid].cfg.type === 'history-graph' || cards[cid].cfg.type === 'sensor')) appendPoint(d, id);
            rerender(cid);
        }
    }

    function appendPoint(d, id) {
        var s = S(id);
        if (!s) return;
        var name = api.nameOf(id);
        var v = parseFloat(s.state);
        var now = Date.now();
        for (var i = 0; i < d.series.length; i++) {
            if (d.series[i].name === name && !isNaN(v)) { d.series[i].points.push([now, v]); d.series[i].last = stateText(id, s); }
        }
        for (var j = 0; d.timelines && j < d.timelines.length; j++) {
            if (d.timelines[j].name === name) { d.timelines[j].points.push([now, s.state]); d.timelines[j].lastText = stateText(id, s); }
        }
        d.end = now;
    }

    function teardown() {
        for (var cid in data) {
            if (!own(data, cid)) continue;
            var subs = data[cid].subs || [];
            for (var i = 0; i < subs.length; i++) { try { subs[i].unsubscribe(); } catch (e) { /* ignore */ } }
        }
        cards = {};
        deps = {};
        data = {};
        toMount = [];
        updateQueue = {};
    }

    // Clocks, camera snapshots and periodic reloads of history-type cards.
    setInterval(function () {
        var now = new Date();
        var clocks = document.querySelectorAll('[data-clock]');
        for (var i = 0; i < clocks.length; i++) clocks[i].textContent = hhmm(now);
        var dates = document.querySelectorAll('[data-clock-date]');
        for (var j = 0; j < dates.length; j++) dates[j].textContent = dayName(now, true);
    }, 10000);
    setInterval(function () {
        if (document.hidden) return;
        var cams = document.querySelectorAll('img.lv-cam');
        for (var i = 0; i < cams.length; i++) {
            var src = cams[i].getAttribute('data-src');
            if (src) cams[i].src = src + (src.indexOf('?') >= 0 ? '&' : '?') + '_t=' + Date.now();
        }
    }, 10000);
    setInterval(function () {
        if (document.hidden) return;
        for (var cid in data) if (own(data, cid) && data[cid].reload && Date.now() - data[cid].loadedAt > 300000) data[cid].reload();
    }, 60000);

    /* --------------------------------------------------------- views -- */

    function parseParam(param) {
        var p = String(param || '');
        var i = p.indexOf('|');
        return { urlPath: i >= 0 ? p.substr(0, i) : p, view: i >= 0 ? p.substr(i + 1) : null };
    }

    function visibleViews(cfg) {
        var views = (cfg && cfg.views) || [];
        var out = [];
        for (var i = 0; i < views.length; i++) {
            var v = views[i];
            if (v.subview) continue;
            if (v.visible === false) continue;
            if (v.visible && typeof v.visible === 'object' && D.user) {
                var ok = false;
                for (var j = 0; j < v.visible.length; j++) if (v.visible[j].user === D.user.id) ok = true;
                if (!ok) continue;
            }
            out.push({ view: v, index: i });
        }
        return out;
    }

    function findView(cfg, key) {
        var views = (cfg && cfg.views) || [];
        if (key !== null && key !== undefined && key !== '') {
            for (var i = 0; i < views.length; i++) if (views[i].path && views[i].path === key) return i;
            if (/^\d+$/.test(key) && views[parseInt(key, 10)]) return parseInt(key, 10);
        }
        var vis = visibleViews(cfg);
        return vis.length ? vis[0].index : (views.length ? 0 : -1);
    }

    function viewKey(v, index) { return v.path || String(index); }

    function contentCols(maxCols) {
        var el = document.getElementById('content');
        var w = el ? el.clientWidth - 7 * remPx() : 1400;
        return clamp(Math.floor(w / (COL_MIN * remPx())), 1, maxCols || 4);
    }

    function render(param) {
        var p = parseParam(param);
        teardown();
        uid++;
        if (!D.loaded) {
            load(function () { api.refresh(); });
            return spinner();
        }
        var entry = loadConfig(p.urlPath);
        current = { urlPath: p.urlPath, viewIndex: -1 };
        if (entry.loading) return spinner();
        if (entry.error) return message(t('lv_error') + ': ' + entry.error, true);
        var cfg = entry.config || {};
        if (cfg.strategy) return renderStrategy(cfg.strategy);
        var vi = findView(cfg, p.view);
        if (vi < 0) return message(t('lv_empty_view'), true);
        current.viewIndex = vi;
        var view = cfg.views[vi];
        if (view.strategy) return renderStrategy(view.strategy);
        return renderViewBody(view, 'v' + vi);
    }

    function spinner() {
        return '<div class="empty"><div class="spinner"></div><p>' + esc(t('connecting')) + '</p></div>';
    }

    function message(text, web) {
        return '<div class="empty"><p class="muted">' + esc(text) + '</p>' +
            (web ? '<button class="btn primary focusable" data-action="lv-web" data-autofocus>' + global.Icons.icon('globe') + esc(t('lv_open_web')) + '</button>' : '') + '</div>';
    }

    function renderViewBody(view, base) {
        var type = view.type || (view.sections ? 'sections' : 'masonry');
        var html = '';
        var i;
        if (type === 'sections') {
            var cols = contentCols(view.max_columns || 4);
            html += '<div class="lv-sections">';
            if (view.badges && view.badges.length) html += '<div class="lv-badges">' + renderBadges(view.badges) + '</div>';
            var secs = view.sections || [];
            for (i = 0; i < secs.length; i++) {
                var sec = secs[i];
                if (sec.visibility && !checkAll(sec.visibility)) continue;
                var span = clamp(sec.column_span || 1, 1, cols);
                html += '<div class="lv-section" style="width:' + (span / cols * 100) + '%"><div class="lv-grid">';
                var list = sec.cards || [];
                for (var j = 0; j < list.length; j++) html += renderCard(list[j], base + 's' + i + 'c' + j, span);
                html += '</div></div>';
            }
            if (!secs.length) html += message(t('lv_empty_view'), false);
            return html + '</div>';
        }
        var cardsList = view.cards || [];
        if (type === 'panel') {
            return '<div class="lv-panel">' + (cardsList[0] ? renderCard(cardsList[0], base + 'p0', 0) : message(t('lv_empty_view'), false)) + '</div>';
        }
        if (type === 'sidebar') {
            var main = '', side = '';
            for (i = 0; i < cardsList.length; i++) {
                var pos = cardsList[i].view_layout && cardsList[i].view_layout.position;
                if (pos === 'sidebar') side += renderCard(cardsList[i], base + 'm' + i, 0);
                else main += renderCard(cardsList[i], base + 'm' + i, 0);
            }
            return '<div class="lv-columns"><div class="lv-col" style="width:66%">' + main + '</div><div class="lv-col" style="width:34%">' + side + '</div></div>';
        }
        // masonry: fill the shortest column, like HA does with card sizes.
        var n = contentCols(view.max_columns || 4);
        var colsHtml = [], weight = [];
        for (i = 0; i < n; i++) { colsHtml.push(''); weight.push(0); }
        for (i = 0; i < cardsList.length; i++) {
            var best = 0;
            for (var k = 1; k < n; k++) if (weight[k] < weight[best]) best = k;
            colsHtml[best] += renderCard(cardsList[i], base + 'm' + i, 0);
            weight[best] += estimate(cardsList[i]);
        }
        if (view.badges && view.badges.length) html += '<div class="lv-badges">' + renderBadges(view.badges) + '</div>';
        html += '<div class="lv-columns">';
        for (i = 0; i < n; i++) html += '<div class="lv-col" style="width:' + (100 / n) + '%">' + colsHtml[i] + '</div>';
        return html + '</div>';
    }

    function estimate(cfg) {
        if (!cfg) return 1;
        if (cfg.entities) return 1 + asList(cfg.entities).length * 0.6;
        if (cfg.cards) { var s = 0; for (var i = 0; i < cfg.cards.length; i++) s += estimate(cfg.cards[i]); return cfg.type === 'horizontal-stack' ? s / cfg.cards.length : s; }
        if (cfg.type === 'history-graph' || cfg.type === 'statistics-graph' || cfg.type === 'weather-forecast' || cfg.type === 'media-control') return 4;
        if (cfg.type === 'markdown') return 2 + String(cfg.content || '').split('\n').length * 0.4;
        return 2;
    }

    function renderBadges(list) {
        var html = '';
        for (var i = 0; i < list.length; i++) {
            var b = typeof list[i] === 'string' ? { entity: list[i] } : list[i];
            if (!b || !b.entity) continue;
            var s = S(b.entity);
            if (!s || (b.visibility && !checkAll(b.visibility))) continue;
            html += '<span class="lv-badge">' + iconHtml(b.icon, b.entity, s) + '<span>' + (b.show_name ? esc(entityName(b.entity, b.name)) + ' · ' : '') + esc(stateText(b.entity, s)) + '</span></span>';
        }
        return html;
    }

    /* Auto-generated dashboards (strategies): areas with their entities. */
    function renderStrategy(strategy) {
        var type = strategy && strategy.type;
        if (type && type !== 'original-states' && type !== 'areas' && type !== 'home') {
            return message(t('lv_strategy') + ' (' + type + ')', true);
        }
        var areas = api.sortedAreas();
        var sections = [];
        for (var i = 0; i < areas.length; i++) {
            var ids = api.entityList(areas[i].area_id);
            if (!ids.length) continue;
            var cardsList = [{ type: 'heading', heading: areas[i].name, icon: areas[i].area_id === '_none' ? 'mdi:dots-grid' : 'mdi:home' }];
            for (var j = 0; j < ids.length; j++) cardsList.push({ type: 'tile', entity: ids[j] });
            sections.push({ type: 'grid', cards: cardsList });
        }
        if (!sections.length) {
            var all = api.entityList('all');
            var cl = [];
            for (var k = 0; k < all.length; k++) cl.push({ type: 'tile', entity: all[k] });
            sections.push({ type: 'grid', cards: cl });
        }
        return renderViewBody({ type: 'sections', sections: sections, max_columns: 4 }, 'auto');
    }

    function renderTabs(param) {
        var p = parseParam(param);
        var entry = D.configs[p.urlPath];
        if (!entry || !entry.config || entry.config.strategy) return '';
        var vis = visibleViews(entry.config);
        var cur = current && current.urlPath === p.urlPath ? current.viewIndex : findView(entry.config, p.view);
        var curView = entry.config.views && entry.config.views[cur];
        var html = '';
        if (curView && curView.subview) {
            html += '<div class="lv-tab focusable" tabindex="-1" data-action="lv-back">' + global.Icons.icon('back') + '<span>' + esc(curView.title || t('back')) + '</span></div>';
        } else if (vis.length > 1) {
            for (var i = 0; i < vis.length; i++) {
                var v = vis[i].view;
                var label = v.title || (v.icon ? '' : String(vis[i].index + 1));
                html += '<div class="lv-tab focusable' + (vis[i].index === cur ? ' active' : '') + '" tabindex="-1" data-action="lv-tab" data-param="' + esc(p.urlPath + '|' + viewKey(v, vis[i].index)) + '">' +
                    (v.icon ? global.Mdi.svg(v.icon, '', 'grid') : '') + (label ? '<span>' + esc(label) + '</span>' : '') + '</div>';
            }
        }
        return html;
    }

    function viewBackground() {
        if (!current) return '';
        var entry = D.configs[current.urlPath];
        var v = entry && entry.config && entry.config.views && entry.config.views[current.viewIndex];
        var bg = v && v.background;
        if (!bg) return '';
        var img = typeof bg === 'string' ? (/url\(['"]?([^'")]+)/.exec(bg) || [])[1] : bg.image;
        return img ? absUrl(img) : '';
    }

    /* ------------------------------------------------------- input -- */

    function activate(el) {
        var cid = el.getAttribute('data-card');
        var c = cards[cid];
        if (!c) return;
        var cfg = c.cfg;
        var lv = el.getAttribute('data-lv') || '';
        var id = el.getAttribute('data-entity');
        var h = H();
        var m;
        if (lv === 'tap') { runAction(cfg.tap_action, cfg.entity || id, el); return; }
        if (lv === 'none') return;
        if (lv === 'graph') { if (id && S(id)) api.openEntity(id); return; }
        if (lv === 'web') { api.openWeb(webPath()); return; }
        if (lv === 'more') { if (id) api.openEntity(id); return; }
        if ((m = /^row(\d+)$/.exec(lv))) {
            var rows = asList(cfg.entities);
            var r = rows[parseInt(m[1], 10)];
            r = typeof r === 'string' ? { entity: r } : (r || { entity: id });
            if (r.type === 'conditional') r = r.row || {};
            if (r.type === 'weblink') { api.openUrl(r.url); return; }
            if (r.type === 'call-service' || r.type === 'perform-action') { runAction({ action: 'perform-action', perform_action: r.action || r.service, data: r.data || r.service_data, target: r.target }, r.entity, el); return; }
            runAction(r.tap_action || (r.type === 'button' ? (r.entity ? defaultAction(r.entity) : null) : null), r.entity || id, el);
            return;
        }
        if ((m = /^m:(.+)$/.exec(lv))) { h.callService('media_player', m[1], {}, id, api.result); return; }
        if ((m = /^todo:(.+)$/.exec(lv))) {
            var items = (data[cid] && data[cid].items) || [];
            for (var i = 0; i < items.length; i++) {
                if (items[i].uid === m[1]) {
                    h.callService('todo', 'update_item', { item: items[i].uid, status: items[i].status === 'completed' ? 'needs_action' : 'completed' }, cfg.entity, api.result);
                    items[i].status = items[i].status === 'completed' ? 'needs_action' : 'completed';
                    rerender(cid);
                }
            }
            return;
        }
        if ((m = /^f\d+:(.+)$/.exec(lv))) { feature(m[1], id, el); return; }
    }

    function feature(op, id, el) {
        var h = H();
        var s = S(id);
        if (!s) return;
        var a = s.attributes || {};
        var d = domainOf(id);
        switch (op) {
        case 'on': h.callService(d === 'light' || d === 'switch' || d === 'fan' ? d : 'homeassistant', 'turn_on', {}, id, api.result); return;
        case 'off': h.callService(d === 'light' || d === 'switch' || d === 'fan' ? d : 'homeassistant', 'turn_off', {}, id, api.result); return;
        case 'bright': case 'ct': h.callService(d, 'toggle', {}, id, api.result); return;
        case 'vol': h.callService('media_player', 'volume_mute', { is_volume_muted: !a.is_volume_muted }, id, api.result); return;
        case 'num-': case 'num+':
            var step = parseFloat(a.step) || 1;
            var nv = clamp(parseFloat(s.state) + (op === 'num+' ? step : -step), a.min !== undefined ? a.min : -1e9, a.max !== undefined ? a.max : 1e9);
            h.callService(d, 'set_value', { value: Math.round(nv * 1000) / 1000 }, id, api.result);
            return;
        case 'temp-': case 'temp+':
            var ts = a.target_temp_step || 0.5;
            var nt = clamp((a.temperature || 20) + (op === 'temp+' ? ts : -ts), a.min_temp || 5, a.max_temp || 35);
            h.callService(d === 'water_heater' ? 'water_heater' : 'climate', 'set_temperature', { temperature: Math.round(nt * 10) / 10 }, id, api.result);
            return;
        case 'open': h.callService('cover', 'open_cover', {}, id, api.result); return;
        case 'stop': h.callService('cover', 'stop_cover', {}, id, api.result); return;
        case 'close': h.callService('cover', 'close_cover', {}, id, api.result); return;
        case 'more': api.openEntity(id); return;
        }
    }

    /* Left/right on sliders. */
    function keyAction(el, fn) {
        var id = el.getAttribute('data-entity');
        var s = S(id);
        if (!s) return false;
        var a = s.attributes || {};
        var h = H();
        if (fn === 'bright-' || fn === 'bright+') {
            var cur = s.state === 'on' && a.brightness ? Math.round(a.brightness / 2.55) : 0;
            var nb = clamp(Math.round((cur + (fn === 'bright+' ? 10 : -10)) / 10) * 10, 0, 100);
            if (nb === 0) h.callService('light', 'turn_off', {}, id, api.result);
            else h.callService('light', 'turn_on', { brightness_pct: nb }, id, api.result);
            optimistic(el, nb, nb + '%');
            return true;
        }
        if (fn === 'ct-' || fn === 'ct+') {
            var minK = a.min_color_temp_kelvin || 2000, maxK = a.max_color_temp_kelvin || 6500;
            var k = clamp((a.color_temp_kelvin || minK) + (fn === 'ct+' ? 250 : -250), minK, maxK);
            h.callService('light', 'turn_on', { color_temp_kelvin: k }, id, api.result);
            optimistic(el, (k - minK) / (maxK - minK) * 100, k + ' K');
            return true;
        }
        if (fn === 'vol-' || fn === 'vol+') {
            var v = clamp(Math.round(((a.volume_level || 0) * 100 + (fn === 'vol+' ? 5 : -5)) / 5) * 5, 0, 100);
            h.callService('media_player', 'volume_set', { volume_level: v / 100 }, id, api.result);
            optimistic(el, v, v + '%');
            return true;
        }
        return false;
    }

    function optimistic(el, pct, label) {
        var i = el.querySelector('i');
        var sp = el.querySelector('span');
        if (i) i.style.width = clamp(pct, 0, 100) + '%';
        if (sp) sp.textContent = label;
    }

    function webPath() {
        if (!current) return '';
        var entry = D.configs[current.urlPath];
        var v = entry && entry.config && entry.config.views && entry.config.views[current.viewIndex];
        return '/' + current.urlPath + (v ? '/' + viewKey(v, current.viewIndex) : '');
    }

    function title(param) {
        var p = parseParam(param);
        var panel = D.allPanels[p.urlPath];
        return panel ? panel.title : '';
    }

    function reset() {
        teardown();
        D.loaded = false;
        D.loading = false;
        D.waiting = [];
        D.configs = {};
        current = null;
    }

    global.Lovelace = {
        init: function (a) { api = a; },
        load: load,
        reset: reset,
        isLoaded: function () { return D.loaded; },
        dashboards: function () { return D.loaded ? D.panels : null; },
        defaultDashboard: function () { return D.defaultPanel; },
        hasDashboard: function (u) { return !!D.allPanels[u]; },
        title: title,
        render: render,
        renderTabs: renderTabs,
        background: viewBackground,
        mount: mountPending,
        teardown: teardown,
        onState: onState,
        activate: activate,
        keyAction: keyAction,
        webPath: webPath,
        stateText: function (id, s) { return D.loaded ? stateText(id, s) : api.stateText(id, s); },
        icon: function (id, s, cls) { return iconHtml(null, id, s, cls); },
        markdown: markdown,
        _checkCondition: checkCondition
    };
})(window);
