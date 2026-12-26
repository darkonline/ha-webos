/*
 * Registers the TV with Home Assistant's `mobile_app` integration, the same
 * way the official Companion apps do. This gives:
 *   - a device in HA with sensors describing the TV (power, app, volume, ...)
 *   - a notify.mobile_app_<name> service delivered over the WebSocket
 *     "local push" channel (no cloud needed)
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';

var EventEmitter = require('events').EventEmitter;
var util = require('util');
var u = require('./util');
var httpc = require('./http');
var log = u.logger('mobile_app');

function MobileApp(opts) {
    EventEmitter.call(this);
    this.store = opts.store;
    this.tokens = opts.tokens;
    this.appInfo = opts.appInfo;      // { id, name, version }
    this.deviceInfo = opts.deviceInfo; // function -> { model, osVersion, ... }
    this.sensors = {};                 // unique_id -> sensor definition
    this._pendingStates = {};
    this._flushTimer = null;
    this._registering = false;
    this._registerWaiters = [];
    this._sensorsRegistered = false;
}
util.inherits(MobileApp, EventEmitter);

MobileApp.prototype.server = function () { return this.store.get('server'); };
MobileApp.prototype.insecure = function () { return !!this.store.get('insecure'); };
MobileApp.prototype.registration = function () {
    var r = this.store.get('registration');
    if (r && r.server === this.server()) return r;
    return null;
};
MobileApp.prototype.webhookId = function () {
    var r = this.registration();
    return r ? r.webhookId : null;
};

MobileApp.prototype.deviceName = function () {
    return this.store.get('deviceName') || (this.deviceInfo().defaultName) || 'LG webOS TV';
};

MobileApp.prototype._registrationBody = function () {
    var d = this.deviceInfo();
    var deviceId = this.store.get('deviceId');
    if (!deviceId) {
        deviceId = u.uuid();
        this.store.set('deviceId', deviceId);
    }
    return {
        device_id: deviceId,
        app_id: this.appInfo.id,
        app_name: this.appInfo.name,
        app_version: this.appInfo.version,
        device_name: this.deviceName(),
        manufacturer: d.manufacturer || 'LG Electronics',
        model: d.model || 'webOS TV',
        os_name: 'webOS',
        os_version: d.osVersion || 'unknown',
        supports_encryption: false,
        app_data: {
            push_websocket_channel: true
        }
    };
};

/* cb(err, registration) */
MobileApp.prototype.ensureRegistered = function (cb) {
    var self = this;
    var existing = this.registration();
    if (existing) { cb(null, existing); return; }
    this._registerWaiters.push(cb);
    if (this._registering) return;
    this._registering = true;

    function done(err, reg) {
        var w = self._registerWaiters;
        self._registerWaiters = [];
        self._registering = false;
        for (var i = 0; i < w.length; i++) w[i](err, reg);
    }

    this.tokens.get(false, function (err, token) {
        if (err) { done(err); return; }
        var body = self._registrationBody();
        httpc.request('POST', self.server() + '/api/mobile_app/registrations', {
            insecure: self.insecure(),
            token: token,
            json: body
        }, function (err2, status, res) {
            if (err2 || (status !== 200 && status !== 201) || !res || !res.webhook_id) {
                var msg = httpc.describeError(err2, status, res);
                if (status === 404) msg += ' — is the "mobile_app" integration enabled (default_config)?';
                log.error('registration failed:', msg);
                done(new Error(msg));
                return;
            }
            var reg = {
                server: self.server(),
                webhookId: res.webhook_id,
                cloudhookUrl: res.cloudhook_url || null,
                remoteUiUrl: res.remote_ui_url || null,
                deviceName: body.device_name,
                registeredAt: Date.now(),
                sensorsHash: null
            };
            self.store.set('registration', reg);
            self._sensorsRegistered = false;
            log.info('registered with Home Assistant as', body.device_name, '(webhook ' + reg.webhookId.substr(0, 6) + '…)');
            self.emit('registered', reg);
            done(null, reg);
        });
    });
};

