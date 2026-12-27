/*
 * Home Assistant for webOS — background service.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Runs on the TV's Node.js through webos-service. Keeps a WebSocket
 * connection to Home Assistant, receives notifications over the
 * mobile_app local push channel and reports the TV's state as sensors.
 */
'use strict';

var Service = require('webos-service');
var fs = require('fs');
var path = require('path');

var u = require('./lib/util');
var mdns = require('./lib/mdns');
var Store = require('./lib/store');
var hass = require('./lib/hass');
var MobileApp = require('./lib/mobileapp');
var TvWatcher = require('./lib/tv');
var Notifications = require('./lib/notifications');
var IconStore = require('./lib/icons').IconStore;
var httpc = require('./lib/http');

var log = u.logger('service');
var pkg = require('./package.json');

var SERVICE_ID = pkg.name;                          // com.hawebos.app.service
var APP_ID = SERVICE_ID.replace(/\.service$/, '');  // com.hawebos.app
var VERSION = pkg.version;
var APP_NAME = 'Home Assistant for webOS';

process.on('uncaughtException', function (e) {
    log.error('uncaught:', e && e.stack ? e.stack : e);
});

var service = new Service(SERVICE_ID);

var store = new Store({
    server: '',
    insecure: false,
    auth: null,
    deviceName: '',
    sensorsEnabled: true,
    notificationsEnabled: true,
    notificationStyle: 'toast',   // toast | alert
    language: 'auto',
    registration: null,
    deviceId: null,
    favorites: [],
    ui: {}
});

/* ----------------------------------------------------------- pieces -- */

var tokens = new hass.TokenProvider({
    getServer: function () { return store.get('server'); },
    getInsecure: function () { return !!store.get('insecure'); },
    getAuth: function () { return store.get('auth'); },
    setAuth: function (a) { store.set('auth', a); }
});

var conn = new hass.HassConnection({
    getServer: function () { return store.get('server'); },
    getInsecure: function () { return !!store.get('insecure'); },
    tokens: tokens
});

var tv = new TvWatcher(service);

var mobileApp = new MobileApp({
    store: store,
    tokens: tokens,
    appInfo: { id: APP_ID, name: APP_NAME, version: VERSION },
    deviceInfo: function () { return tv.info; }
});

function findIcon() {
    var candidates = [
        path.join(__dirname, '..', '..', 'applications', APP_ID, 'icon.png'),
        '/media/developer/apps/usr/palm/applications/' + APP_ID + '/icon.png',
        '/media/cryptofs/apps/usr/palm/applications/' + APP_ID + '/icon.png'
    ];
    for (var i = 0; i < candidates.length; i++) {
        try { if (fs.existsSync(candidates[i])) return candidates[i]; } catch (e) { /* ignore */ }
    }
    return undefined;
}

var notifications = new Notifications({
    store: store,
    tv: tv,
    mobileApp: mobileApp,
    appId: APP_ID,
    serviceId: SERVICE_ID,
    iconPath: findIcon()
});

var pushState = 'off';      // off | subscribing | subscribed | error
var pushError = null;
var pushSupportsConfirm = true;
var authError = null;

/* ---------------------------------------------------------- sensors -- */

function powerToState(p) {
    if (!p) return null;
    var proc = (p.processing || '').toLowerCase();
    if (proc && /power off|suspend|reboot|standby/.test(proc)) return 'turning_off';
    switch (p.state) {
    case 'Active': return proc && /screen off/.test(proc) ? 'screen_off' : 'on';
    case 'Screen Off': return 'screen_off';
    case 'Screen Saver': return 'screen_saver';
    case 'Active Standby': return 'standby';
    case 'Suspend': return 'standby';
    case 'Power Off': return 'off';
    default: return String(p.state || 'unknown').toLowerCase().replace(/\s+/g, '_');
    }
}

