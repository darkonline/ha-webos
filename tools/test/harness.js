/*
 * Browser test harness for the background service.
 *
 * Loads the real service sources with a tiny CommonJS loader and replaces
 * the platform pieces: webos-service (luna bus), fs, and the HTTP/WebSocket
 * transports, which are routed to an in-page fake Home Assistant.
 * Open tools/test/index.html from a static server rooted at the repository.
 */
/* eslint-disable */
(function () {
    'use strict';

    var out = document.getElementById('out');
    var failures = 0, passes = 0;
    function log(cls, text) {
        var d = document.createElement('div');
        d.className = cls;
        d.textContent = text;
        out.appendChild(d);
    }
    function ok(cond, name, extra) {
        if (cond) { passes++; log('pass', '✓ ' + name); }
        else { failures++; log('fail', '✗ ' + name + (extra ? ' — ' + extra : '')); }
    }
    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    /* ------------------------------------------------------ node shims -- */

    function EventEmitter() { this._ev = {}; }
    EventEmitter.prototype.on = function (n, f) { (this._ev[n] = this._ev[n] || []).push(f); return this; };
    EventEmitter.prototype.once = function (n, f) { var s = this; function g() { s.removeListener(n, g); f.apply(null, arguments); } return this.on(n, g); };
    EventEmitter.prototype.removeListener = function (n, f) { var l = this._ev[n] || []; var i = l.indexOf(f); if (i >= 0) l.splice(i, 1); };
    EventEmitter.prototype.removeAllListeners = function (n) { if (n) delete this._ev[n]; else this._ev = {}; };
    EventEmitter.prototype.emit = function (n) {
        var a = [].slice.call(arguments, 1);
        var l = (this._ev[n] || []).slice();
        if (n === 'error' && !l.length) throw a[0];
        for (var i = 0; i < l.length; i++) l[i].apply(this, a);
        return l.length > 0;
    };
    function inherits(C, P) { C.prototype = Object.create(P.prototype); C.prototype.constructor = C; }

    var memfs = {};
    var fsShim = {
        existsSync: function (p) { return Object.prototype.hasOwnProperty.call(memfs, p) || Object.keys(memfs).some(function (k) { return k.indexOf(p + '/') === 0; }) || p === '/var/lib/webosbrew/init.d' && window.HAS_HBCHANNEL; },
        mkdirSync: function (p) { if (p.indexOf('/var/lib') === 0 && !window.ROOT) { var e = new Error('EACCES'); e.code = 'EACCES'; throw e; } },
        writeFileSync: function (p, d) {
            if ((p.indexOf('/var/lib') === 0) && !window.ROOT) { var e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
            memfs[p] = String(d);
        },
        readFileSync: function (p) { if (!Object.prototype.hasOwnProperty.call(memfs, p)) { var e = new Error('ENOENT ' + p); e.code = 'ENOENT'; throw e; } return memfs[p]; },
        unlinkSync: function (p) { delete memfs[p]; },
        renameSync: function (a, b) { memfs[b] = memfs[a]; delete memfs[a]; },
        chmodSync: function () {}
    };
    var pathShim = {
        join: function () {
            var parts = [].slice.call(arguments).join('/').split('/');
            var outp = [];
            for (var i = 0; i < parts.length; i++) {
                if (parts[i] === '..') outp.pop();
                else if (parts[i] !== '.' && (parts[i] !== '' || i === 0)) outp.push(parts[i]);
            }
            return outp.join('/') || '/';
        },
        dirname: function (p) { return p.replace(/\/[^\/]*$/, '') || '/'; }
    };
    var cryptoShim = {
        randomBytes: function (n) {
            var a = new Uint8Array(n);
            crypto.getRandomValues(a);
            a.toString = function (enc) {
                var s = '';
                for (var i = 0; i < a.length; i++) s += (a[i] < 16 ? '0' : '') + a[i].toString(16);
                return s;
            };
            return a;
        }
    };

    window.process = {
        version: 'v0.12.2-harness',
        env: {},
        getuid: function () { return window.ROOT ? 0 : 5000; },
        on: function () {}
    };

    /* ------------------------------------------------- fake Home Assistant */

    var HA = window.HA = {
        requests: [],
        webhooks: [],
        ws: [],
        pushSubs: [],
        confirms: [],
        registrations: 0,
        tokenSerial: 0,
        webhookGone: false,
        accessToken: null
    };

    function haHttp(method, url, opts, cb) {
        var path = url.replace(/^https?:\/\/[^\/]+/, '');
        if (!/^http:\/\/ha\.test:8123\//.test(url)) {
            return setTimeout(function () { cb(new Error('connect ECONNREFUSED ' + url)); }, 5);
        }
        HA.requests.push({ method: method, path: path, opts: opts });
        function reply(status, body) { setTimeout(function () { cb(null, status, body); }, 5); }
        if (path === '/auth/providers') return reply(200, { providers: [{ name: 'Home Assistant Local', id: null, type: 'homeassistant' }], preselect_remember_me: true });
        if (path === '/auth/login_flow' && method === 'POST') {
            if (!opts.json || opts.json.client_id !== 'http://ha.test:8123/' || opts.json.redirect_uri !== 'http://ha.test:8123/?auth_callback=1') return reply(400, { message: 'bad client' });
            return reply(200, { type: 'form', flow_id: 'F1', step_id: 'init', data_schema: [{ name: 'username', required: true, type: 'string' }, { name: 'password', required: true, type: 'string' }], errors: {} });
        }
        if (path === '/auth/login_flow/F1') {
            if (opts.json.password !== 'secret') return reply(200, { type: 'form', flow_id: 'F1', step_id: 'init', data_schema: [{ name: 'username', type: 'string' }, { name: 'password', type: 'string' }], errors: { base: 'invalid_auth' } });
            return reply(200, { type: 'create_entry', flow_id: 'F1', result: 'CODE123' });
        }
        if (path === '/auth/token') {
            var f = opts.form;
            if (f.grant_type === 'authorization_code' && f.code === 'CODE123') {
                HA.accessToken = 'AT' + (++HA.tokenSerial);
                return reply(200, { access_token: HA.accessToken, refresh_token: 'RT', expires_in: 1800, token_type: 'Bearer' });
            }
            if (f.grant_type === 'refresh_token' && f.refresh_token === 'RT') {
                HA.accessToken = 'AT' + (++HA.tokenSerial);
                return reply(200, { access_token: HA.accessToken, expires_in: 1800, token_type: 'Bearer' });
            }
            return reply(400, { error: 'invalid_grant' });
        }
        if (path === '/api/') return reply(opts.token === 'LLT' || opts.token === HA.accessToken ? 200 : 401, { message: 'API running.' });
        if (path === '/api/mobile_app/registrations') {
            if (opts.token !== HA.accessToken && opts.token !== 'LLT') return reply(401, 'unauthorized');
            HA.registrations++;
            HA.registration = opts.json;
            HA.webhookGone = false;
            return reply(201, { webhook_id: 'WH' + HA.registrations, cloudhook_url: null, remote_ui_url: null, secret: null });
        }
        var m = /^\/api\/webhook\/(.+)$/.exec(path);
        if (m) {
            if (HA.webhookGone || m[1] !== 'WH' + HA.registrations) return reply(410, null);
            HA.webhooks.push(opts.json);
            if (opts.json.type === 'update_sensor_states') {
                var res = {};
                opts.json.data.forEach(function (s) { res[s.unique_id] = { success: true }; });
                return reply(200, res);
            }
            return reply(200, {});
        }
        if (path === '/static/mdi/iconMetadata.json') { HA.mdiMeta = (HA.mdiMeta || 0) + 1; return reply(200, { version: '7.4.47', parts: [{ file: 'a1' }, { start: 'home', file: 'b2' }] }); }
        if (path === '/static/mdi/a1.json') return reply(200, { 'account': 'M1 1', 'bed': 'M2 2' });
        if (path === '/static/mdi/b2.json') return reply(200, { 'home': 'M3 3', 'lightbulb': 'M4 4' });
        if (path.split('?')[0] === '/api/calendars/calendar.home' && method === 'GET') {
            return reply(opts.token === HA.accessToken ? 200 : 401, [{ summary: 'Ёлка', start: { date: '2026-12-31' } }]);
        }
        reply(404, { message: 'Not found ' + path });
    }

    function FakeWS(url) {
        EventEmitter.call(this);
        var self = this;
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        HA.ws.push(this);
        setTimeout(function () {
            self.readyState = 1;
            self.emit('open');
            self._srv({ type: 'auth_required', ha_version: '2026.12.1' });
        }, 5);
    }
    inherits(FakeWS, EventEmitter);
    FakeWS.prototype._srv = function (msg) {
        var self = this;
        setTimeout(function () { if (self.readyState === 1) self.emit('message', JSON.stringify(msg)); }, 2);
    };
    FakeWS.prototype.send = function (text) {
        if (this.readyState !== 1) return false;
        var msg = JSON.parse(text);
        this.sent.push(msg);
        if (msg.type === 'auth') {
            if (msg.access_token === HA.accessToken || msg.access_token === 'LLT') this._srv({ type: 'auth_ok', ha_version: '2026.12.1' });
            else { this._srv({ type: 'auth_invalid', message: 'Invalid access token' }); }
            return true;
        }
        if (msg.type === 'ping') { this._srv({ id: msg.id, type: 'pong' }); return true; }
        if (msg.type === 'mobile_app/push_notification_channel') {
            if (msg.webhook_id !== 'WH' + HA.registrations) { this._srv({ id: msg.id, type: 'result', success: false, error: { code: 'not_found', message: 'Webhook ID not found' } }); return true; }
            HA.pushSubs.push({ ws: this, id: msg.id, confirm: msg.support_confirm });
            this._srv({ id: msg.id, type: 'result', success: true, result: null });
            return true;
        }
        if (msg.type === 'mobile_app/push_notification_confirm') { HA.confirms.push(msg.confirm_id); this._srv({ id: msg.id, type: 'result', success: true }); return true; }
        this._srv({ id: msg.id, type: 'result', success: true, result: null });
        return true;
    };
    FakeWS.prototype.close = function () {
        if (this.readyState === 3) return;
        this.readyState = 3;
        var self = this;
        setTimeout(function () { self.emit('close', 1000, ''); }, 2);
    };
    FakeWS.prototype.ping = function () { return true; };

    HA.push = function (event) {
        var sub = HA.pushSubs[HA.pushSubs.length - 1];
        if (!sub || sub.ws.readyState !== 1) return false;
        sub.ws._srv({ id: sub.id, type: 'event', event: event });
        return true;
    };

    /* ------------------------------------------------- fake luna bus -- */

    var LUNA = window.LUNA = { calls: [], subs: {}, toasts: [], alerts: [], launches: [], denyAlert: true };

    function lunaReply(uri, params) {
        if (/createToast$/.test(uri)) { LUNA.toasts.push(params); return { returnValue: true, toastId: 't' + LUNA.toasts.length }; }
        if (/createAlert$/.test(uri)) {
            if (LUNA.denyAlert) return { returnValue: false, errorCode: -1, errorText: 'Permission denied' };
            LUNA.alerts.push(params); return { returnValue: true, alertId: 'a1' };
        }
        if (/applicationManager\/launch$/.test(uri)) { LUNA.launches.push(params); return { returnValue: true }; }
        if (/applicationManager\/listApps$/.test(uri)) return { returnValue: true, apps: [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }] };
        if (/getSystemInfo$/.test(uri)) return { returnValue: true, modelName: 'OLED55C1RLA', firmwareVersion: '03.40.70', sdkVersion: '6.4.0' };
        if (/settingsservice\/getSystemSettings$/.test(uri) && params.category === 'network') return { returnValue: true, settings: { deviceName: '[LG] webOS TV OLED55C1' } };
        if (/activitymanager/.test(uri)) return { returnValue: true, activityId: 42 };
        if (/master\/setVolume$/.test(uri)) return { returnValue: true };
        if (/turnOffScreen$/.test(uri)) return { returnValue: true };
        return { returnValue: true };
    }

    function Subscription(uri) { EventEmitter.call(this); this.uri = uri; }
    inherits(Subscription, EventEmitter);
    Subscription.prototype.cancel = function () {
        if (this.closedByBus) {
            // webOS 6 aborts the whole node process here (ObjectWrap::Unref assertion).
            LUNA.fatal = 'cancel() on a subscription the bus already closed: ' + this.uri;
            throw new Error(LUNA.fatal);
        }
        var l = LUNA.subs[this.uri] || [];
        var i = l.indexOf(this);
        if (i >= 0) l.splice(i, 1);
        this.emit('cancel', {});
    };

    LUNA.emit = function (uri, payload) {
        (LUNA.subs[uri] || []).slice().forEach(function (s) { s.emit('response', { payload: payload }); });
    };

    var INITIAL = {
        'luna://com.webos.service.tvpower/power/getPowerState': { returnValue: true, state: 'Active' },
        'luna://com.webos.applicationManager/getForegroundAppInfo': { returnValue: true, appId: 'netflix', windowType: '_WEBOS_WINDOW_TYPE_CARD' },
        'luna://com.webos.service.audio/master/getVolume': { returnValue: true, volumeStatus: { volume: 11, muteStatus: false, soundOutput: 'tv_speaker' } },
        'luna://com.webos.media/getForegroundAppInfo': { returnValue: true, foregroundAppInfo: [{ appId: 'netflix', playState: 'playing', type: 'media' }] },
        'luna://com.webos.service.tv.channel/getCurrentChannel': { returnValue: false, errorCode: -1, errorText: 'Service does not exist: com.webos.service.tv.channel.' },
        'luna://com.webos.settingsservice/getSystemSettings': { returnValue: true, settings: { pictureMode: 'cinema' } }
    };

    var services = {};
    function WebosService(id) {
        this.id = id;
        this.methods = {};
        services[id] = this;
        var self = this;
        this.activityManager = {
            create: function (name, cb) { setTimeout(function () { cb({ id: 1, name: name }); }, 1); },
            complete: function (a, cb) { if (cb) cb(); }
        };
    }
    WebosService.prototype.register = function (name, cb, cancel) { this.methods[name] = { cb: cb, cancel: cancel }; };
    WebosService.prototype.call = function (uri, params, cb) {
        LUNA.calls.push({ uri: uri, params: params });
        var p = lunaReply(uri, params);
        setTimeout(function () { cb({ payload: p }); }, 3);
    };
    WebosService.prototype.subscribe = function (uri, params) {
        LUNA.calls.push({ uri: uri, params: params, subscribe: true });
        var sub = new Subscription(uri);
        (LUNA.subs[uri] = LUNA.subs[uri] || []).push(sub);
        var first = INITIAL[uri] || { returnValue: false, errorCode: -1, errorText: 'Unknown method' };
        setTimeout(function () {
            if (first.returnValue === false) sub.closedByBus = true;
            sub.emit('response', { payload: first });
        }, 3);
        return sub;
    };

    /* Calls a registered method like the luna bus would. Resolves with the first response. */
    window.lunaCall = function (method, payload) {
        var svc = services['com.hawebos.app.service'];
        return new Promise(function (resolve) {
            var responses = [];
            var msg = {
                payload: payload || {},
                isSubscription: !!(payload && payload.subscribe),
                uniqueToken: 'tok' + Math.random(),
                respond: function (r) { responses.push(r); if (responses.length === 1) resolve(r); msg.responses = responses; }
            };
            svc.methods[method].cb(msg);
        });
    };

    /* ----------------------------------------------------- CommonJS -- */

    var sources = {};
    var cache = {};
    var builtins = {
        events: { EventEmitter: EventEmitter },
        util: { inherits: inherits },
        crypto: cryptoShim,
        fs: fsShim,
        path: pathShim,
        dgram: {},
        net: { isIP: function (h) { return /^(\d+\.){3}\d+$/.test(h) ? 4 : 0; } },
        'webos-service': WebosService
    };
    var overrides = {
        '/service/lib/http.js': { request: haHttp, describeError: function (err, status, body) { return err ? err.message : 'HTTP ' + status + (body && body.message ? ': ' + body.message : ''); } },
        '/service/lib/ws.js': FakeWS
    };

    function resolve(from, name) {
        var base = from.replace(/\/[^\/]*$/, '');
        var p = pathShim.join(base, name);
        if (!/\.(js|json)$/.test(p)) p += '.js';
        return p;
    }

    function req(from) {
        return function (name) {
            if (builtins[name]) return builtins[name];
            var p = resolve(from, name);
            if (overrides[p]) return overrides[p];
            if (cache[p]) return cache[p].exports;
            if (!(p in sources)) throw new Error('module not loaded: ' + p);
            if (/\.json$/.test(p)) return JSON.parse(sources[p]);
            var module = { exports: {} };
            cache[p] = module;
            var fn = new Function('require', 'module', 'exports', '__dirname', 'Buffer', sources[p] + '\n//# sourceURL=' + p);
            fn(req(p), module, module.exports, p.replace(/\/[^\/]*$/, ''), window.Buffer);
            return module.exports;
        };
    }

    var FILES = ['service/service.js', 'service/package.json', 'service/lib/util.js', 'service/lib/store.js', 'service/lib/mdns.js',
        'service/lib/hass.js', 'service/lib/mobileapp.js', 'service/lib/tv.js', 'service/lib/notifications.js',
        'service/lib/icons.js'];

    function load() {
        return Promise.all(FILES.map(function (f) {
            return fetch('/' + f + '?' + Date.now()).then(function (r) { return r.text(); }).then(function (t) { sources['/' + f] = t; });
        }));
    }

    /* -------------------------------------------------------- tests -- */

    function webhooksOfType(t) { return HA.webhooks.filter(function (w) { return w.type === t; }); }
    function lastSensorStates() {
        var m = {};
        webhooksOfType('update_sensor_states').forEach(function (w) { w.data.forEach(function (s) { m[s.unique_id] = s; }); });
        return m;
    }

    async function run() {
        await load();
        log('info', 'loaded ' + Object.keys(sources).length + ' files');
        try {
            req('/')('./service/service.js');
            window.requireService = function (p) { return req('/')('.' + p); };
        } catch (e) {
            ok(false, 'service.js loads', e.stack);
            return;
        }
        ok(true, 'service.js loads without errors');
        await wait(200);

        var st = await lunaCall('status', {});
        ok(st.returnValue && st.configured === false, 'status before setup: not configured');

        var d = await lunaCall('discover', { server: 'ha.test' });
        ok(d.returnValue && d.server === 'http://ha.test:8123', 'discover normalises the server address', d.server);
        ok(d.providers && d.providers[0].type === 'homeassistant', 'discover lists providers');
        var d2 = await lunaCall('discover', { server: 'HA.test:8123/lovelace/0' });
        ok(d2.returnValue && d2.server === 'http://ha.test:8123', 'discover keeps an explicit port and drops the path', d2.server);
        var d3 = await lunaCall('discover', { server: 'https://ha.test' });
        ok(d3.returnValue === false, 'discover does not change an explicit scheme');
        var U = window.requireService('/service/lib/util.js');
        ok(U.serverCandidates('ha.example.ru')[0] === 'https://ha.example.ru', 'a public domain tries https first', U.serverCandidates('ha.example.ru').join(' '));
        ok(U.serverCandidates('192.168.1.5')[0] === 'http://192.168.1.5:8123', 'a LAN address tries http :8123 first');
        ok(U.serverCandidates('homeassistant.local')[0] === 'http://homeassistant.local:8123', '.local tries http :8123 first');

        var ls = await lunaCall('loginStart', { server: d.server, provider: d.providers[0] });
        ok(ls.returnValue && ls.step.type === 'form' && ls.step.fields.length === 2, 'login flow starts with a form');

        var bad = await lunaCall('loginSubmit', { flowId: ls.step.flowId, server: d.server, data: { username: 'me', password: 'wrong' } });
        ok(bad.returnValue && !bad.done && bad.step.errors.base === 'invalid_auth', 'wrong password reports invalid_auth');

        var good = await lunaCall('loginSubmit', { flowId: ls.step.flowId, server: d.server, data: { username: 'me', password: 'secret' } });
        ok(good.returnValue && good.done === true, 'correct password completes the login');

        await wait(1800);
        st = await lunaCall('status', {});
        ok(st.configured && st.connection === 'ready', 'service connects to the WebSocket API', st.connection + ' ' + st.lastError);
        ok(HA.registrations === 1, 'registers once with mobile_app', String(HA.registrations));
        ok(HA.registration && HA.registration.app_data && HA.registration.app_data.push_websocket_channel === true, 'registration enables the local push channel');
        ok(HA.registration && HA.registration.model === 'OLED55C1RLA' && HA.registration.os_name === 'webOS', 'registration carries TV model and OS', HA.registration && HA.registration.model);
        ok(st.push === 'subscribed', 'push channel subscribed', st.push + ' ' + st.pushError);
        var regSensors = webhooksOfType('register_sensor');
        ok(regSensors.length === 9, 'registers 9 sensors', String(regSensors.length));
        var s = lastSensorStates();
        ok(s.tv_power && s.tv_power.state === 'on', 'tv_power = on', s.tv_power && s.tv_power.state);
        ok(s.tv_screen && s.tv_screen.state === true, 'tv_screen binary sensor = true');
        ok(s.tv_app && s.tv_app.state === 'Netflix' && s.tv_app.attributes.app_id === 'netflix', 'tv_app resolves the app title', s.tv_app && s.tv_app.state);
        ok(s.tv_volume && s.tv_volume.state === 11 && s.tv_volume.attributes.muted === false, 'tv_volume = 11');
        ok(s.tv_playback && s.tv_playback.state === 'playing', 'tv_playback = playing');
        ok(s.tv_channel && s.tv_channel.state === 'unavailable', 'denied channel source reports unavailable', s.tv_channel && s.tv_channel.state);
        ok(s.tv_picture_mode && s.tv_picture_mode.state === 'cinema', 'tv_picture_mode = cinema');
        ok(st.notifyService === 'notify.mobile_app_lg_webos_tv_oled55c1', 'notify service name derived from the TV name', st.notifyService);

        // Push notification
        HA.push({ message: 'Washing machine finished', title: 'Laundry', data: {}, hass_confirm_id: 'C1' });
        await wait(100);
        ok(LUNA.toasts.length === 1 && /Laundry: Washing machine finished/.test(LUNA.toasts[0].message), 'push notification shows a toast', JSON.stringify(LUNA.toasts[0]));
        ok(LUNA.toasts[0] && LUNA.toasts[0].onclick && LUNA.toasts[0].onclick.appId === 'com.hawebos.app', 'toast click opens the app');
        ok(HA.confirms.indexOf('C1') >= 0, 'delivery is confirmed to Home Assistant');
        var n = await lunaCall('notifications', {});
        ok(n.notifications.length === 1 && n.unread === 1, 'notification stored in history');

        // Actionable notification: alert denied -> toast fallback; action fires event
        HA.push({ message: 'Someone at the door', title: 'Doorbell', data: { actions: [{ action: 'OPEN', title: 'Open' }, { action: 'IGNORE', title: 'Ignore' }], tag: 'door' } });
        await wait(100);
        ok(LUNA.toasts.length === 2, 'actionable notification falls back to a toast without permission for alerts');
        n = await lunaCall('notifications', {});
        var door = n.notifications[0];
        ok(door.actions.length === 2 && door.tag === 'door', 'actions kept in history');
        var a = await lunaCall('notificationAction', { id: door.id, action: 'OPEN' });
        await wait(50);
        var fe = webhooksOfType('fire_event');
        ok(a.returnValue && fe.length === 1 && fe[0].data.event_type === 'mobile_app_notification_action' && fe[0].data.event_data.action === 'OPEN' && fe[0].data.event_data.tag === 'door', 'action fires mobile_app_notification_action', JSON.stringify(fe[0]));

        LUNA.denyAlert = false;
        HA.push({ message: 'Alarm!', title: 'Security', data: { actions: [{ action: 'DISARM', title: 'Disarm' }] } });
        await wait(100);
        ok(LUNA.alerts.length === 1 && LUNA.alerts[0].buttons.length === 2 && /notificationAction$/.test(LUNA.alerts[0].buttons[0].onclick), 'alert with buttons when allowed');

        HA.push({ message: 'clear_notification', data: { tag: 'door' } });
        await wait(50);
        n = await lunaCall('notifications', {});
        ok(!n.notifications.some(function (x) { return x.tag === 'door'; }), 'clear_notification removes by tag');

        // Commands
        HA.push({ message: 'command_launch_app', data: { app_id: 'youtube.leanback.v4' } });
        HA.push({ message: 'command_volume', data: { volume: 25 } });
        HA.push({ message: 'command_screen_off' });
        await wait(100);
        ok(LUNA.launches.some(function (l) { return l.id === 'youtube.leanback.v4'; }), 'command_launch_app launches the app');
        ok(LUNA.calls.some(function (c) { return /master\/setVolume$/.test(c.uri) && c.params.volume === 25; }), 'command_volume sets the volume');
        ok(LUNA.calls.some(function (c) { return /turnOffScreen$/.test(c.uri); }), 'command_screen_off turns the screen off');

        // TV state changes
        var before = webhooksOfType('update_sensor_states').length;
        LUNA.emit('luna://com.webos.service.audio/master/getVolume', { returnValue: true, volumeStatus: { volume: 30, muteStatus: true, soundOutput: 'external_arc' } });
        await wait(900);
        s = lastSensorStates();
        ok(s.tv_volume.state === 30 && s.tv_muted.state === true && s.tv_sound_output.state === 'external_arc', 'volume change reaches HA', JSON.stringify(s.tv_volume));
        ok(webhooksOfType('update_sensor_states').length === before + 1, 'changes are batched into one update');

        var toastsBefore = LUNA.toasts.length;
        LUNA.emit('luna://com.webos.service.tvpower/power/getPowerState', { returnValue: true, state: 'Active', processing: 'Request Power Off' });
        await wait(50);
        s = lastSensorStates();
        ok(s.tv_power.state === 'turning_off', 'power-off request is sent immediately', s.tv_power.state);
        LUNA.emit('luna://com.webos.service.tvpower/power/getPowerState', { returnValue: true, state: 'Active Standby' });
        await wait(50);
        s = lastSensorStates();
        ok(s.tv_power.state === 'standby' && s.tv_screen.state === false, 'standby reported', s.tv_power.state);

        HA.push({ message: 'While off', title: 'Queued' });
        await wait(100);
        ok(LUNA.toasts.length === toastsBefore, 'no toast while the TV is in standby');
        var wsCount = HA.ws.length;
        LUNA.emit('luna://com.webos.service.tvpower/power/getPowerState', { returnValue: true, state: 'Active' });
        await wait(3500);
        ok(HA.ws.length > wsCount, 'reconnects after waking up');
        ok(LUNA.toasts.length === toastsBefore + 1 && /Queued/.test(LUNA.toasts[LUNA.toasts.length - 1].message), 'queued notification shown after wake-up');

        // Registration deleted in HA -> 410 -> re-register
        HA.webhookGone = true;
        LUNA.emit('luna://com.webos.applicationManager/getForegroundAppInfo', { returnValue: true, appId: 'youtube.leanback.v4' });
        await wait(1500);
        ok(HA.registrations === 2, 'deleted registration is recreated (410)', String(HA.registrations));
        s = lastSensorStates();
        ok(s.tv_app.state === 'YouTube', 'update delivered after re-registration', s.tv_app && s.tv_app.state);
        await wait(300);
        st = await lunaCall('status', {});
        ok(st.push === 'subscribed' && HA.pushSubs[HA.pushSubs.length - 1].ws.sent.some(function (m) { return m.webhook_id === 'WH2'; }), 'push channel moved to the new webhook', st.push);

        // Token for the UI, settings, rename
        var tk = await lunaCall('getAccessToken', {});
        ok(tk.returnValue && tk.accessToken === HA.accessToken && tk.server === 'http://ha.test:8123', 'UI gets a valid access token');
        ok(tk.expiresIn >= 60, 'token comes with expires_in for the web UI', String(tk.expiresIn));

        // MDI icons and REST reads for the dashboards
        var ic = await lunaCall('icons', { names: ['home', 'bed', 'nope', '../etc', 'lightbulb'] });
        ok(ic.returnValue && ic.icons.home === 'M3 3' && ic.icons.bed === 'M2 2' && ic.icons.lightbulb === 'M4 4', 'icons are looked up in the right chunk', JSON.stringify(ic.icons));
        ok(ic.icons.nope === null && !('../etc' in ic.icons), 'unknown names are null, bad names dropped');
        await lunaCall('icons', { names: ['account'] });
        ok(HA.mdiMeta === 1, 'icon metadata is cached', String(HA.mdiMeta));
        var cal = await lunaCall('haGet', { path: '/api/calendars/calendar.home?start=a&end=b' });
        ok(cal.returnValue && cal.status === 200 && cal.body[0].summary === 'Ёлка', 'haGet reads the REST API with the token', JSON.stringify(cal));
        var bad = await lunaCall('haGet', { path: '/auth/token' });
        var bad2 = await lunaCall('haGet', { path: '/api/../auth/token' });
        ok(bad.returnValue === false && bad2.returnValue === false, 'haGet refuses paths outside /api/');
        await lunaCall('setConfig', { config: { deviceName: 'Living room TV' } });
        await wait(300);
        var ur = webhooksOfType('update_registration');
        ok(ur.length && ur[ur.length - 1].data.device_name === 'Living room TV', 'rename sends update_registration');
        await lunaCall('setConfig', { config: { deviceName: 'Телевизор в гостиной' } });
        await wait(300);
        st = await lunaCall('status', {});
        ok(st.notifyService === 'notify.mobile_app_televizor_v_gostinoi', 'Cyrillic name transliterated like HA does', st.notifyService);

        var auto = await lunaCall('installAutostart', {});
        ok(auto.returnValue === false && /root|init\.d/i.test(auto.errorText), 'autostart needs root', auto.errorText);

        var tn = await lunaCall('testNotification', {});
        await wait(50);
        ok(tn.returnValue && /Тестовое|Test/.test(LUNA.toasts[LUNA.toasts.length - 1].message), 'test notification');

        var lo = await lunaCall('logout', {});
        st = await lunaCall('status', {});
        ok(lo.returnValue && !st.configured, 'logout clears the login');

        // Long-lived token path
        var bt = await lunaCall('setToken', { server: 'http://ha.test:8123', token: 'nope' });
        ok(bt.returnValue === false, 'invalid long-lived token rejected');
        var gt = await lunaCall('setToken', { server: 'http://ha.test:8123', token: ' LLT\n' });
        await wait(1500);
        st = await lunaCall('status', {});
        ok(gt.returnValue && st.connection === 'ready' && st.authType === 'token', 'long-lived token works', st.connection + ' ' + st.lastError);

        ok(!LUNA.fatal, 'never cancels a subscription the bus already closed', LUNA.fatal);
        var lines = (await lunaCall('getLog', {})).lines;
        var errors = lines.filter(function (l) { return l.level === 'error'; });
        ok(errors.length === 0, 'no errors in the service log', errors.map(function (e) { return e.msg; }).join(' | '));
    }

    run().then(function () {
        log(failures ? 'fail summary' : 'pass summary', passes + ' passed, ' + failures + ' failed');
        window.RESULT = { passes: passes, failures: failures };
    }, function (e) {
        log('fail summary', 'harness crashed: ' + (e && e.stack || e));
        window.RESULT = { passes: passes, failures: failures + 1, crash: String(e && e.stack || e) };
    });
})();
