/*
 * Minimal mDNS resolver for *.local host names. Plain ES5, no dependencies.
 *
 * webOS has no nss-mdns, so getaddrinfo() fails for homeassistant.local
 * (ENOTFOUND). This sends a one-shot multicast A query (RFC 6762) and
 * reads the first answer.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';

var dgram = require('dgram');
var net = require('net');
var u = require('./util');

var CACHE_MS = 120000;
var cache = {};

function isLocalName(host) {
    return typeof host === 'string' && /\.local\.?$/i.test(host) && !net.isIP(host);
}

function encodeQuery(name, id) {
    var parts = name.replace(/\.$/, '').split('.');
    var len = 12 + 5;
    var i;
    for (i = 0; i < parts.length; i++) len += 1 + Buffer.byteLength(parts[i]);
    var b = u.bufAlloc(len);
    b.fill(0);
    b.writeUInt16BE(id, 0);
    b.writeUInt16BE(1, 4);               // QDCOUNT
    var o = 12;
    for (i = 0; i < parts.length; i++) {
        var n = Buffer.byteLength(parts[i]);
        b.writeUInt8(n, o++);
        b.write(parts[i], o);
        o += n;
    }
    b.writeUInt8(0, o++);
    b.writeUInt16BE(1, o); o += 2;      // QTYPE A
    b.writeUInt16BE(0x8001, o);         // QCLASS IN + unicast response
    return b;
}

// Reads a (possibly compressed) name, returns { name, end }.
function readName(b, o) {
    var labels = [];
    var end = -1;
    var guard = 0;
    while (o < b.length && guard++ < 64) {
        var n = b[o];
        if (n === 0) { o++; break; }
        if ((n & 0xc0) === 0xc0) {
            if (end < 0) end = o + 2;
            o = ((n & 0x3f) << 8) | b[o + 1];
            continue;
        }
        labels.push(b.toString('utf8', o + 1, o + 1 + n));
        o += 1 + n;
    }
    return { name: labels.join('.').toLowerCase(), end: end >= 0 ? end : o };
}

// Returns the first IPv4 address for `name` in a DNS response, or null.
function parseAnswer(b, name) {
    if (b.length < 12) return null;
    var flags = b.readUInt16BE(2);
    if (!(flags & 0x8000)) return null;  // a query, not a response
    var qd = b.readUInt16BE(4);
    var records = b.readUInt16BE(6) + b.readUInt16BE(8) + b.readUInt16BE(10);
    var o = 12;
    var i;
    for (i = 0; i < qd; i++) o = readName(b, o).end + 4;
    for (i = 0; i < records && o < b.length; i++) {
        var r = readName(b, o);
        o = r.end;
        if (o + 10 > b.length) return null;
        var type = b.readUInt16BE(o);
        var rdlen = b.readUInt16BE(o + 8);
        o += 10;
        if (type === 1 && rdlen === 4 && r.name === name) {
            return b[o] + '.' + b[o + 1] + '.' + b[o + 2] + '.' + b[o + 3];
        }
        o += rdlen;
    }
    return null;
}

function queryMdns(name, timeout, cb) {
    var done = false;
    var sock;
    var timer;
    var resend;
    function finish(err, addr) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(resend);
        try { sock.close(); } catch (e) { /* ignore */ }
        cb(err, addr);
    }
    var id = Math.floor(Math.random() * 65535);
    var packet = encodeQuery(name, id);
    try {
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (e) {
        sock = dgram.createSocket('udp4');
    }
    sock.on('error', function (e) { finish(e); });
    sock.on('message', function (msg) {
        var addr = null;
        try { addr = parseAnswer(msg, name); } catch (e) { /* malformed */ }
        if (addr) finish(null, addr);
    });
    function send() {
        sock.send(packet, 0, packet.length, 5353, '224.0.0.251', function () { /* ignore */ });
    }
    sock.bind(0, function () {
        send();
        resend = setInterval(send, 700);
    });
    timer = setTimeout(function () {
        var e = new Error('mDNS: ' + name + ' not found');
        e.code = 'ENOTFOUND';
        finish(e);
    }, timeout);
}

/*
 * resolveHost(host, cb): cb(null, address). Names outside .local are
 * passed through unchanged for the system resolver.
 */
function resolveHost(host, cb) {
    if (!isLocalName(host)) { cb(null, host); return; }
    var name = host.replace(/\.$/, '').toLowerCase();
    var c = cache[name];
    if (c && c.until > Date.now()) { cb(null, c.addr); return; }
    queryMdns(name, 3000, function (err, addr) {
        if (err) {
            // A stale answer beats none: the host usually keeps its address.
            if (c) { cb(null, c.addr); return; }
            cb(err);
            return;
        }
        cache[name] = { addr: addr, until: Date.now() + CACHE_MS };
        cb(null, addr);
    });
}

function cached(host) {
    var c = isLocalName(host) && cache[host.replace(/\.$/, '').toLowerCase()];
    return c ? c.addr : null;
}

module.exports = {
    isLocalName: isLocalName,
    resolveHost: resolveHost,
    cached: cached,
    _encodeQuery: encodeQuery,
    _parseAnswer: parseAnswer
};