mobileApp.defineSensor({
    unique_id: 'tv_power', name: 'Power state', type: 'sensor',
    iconFor: function (s) { return s === 'on' ? 'mdi:television' : 'mdi:television-off'; }
});
mobileApp.defineSensor({
    unique_id: 'tv_screen', name: 'Screen', type: 'binary_sensor', device_class: 'power',
    iconFor: function (s) { return s ? 'mdi:television' : 'mdi:television-off'; }
});
mobileApp.defineSensor({
    unique_id: 'tv_app', name: 'Foreground app', type: 'sensor', icon: 'mdi:application'
});
mobileApp.defineSensor({
    unique_id: 'tv_volume', name: 'Volume', type: 'sensor', state_class: 'measurement',
    iconFor: function (s, a) { return a && a.muted ? 'mdi:volume-off' : 'mdi:volume-high'; }
});
mobileApp.defineSensor({
    unique_id: 'tv_muted', name: 'Muted', type: 'binary_sensor',
    iconFor: function (s) { return s ? 'mdi:volume-off' : 'mdi:volume-high'; }
});
mobileApp.defineSensor({
    unique_id: 'tv_sound_output', name: 'Sound output', type: 'sensor', icon: 'mdi:speaker'
});
mobileApp.defineSensor({
    unique_id: 'tv_playback', name: 'Playback', type: 'sensor',
    iconFor: function (s) {
        return s === 'playing' ? 'mdi:play' : (s === 'paused' ? 'mdi:pause' : 'mdi:stop');
    }
});
mobileApp.defineSensor({
    unique_id: 'tv_channel', name: 'TV channel', type: 'sensor', icon: 'mdi:television-classic'
});
mobileApp.defineSensor({
    unique_id: 'tv_picture_mode', name: 'Picture mode', type: 'sensor', icon: 'mdi:palette',
    entity_category: 'diagnostic'
});

function unavailableIfDenied(source, state) {
    var s = tv.state.sources[source];
    if (state === null || state === undefined) return (s === 'denied' || s === 'error' || s === 'unsupported') ? 'unavailable' : null;
    return state;
}

function updateSensors(which) {
    var st = tv.state;
    if (!which || which === 'power') {
        var ps = unavailableIfDenied('power', powerToState(st.power));
        if (ps !== null) {
            mobileApp.setSensor('tv_power', ps, st.power ? {
                raw_state: st.power.state,
                processing: st.power.processing,
                power_on_reason: st.power.reason
            } : {});
            mobileApp.setSensor('tv_screen', ps === 'unavailable' ? 'unavailable' : ps === 'on', {});
        }
    }
    if (!which || which === 'app') {
        var app = st.app;
        var appState = unavailableIfDenied('app', app ? (app.title || app.id || 'none') : null);
        if (appState !== null) {
            mobileApp.setSensor('tv_app', appState, app ? {
                app_id: app.id,
                window_type: app.windowType,
                is_input: /^com\.webos\.app\.(hdmi|externalinput)/.test(app.id || ''),
                is_live_tv: app.id === 'com.webos.app.livetv'
            } : {});
        }
    }
    if (!which || which === 'volume') {
        var v = st.volume;
        var vol = unavailableIfDenied('volume', v ? v.volume : null);
        if (vol !== null) {
            mobileApp.setSensor('tv_volume', vol, v ? { muted: v.muted, sound_output: v.output } : {});
            mobileApp.setSensor('tv_muted', v ? v.muted : false, {});
            mobileApp.setSensor('tv_sound_output', v && v.output ? v.output : 'unknown', {});
        }
    }
    if (!which || which === 'playback') {
        var pb = st.playback;
        var pbs = unavailableIfDenied('playback', pb ? pb.state : null);
        if (pbs !== null) mobileApp.setSensor('tv_playback', pbs, pb ? { app_id: pb.appId, media_type: pb.type } : {});
    }
    if (!which || which === 'channel') {
        var ch = st.channel;
        var chs = unavailableIfDenied('channel', ch ? ((ch.number ? ch.number + ' ' : '') + (ch.name || '')).replace(/\s+$/, '') : null);
        if (chs !== null) {
            mobileApp.setSensor('tv_channel', chs, ch ? {
                channel_number: ch.number,
                channel_name: ch.name,
                channel_type: ch.type,
                channel_id: ch.id
            } : {});
        }
    }
    if (!which || which === 'pictureMode') {
        var pm = unavailableIfDenied('pictureMode', st.pictureMode);
        if (pm !== null) mobileApp.setSensor('tv_picture_mode', pm, {});
    }
    broadcastStatus();
}

tv.on('change', function (which) {
    updateSensors(which);
});

