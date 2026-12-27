/*
 * Home Assistant for webOS — WebSocket API client for the UI.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The background service handles login and hands out a fresh access token;
 * the UI then talks to Home Assistant directly (WebSockets are not subject
 * to CORS). A demo backend with sample entities is used in demo mode.
 */
(function (global) {
    'use strict';

    function Emitter() { this._h = {}; }
    Emitter.prototype.on = function (ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); return this; };
    Emitter.prototype.emit = function (ev) {
        var args = [].slice.call(arguments, 1);
        var list = this._h[ev] || [];
        for (var i = 0; i < list.length; i++) {
            try { list[i].apply(null, args); } catch (e) { if (global.console) console.error(e); }
        }
    };

    function HassClient() {
        Emitter.call(this);
        this.states = {};
        this.areas = {};       // area_id -> { area_id, name }
        this.devices = {};     // device_id -> { area_id, name }
        this.entities = {};    // entity_id -> { area_id, device_id, hidden, category, name }
        this.status = 'idle';  // idle, connecting, ready, error
        this.haVersion = null;
        this.error = null;
        this._ws = null;
        this._id = 1;
        this._pending = {};
        this._subs = {};       // message id -> event handler
        this._retry = 0;
        this._timer = null;
        this._getToken = null;
        this._stopped = false;
    }
    HassClient.prototype = new Emitter();
    HassClient.prototype.constructor = HassClient;

    HassClient.prototype._set = function (s, err) {
        this.status = s;
        if (err !== undefined) this.error = err;
        this.emit('status', s, this.error);
    };

    /* getToken(force, cb(err, {server, accessToken})) */
    HassClient.prototype.start = function (getToken) {
        this._getToken = getToken;
        this._stopped = false;
        this._connect(false);
    };

    HassClient.prototype.stop = function () {
        this._stopped = true;
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
        if (this._ws) { try { this._ws.onclose = null; this._ws.close(); } catch (e) { /* ignore */ } }
        this._ws = null;
        this._set('idle');
    };

    HassClient.prototype.reconnect = function () {
        this._retry = 0;
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
        if (this._ws) { try { this._ws.close(); } catch (e) { /* ignore */ } }
        else this._connect(false);
    };

    HassClient.prototype._schedule = function () {
        var self = this;
        if (this._stopped) return;
        var delays = [1000, 2000, 4000, 8000, 15000, 30000];
        var d = delays[Math.min(this._retry++, delays.length - 1)];
        this._timer = setTimeout(function () { self._timer = null; self._connect(false); }, d);
    };

    HassClient.prototype._connect = function (forceToken) {
        var self = this;
        if (this._stopped) return;
        this._set('connecting');
        this._getToken(forceToken, function (err, info) {
            if (err) {
                self._set('error', err.message);
                self._schedule();
                return;
            }
            var url = info.server.replace(/^http/i, 'ws') + '/api/websocket';
            var ws;
            try {
                ws = new global.WebSocket(url);
            } catch (e) {
                self._set('error', e.message);
                self._schedule();
                return;
            }
            self._ws = ws;
            var authFailed = false;
            ws.onmessage = function (ev) {
                var msg;
                try { msg = JSON.parse(ev.data); } catch (e) { return; }
                if (msg && typeof msg.length === 'number') {
                    for (var i = 0; i < msg.length; i++) self._onMessage(msg[i]);
                    return;
                }
                if (msg.type === 'auth_required') {
                    ws.send(JSON.stringify({ type: 'auth', access_token: info.accessToken }));
                } else if (msg.type === 'auth_ok') {
                    self.haVersion = msg.ha_version;
                    self._retry = 0;
                    self._onAuthenticated();
                } else if (msg.type === 'auth_invalid') {
                    authFailed = true;
                    self._set('error', msg.message || 'auth_invalid');
                    try { ws.close(); } catch (e) { /* ignore */ }
                } else {
                    self._onMessage(msg);
                }
            };
            ws.onclose = function () {
                if (self._ws !== ws) return;
                self._ws = null;
                var pending = self._pending;
                self._pending = {};
                self._subs = {};
                for (var id in pending) {
                    if (Object.prototype.hasOwnProperty.call(pending, id)) pending[id](new Error('Connection lost'));
                }
                if (self.status === 'ready') self._set('connecting');
                if (authFailed) {
                    // Ask the service for a fresh token before retrying.
                    var t = self;
                    t._timer = setTimeout(function () { t._timer = null; t._connect(true); }, 1500);
                    return;
                }
                self._schedule();
            };
            ws.onerror = function () { /* onclose follows */ };
        });
    };

    HassClient.prototype._onMessage = function (msg) {
        if (msg.type === 'result' || msg.type === 'pong') {
            var cb = this._pending[msg.id];
            if (cb) {
                delete this._pending[msg.id];
                if (msg.type === 'pong' || msg.success) cb(null, msg.result);
                else cb(new Error((msg.error && msg.error.message) || 'Request failed'));
            }
        } else if (msg.type === 'event' && msg.event) {
            var ev = msg.event;
            if (this._subs[msg.id]) {
                try { this._subs[msg.id](ev); } catch (e) { if (global.console) console.error(e); }
                return;
            }
            if (ev.event_type === 'state_changed' && ev.data) {
                var id = ev.data.entity_id;
                if (ev.data.new_state) this.states[id] = ev.data.new_state;
                else delete this.states[id];
                this.emit('state', id, this.states[id] || null);
            }
        }
    };

    HassClient.prototype.send = function (msg, cb) {
        if (!this._ws || this._ws.readyState !== 1) {
            if (cb) cb(new Error('Not connected'));
            return;
        }
        var id = this._id++;
        msg.id = id;
        if (cb) this._pending[id] = cb;
        this._ws.send(JSON.stringify(msg));
    };

    /*
     * subscribe(msg, onEvent, cb) -> { unsubscribe() }. Subscriptions end
     * with the connection; callers set them up again on 'ready'.
     */
    HassClient.prototype.subscribe = function (msg, onEvent, cb) {
        var self = this;
        var id = null;
        var dead = false;
        if (!this._ws || this._ws.readyState !== 1) {
            if (cb) setTimeout(function () { cb(new Error('Not connected')); }, 0);
            return { unsubscribe: function () {} };
        }
        id = this._id;
        this._subs[id] = onEvent;
        this.send(msg, function (err, res) {
            if (err) delete self._subs[id];
            if (cb) cb(err, res);
            if (!err && dead) self.send({ type: 'unsubscribe_events', subscription: id });
        });
        return {
            unsubscribe: function () {
                if (dead) return;
                dead = true;
                if (self._subs[id]) {
                    delete self._subs[id];
                    self.send({ type: 'unsubscribe_events', subscription: id });
                }
            }
        };
    };

    HassClient.prototype._onAuthenticated = function () {
        var self = this;
        var left = 4;
        function done() {
            if (--left > 0) return;
            self._set('ready', null);
            self.emit('ready');
        }
        this.send({ type: 'subscribe_events', event_type: 'state_changed' });
        this.send({ type: 'get_states' }, function (err, res) {
            if (!err && res) {
                self.states = {};
                for (var i = 0; i < res.length; i++) self.states[res[i].entity_id] = res[i];
            }
            done();
        });
        this.send({ type: 'config/area_registry/list' }, function (err, res) {
            self.areas = {};
            if (!err && res) {
                for (var i = 0; i < res.length; i++) self.areas[res[i].area_id] = { area_id: res[i].area_id, name: res[i].name };
            }
            done();
        });
        this.send({ type: 'config/device_registry/list' }, function (err, res) {
            self.devices = {};
            if (!err && res) {
                for (var i = 0; i < res.length; i++) {
                    var d = res[i];
                    self.devices[d.id] = { area_id: d.area_id, name: d.name_by_user || d.name };
                }
            }
            done();
        });
        this.send({ type: 'config/entity_registry/list_for_display' }, function (err, res) {
            if (!err && res && res.entities) {
                self.entities = {};
                for (var i = 0; i < res.entities.length; i++) {
                    var e = res.entities[i];
                    self.entities[e.ei] = {
                        area_id: e.ai || null,
                        device_id: e.di || null,
                        hidden: !!e.hb,
                        category: e.ec !== undefined && e.ec !== null ? e.ec : null,
                        name: e.en || null,
                        icon: e.ic || null,
                        platform: e.pl || null,
                        translationKey: e.tk || null,
                        precision: e.dp !== undefined ? e.dp : null
                    };
                }
                done();
                return;
            }
            // Home Assistant before 2023.3
            self.send({ type: 'config/entity_registry/list' }, function (err2, list) {
                self.entities = {};
                if (!err2 && list) {
                    for (var j = 0; j < list.length; j++) {
                        var x = list[j];
                        self.entities[x.entity_id] = {
                            area_id: x.area_id || null,
                            device_id: x.device_id || null,
                            hidden: !!(x.hidden_by || x.disabled_by),
                            category: x.entity_category || null,
                            name: x.name || null,
                            icon: x.icon || null,
                            platform: x.platform || null,
                            translationKey: x.translation_key || null,
                            precision: null
                        };
                    }
                }
                done();
            });
        });
    };

    HassClient.prototype.callService = function (domain, service, data, entityId, cb) {
        var msg = { type: 'call_service', domain: domain, service: service, service_data: data || {} };
        if (entityId) msg.target = { entity_id: entityId };
        this.send(msg, cb || function () {});
    };

    /* Area of an entity: its own, else its device's. */
    HassClient.prototype.areaOf = function (entityId) {
        var e = this.entities[entityId];
        if (!e) return null;
        if (e.area_id) return e.area_id;
        if (e.device_id && this.devices[e.device_id]) return this.devices[e.device_id].area_id || null;
        return null;
    };

    HassClient.prototype.isVisible = function (entityId) {
        var e = this.entities[entityId];
        if (!e) return true;
        return !e.hidden && (e.category === null || e.category === undefined);
    };

    /* --------------------------------------------------------- demo -- */

    function DemoHass() {
        HassClient.call(this);
        this.haVersion = '2026.12.1';
    }
    DemoHass.prototype = new Emitter();
    DemoHass.prototype.constructor = DemoHass;
    ['areaOf', 'isVisible', '_set'].forEach(function (k) { DemoHass.prototype[k] = HassClient.prototype[k]; });

    function st(id, state, attrs) {
        return { entity_id: id, state: state, attributes: attrs || {}, last_changed: new Date(Date.now() - Math.random() * 7200000).toISOString() };
    }

    DemoHass.prototype.start = function () {
        var self = this;
        this.areas = {
            living: { area_id: 'living', name: 'Гостиная' },
            kitchen: { area_id: 'kitchen', name: 'Кухня' },
            bedroom: { area_id: 'bedroom', name: 'Спальня' },
            hall: { area_id: 'hall', name: 'Прихожая' }
        };
        var list = [
            [st('light.living_room', 'on', { friendly_name: 'Люстра', brightness: 191, supported_color_modes: ['brightness'] }), 'living'],
            [st('light.tv_backlight', 'on', { friendly_name: 'Подсветка ТВ', brightness: 90, supported_color_modes: ['brightness'] }), 'living'],
            [st('climate.living_room', 'heat', { friendly_name: 'Кондиционер', current_temperature: 22.4, temperature: 23, hvac_modes: ['off', 'heat', 'cool', 'auto'], min_temp: 16, max_temp: 30, target_temp_step: 0.5 }), 'living'],
            [st('media_player.living_room_speaker', 'playing', { friendly_name: 'Колонка', media_title: 'Lo-fi beats', media_artist: 'Radio', volume_level: 0.35, supported_features: 0 }), 'living'],
            [st('cover.living_room_curtains', 'open', { friendly_name: 'Шторы', current_position: 100 }), 'living'],
            [st('scene.movie_night', 'scening', { friendly_name: 'Кино' }), 'living'],
            [st('sensor.living_room_temperature', '22.4', { friendly_name: 'Температура', unit_of_measurement: '°C', device_class: 'temperature' }), 'living'],
            [st('sensor.living_room_humidity', '41', { friendly_name: 'Влажность', unit_of_measurement: '%', device_class: 'humidity' }), 'living'],
            [st('switch.coffee_machine', 'off', { friendly_name: 'Кофемашина' }), 'kitchen'],
            [st('light.kitchen', 'off', { friendly_name: 'Свет на кухне', brightness: null, supported_color_modes: ['brightness'] }), 'kitchen'],
            [st('binary_sensor.kitchen_leak', 'off', { friendly_name: 'Протечка', device_class: 'moisture' }), 'kitchen'],
            [st('sensor.dishwasher_status', 'Сушка', { friendly_name: 'Посудомойка' }), 'kitchen'],
            [st('light.bedroom', 'off', { friendly_name: 'Свет в спальне', supported_color_modes: ['brightness'] }), 'bedroom'],
            [st('fan.bedroom', 'on', { friendly_name: 'Вентилятор', percentage: 50, percentage_step: 25 }), 'bedroom'],
            [st('input_boolean.night_mode', 'off', { friendly_name: 'Ночной режим' }), 'bedroom'],
            [st('lock.front_door', 'locked', { friendly_name: 'Входная дверь' }), 'hall'],
            [st('binary_sensor.front_door', 'off', { friendly_name: 'Дверь', device_class: 'door' }), 'hall'],
            [st('vacuum.robot', 'docked', { friendly_name: 'Пылесос', battery_level: 96 }), 'hall'],
            [st('script.good_night', 'off', { friendly_name: 'Спокойной ночи' }), null],
            [st('sensor.outdoor_temperature', '-7.5', { friendly_name: 'На улице', unit_of_measurement: '°C', device_class: 'temperature' }), null],
            [st('person.me', 'home', { friendly_name: 'Я' }), null],
            [st('alarm_control_panel.home', 'disarmed', { friendly_name: 'Сигнализация' }), null],
            [st('weather.home', 'partlycloudy', { friendly_name: 'Дом', temperature: -6, temperature_unit: '°C', humidity: 82, wind_speed: 4, wind_speed_unit: 'м/с', supported_features: 1 }), null],
            [st('todo.shopping', '2', { friendly_name: 'Покупки' }), null],
            [st('sensor.power_usage', '742', { friendly_name: 'Потребление', unit_of_measurement: 'Вт', device_class: 'power' }), null]
        ];
        this.states = {};
        this.entities = {};
        for (var i = 0; i < list.length; i++) {
            this.states[list[i][0].entity_id] = list[i][0];
            this.entities[list[i][0].entity_id] = { area_id: list[i][1], device_id: null, hidden: false, category: null };
        }
        setTimeout(function () {
            self._set('ready', null);
            self.emit('ready');
        }, 200);
        // A little life: the temperature drifts.
        setInterval(function () {
            var s = self.states['sensor.outdoor_temperature'];
            s.state = (parseFloat(s.state) + (Math.random() - 0.5) * 0.4).toFixed(1);
            self.emit('state', s.entity_id, s);
        }, 8000);
    };
    DemoHass.prototype.stop = function () {};
    DemoHass.prototype.reconnect = function () {};

    var DEMO_DASHBOARDS = {
        home: { views: [
            { title: 'Главная', path: 'main', type: 'sections', max_columns: 3, sections: [
                { type: 'grid', cards: [
                    { type: 'heading', heading: 'Гостиная', icon: 'mdi:sofa' },
                    { type: 'tile', entity: 'light.living_room', name: 'Люстра', features: [{ type: 'light-brightness' }] },
                    { type: 'tile', entity: 'light.tv_backlight', name: 'Подсветка ТВ' },
                    { type: 'tile', entity: 'climate.living_room', name: 'Кондиционер' },
                    { type: 'tile', entity: 'cover.living_room_curtains', name: 'Шторы' },
                    { type: 'button', name: 'Кино', icon: 'mdi:movie-open', tap_action: { action: 'perform-action', perform_action: 'scene.turn_on', target: { entity_id: 'scene.movie_night' } } },
                    { type: 'button', name: 'Спокойной ночи', icon: 'mdi:weather-night', tap_action: { action: 'perform-action', perform_action: 'script.turn_on', target: { entity_id: 'script.good_night' } } },
                    { type: 'button', entity: 'switch.coffee_machine', name: 'Кофе', show_state: true }
                ] },
                { type: 'grid', cards: [
                    { type: 'heading', heading: 'Климат', icon: 'mdi:thermometer' },
                    { type: 'gauge', entity: 'sensor.living_room_humidity', name: 'Влажность', needle: true, severity: { green: 30, yellow: 60, red: 75 } },
                    { type: 'gauge', entity: 'sensor.power_usage', name: 'Мощность', min: 0, max: 3000 },
                    { type: 'markdown', content: 'На улице **{{ states(\'sensor.outdoor_temperature\') }} °C**, дома {{ states(\'sensor.living_room_temperature\') }} °C.\n\n<ha-icon icon="mdi:information"></ha-icon> Это шаблон, который считает Home Assistant.' },
                    { type: 'history-graph', title: 'Температура', hours_to_show: 24, entities: ['sensor.outdoor_temperature', 'sensor.living_room_temperature'] }
                ] },
                { type: 'grid', cards: [
                    { type: 'heading', heading: 'Сейчас', heading_style: 'subtitle' },
                    { type: 'weather-forecast', entity: 'weather.home', show_forecast: true },
                    { type: 'conditional', conditions: [{ condition: 'state', entity: 'lock.front_door', state: 'unlocked' }], card: { type: 'markdown', content: '<ha-alert alert-type="warning">Входная дверь открыта</ha-alert>' } },
                    { type: 'entities', title: 'Прихожая', entities: ['lock.front_door', 'binary_sensor.front_door', 'vacuum.robot', { type: 'divider' }, 'input_boolean.night_mode'] },
                    { type: 'todo-list', entity: 'todo.shopping' }
                ] }
            ] },
            { title: 'Медиа', path: 'media', icon: 'mdi:play-box-multiple', type: 'sections', sections: [
                { type: 'grid', cards: [
                    { type: 'media-control', entity: 'media_player.living_room_speaker' },
                    { type: 'tile', entity: 'media_player.living_room_speaker', features: [{ type: 'media-player-volume-slider' }] },
                    { type: 'custom:mini-graph-card', entities: ['sensor.outdoor_temperature'] }
                ] }
            ] }
        ] },
        'dashboard-energy': { views: [
            { title: 'Энергия', type: 'masonry', cards: [
                { type: 'statistics-graph', title: 'Потребление за неделю', entities: ['sensor.power_usage'], days_to_show: 7, period: 'day', stat_types: ['mean'], chart_type: 'bar' },
                { type: 'sensor', entity: 'sensor.power_usage', graph: 'line' },
                { type: 'logbook', entities: ['switch.coffee_machine', 'lock.front_door'] }
            ] }
        ] }
    };

    function demoHistory(id, start, end) {
        var s = this.states[id];
        var base = parseFloat(s && s.state);
        var out = [];
        for (var tm = start; tm < end; tm += 1800000) {
            var v = isNaN(base) ? (Math.random() > 0.5 ? 'on' : 'off') : (base + Math.sin(tm / 7200000) * 2 + Math.random()).toFixed(1);
            out.push({ s: String(v), lu: tm / 1000 });
        }
        return out;
    }

    DemoHass.prototype.send = function (msg, cb) {
        var self = this;
        var r;
        cb = cb || function () {};
        switch (msg.type) {
        case 'get_panels':
            r = {
                home: { component_name: 'lovelace', title: 'Дом', icon: 'mdi:home', url_path: 'home' },
                'dashboard-energy': { component_name: 'lovelace', title: 'Энергия', icon: 'mdi:flash', url_path: 'dashboard-energy' },
                lovelace: { component_name: 'lovelace', title: null, icon: null, url_path: 'lovelace' }
            };
            break;
        case 'lovelace/dashboards/list': r = []; break;
        case 'frontend/get_user_data': r = { value: msg.key === 'sidebar' ? { panelOrder: ['home', 'dashboard-energy'], hiddenPanels: [] } : null }; break;
        case 'frontend/get_system_data': r = { value: { default_panel: 'home' } }; break;
        case 'auth/current_user': r = { id: 'demo', name: 'Демо', is_admin: true }; break;
        case 'frontend/get_icons': r = { resources: {} }; break;
        case 'frontend/get_translations': r = { resources: {} }; break;
        case 'lovelace/config':
            if (!msg.url_path) { setTimeout(function () { cb(new Error('No config found.')); }, 50); return; }
            r = DEMO_DASHBOARDS[msg.url_path];
            if (!r) { setTimeout(function () { cb(new Error('Unknown dashboard')); }, 50); return; }
            break;
        case 'history/history_during_period':
            r = {};
            var a = new Date(msg.start_time).getTime(), b = new Date(msg.end_time).getTime();
            for (var i = 0; i < msg.entity_ids.length; i++) r[msg.entity_ids[i]] = demoHistory.call(this, msg.entity_ids[i], a, b);
            break;
        case 'recorder/statistics_during_period':
            r = {};
            var t0 = new Date(msg.start_time).getTime();
            for (var j = 0; j < msg.statistic_ids.length; j++) {
                var rows = [];
                for (var d = 0; d < 7; d++) rows.push({ start: t0 + d * 86400000, end: t0 + (d + 1) * 86400000, mean: 500 + Math.random() * 400 });
                r[msg.statistic_ids[j]] = rows;
            }
            break;
        case 'logbook/get_events':
            var now = Date.now() / 1000;
            r = [{ when: now - 7200, entity_id: 'lock.front_door', state: 'unlocked' }, { when: now - 7000, entity_id: 'lock.front_door', state: 'locked' },
                { when: now - 3600, entity_id: 'switch.coffee_machine', state: 'on' }, { when: now - 3000, entity_id: 'switch.coffee_machine', state: 'off' }];
            break;
        case 'todo/item/list': r = { items: this._todo() }; break;
        case 'call_service':
            this.callService(msg.domain, msg.service, msg.service_data, msg.target && msg.target.entity_id, cb);
            return;
        default: r = null;
        }
        setTimeout(function () { cb(null, r); }, 60);
        void self;
    };

    DemoHass.prototype._todo = function () {
        if (!this.todoItems) this.todoItems = [{ uid: '1', summary: 'Молоко', status: 'needs_action' }, { uid: '2', summary: 'Хлеб', status: 'needs_action' }, { uid: '3', summary: 'Кофе', status: 'completed' }];
        return this.todoItems;
    };

    DemoHass.prototype.subscribe = function (msg, onEvent, cb) {
        var self = this;
        var dead = false;
        setTimeout(function () {
            if (cb) cb(null);
            if (dead) return;
            if (msg.type === 'render_template') {
                var out = String(msg.template).replace(/\{\{\s*states\('([^']+)'\)\s*\}\}/g, function (all, id) { return self.states[id] ? self.states[id].state : '?'; });
                onEvent({ result: out });
            } else if (msg.type === 'weather/subscribe_forecast') {
                var fc = [], d0 = new Date(); d0.setHours(12, 0, 0, 0);
                var conds = ['partlycloudy', 'snowy', 'cloudy', 'sunny', 'snowy-rainy', 'cloudy', 'sunny'];
                for (var i = 0; i < 7; i++) fc.push({ datetime: new Date(d0.getTime() + i * 86400000).toISOString(), condition: conds[i], temperature: -4 - i, templow: -10 - i });
                onEvent({ type: 'daily', forecast: fc });
            } else if (msg.type === 'todo/item/subscribe') {
                onEvent({ items: self._todo() });
            }
        }, 80);
        return { unsubscribe: function () { dead = true; } };
    };

    DemoHass.prototype.callService = function (domain, service, data, entityId, cb) {
        var self = this;
        var s = this.states[entityId];
        cb = cb || function () {};
        if (!s) { setTimeout(function () { cb(null); }, 50); return; }
        var a = s.attributes;
        var on = { turn_on: 'on', turn_off: 'off' };
        if (service === 'toggle') s.state = s.state === 'on' ? 'off' : 'on';
        else if (on[service]) s.state = on[service];
        if (domain === 'light' && data && data.brightness_pct !== undefined) {
            a.brightness = Math.round(data.brightness_pct * 2.55);
            s.state = data.brightness_pct > 0 ? 'on' : 'off';
        }
        if (domain === 'light' && s.state === 'on' && !a.brightness) a.brightness = 255;
        if (domain === 'fan' && data && data.percentage !== undefined) { a.percentage = data.percentage; s.state = data.percentage ? 'on' : 'off'; }
        if (domain === 'climate' && service === 'set_temperature') a.temperature = data.temperature;
        if (domain === 'climate' && service === 'set_hvac_mode') s.state = data.hvac_mode;
        if (domain === 'cover') {
            if (service === 'open_cover') { s.state = 'open'; a.current_position = 100; }
            if (service === 'close_cover') { s.state = 'closed'; a.current_position = 0; }
            if (service === 'toggle') { s.state = a.current_position ? 'closed' : 'open'; a.current_position = a.current_position ? 0 : 100; }
        }
        if (domain === 'lock') s.state = service === 'lock' ? 'locked' : 'unlocked';
        if (domain === 'media_player') {
            if (service === 'media_play_pause') s.state = s.state === 'playing' ? 'paused' : 'playing';
            if (service === 'volume_up') a.volume_level = Math.min(1, (a.volume_level || 0) + 0.05);
            if (service === 'volume_down') a.volume_level = Math.max(0, (a.volume_level || 0) - 0.05);
            if (service === 'toggle') s.state = s.state === 'off' ? 'playing' : 'off';
        }
        if (domain === 'vacuum') s.state = service === 'start' ? 'cleaning' : 'returning';
        if (domain === 'todo' && service === 'update_item') {
            var items = this._todo();
            for (var ti = 0; ti < items.length; ti++) if (items[ti].uid === data.item) items[ti].status = data.status;
        }
        if (domain === 'scene' || domain === 'script') {
            if (global.Ui) global.Ui.toast((a.friendly_name || entityId) + ' ✓');
        }
        s.last_changed = new Date().toISOString();
        setTimeout(function () {
            self.emit('state', entityId, s);
            cb(null);
        }, 120);
    };

    global.HassClient = HassClient;
    global.DemoHass = DemoHass;
})(window);
