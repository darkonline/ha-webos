/*
 * Watches the TV through luna-bus subscriptions and turns what it sees into
 * Home Assistant sensor states.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Every source is optional: on newer webOS versions an unprivileged
 * (non-root) service may be refused some of these calls. A refused source
 * just leaves its sensor "unavailable" and is retried later. Running the
 * service elevated (see README) unlocks all of them.
 */
'use strict';

var EventEmitter = require('events').EventEmitter;
var util = require('util');
var fs = require('fs');
var u = require('./util');
var log = u.logger('tv');

var INPUT_NAMES = {
    'com.webos.app.hdmi1': 'HDMI 1',
    'com.webos.app.hdmi2': 'HDMI 2',
    'com.webos.app.hdmi3': 'HDMI 3',
    'com.webos.app.hdmi4': 'HDMI 4',
    'com.webos.app.livetv': 'Live TV',
    'com.webos.app.externalinput.av1': 'AV',
    'com.webos.app.externalinput.component': 'Component'
};

/* What each source reports, mapped to the sensors defined in service.js. */
function TvWatcher(service) {
    EventEmitter.call(this);
    this.service = service;
    this.state = {
        power: null,        // { state, processing, reason }
        app: null,          // { id, title }
        volume: null,       // { volume, muted, output }
        playback: null,     // { state, appId }
        channel: null,      // { number, name, type }
        pictureMode: null,
        sources: {}         // name -> 'ok' | 'denied' | 'error'
    };
    this.info = { manufacturer: 'LG Electronics' };
    this._subs = [];
    this._appTitles = {};
    this._titlesFetchedAt = 0;
    this._retryTimer = null;
}
util.inherits(TvWatcher, EventEmitter);

TvWatcher.prototype.call = function (uri, params, cb) {
    var done = false;
    var timer = setTimeout(function () {
        if (done) return;
        done = true;
        cb(new Error('timeout'), null);
    }, 8000);
    try {
        this.service.call(uri, params || {}, function (msg) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            var p = msg && msg.payload ? msg.payload : {};
            if (p.returnValue === false) cb(new Error(p.errorText || ('error ' + p.errorCode)), p);
            else cb(null, p);
        });
    } catch (e) {
        if (!done) { done = true; clearTimeout(timer); cb(e, null); }
    }
};

/* Calls each uri in turn until one succeeds. */
TvWatcher.prototype.callFirst = function (calls, cb) {
    var self = this;
    var i = 0;
    var lastErr = null;
    (function next() {
        if (i >= calls.length) { cb(lastErr || new Error('no method'), null); return; }
        var c = calls[i++];
        self.call(c[0], c[1], function (err, p) {
            if (!err) { cb(null, p, c[0]); return; }
            lastErr = err;
            next();
        });
    })();
};

/*
 * Long-lived subscription that re-subscribes when cancelled or refused.
 * candidates: [[uri, params], ...] tried in order.
 */
TvWatcher.prototype._watch = function (name, candidates, onPayload) {
    var self = this;
    var idx = 0;
    var attempt = 0;

    function start() {
        var c = candidates[idx];
        var params = u.extend({ subscribe: true }, c[1] || {});
        var sub;
        var gotAny = false;
        var dead = false;
        try {
            sub = self.service.subscribe(c[0], params);
        } catch (e) {
            failed(e);
            return;
        }
        self._subs.push(sub);
        sub.on('response', function (msg) {
            var p = msg && msg.payload ? msg.payload : {};
            if (dead) return;
            if (p.returnValue === false) {
                // The bus has already closed this call. Do NOT cancel() it:
                // webos-service then unrefs the handle twice and node aborts
                // (ObjectWrap::Unref assertion) — seen on webOS 6.
                dead = true;
                var i = self._subs.indexOf(sub);
                if (i >= 0) self._subs.splice(i, 1);
                failed(new Error(p.errorText || ('error ' + p.errorCode)), p);
                return;
            }
            if (!gotAny) {
                gotAny = true;
                attempt = 0;
                if (self.state.sources[name] !== 'ok') log.info(name, 'via', c[0]);
                self.state.sources[name] = 'ok';
            }
            try { onPayload(p); } catch (e) { log.error(name, 'handler failed:', e.message); }
        });
        sub.on('cancel', function () {
            var i = self._subs.indexOf(sub);
            if (i >= 0) self._subs.splice(i, 1);
            if (dead || self._stopped) return;
            dead = true;
            setTimeout(start, 5000);
        });
    }

    function failed(err, p) {
        var text = (p && p.errorText) || '';
        var missing = /service does not exist|unknown method|no such method/i.test(text);
        var denied = !missing && p && (p.errorCode === -1 || /denied|permission|not allowed/i.test(text));
        if (idx < candidates.length - 1) {
            idx++;
            setTimeout(start, 0);
            return;
        }
        self.state.sources[name] = missing ? 'unsupported' : (denied ? 'denied' : 'error');
        log.warn(name, 'unavailable:', err.message);
        self.emit('change', name);
        idx = 0;
        attempt++;
        // This TV model does not have the service at all: do not retry.
        if (self._stopped || missing) return;
        // Retry rarely: a denied call will not start working by itself, but
        // the service may get elevated, or a service may come up later.
        setTimeout(start, Math.min(600000, 30000 * attempt));
    }

    start();
};

