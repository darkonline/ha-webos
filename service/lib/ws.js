/*
 * Minimal RFC 6455 WebSocket client with no dependencies.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * webOS does not ship the `ws` package and the bundled Node.js can be very
 * old, so this implements just what Home Assistant needs: text frames,
 * fragmentation, ping/pong and close. Plain ES5.
 */
'use strict';

var EventEmitter = require('events').EventEmitter;
var http = require('http');
var https = require('https');
var urlMod = require('url');
var crypto = require('crypto');
var util = require('util');
var u = require('./util');
var mdns = require('./mdns');

var GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function WebSocketClient(url, options) {
    EventEmitter.call(this);
    this.url = url;
    this.options = options || {};
    this.readyState = 0; // 0 connecting, 1 open, 2 closing, 3 closed
    this._buf = null;
    this._fragments = [];
    this._fragOpcode = 0;
    this._socket = null;
    this._connect();
}
util.inherits(WebSocketClient, EventEmitter);

WebSocketClient.prototype._connect = function () {
    var self = this;
    var p = urlMod.parse(this.url);
    var secure = p.protocol === 'wss:' || p.protocol === 'https:';
    var mod = secure ? https : http;
    var key = crypto.randomBytes(16).toString('base64');
    var port = p.port || (secure ? 443 : 80);

    var reqOpts = {
        hostname: p.hostname,
        port: port,
        path: p.path || '/',
        method: 'GET',
        agent: false,
        headers: {
            'Host': p.host,
            'Connection': 'Upgrade',
            'Upgrade': 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': key,
            'User-Agent': 'HomeAssistantForWebOS/1.0'
        }
    };
    if (secure) {
        reqOpts.rejectUnauthorized = !this.options.insecure;
        reqOpts.servername = p.hostname;
    }

    mdns.resolveHost(p.hostname, function (err, address) {
        if (err) { self._fail(err); return; }
        if (self.readyState === 3) return;
        reqOpts.hostname = address;
        self._open(mod, reqOpts, key);
    });
};

WebSocketClient.prototype._open = function (mod, reqOpts, key) {
    var self = this;
    var req;
    try {
        req = mod.request(reqOpts);
    } catch (e) {
        setTimeout(function () { self._fail(e); }, 0);
        return;
    }

    var timeout = setTimeout(function () {
        self._fail(new Error('WebSocket connect timeout'));
        try { req.abort(); } catch (e) { /* ignore */ }
    }, this.options.timeout || 15000);

    req.on('upgrade', function (res, socket, head) {
        clearTimeout(timeout);
        var expected = crypto.createHash('sha1').update(key + GUID).digest('base64');
        if (res.headers['sec-websocket-accept'] !== expected) {
            socket.destroy();
            self._fail(new Error('Invalid Sec-WebSocket-Accept'));
            return;
        }
        self._socket = socket;
        socket.setNoDelay(true);
        try { socket.setKeepAlive(true, 20000); } catch (e) { /* ignore */ }
        socket.setTimeout(0);
        socket.on('data', function (d) { self._onData(d); });
        socket.on('error', function (err) { self._fail(err); });
        socket.on('close', function () { self._closed(1006, 'socket closed'); });
        socket.on('end', function () { self._closed(1006, 'socket ended'); });
        self.readyState = 1;
        self.emit('open');
        if (head && head.length) self._onData(head);
    });

    req.on('response', function (res) {
        clearTimeout(timeout);
        self._fail(new Error('Unexpected HTTP ' + res.statusCode + ' on WebSocket upgrade'));
        res.resume();
    });

    req.on('error', function (err) {
        clearTimeout(timeout);
        self._fail(err);
    });

    req.end();
};

WebSocketClient.prototype._fail = function (err) {
    if (this.readyState === 3) return;
    this.emit('error', err);
    this._closed(1006, err && err.message);
};

WebSocketClient.prototype._closed = function (code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this._socket) {
        try { this._socket.destroy(); } catch (e) { /* ignore */ }
    }
    this._socket = null;
    this.emit('close', code, reason);
};

