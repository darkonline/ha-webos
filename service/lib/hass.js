/*
 * Home Assistant authentication and WebSocket API connection.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';

var EventEmitter = require('events').EventEmitter;
var util = require('util');
var u = require('./util');
var httpc = require('./http');
var WebSocketClient = require('./ws');
var log = u.logger('hass');

/* ---------------------------------------------------------------- auth -- */

/*
 * The login flow uses the same client_id/redirect_uri pair as Home
 * Assistant's own frontend (server origin), which HA always accepts. The
 * resulting refresh token is long-lived and is refreshed transparently.
 */
function clientIdFor(server) { return u.originOf(server) + '/'; }
function redirectFor(server) { return u.originOf(server) + '/?auth_callback=1'; }

var flows = {};

function getProviders(server, insecure, cb) {
    httpc.request('GET', server + '/auth/providers', { insecure: insecure }, function (err, status, body) {
        if (err || status !== 200) {
            cb(new Error(httpc.describeError(err, status, body)));
            return;
        }
        var list = (body && body.providers) ? body.providers : body;
        if (!list || typeof list.length !== 'number') {
            cb(new Error('This does not look like a Home Assistant server'));
            return;
        }
        cb(null, list.map(function (p) {
            return { name: p.name, id: p.id || null, type: p.type };
        }));
    });
}

function normalizeStep(flowId, body) {
    if (!body || typeof body !== 'object') return { type: 'abort', reason: 'unknown' };
    var step = {
        flowId: body.flow_id || flowId,
        type: body.type,
        stepId: body.step_id,
        errors: body.errors || {},
        fields: [],
        reason: body.reason,
        placeholders: body.description_placeholders || null
    };
    var schema = body.data_schema || [];
    for (var i = 0; i < schema.length; i++) {
        var f = schema[i];
        var field = {
            name: f.name,
            type: f.type || 'string',
            required: !!f.required,
            optional: !!f.optional
        };
        if (f.options) {
            // HA serialises select options as [[value, label], ...] or {value: label}.
            var opts = [];
            if (typeof f.options.length === 'number') {
                for (var j = 0; j < f.options.length; j++) {
                    var o = f.options[j];
                    if (o && typeof o === 'object' && o.length === 2) opts.push({ value: o[0], label: o[1] });
                    else opts.push({ value: o, label: String(o) });
                }
            } else {
                for (var k in f.options) {
                    if (Object.prototype.hasOwnProperty.call(f.options, k)) opts.push({ value: k, label: f.options[k] });
                }
            }
            field.type = 'select';
            field.options = opts;
        }
        step.fields.push(field);
    }
    return step;
}

function loginStart(server, insecure, provider, cb) {
    var clientId = clientIdFor(server);
    httpc.request('POST', server + '/auth/login_flow', {
        insecure: insecure,
        json: {
            client_id: clientId,
            handler: [provider.type, provider.id || null],
            redirect_uri: redirectFor(server)
        }
    }, function (err, status, body) {
        if (err || status !== 200) {
            cb(new Error(httpc.describeError(err, status, body)));
            return;
        }
        flows[body.flow_id] = { server: server, insecure: insecure, clientId: clientId, created: Date.now() };
        cb(null, normalizeStep(body.flow_id, body));
    });
}

function exchangeCode(server, insecure, clientId, code, cb) {
    httpc.request('POST', server + '/auth/token', {
        insecure: insecure,
        form: { grant_type: 'authorization_code', code: code, client_id: clientId }
    }, function (err, status, body) {
        if (err || status !== 200 || !body || !body.access_token) {
            cb(new Error(httpc.describeError(err, status, body)));
            return;
        }
        cb(null, {
            type: 'oauth',
            clientId: clientId,
            accessToken: body.access_token,
            refreshToken: body.refresh_token,
            expiresAt: Date.now() + (body.expires_in || 1800) * 1000
        });
    });
}

