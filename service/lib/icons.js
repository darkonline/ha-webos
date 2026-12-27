/*
 * Material Design Icons straight from the user's Home Assistant.
 *
 * The HA frontend serves the whole MDI set in chunks under /static/mdi/
 * (iconMetadata.json lists them). The UI cannot fetch them itself on every
 * webOS version (CORS from file://), so the service does and hands out
 * the SVG paths by name. Plain ES5.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';

var META_TTL = 24 * 3600000;

function IconStore(httpc, getServer, getInsecure) {
    this.httpc = httpc;
    this.getServer = getServer;
    this.getInsecure = getInsecure;
    this.meta = null;          // { server, at, parts }
    this.chunks = {};          // file -> { name: path }
    this.waiting = {};         // url -> [cb]
}

IconStore.prototype._fetch = function (url, cb) {
    var self = this;
    if (this.waiting[url]) { this.waiting[url].push(cb); return; }
    this.waiting[url] = [cb];
    this.httpc.request('GET', url, { insecure: this.getInsecure(), timeout: 20000 }, function (err, status, body) {
        var list = self.waiting[url];
        delete self.waiting[url];
        if (!err && (status !== 200 || !body || typeof body !== 'object')) err = new Error('HTTP ' + status + ' for ' + url);
        for (var i = 0; i < list.length; i++) list[i](err, body);
    });
};

IconStore.prototype._metadata = function (cb) {
    var self = this;
    var server = this.getServer();
    if (!server) { cb(new Error('Not configured')); return; }
    if (this.meta && this.meta.server === server && Date.now() - this.meta.at < META_TTL) { cb(null, this.meta.parts); return; }
    this._fetch(server + '/static/mdi/iconMetadata.json', function (err, body) {
        if (err) { cb(err); return; }
        if (self.meta && self.meta.server !== server) self.chunks = {};
        self.meta = { server: server, at: Date.now(), parts: body.parts || [] };
        cb(null, self.meta.parts);
    });
};

// The same lookup the HA frontend does: the last part whose start <= name.
function chunkFor(parts, name) {
    var last = null;
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].start !== undefined && name < parts[i].start) break;
        last = parts[i];
    }
    return last && last.file;
}

/* get(names, cb(err, { name: path | null })) — names without "mdi:". */
IconStore.prototype.get = function (names, cb) {
    var self = this;
    this._metadata(function (err, parts) {
        if (err) { cb(err); return; }
        var byFile = {};
        var i;
        for (i = 0; i < names.length; i++) {
            var f = chunkFor(parts, names[i]);
            if (f) (byFile[f] = byFile[f] || []).push(names[i]);
        }
        var files = Object.keys(byFile);
        var out = {};
        var left = files.length;
        if (!left) { cb(null, out); return; }
        files.forEach(function (file) {
            function fill(chunk) {
                var list = byFile[file];
                for (var j = 0; j < list.length; j++) out[list[j]] = (chunk && chunk[list[j]]) || null;
                if (--left === 0) cb(null, out);
            }
            if (self.chunks[file]) { fill(self.chunks[file]); return; }
            self._fetch(self.meta.server + '/static/mdi/' + file + '.json', function (e2, body) {
                if (!e2) self.chunks[file] = body;
                fill(e2 ? null : body);
            });
        });
    });
};

module.exports = { IconStore: IconStore, _chunkFor: chunkFor };