TvWatcher.prototype.start = function () {
    var self = this;
    this._stopped = false;

    this._watch('power', [
        ['luna://com.webos.service.tvpower/power/getPowerState', {}]
    ], function (p) {
        var prev = self.state.power ? self.state.power.state : null;
        var prevProcessing = self.state.power ? self.state.power.processing : null;
        self.state.power = {
            state: p.state || 'Unknown',
            processing: p.processing || null,
            reason: p.powerOnReason || p.reason || null
        };
        self.emit('change', 'power');
        if (prev !== self.state.power.state || prevProcessing !== self.state.power.processing) {
            self.emit('power', self.state.power, prev);
        }
    });

    this._watch('app', [
        ['luna://com.webos.applicationManager/getForegroundAppInfo', {}]
    ], function (p) {
        var id = p.appId || '';
        self._titleFor(id, function (title) {
            self.state.app = { id: id, title: title, windowType: p.windowType || null };
            self.emit('change', 'app');
        });
    });

    this._watch('volume', [
        ['luna://com.webos.service.audio/master/getVolume', {}],
        ['luna://com.webos.audio/getVolume', {}]
    ], function (p) {
        var vs = p.volumeStatus || p;
        if (vs.volume === undefined && p.volume === undefined) return;
        self.state.volume = {
            volume: vs.volume !== undefined ? vs.volume : p.volume,
            muted: !!(vs.muteStatus !== undefined ? vs.muteStatus : (p.muted !== undefined ? p.muted : p.mute)),
            output: vs.soundOutput || p.soundOutput || p.scenario || null
        };
        self.emit('change', 'volume');
    });

    this._watch('playback', [
        ['luna://com.webos.media/getForegroundAppInfo', {}]
    ], function (p) {
        var list = p.foregroundAppInfo || [];
        var item = list.length ? list[0] : null;
        self.state.playback = item ? {
            state: item.playState || 'unknown',
            appId: item.appId || null,
            type: item.type || null
        } : { state: 'idle', appId: null, type: null };
        self.emit('change', 'playback');
    });

    this._watch('channel', [
        ['luna://com.webos.service.tv.channel/getCurrentChannel', {}]
    ], function (p) {
        if (!p.channelNumber && !p.channelName) return;
        self.state.channel = {
            number: p.channelNumber || null,
            name: p.channelName || null,
            type: p.channelTypeName || null,
            id: p.channelId || null
        };
        self.emit('change', 'channel');
    });

    this._watch('pictureMode', [
        ['luna://com.webos.settingsservice/getSystemSettings', { category: 'picture', keys: ['pictureMode'] }]
    ], function (p) {
        var s = p.settings || {};
        if (s.pictureMode === undefined) return;
        self.state.pictureMode = s.pictureMode;
        self.emit('change', 'pictureMode');
    });

    this.loadInfo();
};

TvWatcher.prototype.stop = function () {
    this._stopped = true;
    var subs = this._subs;
    this._subs = [];
    for (var i = 0; i < subs.length; i++) {
        try { subs[i].cancel(); } catch (e) { /* ignore */ }
    }
};

TvWatcher.prototype._titleFor = function (appId, cb) {
    var self = this;
    if (!appId) { cb(''); return; }
    if (INPUT_NAMES[appId]) { cb(INPUT_NAMES[appId]); return; }
    if (this._appTitles[appId]) { cb(this._appTitles[appId]); return; }
    if (Date.now() - this._titlesFetchedAt < 60000) { cb(appId); return; }
    this._titlesFetchedAt = Date.now();
    this.call('luna://com.webos.applicationManager/listApps', {}, function (err, p) {
        if (!err && p && p.apps) {
            for (var i = 0; i < p.apps.length; i++) {
                var a = p.apps[i];
                if (a.id && a.title) self._appTitles[a.id] = a.title;
            }
        }
        cb(self._appTitles[appId] || appId);
    });
};

TvWatcher.prototype.listApps = function (cb) {
    this.call('luna://com.webos.applicationManager/listApps', {}, function (err, p) {
        if (err) { cb(err); return; }
        var apps = (p.apps || []).filter(function (a) { return a.visible !== false; }).map(function (a) {
            return { id: a.id, title: a.title };
        });
        cb(null, apps);
    });
};