/* cb(err, step, auth) — auth is set once the flow finished successfully. */
function loginSubmit(flowId, data, cb) {
    var flow = flows[flowId];
    if (!flow) {
        cb(new Error('Login flow expired, please start again'));
        return;
    }
    var payload = u.extend({ client_id: flow.clientId }, data || {});
    httpc.request('POST', flow.server + '/auth/login_flow/' + encodeURIComponent(flowId), {
        insecure: flow.insecure,
        json: payload
    }, function (err, status, body) {
        if (err || status !== 200) {
            cb(new Error(httpc.describeError(err, status, body)));
            return;
        }
        var step = normalizeStep(flowId, body);
        if (body.type === 'create_entry') {
            delete flows[flowId];
            exchangeCode(flow.server, flow.insecure, flow.clientId, body.result, function (err2, auth) {
                if (err2) { cb(err2); return; }
                cb(null, step, auth);
            });
            return;
        }
        if (body.type !== 'form') delete flows[flowId];
        cb(null, step);
    });
}

function refreshAuth(server, insecure, auth, cb) {
    httpc.request('POST', server + '/auth/token', {
        insecure: insecure,
        form: { grant_type: 'refresh_token', refresh_token: auth.refreshToken, client_id: auth.clientId }
    }, function (err, status, body) {
        if (err) { cb(err); return; }
        if (status === 400 || status === 403) {
            var e = new Error('Login is no longer valid: ' + httpc.describeError(null, status, body));
            e.revoked = true;
            cb(e);
            return;
        }
        if (status !== 200 || !body || !body.access_token) {
            cb(new Error(httpc.describeError(null, status, body)));
            return;
        }
        cb(null, u.extend({}, auth, {
            accessToken: body.access_token,
            expiresAt: Date.now() + (body.expires_in || 1800) * 1000
        }));
    });
}

function checkToken(server, insecure, token, cb) {
    httpc.request('GET', server + '/api/', { insecure: insecure, token: token }, function (err, status, body) {
        if (err) { cb(err); return; }
        if (status === 401) { cb(new Error('The token was rejected (401)')); return; }
        if (status !== 200 && status !== 201) { cb(new Error(httpc.describeError(null, status, body))); return; }
        cb(null);
    });
}

/* ------------------------------------------------------- token provider -- */

/*
 * Keeps a valid access token around. `getAuth`/`setAuth` read and persist the
 * auth object from the config store.
 */
function TokenProvider(opts) {
    EventEmitter.call(this);
    this.getServer = opts.getServer;
    this.getInsecure = opts.getInsecure;
    this.getAuth = opts.getAuth;
    this.setAuth = opts.setAuth;
    this._waiting = null;
}
util.inherits(TokenProvider, EventEmitter);

TokenProvider.prototype.get = function (force, cb) {
    var self = this;
    var auth = this.getAuth();
    if (!auth || !auth.accessToken) { cb(new Error('Not logged in')); return; }
    if (auth.type !== 'oauth') { cb(null, auth.accessToken, auth); return; }
    if (!force && auth.expiresAt && auth.expiresAt - Date.now() > 120000) {
        cb(null, auth.accessToken, auth);
        return;
    }
    if (this._waiting) { this._waiting.push(cb); return; }
    this._waiting = [cb];
    refreshAuth(this.getServer(), this.getInsecure(), auth, function (err, next) {
        var waiting = self._waiting;
        self._waiting = null;
        if (!err) {
            self.setAuth(next);
        } else if (err.revoked) {
            log.error('refresh token revoked');
            self.emit('revoked', err);
        } else {
            log.warn('token refresh failed:', err.message);
        }
        for (var i = 0; i < waiting.length; i++) {
            if (err) waiting[i](err);
            else waiting[i](null, next.accessToken, next);
        }
    });
};

/* ---------------------------------------------------- websocket connection */

function HassConnection(opts) {
    EventEmitter.call(this);
    this.getServer = opts.getServer;
    this.getInsecure = opts.getInsecure;
    this.tokens = opts.tokens;
    this.ws = null;
    this.state = 'idle'; // idle, connecting, authenticating, ready, waiting, stopped
    this.haVersion = null;
    this.lastError = null;
    this._id = 1;
    this._pending = {};
    this._eventHandlers = {};
    this._subs = [];   // { msg: fn->obj, onEvent, id }
    this._retry = 0;
    this._retryTimer = null;
    this._pingTimer = null;
    this._pongTimer = null;
    this._running = false;
}
util.inherits(HassConnection, EventEmitter);

