/*
 * Persistent JSON config for the service.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Unprivileged services on webOS may live in a jail where not every path is
 * writable, so the first writable directory from a list of candidates wins.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var u = require('./util');
var log = u.logger('store');

var FILE = 'hawebos-config.json';

function candidates() {
    return [
        process.env.HAWEBOS_DATA_DIR,
        // Outside the package first: an app update replaces the service dir.
        '/var/lib/hawebos',
        '/media/developer/temp/hawebos',
        '/media/internal/.hawebos',
        path.join(__dirname, '..', 'data'),
        '/tmp/hawebos'
    ].filter(function (d) { return !!d; });
}

function ensureDir(dir) {
    try {
        fs.mkdirSync(dir);
    } catch (e) {
        if (e.code !== 'EEXIST') throw e;
    }
}

function writable(dir) {
    try {
        ensureDir(dir);
        var probe = path.join(dir, '.probe');
        fs.writeFileSync(probe, 'ok');
        fs.unlinkSync(probe);
        return true;
    } catch (e) {
        return false;
    }
}

function Store(defaults) {
    this.defaults = defaults || {};
    this.data = u.extend({}, this.defaults);
    this.dir = null;
    this.persistent = true;
    this._saveTimer = null;

    var dirs = candidates();
    // Prefer a directory that already holds a config (keeps settings after an
    // upgrade that changed the preference order).
    for (var i = 0; i < dirs.length; i++) {
        try {
            if (fs.existsSync(path.join(dirs[i], FILE)) && writable(dirs[i])) {
                this.dir = dirs[i];
                break;
            }
        } catch (e) { /* ignore */ }
    }
    if (!this.dir) {
        for (var j = 0; j < dirs.length; j++) {
            if (writable(dirs[j])) {
                this.dir = dirs[j];
                break;
            }
        }
    }
    if (!this.dir) {
        log.error('No writable directory for the config; settings will not persist');
        this.persistent = false;
        return;
    }
    if (this.dir.indexOf('/tmp') === 0) this.persistent = false;
    this.file = path.join(this.dir, FILE);
    this.load();
    log.info('config at', this.file, this.persistent ? '' : '(not persistent)');
}

Store.prototype.load = function () {
    if (!this.file) return;
    try {
        var text = fs.readFileSync(this.file, 'utf8');
        this.data = u.extend({}, this.defaults, JSON.parse(text));
    } catch (e) {
        if (e.code !== 'ENOENT') log.warn('could not read config:', e.message);
    }
};

Store.prototype.get = function (key) {
    return this.data[key];
};

Store.prototype.set = function (key, value) {
    this.data[key] = value;
    this.saveSoon();
};

Store.prototype.update = function (obj) {
    u.extend(this.data, obj);
    this.saveSoon();
};

Store.prototype.saveSoon = function () {
    var self = this;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(function () {
        self._saveTimer = null;
        self.saveNow();
    }, 200);
};

Store.prototype.saveNow = function () {
    if (!this.file) return;
    var tmp = this.file + '.tmp';
    try {
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
        fs.renameSync(tmp, this.file);
    } catch (e) {
        log.error('could not save config:', e.message);
    }
};

module.exports = Store;
