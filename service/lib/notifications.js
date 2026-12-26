/*
 * Handles notifications pushed from Home Assistant (notify.mobile_app_*):
 * shows them on the TV, keeps a history for the app, runs commands and
 * reports action button presses back to HA.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Supported `data` keys (all optional):
 *   style:      "toast" (default) | "alert" (dialog with buttons)
 *   actions:    [{ action: "ID", title: "Label" }, ...]   like the Companion apps
 *   tag:        id used by "clear_notification" and to replace an earlier one
 *   persistent: true — keep the toast in the webOS notification center
 *   always:     true — show even when the screen is off/standby (default: queue)
 *   url / clickAction: opened in the browser when the toast is clicked
 *   app_id:     app launched when the toast is clicked
 * Messages that start with "command_" control the TV (see COMMANDS below).
 */
'use strict';

var EventEmitter = require('events').EventEmitter;
var util = require('util');
var u = require('./util');
var log = u.logger('notify');

var HISTORY_MAX = 50;

function Notifications(opts) {
    EventEmitter.call(this);
    this.store = opts.store;
    this.tv = opts.tv;
    this.mobileApp = opts.mobileApp;
    this.appId = opts.appId;
    this.serviceId = opts.serviceId;
    this.iconPath = opts.iconPath;
    this.history = this.store.get('notifications') || [];
    this._queue = [];
}
util.inherits(Notifications, EventEmitter);

Notifications.prototype._save = function () {
    if (this.history.length > HISTORY_MAX) this.history.splice(HISTORY_MAX);
    this.store.set('notifications', this.history);
    this.emit('history', this.history);
};

Notifications.prototype.unreadCount = function () {
    var n = 0;
    for (var i = 0; i < this.history.length; i++) if (!this.history[i].read) n++;
    return n;
};

Notifications.prototype.markRead = function (id) {
    var changed = false;
    for (var i = 0; i < this.history.length; i++) {
        var n = this.history[i];
        if ((!id || n.id === id) && !n.read) { n.read = true; changed = true; }
    }
    if (changed) this._save();
};

Notifications.prototype.clear = function (id) {
    if (!id) this.history = [];
    else this.history = this.history.filter(function (n) { return n.id !== id; });
    this._save();
};

Notifications.prototype.find = function (id) {
    for (var i = 0; i < this.history.length; i++) if (this.history[i].id === id) return this.history[i];
    return null;
};

/* Entry point for an event from the push channel (or a local test). */
Notifications.prototype.handle = function (ev, source) {
    var message = ev.message !== undefined ? String(ev.message) : '';
    var data = ev.data || {};
    if (typeof data !== 'object') data = {};

    if (message === 'clear_notification') {
        if (data.tag) {
            this.history = this.history.filter(function (n) { return n.tag !== data.tag; });
            this._save();
        }
        return;
    }
    if (u.startsWith(message, 'command_')) {
        this.runCommand(message.substr(8), data);
        return;
    }
    if (message === 'request_location_update' || message === 'TTS') {
        // Companion-app specific messages that make no sense on a TV.
        return;
    }

    var n = {
        id: u.uuid(),
        time: Date.now(),
        title: ev.title ? String(ev.title) : '',
        message: message,
        tag: data.tag ? String(data.tag) : null,
        actions: normalizeActions(data.actions),
        url: data.url || data.clickAction || null,
        appId: data.app_id || null,
        image: data.image || null,
        style: data.style || null,
        persistent: !!data.persistent,
        always: !!data.always || !!data.important || data.priority === 'high' || data.importance === 'high',
        source: source || 'push',
        read: false
    };

    if (n.tag) this.history = this.history.filter(function (h) { return h.tag !== n.tag; });
    this.history.unshift(n);
    this._save();
    this.emit('notification', n);

    if (this.store.get('notificationsEnabled') === false) return;
    if (!this.tv.isScreenOn() && !n.always) {
        // Do not pop things up while the screen is off; show the latest
        // ones once it comes back on.
        this._queue.push(n);
        if (this._queue.length > 5) this._queue.shift();
        log.info('screen is off, notification queued');
        return;
    }
    this.show(n);
};

/* Called when the screen turns back on. */
Notifications.prototype.flushQueue = function () {
    var q = this._queue;
    this._queue = [];
    var self = this;
    var delay = 2500;
    q.forEach(function (n, i) {
        setTimeout(function () { self.show(n); }, delay + i * 4000);
    });
};

function normalizeActions(actions) {
    if (!actions || typeof actions.length !== 'number') return [];
    var out = [];
    for (var i = 0; i < actions.length && out.length < 3; i++) {
        var a = actions[i];
        if (!a || !a.action) continue;
        out.push({ action: String(a.action), title: String(a.title || a.action), uri: a.uri || null });
    }
    return out;
}

function toastText(n) {
    var text = n.title ? n.title + (n.message ? ': ' + n.message : '') : n.message;
    text = text.replace(/\s+/g, ' ');
    if (text.length > 160) text = text.substr(0, 157) + '…';
    return text || '…';
}