WebSocketClient.prototype._onData = function (chunk) {
    this._buf = this._buf ? Buffer.concat([this._buf, chunk]) : chunk;
    while (this._buf && this._buf.length >= 2) {
        var b = this._buf;
        var fin = (b[0] & 0x80) !== 0;
        var opcode = b[0] & 0x0f;
        var masked = (b[1] & 0x80) !== 0;
        var len = b[1] & 0x7f;
        var offset = 2;
        if (len === 126) {
            if (b.length < 4) return;
            len = b.readUInt16BE(2);
            offset = 4;
        } else if (len === 127) {
            if (b.length < 10) return;
            len = b.readUInt32BE(2) * 4294967296 + b.readUInt32BE(6);
            offset = 10;
        }
        var maskKey = null;
        if (masked) {
            if (b.length < offset + 4) return;
            maskKey = b.slice(offset, offset + 4);
            offset += 4;
        }
        if (b.length < offset + len) return;
        var payload = b.slice(offset, offset + len);
        if (maskKey) {
            var unmasked = u.bufAlloc(len);
            for (var i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
            payload = unmasked;
        }
        this._buf = b.length > offset + len ? b.slice(offset + len) : null;
        this._onFrame(fin, opcode, payload);
        if (this.readyState === 3) return;
    }
};

WebSocketClient.prototype._onFrame = function (fin, opcode, payload) {
    if (opcode === 0x8) { // close
        var code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        var reason = payload.length > 2 ? payload.slice(2).toString('utf8') : '';
        if (this.readyState === 1) {
            this._sendFrame(0x8, payload.length >= 2 ? payload.slice(0, 2) : u.bufAlloc(0));
        }
        this._closed(code, reason);
        return;
    }
    if (opcode === 0x9) { // ping
        this._sendFrame(0xA, payload);
        return;
    }
    if (opcode === 0xA) { // pong
        this.emit('pong');
        return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
            this._emitMessage(opcode, payload);
        } else {
            this._fragOpcode = opcode;
            this._fragments = [payload];
        }
        return;
    }
    if (opcode === 0x0) { // continuation
        this._fragments.push(payload);
        if (fin) {
            var whole = Buffer.concat(this._fragments);
            this._fragments = [];
            this._emitMessage(this._fragOpcode, whole);
        }
    }
};

WebSocketClient.prototype._emitMessage = function (opcode, payload) {
    this.emit('message', opcode === 0x1 ? payload.toString('utf8') : payload);
};

WebSocketClient.prototype._sendFrame = function (opcode, payload) {
    if (!this._socket) return false;
    var len = payload.length;
    var headerLen = 2 + (len < 126 ? 0 : (len < 65536 ? 2 : 8)) + 4;
    var frame = u.bufAlloc(headerLen + len);
    frame[0] = 0x80 | opcode;
    var off = 2;
    if (len < 126) {
        frame[1] = 0x80 | len;
    } else if (len < 65536) {
        frame[1] = 0x80 | 126;
        frame.writeUInt16BE(len, 2);
        off = 4;
    } else {
        frame[1] = 0x80 | 127;
        frame.writeUInt32BE(Math.floor(len / 4294967296), 2);
        frame.writeUInt32BE(len % 4294967296, 6);
        off = 10;
    }
    var mask = crypto.randomBytes(4);
    mask.copy(frame, off);
    off += 4;
    for (var i = 0; i < len; i++) frame[off + i] = payload[i] ^ mask[i % 4];
    try {
        this._socket.write(frame);
        return true;
    } catch (e) {
        this._fail(e);
        return false;
    }
};

WebSocketClient.prototype.send = function (text) {
    if (this.readyState !== 1) return false;
    return this._sendFrame(0x1, u.bufFrom(String(text), 'utf8'));
};

WebSocketClient.prototype.ping = function () {
    if (this.readyState !== 1) return false;
    return this._sendFrame(0x9, u.bufAlloc(0));
};

WebSocketClient.prototype.close = function (code) {
    if (this.readyState === 3) return;
    if (this.readyState === 1) {
        var p = u.bufAlloc(2);
        p.writeUInt16BE(code || 1000, 0);
        this._sendFrame(0x8, p);
        this.readyState = 2;
        var self = this;
        setTimeout(function () { self._closed(code || 1000, 'closed by client'); }, 1000);
    } else {
        this._closed(code || 1000, 'closed by client');
    }
};

module.exports = WebSocketClient;
