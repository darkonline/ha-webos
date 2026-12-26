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
                        name: e.en || null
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
                            name: x.name || null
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
            [st('alarm_control_panel.home', 'disarmed', { friendly_name: 'Сигнализация' }), null]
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