tv.on('power', function (p, prev) {
    log.info('power state', prev, '->', p.state, p.processing || '');
    // Send right away: the network goes down soon after "power off".
    mobileApp.flush(false);
    if (p.state === 'Active' && prev && prev !== 'Active') {
        // Woke up from standby / screen off: sockets are probably dead.
        conn.reconnectNow();
        setTimeout(function () { mobileApp.flush(true); }, 5000);
        notifications.flushQueue();
    }
});

tv.on('info', function () {
    broadcastStatus();
    if (isConfigured() && mobileApp.registration()) {
        mobileApp.updateRegistration(function (err) {
            if (err) log.warn('update_registration failed:', err.message);
        });
    }
});

mobileApp.on('registered', function () {
    conn.refreshSubscriptions();
    mobileApp.registerSensors(function () { mobileApp.flush(true); });
});

notifications.on('updateSensors', function () { mobileApp.flush(true); });
notifications.on('history', function () { broadcastNotifications(); broadcastStatus(); });

/* ------------------------------------------------------ push channel -- */

conn.subscribe(function () {
    var wh = mobileApp.webhookId();
    if (!wh) return null;
    pushState = 'subscribing';
    var msg = { type: 'mobile_app/push_notification_channel', webhook_id: wh };
    if (pushSupportsConfirm) msg.support_confirm = true;
    return msg;
}, function (ev) {
    if (ev && ev.hass_confirm_id) {
        conn.send({
            type: 'mobile_app/push_notification_confirm',
            webhook_id: mobileApp.webhookId(),
            confirm_id: ev.hass_confirm_id
        });
    }
    log.info('notification received');
    notifications.handle(ev, 'push');
}, function (err) {
    if (err) {
        if (pushSupportsConfirm && /support_confirm|extra keys/i.test(err.message)) {
            // Home Assistant older than 2022.x: no delivery confirmations.
            pushSupportsConfirm = false;
            conn.refreshSubscriptions();
            return;
        }
        pushState = 'error';
        pushError = err.message;
        if (/webhook|not found|registration/i.test(err.message)) {
            log.warn('push channel refused, registering again');
            mobileApp.forget();
            mobileApp.ensureRegistered(function () {});
        }
    } else {
        pushState = 'subscribed';
        pushError = null;
    }
    broadcastStatus();
});

conn.on('state', function (s) {
    if (s !== 'ready') pushState = 'off';
    broadcastStatus();
});

conn.on('ready', function () {
    authError = null;
    mobileApp.ensureRegistered(function (err) {
        if (err) { broadcastStatus(); return; }
        mobileApp.registerSensors(function () { mobileApp.flush(true); });
    });
});

conn.on('auth_failed', function (msg) {
    authError = msg;
    var auth = store.get('auth');
    if (auth && auth.type === 'token') {
        // A long-lived token will not fix itself; stop hammering the server.
        conn.stop();
    }
    broadcastStatus();
});

tokens.on('revoked', function (err) {
    authError = err.message;
    conn.stop();
    broadcastStatus();
});

/* ----------------------------------------------------- lifecycle -- */

function isConfigured() {
    var a = store.get('auth');
    return !!(store.get('server') && a && a.accessToken);
}

var keepAlive = null;
function startKeepAlive() {
    if (keepAlive) return;
    // An open activity keeps webos-service from exiting when idle.
    try {
        service.activityManager.create('keepAlive', function (activity) {
            keepAlive = activity;
            log.info('keep-alive activity created');
        });
    } catch (e) {
        log.warn('keep-alive activity failed:', e.message);
    }
}

function stopKeepAlive() {
    if (!keepAlive) return;
    try {
        service.activityManager.complete(keepAlive, function () {});
    } catch (e) { /* ignore */ }
    keepAlive = null;
}

/*
 * Without root nothing can start a service at boot, but ActivityManager can
 * wake it up periodically through a persistent scheduled activity. Best
 * effort: some firmware refuses persistent activities for third-party apps.
 */