MobileApp.prototype.forget = function () {
    this.store.set('registration', null);
    this._sensorsRegistered = false;
};

/*
 * POST to the webhook. Handles the registration being deleted in HA (410)
 * by re-registering once.
 */
MobileApp.prototype.webhook = function (payload, cb, _retried) {
    var self = this;
    cb = cb || function () {};
    this.ensureRegistered(function (err, reg) {
        if (err) { cb(err); return; }
        var url = self.server() + '/api/webhook/' + reg.webhookId;
        httpc.request('POST', url, { insecure: self.insecure(), json: payload }, function (err2, status, body) {
            if (err2) { cb(err2); return; }
            if (status === 410 && !_retried) {
                log.warn('registration was removed in Home Assistant, registering again');
                self.forget();
                self.webhook(payload, cb, true);
                return;
            }
            if (status < 200 || status >= 300) {
                cb(new Error(httpc.describeError(null, status, body)));
                return;
            }
            cb(null, body);
        });
    });
};

MobileApp.prototype.updateRegistration = function (cb) {
    var b = this._registrationBody();
    this.webhook({
        type: 'update_registration',
        data: {
            app_version: b.app_version,
            device_name: b.device_name,
            manufacturer: b.manufacturer,
            model: b.model,
            os_version: b.os_version,
            app_data: b.app_data
        }
    }, cb);
};

MobileApp.prototype.fireEvent = function (eventType, eventData, cb) {
    this.webhook({ type: 'fire_event', data: { event_type: eventType, event_data: eventData || {} } }, cb);
};

/* ------------------------------------------------------------- sensors -- */

/*
 * def: { unique_id, name, type ('sensor'|'binary_sensor'), icon, device_class,
 *        unit_of_measurement, state_class, entity_category }
 */
MobileApp.prototype.defineSensor = function (def) {
    this.sensors[def.unique_id] = u.extend({ state: null, attributes: {} }, def);
};

MobileApp.prototype._sensorsHash = function () {
    var keys = Object.keys(this.sensors).sort();
    var parts = [];
    for (var i = 0; i < keys.length; i++) {
        var s = this.sensors[keys[i]];
        parts.push([s.unique_id, s.name, s.type, s.device_class, s.unit_of_measurement, s.state_class, s.entity_category].join('|'));
    }
    return parts.join(';') + '#' + this.deviceName();
};

MobileApp.prototype._sensorPayload = function (s, full) {
    var p = {
        unique_id: s.unique_id,
        type: s.type,
        state: s.state === null || s.state === undefined ? (s.type === 'binary_sensor' ? false : 'unknown') : s.state,
        attributes: s.attributes || {},
        icon: s.iconFor ? s.iconFor(s.state, s.attributes) : s.icon
    };
    if (full) {
        p.name = s.name;
        if (s.device_class) p.device_class = s.device_class;
        if (s.unit_of_measurement) p.unit_of_measurement = s.unit_of_measurement;
        if (s.state_class) p.state_class = s.state_class;
        if (s.entity_category) p.entity_category = s.entity_category;
    }
    return p;
};

