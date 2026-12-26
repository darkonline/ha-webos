/*
 * Home Assistant for webOS — luna bus access from the app.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Uses the PalmServiceBridge built into the webOS web runtime, so no LG
 * library has to be bundled. Outside webOS (a desktop browser) a small demo
 * implementation of the background service is used instead.
 */
(function (global) {
    'use strict';

    var SERVICE = 'luna://com.hawebos.app.service/';
    var forceDemo = false;
    try { forceDemo = global.localStorage.getItem('hawebos-force-demo') === '1'; } catch (e) { /* ignore */ }

    function hasBridge() {
        return typeof global.PalmServiceBridge !== 'undefined';
    }

    /*
     * call(uri, params, cb) -> handle with .cancel()
     * cb(err, payload) is called once, or on every update when
     * params.subscribe is true.
     */
    function call(uri, params, cb) {
        params = params || {};
        cb = cb || function () {};
        if (!hasBridge() || forceDemo) return Demo.call(uri, params, cb);
        var bridge = new global.PalmServiceBridge();
        var cancelled = false;
        bridge.onservicecallback = function (text) {
            if (cancelled) return;
            var p;
            try { p = JSON.parse(text); } catch (e) { p = { returnValue: false, errorText: 'Bad response' }; }
            if (p.returnValue === false) {
                var err = new Error(p.errorText || ('Error ' + p.errorCode));
                err.payload = p;
                cb(err, p);
            } else {
                cb(null, p);
            }
        };
        bridge.call(uri, JSON.stringify(params));
        return {
            cancel: function () {
                cancelled = true;
                try { bridge.cancel(); } catch (e) { /* ignore */ }
            }
        };
    }

    function service(method, params, cb) {
        return call(SERVICE + method, params, cb);
    }

    /* ------------------------------------------------------------ demo -- */

    var Demo = {
        subs: {},
        nextId: 1,
        state: {
            configured: true,
            notifications: [],
            config: {
                server: 'http://homeassistant.local:8123',
                insecure: false,
                deviceName: 'LG OLED (Гостиная)',
                sensorsEnabled: true,
                notificationsEnabled: true,
                notificationStyle: 'toast',
                language: 'auto',
                favorites: ['light.living_room', 'climate.living_room', 'media_player.living_room_speaker', 'scene.movie_night', 'switch.coffee_machine', 'sensor.outdoor_temperature'],
                ui: {}
            }
        },
        load: function () {
            try {
                var saved = JSON.parse(global.localStorage.getItem('hawebos-demo') || 'null');
                if (saved) {
                    for (var k in saved.config) if (Object.prototype.hasOwnProperty.call(saved.config, k)) this.state.config[k] = saved.config[k];
                    this.state.notifications = saved.notifications || [];
                }
            } catch (e) { /* ignore */ }
            if (!this.state.notifications.length) {
                var now = Date.now();
                this.state.notifications = [
                    { id: 'n1', time: now - 4 * 60000, title: 'Стиральная машина', message: 'Стирка завершена, можно доставать бельё.', actions: [], read: false },
                    { id: 'n2', time: now - 52 * 60000, title: 'Входная дверь', message: 'Кто-то звонит в дверь.', actions: [{ action: 'OPEN_DOOR', title: 'Открыть' }, { action: 'IGNORE', title: 'Игнорировать' }], read: false },
                    { id: 'n3', time: now - 5 * 3600000, title: 'Погода', message: 'Завтра ожидается дождь, не забудьте зонт.', actions: [], read: true }
                ];
            }
        },
        save: function () {
            try {
                global.localStorage.setItem('hawebos-demo', JSON.stringify({ config: this.state.config, notifications: this.state.notifications }));
            } catch (e) { /* ignore */ }
        },
        unread: function () {
            var n = 0;
            for (var i = 0; i < this.state.notifications.length; i++) if (!this.state.notifications[i].read) n++;
            return n;
        },
        status: function () {
            var c = this.state.config;
            return {
                returnValue: true,
                demo: true,
                version: '1.0.0',
                configured: this.state.configured,
                server: c.server,
                authType: 'oauth',
                connection: 'ready',
                haVersion: '2026.12.1',
                lastError: null,
                registered: true,
                deviceName: c.deviceName,
                notifyService: 'notify.mobile_app_lg_oled_gostinaia',
                push: 'subscribed',
                unread: this.unread(),
                tv: { sources: { power: 'ok', app: 'ok', volume: 'ok', playback: 'ok', channel: 'denied', pictureMode: 'ok' } },
                tvInfo: { model: 'OLED55C1RLA', osVersion: '6.4.0', manufacturer: 'LG Electronics' },
                sensors: [
                    { unique_id: 'tv_power', name: 'Power state', type: 'sensor', state: 'on' },
                    { unique_id: 'tv_screen', name: 'Screen', type: 'binary_sensor', state: true },
                    { unique_id: 'tv_app', name: 'Foreground app', type: 'sensor', state: 'Home Assistant for webOS', attributes: { app_id: 'com.hawebos.app' } },
                    { unique_id: 'tv_volume', name: 'Volume', type: 'sensor', state: 14, attributes: { muted: false } },
                    { unique_id: 'tv_muted', name: 'Muted', type: 'binary_sensor', state: false },
                    { unique_id: 'tv_sound_output', name: 'Sound output', type: 'sensor', state: 'tv_speaker' },
                    { unique_id: 'tv_playback', name: 'Playback', type: 'sensor', state: 'idle' },
                    { unique_id: 'tv_channel', name: 'TV channel', type: 'sensor', state: 'unavailable' },
                    { unique_id: 'tv_picture_mode', name: 'Picture mode', type: 'sensor', state: 'cinema' }
                ],
                lastSensorUpdate: Date.now() - 30000,
                storage: { dir: '/var/lib/hawebos', persistent: true },
                elevated: false,
                autostartInstalled: false,
                nodeVersion: 'v12.22.12'
            };
        },
        push: function (method, payload) {
            for (var id in this.subs) {
                if (Object.prototype.hasOwnProperty.call(this.subs, id) && this.subs[id].method === method) {
                    this.subs[id].cb(null, payload);
                }
            }
        },
        notifPayload: function () {
            return { returnValue: true, notifications: this.state.notifications, unread: this.unread() };
        },
        call: function (uri, params, cb) {
            var self = this;
            if (!this._loaded) { this._loaded = true; this.load(); }
            var method = uri.indexOf(SERVICE) === 0 ? uri.substr(SERVICE.length) : null;
            var id = this.nextId++;
            var sub = !!params.subscribe;
            if (sub) this.subs[id] = { method: method, cb: cb };
            function reply(p) { setTimeout(function () { cb(null, p); }, 30); }
            function err(text) { setTimeout(function () { cb(new Error(text), { returnValue: false, errorText: text }); }, 30); }

            if (!method) {
                if (/createToast$/.test(uri)) { if (global.Ui && global.Ui.toast) global.Ui.toast(params.message); reply({ returnValue: true }); }
                else err('Not available outside webOS');
            } else {
                switch (method) {
                case 'status': reply(this.status()); break;
                case 'getConfig': reply({ returnValue: true, config: this.state.config }); break;
                case 'setConfig':
                    var c = params.config || params;
                    for (var k in c) if (Object.prototype.hasOwnProperty.call(c, k) && k !== 'subscribe') this.state.config[k] = c[k];
                    this.save();
                    reply({ returnValue: true });
                    this.push('status', this.status());
                    break;
                case 'notifications': reply(this.notifPayload()); break;
                case 'markRead':
                    for (var i = 0; i < this.state.notifications.length; i++) {
                        if (!params.id || this.state.notifications[i].id === params.id) this.state.notifications[i].read = true;
                    }
                    this.save();
                    reply({ returnValue: true });
                    this.push('notifications', this.notifPayload());
                    this.push('status', this.status());
                    break;
                case 'clearNotifications':
                    this.state.notifications = params.id ? this.state.notifications.filter(function (n) { return n.id !== params.id; }) : [];
                    this.save();
                    reply({ returnValue: true });
                    this.push('notifications', this.notifPayload());
                    this.push('status', this.status());
                    break;
                case 'testNotification':
                    var n = { id: 'n' + Date.now(), time: Date.now(), title: 'Home Assistant', message: 'Тестовое уведомление от приложения на ТВ', actions: [], read: false };
                    this.state.notifications.unshift(n);
                    this.save();
                    reply({ returnValue: true });
                    setTimeout(function () {
                        if (global.Ui && global.Ui.toast) global.Ui.toast(n.title + ': ' + n.message);
                        self.push('notifications', self.notifPayload());
                        self.push('status', self.status());
                    }, 300);
                    break;
                case 'notificationAction':
                    reply({ returnValue: true });
                    break;
                case 'discover':
                    reply({ returnValue: true, server: params.server, providers: [{ name: 'Home Assistant Local', type: 'homeassistant', id: null }] });
                    break;
                case 'loginStart':
                    reply({ returnValue: true, step: { flowId: 'demo', type: 'form', stepId: 'init', errors: {}, fields: [
                        { name: 'username', type: 'string', required: true },
                        { name: 'password', type: 'string', required: true }
                    ] } });
                    break;
                case 'loginSubmit':
                case 'setToken':
                    this.state.configured = true;
                    reply({ returnValue: true, done: true, step: { type: 'create_entry' } });
                    setTimeout(function () { self.push('status', self.status()); }, 100);
                    break;
                case 'logout':
                    this.state.configured = false;
                    reply({ returnValue: true });
                    this.push('status', this.status());
                    break;
                case 'getAccessToken':
                    err('demo');
                    break;
                case 'getLog':
                    reply({ returnValue: true, lines: [
                        { t: Date.now() - 60000, level: 'info', scope: 'service', msg: 'service 1.0.0 loaded on node v12.22.12 uid 5000' },
                        { t: Date.now() - 59000, level: 'info', scope: 'hass', msg: 'connected to Home Assistant 2026.12.1' },
                        { t: Date.now() - 58000, level: 'info', scope: 'mobile_app', msg: 'registered 9 sensors' },
                        { t: Date.now() - 50000, level: 'warn', scope: 'tv', msg: 'channel unavailable: Permission denied' }
                    ] });
                    break;
                case 'installAutostart':
                    err('Needs root: elevate the service first (see README)');
                    break;
                default:
                    reply({ returnValue: true });
                }
            }
            return {
                cancel: function () { delete self.subs[id]; }
            };
        }
    };

    global.Luna = {
        call: call,
        service: service,
        isWebOS: hasBridge,
        isDemo: function () { return !hasBridge() || forceDemo; },
        setDemo: function (on) {
            forceDemo = !!on;
            try {
                if (on) global.localStorage.setItem('hawebos-force-demo', '1');
                else global.localStorage.removeItem('hawebos-force-demo');
            } catch (e) { /* ignore */ }
        },
        SERVICE: SERVICE
    };
})(window);