var BOOT_ACTIVITY = SERVICE_ID + '.wakeup';
function ensureWakeupActivity() {
    service.call('luna://com.palm.activitymanager/create', {
        activity: {
            name: BOOT_ACTIVITY,
            description: 'Keeps the Home Assistant connection running',
            type: { background: true, persist: true, explicit: false },
            schedule: { interval: '15m' },
            callback: { method: 'luna://' + SERVICE_ID + '/autostart', params: { source: 'activity' } }
        },
        start: true,
        replace: true
    }, function (msg) {
        var p = msg.payload || {};
        if (p.returnValue === false) log.warn('wake-up activity not created:', p.errorText);
        else log.info('wake-up activity scheduled');
    });
}

var running = false;
function startAll() {
    if (!isConfigured()) {
        log.info('not configured yet');
        return;
    }
    if (running) return;
    running = true;
    authError = null;
    startKeepAlive();
    conn.start();
    log.info('started');
}

function stopAll() {
    running = false;
    conn.stop();
    pushState = 'off';
    stopKeepAlive();
}

tv.start();
setTimeout(startAll, 100);
setTimeout(ensureWakeupActivity, 3000);

/* ----------------------------------------------------- broadcasting -- */

var statusSubs = {};
var notifSubs = {};
var logSubs = {};
var statusTimer = null;

function statusPayload() {
    var reg = mobileApp.registration();
    var auth = store.get('auth');
    var name = mobileApp.deviceName();
    return {
        returnValue: true,
        version: VERSION,
        configured: isConfigured(),
        server: store.get('server'),
        insecure: !!store.get('insecure'),
        authType: auth ? auth.type : null,
        connection: conn.state,
        haVersion: conn.haVersion,
        connectUrl: localAddressUrl(store.get('server')),
        lastError: authError || conn.lastError || null,
        authError: authError,
        registered: !!reg,
        registeredAt: reg ? reg.registeredAt : null,
        deviceName: name,
        notifyService: 'notify.mobile_app_' + u.slugify(name),
        push: pushState,
        pushError: pushError,
        unread: notifications.unreadCount(),
        tv: tv.state,
        tvInfo: tv.info,
        sensors: mobileApp.sensorList(),
        lastSensorUpdate: mobileApp.lastSensorUpdate || null,
        storage: { dir: store.dir, persistent: store.persistent },
        elevated: isRoot(),
        autostartInstalled: autostartInstalled(),
        canElevate: canElevate(),
        nodeVersion: process.version
    };
}

function broadcastStatus() {
    if (statusTimer) return;
    statusTimer = setTimeout(function () {
        statusTimer = null;
        var p = statusPayload();
        for (var k in statusSubs) {
            if (Object.prototype.hasOwnProperty.call(statusSubs, k)) {
                try { statusSubs[k].respond(p); } catch (e) { delete statusSubs[k]; }
            }
        }
    }, 150);
}

function notifPayload() {
    return { returnValue: true, notifications: notifications.history, unread: notifications.unreadCount() };
}

function broadcastNotifications() {
    var p = notifPayload();
    for (var k in notifSubs) {
        if (Object.prototype.hasOwnProperty.call(notifSubs, k)) {
            try { notifSubs[k].respond(p); } catch (e) { delete notifSubs[k]; }
        }
    }
}

u.onLog(function (line) {
    for (var k in logSubs) {
        if (Object.prototype.hasOwnProperty.call(logSubs, k)) {
            try { logSubs[k].respond({ returnValue: true, line: line }); } catch (e) { delete logSubs[k]; }
        }
    }
});

/* ------------------------------------------------------- luna API -- */

function ok(message, extra) {
    message.respond(u.extend({ returnValue: true }, extra || {}));
}

function fail(message, err, extra) {
    message.respond(u.extend({
        returnValue: false,
        errorCode: -1,
        errorText: err && err.message ? err.message : String(err)
    }, extra || {}));
}

function register(name, handler, subsMap) {
    service.register(name, function (message) {
        try {
            if (subsMap && message.isSubscription) subsMap[message.uniqueToken] = message;
            handler(message, message.payload || {});
        } catch (e) {
            log.error(name, 'failed:', e.message);
            fail(message, e);
        }
    }, function (message) {
        if (subsMap) delete subsMap[message.uniqueToken];
    });
}

register('status', function (message) {
    startAll();
    message.respond(statusPayload());
}, statusSubs);

