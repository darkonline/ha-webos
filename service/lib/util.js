/*
 * Home Assistant for webOS — shared helpers for the background service.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The service has to run on every Node.js that webOS ships (0.12 on old TVs),
 * so everything here is plain ES5 with callbacks: no arrow functions, no
 * let/const, no Object.assign, no Buffer.from/alloc.
 */
'use strict';

var crypto = require('crypto');

function extend(target) {
    for (var i = 1; i < arguments.length; i++) {
        var src = arguments[i];
        if (!src) continue;
        for (var k in src) {
            if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
        }
    }
    return target;
}

function bufFrom(data, enc) {
    if (typeof Buffer.from === 'function' && Buffer.from !== Uint8Array.from) {
        return Buffer.from(data, enc);
    }
    return new Buffer(data, enc); // eslint-disable-line
}

function bufAlloc(n) {
    if (typeof Buffer.alloc === 'function') return Buffer.alloc(n);
    var b = new Buffer(n); // eslint-disable-line
    b.fill(0);
    return b;
}

function uuid() {
    var b = crypto.randomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = b.toString('hex');
    return h.substr(0, 8) + '-' + h.substr(8, 4) + '-' + h.substr(12, 4) + '-' +
        h.substr(16, 4) + '-' + h.substr(20, 12);
}

function startsWith(s, prefix) {
    return typeof s === 'string' && s.indexOf(prefix) === 0;
}

function trimSlash(s) {
    s = String(s || '').replace(/\s+/g, '');
    while (s.length && s.charAt(s.length - 1) === '/') s = s.substr(0, s.length - 1);
    return s;
}

/* Normalise what the user typed with the remote into a base URL. */
function normalizeServer(input) {
    var s = trimSlash(input);
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    // Strip any path the user may have pasted (e.g. /lovelace/0).
    var m = /^(https?:\/\/[^\/?#]+)/i.exec(s);
    s = m ? m[1] : s;
    // Default HA port when none given and plain http on a bare host.
    if (/^http:\/\/[^\/:]+$/i.test(s) && !/\.ui\.nabu\.casa$/i.test(s)) s += ':8123';
    return s.toLowerCase();
}

/*
 * Addresses to try for what the user typed. With an explicit scheme that is
 * the only one. Without it a public domain (ha.example.com) most likely sits
 * behind HTTPS on 443, a LAN name or IP on plain http :8123.
 */
function serverCandidates(input) {
    var s = trimSlash(input);
    if (!s) return [];
    if (/^https?:\/\//i.test(s)) return [normalizeServer(s)];
    var host = /^([^\/?#]+)/.exec(s)[1].toLowerCase();
    var bare = host.replace(/:\d+$/, '');
    var hasPort = host !== bare;
    var lan = /^(\d+\.){3}\d+$/.test(bare) || /\.(local|lan|home|internal)$/.test(bare) || bare.indexOf('.') < 0;
    var list = [];
    if (hasPort) {
        list.push('http://' + host, 'https://' + host);
    } else if (lan) {
        list.push('http://' + host + ':8123', 'https://' + host + ':8123', 'https://' + host);
    } else {
        list.push('https://' + host, 'http://' + host + ':8123', 'http://' + host);
    }
    return list;
}

function originOf(url) {
    var m = /^(https?:\/\/[^\/?#]+)/i.exec(url || '');
    return m ? m[1] : '';
}

/* Cyrillic → Latin the way Home Assistant's slugify (unidecode) does it. */
var TRANSLIT = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z',
    'и': 'i', 'й': 'i', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
    'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh',
    'щ': 'shch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'iu', 'я': 'ia',
    'і': 'i', 'ї': 'i', 'є': 'ie', 'ґ': 'g'
};

function slugify(s) {
    return String(s || '').toLowerCase()
        .replace(/[\u0400-\u04ff]/g, function (c) { return TRANSLIT[c] !== undefined ? TRANSLIT[c] : ''; })
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'webos_tv';
}

function shallowEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/* Tiny ring-buffer logger, readable from the UI's diagnostics page. */
var LOG_MAX = 300;
var logLines = [];
var logListeners = [];
function log(level, scope) {
    var parts = [];
    for (var i = 2; i < arguments.length; i++) {
        var a = arguments[i];
        if (a instanceof Error) a = a.message;
        else if (typeof a === 'object') {
            try { a = JSON.stringify(a); } catch (e) { a = String(a); }
        }
        parts.push(a);
    }
    var line = {
        t: Date.now(),
        level: level,
        scope: scope,
        msg: parts.join(' ')
    };
    logLines.push(line);
    if (logLines.length > LOG_MAX) logLines.splice(0, logLines.length - LOG_MAX);
    try {
        console.log('[hawebos][' + level + '][' + scope + '] ' + line.msg);
    } catch (e) { /* ignore */ }
    for (var j = 0; j < logListeners.length; j++) {
        try { logListeners[j](line); } catch (e2) { /* ignore */ }
    }
}

function logger(scope) {
    return {
        debug: function () { log.apply(null, ['debug', scope].concat([].slice.call(arguments))); },
        info: function () { log.apply(null, ['info', scope].concat([].slice.call(arguments))); },
        warn: function () { log.apply(null, ['warn', scope].concat([].slice.call(arguments))); },
        error: function () { log.apply(null, ['error', scope].concat([].slice.call(arguments))); }
    };
}

module.exports = {
    extend: extend,
    bufFrom: bufFrom,
    bufAlloc: bufAlloc,
    uuid: uuid,
    startsWith: startsWith,
    normalizeServer: normalizeServer,
    serverCandidates: serverCandidates,
    originOf: originOf,
    slugify: slugify,
    shallowEqual: shallowEqual,
    logger: logger,
    getLog: function () { return logLines.slice(); },
    onLog: function (fn) { logListeners.push(fn); }
};