HassConnection.prototype._setState = function (s, err) {
    this.state = s;
    if (err !== undefined) this.lastError = err ? (err.message || String(err)) : null;
    this.emit('state', s);
};

HassConnection.prototype.start = function () {
    this._running = true;
    if (this.state === 'connecting' || this.state === 'authenticating' || this.state === 'ready') return;
    this._connect();
};

HassConnection.prototype.stop = function () {
    this._running = false;
    this._clearTimers();
    if (this.ws) {
        var ws = this.ws;
        this.ws = null;
        ws.removeAllListeners('close');
        ws.on('error', function () { /* ignore */ });
        ws.close();
    }
    this._failPending(new Error('Connection stopped'));
    this._setState('stopped', null);
};

/* Drop the socket and reconnect right away (e.g. after the TV woke up). */
HassConnection.prototype.reconnectNow = function () {
    if (!this._running) return;
    this._retry = 0;
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    if (this.ws) {
        this.ws.close();
    } else {
        this._connect();
    }
};

HassConnection.prototype._clearTimers = function () {
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    if (this._pongTimer) { clearTimeout(this._pongTimer); this._pongTimer = null; }
};

HassConnection.prototype._failPending = function (err) {
    var pending = this._pending;
    this._pending = {};
    for (var id in pending) {
        if (Object.prototype.hasOwnProperty.call(pending, id)) {
            try { pending[id](err); } catch (e) { /* ignore */ }
        }
    }
    this._eventHandlers = {};
};

HassConnection.prototype._scheduleReconnect = function () {
    var self = this;
    if (!this._running) return;
    var delays = [1000, 2000, 5000, 10000, 20000, 30000, 60000];
    var d = delays[Math.min(this._retry, delays.length - 1)];
    this._retry++;
    this._setState('waiting');
    this._retryTimer = setTimeout(function () {
        self._retryTimer = null;
        self._connect();
    }, d);
};

HassConnection.prototype._connect = function () {
    var self = this;
    if (!this._running) return;
    var server = this.getServer();
    if (!server) { this._setState('idle'); return; }
    this._setState('connecting');

    this.tokens.get(false, function (err, token) {
        if (err) {
            self._setState('waiting', err);
            self._scheduleReconnect();
            return;
        }
        var wsUrl = server.replace(/^http/i, 'ws') + '/api/websocket';
        var ws = new WebSocketClient(wsUrl, { insecure: self.getInsecure() });
        self.ws = ws;
        var authRetried = false;

        ws.on('error', function (e) {
            self.lastError = e.message;
            log.warn('websocket error:', e.message);
        });

        ws.on('close', function (code, reason) {
            if (self.ws !== ws) return;
            self.ws = null;
            if (self._pingTimer) { clearInterval(self._pingTimer); self._pingTimer = null; }
            if (self._pongTimer) { clearTimeout(self._pongTimer); self._pongTimer = null; }
            self._failPending(new Error('Connection lost'));
            log.info('websocket closed', code, reason || '');
            self.emit('disconnected');
            self._scheduleReconnect();
        });

        ws.on('message', function (text) {
            var msg;
            try { msg = JSON.parse(text); } catch (e) { return; }
            if (msg && typeof msg.length === 'number') {
                // Coalesced messages
                for (var i = 0; i < msg.length; i++) self._onMessage(msg[i], ws, token);
                return;
            }
            if (msg.type === 'auth_required') {
                self._setState('authenticating');
                ws.send(JSON.stringify({ type: 'auth', access_token: token }));
            } else if (msg.type === 'auth_ok') {
                self.haVersion = msg.ha_version;
                self._retry = 0;
                self._setState('ready', null);
                log.info('connected to Home Assistant', msg.ha_version);
                self._startPing();
                self._resubscribe();
                self.emit('ready');
            } else if (msg.type === 'auth_invalid') {
                log.warn('auth_invalid:', msg.message);
                if (!authRetried) {
                    authRetried = true;
                    self.tokens.get(true, function (err2, fresh) {
                        if (err2 || !fresh || fresh === token) {
                            self.lastError = 'Authentication failed: ' + (msg.message || '');
                            self.emit('auth_failed', self.lastError);
                            ws.close();
                            return;
                        }
                        token = fresh;
                        ws.close(); // reconnect with the new token
                    });
                }
            } else {
                self._onMessage(msg, ws, token);
            }
        });
    });
};