register('getConfig', function (message) {
    ok(message, {
        config: {
            server: store.get('server'),
            insecure: !!store.get('insecure'),
            deviceName: mobileApp.deviceName(),
            sensorsEnabled: store.get('sensorsEnabled') !== false,
            notificationsEnabled: store.get('notificationsEnabled') !== false,
            notificationStyle: store.get('notificationStyle') || 'toast',
            language: store.get('language') || 'auto',
            favorites: store.get('favorites') || [],
            ui: store.get('ui') || {}
        }
    });
});

register('setConfig', function (message, p) {
    var c = p.config || p;
    var renamed = false;
    if (c.deviceName !== undefined) {
        var name = String(c.deviceName).replace(/^\s+|\s+$/g, '');
        if (name !== store.get('deviceName')) { store.set('deviceName', name); renamed = true; }
    }
    if (c.insecure !== undefined) store.set('insecure', !!c.insecure);
    if (c.sensorsEnabled !== undefined) store.set('sensorsEnabled', !!c.sensorsEnabled);
    if (c.notificationsEnabled !== undefined) store.set('notificationsEnabled', !!c.notificationsEnabled);
    if (c.notificationStyle !== undefined) store.set('notificationStyle', c.notificationStyle === 'alert' ? 'alert' : 'toast');
    if (c.language !== undefined) store.set('language', String(c.language));
    if (c.favorites !== undefined && c.favorites && typeof c.favorites.length === 'number') store.set('favorites', c.favorites.slice(0, 500));
    if (c.ui !== undefined && typeof c.ui === 'object') store.set('ui', c.ui);
    if (renamed && mobileApp.registration()) {
        mobileApp.updateRegistration(function () {
            mobileApp.registerSensors(function () { mobileApp.flush(true); });
        });
    }
    if (c.sensorsEnabled) mobileApp.flush(true);
    broadcastStatus();
    ok(message);
});

/* Step 1 of setup: check the server and list login providers. */
register('discover', function (message, p) {
    var list = u.serverCandidates(p.server);
    if (!list.length) { fail(message, new Error('Enter the server address')); return; }
    var firstErr = null;
    (function next(i) {
        if (i >= list.length) { fail(message, firstErr, { server: list[0] }); return; }
        hass.getProviders(list[i], !!p.insecure, function (err, providers) {
            if (!err) { ok(message, { server: list[i], providers: providers }); return; }
            log.info('discover', list[i], 'failed:', err.message);
            if (!firstErr) firstErr = err;
            next(i + 1);
        });
    })(0);
});

register('loginStart', function (message, p) {
    var server = u.normalizeServer(p.server);
    var provider = p.provider || { type: 'homeassistant', id: null };
    hass.loginStart(server, !!p.insecure, provider, function (err, step) {
        if (err) { fail(message, err); return; }
        ok(message, { step: step });
    });
});

function onLoggedIn(server, insecure, auth) {
    var changedServer = store.get('server') !== server;
    store.update({ server: server, insecure: insecure, auth: auth });
    if (changedServer) {
        store.set('registration', null);
    }
    authError = null;
    stopAll();
    startAll();
    broadcastStatus();
}

register('loginSubmit', function (message, p) {
    hass.loginSubmit(p.flowId, p.data || {}, function (err, step, auth) {
        if (err) { fail(message, err); return; }
        if (auth) {
            onLoggedIn(u.normalizeServer(p.server || store.get('server')), !!p.insecure, auth);
            store.saveNow();
            ok(message, { done: true, step: step });
            return;
        }
        ok(message, { done: false, step: step });
    });
});

register('setToken', function (message, p) {
    var server = u.normalizeServer(p.server);
    var token = String(p.token || '').replace(/\s+/g, '');
    if (!server || !token) { fail(message, new Error('Server and token are required')); return; }
    hass.checkToken(server, !!p.insecure, token, function (err) {
        if (err) { fail(message, err); return; }
        onLoggedIn(server, !!p.insecure, { type: 'token', accessToken: token });
        store.saveNow();
        ok(message, { done: true });
    });
});

register('logout', function (message) {
    stopAll();
    store.update({ auth: null, registration: null });
    store.saveNow();
    broadcastStatus();
    ok(message);
});