/* Registers (or re-registers, if definitions changed) every sensor. */
MobileApp.prototype.registerSensors = function (cb) {
    var self = this;
    cb = cb || function () {};
    if (!this.store.get('sensorsEnabled')) { cb(null); return; }
    // Several callers (connect, registration, flush) may ask at once: run once.
    if (this._sensorWaiters) { this._sensorWaiters.push(cb); return; }
    this._sensorWaiters = [cb];
    var userCb = function (err) {
        var w = self._sensorWaiters || [];
        self._sensorWaiters = null;
        for (var k = 0; k < w.length; k++) w[k](err);
    };
    this.ensureRegistered(function (err, reg) {
        if (err) { userCb(err); return; }
        var hash = self._sensorsHash();
        if (self._sensorsRegistered && reg.sensorsHash === hash) { userCb(null); return; }
        var ids = Object.keys(self.sensors);
        var i = 0;
        var failed = null;
        (function next() {
            if (i >= ids.length) {
                if (!failed) {
                    var r = self.store.get('registration');
                    if (r) { r.sensorsHash = hash; self.store.set('registration', r); }
                    self._sensorsRegistered = true;
                    log.info('registered', ids.length, 'sensors');
                }
                userCb(failed);
                return;
            }
            var s = self.sensors[ids[i++]];
            self.webhook({ type: 'register_sensor', data: self._sensorPayload(s, true) }, function (err2) {
                if (err2) {
                    failed = err2;
                    log.warn('register_sensor', s.unique_id, 'failed:', err2.message);
                }
                next();
            });
        })();
    });
};

/* Records a new state and sends a batched update shortly after. */
MobileApp.prototype.setSensor = function (uniqueId, state, attributes) {
    var s = this.sensors[uniqueId];
    if (!s) return;
    attributes = attributes || {};
    if (s.state === state && u.shallowEqual(s.attributes, attributes)) return;
    s.state = state;
    s.attributes = attributes;
    s.updatedAt = Date.now();
    this._pendingStates[uniqueId] = true;
    this.emit('sensor', s);
    this._scheduleFlush();
};

MobileApp.prototype._scheduleFlush = function () {
    var self = this;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(function () {
        self._flushTimer = null;
        self.flush();
    }, 700);
};

/* Push pending (or, with all=true, every) sensor state to HA. */
MobileApp.prototype.flush = function (all, cb) {
    var self = this;
    cb = cb || function () {};
    if (!this.store.get('sensorsEnabled') || !this.server()) { cb(null); return; }
    var ids = all ? Object.keys(this.sensors) : Object.keys(this._pendingStates);
    if (!ids.length) { cb(null); return; }
    this._pendingStates = {};
    var data = [];
    for (var i = 0; i < ids.length; i++) {
        if (this.sensors[ids[i]]) data.push(this._sensorPayload(this.sensors[ids[i]], false));
    }
    this.registerSensors(function (err) {
        if (err) {
            for (var j = 0; j < ids.length; j++) self._pendingStates[ids[j]] = true;
            cb(err);
            return;
        }
        self.webhook({ type: 'update_sensor_states', data: data }, function (err2, res) {
            if (err2) {
                for (var k = 0; k < ids.length; k++) self._pendingStates[ids[k]] = true;
                log.warn('update_sensor_states failed:', err2.message);
                cb(err2);
                return;
            }
            // HA answers per sensor; "not_registered" means it was deleted.
            var needRegister = false;
            if (res && typeof res === 'object') {
                for (var id in res) {
                    if (Object.prototype.hasOwnProperty.call(res, id) && res[id] && res[id].success === false) {
                        if (res[id].error && res[id].error.code === 'not_registered') needRegister = true;
                    }
                }
            }
            if (needRegister) {
                self._sensorsRegistered = false;
                var r = self.store.get('registration');
                if (r) { r.sensorsHash = null; self.store.set('registration', r); }
                self.registerSensors(function () { self.flush(true); });
            }
            self.lastSensorUpdate = Date.now();
            cb(null);
        });
    });
};

MobileApp.prototype.sensorList = function () {
    var out = [];
    var ids = Object.keys(this.sensors);
    for (var i = 0; i < ids.length; i++) {
        var s = this.sensors[ids[i]];
        out.push({
            unique_id: s.unique_id,
            name: s.name,
            type: s.type,
            state: s.state,
            unit: s.unit_of_measurement || null,
            attributes: s.attributes,
            updatedAt: s.updatedAt || null
        });
    }
    return out;
};

module.exports = MobileApp;