HassConnection.prototype._onMessage = function (msg) {
    if (msg.type === 'result' || msg.type === 'pong') {
        var cb = this._pending[msg.id];
        if (cb) {
            delete this._pending[msg.id];
            if (msg.type === 'pong' || msg.success) cb(null, msg.result);
            else cb(new Error((msg.error && (msg.error.message || msg.error.code)) || 'Request failed'));
        }
    } else if (msg.type === 'event') {
        var h = this._eventHandlers[msg.id];
        if (h) {
            try { h(msg.event); } catch (e) { log.error('event handler failed:', e.message); }
        }
    }
};

HassConnection.prototype._startPing = function () {
    var self = this;
    if (this._pingTimer) clearInterval(this._pingTimer);
    this._pingTimer = setInterval(function () {
        if (self.state !== 'ready' || !self.ws) return;
        if (self._pongTimer) return;
        self._pongTimer = setTimeout(function () {
            self._pongTimer = null;
            log.warn('ping timeout, reconnecting');
            if (self.ws) self.ws.close();
        }, 15000);
        self.send({ type: 'ping' }, function () {
            if (self._pongTimer) { clearTimeout(self._pongTimer); self._pongTimer = null; }
        });
    }, 30000);
};

HassConnection.prototype.send = function (msg, cb) {
    if (!this.ws || this.state !== 'ready') {
        if (cb) cb(new Error('Not connected'));
        return null;
    }
    var id = this._id++;
    var out = u.extend({ id: id }, msg);
    if (cb) this._pending[id] = cb;
    if (!this.ws.send(JSON.stringify(out))) {
        delete this._pending[id];
        if (cb) cb(new Error('Send failed'));
        return null;
    }
    return id;
};

/*
 * Persistent subscription: re-issued automatically after every reconnect.
 * `buildMsg` is called each time so it can read fresh data (webhook id).
 * Returns a handle with .cancel().
 */
HassConnection.prototype.subscribe = function (buildMsg, onEvent, onResult) {
    var sub = { buildMsg: buildMsg, onEvent: onEvent, onResult: onResult, id: null, active: true };
    this._subs.push(sub);
    if (this.state === 'ready') this._issue(sub);
    var self = this;
    return {
        cancel: function () {
            sub.active = false;
            var i = self._subs.indexOf(sub);
            if (i >= 0) self._subs.splice(i, 1);
            if (sub.id !== null) {
                delete self._eventHandlers[sub.id];
                self.send({ type: 'unsubscribe_events', subscription: sub.id });
            }
        }
    };
};

HassConnection.prototype._issue = function (sub) {
    var self = this;
    var msg = sub.buildMsg();
    if (!msg) return;
    var id = this.send(msg, function (err) {
        if (err) {
            delete self._eventHandlers[id];
            sub.id = null;
            log.warn('subscription failed:', msg.type, err.message);
        }
        if (sub.onResult) sub.onResult(err);
    });
    if (id !== null) {
        sub.id = id;
        this._eventHandlers[id] = function (ev) { if (sub.active) sub.onEvent(ev); };
    }
};

HassConnection.prototype._resubscribe = function () {
    for (var i = 0; i < this._subs.length; i++) this._issue(this._subs[i]);
};

/* Re-issue one subscription (after its parameters changed). */
HassConnection.prototype.refreshSubscriptions = function () {
    if (this.state !== 'ready') return;
    for (var i = 0; i < this._subs.length; i++) {
        var s = this._subs[i];
        if (s.id !== null) {
            delete this._eventHandlers[s.id];
            this.send({ type: 'unsubscribe_events', subscription: s.id });
            s.id = null;
        }
        this._issue(s);
    }
};

module.exports = {
    getProviders: getProviders,
    loginStart: loginStart,
    loginSubmit: loginSubmit,
    checkToken: checkToken,
    TokenProvider: TokenProvider,
    HassConnection: HassConnection
};