function localAddressUrl(server) {
    var m = /^(https?:\/\/)([^\/:]+)(.*)$/i.exec(server || '');
    var ip = m && mdns.cached(m[2]);
    return ip ? m[1] + ip + m[3] : server;
}

/* The UI talks to HA's WebSocket API directly with this token. */
register('getAccessToken', function (message, p) {
    if (!isConfigured()) { fail(message, new Error('Not logged in')); return; }
    tokens.get(!!p.force, function (err, token, auth) {
        if (err) { fail(message, err); return; }
        ok(message, {
            server: store.get('server'),
            // Browsers on webOS cannot resolve *.local either: hand the UI
            // the address mDNS found.
            connectUrl: localAddressUrl(store.get('server')),
            accessToken: token,
            expiresAt: auth.type === 'oauth' ? auth.expiresAt : null,
            // For the HA frontend's external auth (web UI mode).
            expiresIn: auth.type === 'oauth' ? Math.max(60, Math.round((auth.expiresAt - Date.now()) / 1000)) : 86400
        });
    });
});

/* MDI icon paths by name, from the HA server (see lib/icons.js). */
var icons = new IconStore(httpc, function () { return localAddressUrl(store.get('server')); }, function () { return !!store.get('insecure'); });

register('icons', function (message, p) {
    var names = (p.names || []).filter(function (n) { return typeof n === 'string' && /^[a-z0-9-]+$/.test(n); }).slice(0, 500);
    if (!names.length) { ok(message, { icons: {} }); return; }
    icons.get(names, function (err, map) {
        if (err) { fail(message, err); return; }
        ok(message, { icons: map });
    });
});