TvWatcher.prototype.loadInfo = function () {
    var self = this;
    try {
        var osInfo = JSON.parse(fs.readFileSync('/var/run/nyx/os_info.json', 'utf8'));
        if (osInfo.webos_release) this.info.osVersion = osInfo.webos_release;
        if (osInfo.webos_name) this.info.osName = osInfo.webos_name;
    } catch (e) { /* not readable in the jail; fall back to luna */ }

    this.call('luna://com.webos.service.tv.systemproperty/getSystemInfo', {
        keys: ['modelName', 'firmwareVersion', 'sdkVersion', 'UHD']
    }, function (err, p) {
        if (!err && p) {
            if (p.modelName) self.info.model = p.modelName;
            if (p.firmwareVersion) self.info.firmware = p.firmwareVersion;
            if (p.sdkVersion && !self.info.osVersion) self.info.osVersion = p.sdkVersion;
        }
        self.call('luna://com.webos.settingsservice/getSystemSettings', {
            category: 'network', keys: ['deviceName']
        }, function (err2, p2) {
            if (!err2 && p2 && p2.settings && p2.settings.deviceName) {
                self.info.defaultName = p2.settings.deviceName;
            } else if (self.info.model) {
                self.info.defaultName = 'LG ' + self.info.model;
            }
            self.emit('info', self.info);
        });
    });
};

TvWatcher.prototype.isScreenOn = function () {
    var p = this.state.power;
    if (!p) return true; // unknown: assume on so notifications are not lost
    return p.state === 'Active' && !p.processing;
};

/* -------------------------------------------------- TV control (commands) */

TvWatcher.prototype.launchApp = function (id, params, cb) {
    this.call('luna://com.webos.applicationManager/launch', { id: id, params: params || {} }, cb || function () {});
};

TvWatcher.prototype.closeApp = function (id, cb) {
    this.callFirst([
        ['luna://com.webos.applicationManager/closeByAppId', { id: id }],
        ['luna://com.webos.applicationManager/close', { id: id }]
    ], cb || function () {});
};

TvWatcher.prototype.openUrl = function (url, cb) {
    this.launchApp('com.webos.app.browser', { target: url }, cb);
};

TvWatcher.prototype.setVolume = function (v, cb) {
    v = Math.max(0, Math.min(100, parseInt(v, 10) || 0));
    this.callFirst([
        ['luna://com.webos.service.audio/master/setVolume', { volume: v }],
        ['luna://com.webos.audio/setVolume', { volume: v }]
    ], cb || function () {});
};

TvWatcher.prototype.volumeStep = function (up, cb) {
    this.callFirst([
        ['luna://com.webos.service.audio/master/' + (up ? 'volumeUp' : 'volumeDown'), {}],
        ['luna://com.webos.audio/' + (up ? 'volumeUp' : 'volumeDown'), {}]
    ], cb || function () {});
};

TvWatcher.prototype.setMute = function (mute, cb) {
    this.callFirst([
        ['luna://com.webos.service.audio/master/setMute', { mute: !!mute }],
        ['luna://com.webos.audio/setMuted', { muted: !!mute }]
    ], cb || function () {});
};

TvWatcher.prototype.screenOff = function (cb) {
    this.call('luna://com.webos.service.tvpower/power/turnOffScreen', {}, cb || function () {});
};

TvWatcher.prototype.screenOn = function (cb) {
    this.call('luna://com.webos.service.tvpower/power/turnOnScreen', {}, cb || function () {});
};

TvWatcher.prototype.powerOff = function (cb) {
    this.callFirst([
        ['luna://com.webos.service.tvpower/power/turnOffTV', { reason: 'remoteKey' }],
        ['luna://com.webos.service.tvpower/power/turnOffTV', {}]
    ], cb || function () {});
};

/* ------------------------------------------------------- notifications -- */

TvWatcher.prototype.toast = function (opts, cb) {
    var self = this;
    cb = cb || function () {};
    var params = {
        sourceId: opts.sourceId,
        message: opts.message,
        noaction: !opts.onclick
    };
    if (opts.onclick) params.onclick = opts.onclick;
    if (opts.iconUrl) params.iconUrl = opts.iconUrl;
    if (opts.persistent) params.persistent = true;
    this.call('luna://com.webos.notification/createToast', params, function (err, p) {
        if (!err) { cb(null, p); return; }
        // Older firmware rejects unknown keys; retry with the bare minimum.
        log.warn('createToast failed (' + err.message + '), retrying with minimal params');
        self.call('luna://com.webos.notification/createToast', {
            sourceId: opts.sourceId,
            message: opts.message
        }, function (err2, p2) {
            if (!err2) { cb(null, p2); return; }
            self.call('luna://com.webos.notification/createToast', { message: opts.message }, cb);
        });
    });
};

/* Modal with buttons. Usually needs an elevated service; caller falls back to a toast. */
TvWatcher.prototype.alert = function (opts, cb) {
    var params = {
        message: opts.message,
        buttons: opts.buttons,
        modal: !!opts.modal
    };
    if (opts.title) params.title = opts.title;
    if (opts.onclose) params.onclose = opts.onclose;
    if (opts.sourceId) params.sourceId = opts.sourceId;
    this.call('luna://com.webos.notification/createAlert', params, cb || function () {});
};

TvWatcher.prototype.closeAlert = function (alertId, cb) {
    this.call('luna://com.webos.notification/closeAlert', { alertId: alertId }, cb || function () {});
};

module.exports = TvWatcher;