Notifications.prototype.show = function (n) {
    var self = this;
    var style = n.style || this.store.get('notificationStyle') || 'toast';
    var wantAlert = style === 'alert' || (n.actions.length > 0 && style !== 'toast-only');

    if (wantAlert) {
        this._showAlert(n, function (err) {
            if (!err) return;
            log.info('alert not available (' + err.message + '), showing a toast instead');
            self._showToast(n);
        });
        return;
    }
    this._showToast(n);
};

Notifications.prototype._showToast = function (n) {
    var onclick;
    if (n.url) onclick = { appId: 'com.webos.app.browser', params: { target: n.url } };
    else if (n.appId) onclick = { appId: n.appId, params: {} };
    else onclick = { appId: this.appId, params: { view: 'notifications', notification: n.id } };

    this.tv.toast({
        sourceId: this.appId,
        message: toastText(n),
        onclick: onclick,
        iconUrl: this.iconPath,
        persistent: n.persistent
    }, function (err) {
        if (err) log.error('toast failed:', err.message);
    });
};

Notifications.prototype._showAlert = function (n, cb) {
    var uri = 'luna://' + this.serviceId + '/notificationAction';
    var buttons = [];
    for (var i = 0; i < n.actions.length; i++) {
        buttons.push({
            label: n.actions[i].title,
            onclick: uri,
            params: { id: n.id, action: n.actions[i].action }
        });
    }
    buttons.push({
        label: this.store.get('language') === 'en' ? 'Close' : 'Закрыть',
        onclick: uri,
        params: { id: n.id, action: null, dismissed: true }
    });
    this.tv.alert({
        sourceId: this.appId,
        title: n.title || 'Home Assistant',
        message: n.message,
        buttons: buttons,
        modal: false,
        onclose: { uri: uri, params: { id: n.id, action: null, dismissed: true } }
    }, cb);
};

/* A button was pressed (from the system alert or the app). */
Notifications.prototype.action = function (id, action, cb) {
    cb = cb || function () {};
    var n = this.find(id);
    if (n) { n.read = true; this._save(); }
    if (!action) { cb(null); return; }
    var act = null;
    if (n) {
        for (var i = 0; i < n.actions.length; i++) if (n.actions[i].action === action) act = n.actions[i];
    }
    if (act && act.uri) this.tv.openUrl(act.uri);
    var data = { action: action };
    if (n) {
        if (n.tag) data.tag = n.tag;
        data.message = n.message;
        if (n.title) data.title = n.title;
    }
    log.info('notification action', action);
    this.mobileApp.fireEvent('mobile_app_notification_action', data, function (err) {
        if (err) log.error('could not send action to Home Assistant:', err.message);
        cb(err || null);
    });
};

/* ------------------------------------------------------------ commands -- */

/*
 * notify.mobile_app_<tv>:
 *   message: command_launch_app   data: { app_id: "netflix", params: {} }
 *   message: command_close_app    data: { app_id: "..." }
 *   message: command_open_url     data: { url: "https://..." }
 *   message: command_volume       data: { volume: 15 } | { step: "up"|"down" } | { mute: true }
 *   message: command_screen_off | command_screen_on | command_power_off
 *   message: command_update_sensors
 *   message: command_toast        data: { text: "..." }    (plain toast, no history)
 */
Notifications.prototype.runCommand = function (cmd, data) {
    var tv = this.tv;
    var self = this;
    function report(err) {
        if (err) log.warn('command_' + cmd, 'failed:', err.message);
        else log.info('command_' + cmd, 'done');
    }
    switch (cmd) {
    case 'launch_app':
        tv.launchApp(data.app_id || data.package_name || data.id, data.params || {}, report);
        break;
    case 'close_app':
        tv.closeApp(data.app_id || data.id, report);
        break;
    case 'open_url':
    case 'webview':
        if (data.url || data.command) tv.openUrl(data.url || data.command, report);
        break;
    case 'volume':
    case 'volume_level':
        if (data.mute !== undefined) tv.setMute(data.mute === true || data.mute === 'true' || data.mute === 'on', report);
        else if (data.step === 'up' || data.step === 'down') tv.volumeStep(data.step === 'up', report);
        else if (data.volume !== undefined || data.volume_level !== undefined) tv.setVolume(data.volume !== undefined ? data.volume : data.volume_level, report);
        break;
    case 'screen_off':
        tv.screenOff(report);
        break;
    case 'screen_on':
        tv.screenOn(report);
        break;
    case 'power_off':
        tv.powerOff(report);
        break;
    case 'update_sensors':
        this.emit('updateSensors');
        break;
    case 'toast':
        tv.toast({ sourceId: this.appId, message: String(data.text || data.message || ''), iconUrl: this.iconPath }, report);
        break;
    case 'open_app':
        tv.launchApp(this.appId, { view: data.view || 'home' }, report);
        break;
    default:
        log.warn('unknown command', cmd);
        self.emit('unknownCommand', cmd);
    }
};

module.exports = Notifications;