/* GET a Home Assistant REST endpoint for the UI (no CORS from file://). */
register('haGet', function (message, p) {
    var path = String(p.path || '');
    if (!isConfigured() || !/^\/api\//.test(path) || /\.\.|\\|%2e|%2f|%5c/i.test(path)) { fail(message, new Error('Bad path')); return; }
    tokens.get(false, function (err, token) {
        if (err) { fail(message, err); return; }
        httpc.request('GET', localAddressUrl(store.get('server')) + path, { insecure: !!store.get('insecure'), token: token }, function (e2, status, body) {
            if (e2) { fail(message, e2); return; }
            ok(message, { status: status, body: body });
        });
    });
});

register('reconnect', function (message) {
    authError = null;
    if (!running) startAll();
    else conn.reconnectNow();
    ok(message);
});

register('notifications', function (message) {
    message.respond(notifPayload());
}, notifSubs);

register('markRead', function (message, p) {
    notifications.markRead(p.id || null);
    ok(message);
});

register('clearNotifications', function (message, p) {
    notifications.clear(p.id || null);
    ok(message);
});

register('notificationAction', function (message, p) {
    if (p.alertId) tv.closeAlert(p.alertId);
    notifications.action(p.id, p.action, function (err) {
        if (err) fail(message, err);
        else ok(message);
    });
});

register('testNotification', function (message, p) {
    var en = store.get('language') === 'en';
    notifications.handle({
        title: p.title || 'Home Assistant',
        message: p.message || (en ? 'Test notification from the TV app' : 'Тестовое уведомление от приложения на ТВ'),
        data: p.data || { always: true }
    }, 'test');
    ok(message);
});

register('sensors', function (message) {
    ok(message, { sensors: mobileApp.sensorList(), tv: tv.state });
});

register('updateSensors', function (message) {
    updateSensors();
    mobileApp.flush(true, function (err) {
        if (err) fail(message, err);
        else ok(message);
    });
});

register('reregister', function (message) {
    mobileApp.forget();
    mobileApp.ensureRegistered(function (err, reg) {
        if (err) { fail(message, err); return; }
        ok(message, { webhook: !!reg });
    });
});

register('listApps', function (message) {
    tv.listApps(function (err, apps) {
        if (err) fail(message, err);
        else ok(message, { apps: apps });
    });
});

register('getLog', function (message) {
    ok(message, { lines: u.getLog() });
}, logSubs);

/* Called at boot (root init script) or by the scheduled activity. */
register('autostart', function (message, p) {
    var act = p.$activity;
    if (act && act.activityId) {
        service.call('luna://com.palm.activitymanager/complete', {
            activityId: act.activityId, restart: true
        }, function () {});
    }
    startAll();
    ok(message, { running: running });
});

register('heartbeat', function (message) {
    startAll();
    ok(message, { running: running, connection: conn.state });
});

/* --------------------------------------------- root-only autostart -- */

var INIT_DIR = '/var/lib/webosbrew/init.d';
var INIT_FILE = INIT_DIR + '/hawebos';

function autostartInstalled() {
    try { return fs.existsSync(INIT_FILE); } catch (e) { return false; }
}

/*
 * Homebrew Channel ships elevate-service, which makes a service run as root,
 * and exposes exec publicly. Without root webOS 6+ denies power state and
 * the foreground app to third-party services.
 */
var ELEVATE = '/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service';

function isRoot() {
    return typeof process.getuid === 'function' && process.getuid() === 0;
}

// The service runs in a jail that hides /media/developer, so ask the bus.
var hbchannel = false;
function canElevate() {
    return !isRoot() && hbchannel;
}

setTimeout(function () {
    service.call('luna://org.webosbrew.hbchannel.service/getConfiguration', {}, function (msg) {
        var p = msg.payload || {};
        hbchannel = p.returnValue !== false;
        if (!hbchannel || isRoot()) return;
        broadcastStatus();
        // An update of the app drops the root rights; take them back if the
        // user granted them once (at most every 10 minutes, so a failing
        // elevate-service cannot loop).
        var last = store.get('elevateTriedAt') || 0;
        var fresh = store.get('elevateTriedVersion') !== VERSION;
        if (store.get('wantRoot') && (fresh || Date.now() - last > 600000)) {
            store.set('elevateTriedAt', Date.now());
            store.set('elevateTriedVersion', VERSION);
            store.saveNow();
            log.info('root was granted before: elevating again');
            elevate(function (err) { if (err) log.error('auto elevate failed:', err.message); });
        }
    });
}, 1500);

/* Runs Homebrew Channel's elevate-service for us, then restarts as root. */
function elevate(cb) {
    // Started again by luna once we exit, also when no UI is open.
    var restart = '(sleep 3; luna-send -n 1 luna://' + SERVICE_ID + '/autostart \'{"source":"elevate"}\') >/dev/null 2>&1 &';
    service.call('luna://org.webosbrew.hbchannel.service/exec', { command: ELEVATE + ' ' + SERVICE_ID + ' && ' + restart }, function (msg) {
        var p = msg.payload || {};
        if (p.returnValue === false) {
            log.error('elevate failed:', p.errorText || '', p.stderrString || '');
            cb(new Error(p.errorText || p.stderrString || 'elevate-service failed'));
            return;
        }
        log.info('elevated, restarting as root');
        store.saveNow();
        cb(null);
        setTimeout(function () { process.exit(0); }, 500);
    });
}

register('elevate', function (message) {
    if (isRoot()) { ok(message, { elevated: true }); return; }
    store.set('wantRoot', true);
    elevate(function (err) {
        if (err) { fail(message, err); return; }
        ok(message, { elevated: true, restarting: true });
    });
});

register('installAutostart', function (message) {
    var script = '#!/bin/sh\n' +
        '# Home Assistant for webOS: start the background service at boot.\n' +
        '(sleep 15; luna-send -n 1 luna://' + SERVICE_ID + '/autostart \'{"source":"boot"}\' >/dev/null 2>&1) &\n';
    try {
        if (!fs.existsSync(INIT_DIR)) throw new Error('Homebrew Channel init.d not found (' + INIT_DIR + ')');
        fs.writeFileSync(INIT_FILE, script);
        fs.chmodSync(INIT_FILE, parseInt('755', 8));
        broadcastStatus();
        ok(message, { path: INIT_FILE });
    } catch (e) {
        fail(message, new Error(e.code === 'EACCES' || e.code === 'EPERM' ?
            'Needs root: elevate the service first (see README)' : e.message));
    }
});

register('removeAutostart', function (message) {
    try {
        if (fs.existsSync(INIT_FILE)) fs.unlinkSync(INIT_FILE);
        broadcastStatus();
        ok(message);
    } catch (e) {
        fail(message, e);
    }
});

log.info('service', VERSION, 'loaded on node', process.version, 'uid', typeof process.getuid === 'function' ? process.getuid() : '?');
