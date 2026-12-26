/*
 * Tests service/lib/ws.js (the dependency-free WebSocket client) in a
 * browser, with small Buffer/crypto/http shims and a fake server that
 * decodes the client's masked frames and sends frames back.
 */
/* eslint-disable */
(function () {
    'use strict';
    var out = document.getElementById('out');
    var passes = 0, failures = 0;
    function log(cls, text) { var d = document.createElement('div'); d.className = cls; d.textContent = text; out.appendChild(d); }
    function ok(c, name, extra) { if (c) { passes++; log('pass', '✓ ' + name); } else { failures++; log('fail', '✗ ' + name + (extra ? ' — ' + extra : '')); } }
    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    /* ---------------------------------------------------- Buffer shim -- */
    function Buf(n) { var a = new Uint8Array(n); Object.setPrototypeOf(a, Buf.prototype); return a; }
    Buf.prototype = Object.create(Uint8Array.prototype);
    Buf.prototype.constructor = Buf;
    function wrap(u8) { Object.setPrototypeOf(u8, Buf.prototype); return u8; }
    Buf.from = function (data, enc) {
        if (typeof data === 'string') {
            if (enc === 'base64') return wrap(Uint8Array.from(atob(data), function (c) { return c.charCodeAt(0); }));
            return wrap(new TextEncoder().encode(data));
        }
        return wrap(Uint8Array.from(data));
    };
    Buf.alloc = function (n) { return Buf(n); };
    Buf.concat = function (list) {
        var n = 0; list.forEach(function (b) { n += b.length; });
        var r = Buf(n), o = 0;
        list.forEach(function (b) { r.set(b, o); o += b.length; });
        return r;
    };
    Buf.prototype.slice = function (a, b) { return wrap(Uint8Array.prototype.slice.call(this, a, b)); };
    Buf.prototype.readUInt16BE = function (o) { return (this[o] << 8) | this[o + 1]; };
    Buf.prototype.readUInt32BE = function (o) { return ((this[o] << 24) >>> 0) + (this[o + 1] << 16) + (this[o + 2] << 8) + this[o + 3]; };
    Buf.prototype.writeUInt16BE = function (v, o) { this[o] = (v >>> 8) & 255; this[o + 1] = v & 255; };
    Buf.prototype.writeUInt32BE = function (v, o) { this[o] = (v >>> 24) & 255; this[o + 1] = (v >>> 16) & 255; this[o + 2] = (v >>> 8) & 255; this[o + 3] = v & 255; };
    Buf.prototype.copy = function (target, to) { target.set(this, to || 0); };
    Buf.prototype.toString = function (enc) {
        if (enc === 'base64') { var s = ''; for (var i = 0; i < this.length; i++) s += String.fromCharCode(this[i]); return btoa(s); }
        if (enc === 'hex') { var h = ''; for (var j = 0; j < this.length; j++) h += (this[j] < 16 ? '0' : '') + this[j].toString(16); return h; }
        return new TextDecoder().decode(this);
    };

    /* ------------------------------------------------------- sha1 -- */
    function sha1(bytes) {
        var h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
        var ml = bytes.length * 8;
        var withOne = bytes.length + 1;
        var padLen = ((withOne + 8 + 63) >> 6) << 6;
        var m = new Uint8Array(padLen);
        m.set(bytes); m[bytes.length] = 0x80;
        var dv = new DataView(m.buffer);
        dv.setUint32(padLen - 4, ml >>> 0); dv.setUint32(padLen - 8, Math.floor(ml / 4294967296));
        var w = new Uint32Array(80);
        for (var off = 0; off < padLen; off += 64) {
            for (var i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
            for (i = 16; i < 80; i++) { var x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (x << 1) | (x >>> 31); }
            var a = h0, b = h1, c = h2, d = h3, e = h4;
            for (i = 0; i < 80; i++) {
                var f, k;
                if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
                else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
                else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
                else { f = b ^ c ^ d; k = 0xCA62C1D6; }
                var t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
                e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
            }
            h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
        }
        var r = Buf(20), rv = new DataView(r.buffer);
        [h0, h1, h2, h3, h4].forEach(function (v, i) { rv.setUint32(i * 4, v); });
        return r;
    }

    /* ------------------------------------------------ node-ish shims -- */
    function EE() { this._e = {}; }
    EE.prototype.on = function (n, f) { (this._e[n] = this._e[n] || []).push(f); return this; };
    EE.prototype.emit = function (n) { var a = [].slice.call(arguments, 1); (this._e[n] || []).slice().forEach(function (f) { f.apply(null, a); }); };
    EE.prototype.removeAllListeners = function (n) { delete this._e[n]; };
    function inherits(C, P) { C.prototype = Object.create(P.prototype); C.prototype.constructor = C; }

    var cryptoShim = {
        randomBytes: function (n) { var b = Buf(n); crypto.getRandomValues(b); return b; },
        createHash: function () {
            var data = '';
            return { update: function (s) { data += s; return this; }, digest: function (enc) { return sha1(new TextEncoder().encode(data)).toString(enc); } };
        }
    };

    var SERVER = { mode: 'ok', received: [], socket: null, onFrame: null };

    function serverFrame(opcode, payload, fin) {
        payload = typeof payload === 'string' ? Buf.from(payload) : payload;
        var len = payload.length, head;
        if (len < 126) { head = Buf(2); head[1] = len; }
        else if (len < 65536) { head = Buf(4); head[1] = 126; head.writeUInt16BE(len, 2); }
        else { head = Buf(10); head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
        head[0] = (fin === false ? 0 : 0x80) | opcode;
        return Buf.concat([head, payload]);
    }

    function decodeClient(buf) {
        var frames = [], o = 0;
        while (o < buf.length) {
            var b0 = buf[o], b1 = buf[o + 1];
            var masked = (b1 & 0x80) !== 0, len = b1 & 0x7f, p = o + 2;
            if (len === 126) { len = buf.readUInt16BE(p); p += 2; }
            else if (len === 127) { len = buf.readUInt32BE(p) * 4294967296 + buf.readUInt32BE(p + 4); p += 8; }
            var mask = buf.slice(p, p + 4); p += 4;
            var data = Buf(len);
            for (var i = 0; i < len; i++) data[i] = buf[p + i] ^ mask[i % 4];
            frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, masked: masked, data: data });
            o = p + len;
        }
        return frames;
    }

    function FakeSocket() { EE.call(this); this.destroyed = false; }
    inherits(FakeSocket, EE);
    FakeSocket.prototype.setNoDelay = function () {};
    FakeSocket.prototype.setKeepAlive = function () {};
    FakeSocket.prototype.setTimeout = function () {};
    FakeSocket.prototype.destroy = function () { this.destroyed = true; };
    FakeSocket.prototype.write = function (buf) {
        decodeClient(buf).forEach(function (f) { SERVER.received.push(f); if (SERVER.onFrame) SERVER.onFrame(f); });
    };

    var httpShim = {
        request: function (opts) {
            var req = new EE();
            req.opts = opts;
            req.end = function () {
                setTimeout(function () {
                    var key = opts.headers['Sec-WebSocket-Key'];
                    var accept = sha1(new TextEncoder().encode(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')).toString('base64');
                    if (SERVER.mode === 'badaccept') accept = 'nope';
                    if (SERVER.mode === 'http404') { var res = new EE(); res.statusCode = 404; res.resume = function () {}; req.emit('response', res); return; }
                    var sock = new FakeSocket();
                    SERVER.socket = sock;
                    var head = SERVER.head || Buf(0);
                    req.emit('upgrade', { headers: { 'sec-websocket-accept': accept } }, sock, head);
                }, 2);
            };
            req.abort = function () {};
            return req;
        }
    };

    /* ----------------------------------------------------- loader -- */
    var sources = {};
    function load(f) { return fetch('/' + f + '?' + Date.now()).then(function (r) { return r.text(); }).then(function (t) { sources[f] = t; }); }
    var cache = {};
    function requireFrom(name) {
        var builtin = { events: { EventEmitter: EE }, util: { inherits: inherits }, dgram: {}, net: { isIP: function (h) { return /^(\d+\.){3}\d+$/.test(h) ? 4 : 0; } }, crypto: cryptoShim, http: httpShim, https: httpShim, url: { parse: function (u) { var x = new URL(u); return { protocol: x.protocol, hostname: x.hostname, port: x.port, host: x.host, path: x.pathname + x.search }; } } };
        if (builtin[name]) return builtin[name];
        var f = 'service/lib/' + name.replace('./', '') + '.js';
        if (cache[f]) return cache[f].exports;
        var module = { exports: {} };
        cache[f] = module;
        new Function('require', 'module', 'exports', 'Buffer', sources[f] + '\n//# sourceURL=' + f)(requireFrom, module, module.exports, Buf);
        return module.exports;
    }

    function connect() {
        var WS = requireFrom('./ws');
        var ws = new WS('ws://ha.test:8123/api/websocket', {});
        var ev = { open: 0, messages: [], errors: [], close: null };
        ws.on('open', function () { ev.open++; });
        ws.on('message', function (m) { ev.messages.push(m); });
        ws.on('error', function (e) { ev.errors.push(e.message); });
        ws.on('close', function (c, r) { ev.close = { code: c, reason: r }; });
        return { ws: ws, ev: ev };
    }

    async function run() {
        await Promise.all(['service/lib/util.js', 'service/lib/ws.js', 'service/lib/mdns.js'].map(load));

        SERVER.head = serverFrame(1, '{"type":"auth_required"}');
        var c = connect();
        await wait(30);
        ok(c.ev.open === 1 && c.ws.readyState === 1, 'handshake accepted (Sec-WebSocket-Accept verified)');
        ok(c.ev.messages[0] === '{"type":"auth_required"}', 'message delivered from the upgrade head');
        SERVER.head = null;

        c.ws.send('hello');
        var f = SERVER.received[SERVER.received.length - 1];
        ok(f && f.masked && f.opcode === 1 && f.fin && f.data.toString() === 'hello', 'client frame is masked text "hello"');

        var mid = new Array(301).join('x');
        c.ws.send(mid);
        f = SERVER.received[SERVER.received.length - 1];
        ok(f.data.length === 300 && f.data.toString() === mid, '16-bit length frame (300 bytes)');

        var big = new Array(70001).join('y');
        c.ws.send(big);
        f = SERVER.received[SERVER.received.length - 1];
        ok(f.data.length === 70000, '64-bit length frame (70000 bytes)', String(f.data.length));

        var uni = 'Привет 👋 мир';
        c.ws.send(uni);
        f = SERVER.received[SERVER.received.length - 1];
        ok(f.data.toString() === uni, 'UTF-8 text round-trips');

        // byte-by-byte delivery
        var msg = JSON.stringify({ type: 'event', event: { message: uni, pad: new Array(200).join('z') } });
        var frame = serverFrame(1, msg);
        for (var i = 0; i < frame.length; i++) c.ws._onData(frame.slice(i, i + 1));
        ok(c.ev.messages[c.ev.messages.length - 1] === msg, 'frame split into 1-byte chunks is reassembled');

        // two frames in one chunk
        c.ws._onData(Buf.concat([serverFrame(1, 'a'), serverFrame(1, 'b')]));
        ok(c.ev.messages.slice(-2).join() === 'a,b', 'two frames in one chunk');

        // big server frame
        var bigS = new Array(100001).join('q');
        c.ws._onData(serverFrame(1, bigS));
        ok(c.ev.messages[c.ev.messages.length - 1].length === 100000, '64-bit length server frame');

        // fragmentation
        c.ws._onData(Buf.concat([serverFrame(1, 'frag-', false), serverFrame(0, 'ment', false), serverFrame(0, 'ed', true)]));
        ok(c.ev.messages[c.ev.messages.length - 1] === 'frag-mented', 'fragmented message reassembled');

        // ping -> pong
        c.ws._onData(serverFrame(9, 'pp'));
        f = SERVER.received[SERVER.received.length - 1];
        ok(f.opcode === 10 && f.data.toString() === 'pp', 'ping answered with pong carrying the payload');

        // close from server
        var cp = Buf(2); cp.writeUInt16BE(1001, 0);
        c.ws._onData(serverFrame(8, Buf.concat([cp, Buf.from('bye')])));
        f = SERVER.received[SERVER.received.length - 1];
        ok(f.opcode === 8, 'close is echoed');
        ok(c.ev.close && c.ev.close.code === 1001 && c.ev.close.reason === 'bye' && c.ws.readyState === 3, 'close event with code and reason');
        ok(c.ws.send('x') === false, 'send after close returns false');

        // socket drop -> 1006
        var d = connect();
        await wait(20);
        SERVER.socket.emit('close');
        ok(d.ev.close && d.ev.close.code === 1006, 'socket loss reports 1006');

        // client close
        var e = connect();
        await wait(20);
        e.ws.close();
        f = SERVER.received[SERVER.received.length - 1];
        ok(f.opcode === 8 && f.data.readUInt16BE(0) === 1000, 'client close sends code 1000');
        await wait(1100);
        ok(e.ev.close && e.ws.readyState === 3, 'client close completes');

        SERVER.mode = 'badaccept';
        var g = connect();
        await wait(20);
        ok(g.ev.errors.length === 1 && g.ev.close && g.ev.open === 0, 'bad Sec-WebSocket-Accept is rejected', g.ev.errors.join());

        SERVER.mode = 'http404';
        var h = connect();
        await wait(20);
        ok(/HTTP 404/.test(h.ev.errors.join()) && h.ev.close, 'HTTP error on upgrade is reported');
    }

    run().then(function () {
        log(failures ? 'fail summary' : 'pass summary', passes + ' passed, ' + failures + ' failed');
        window.RESULT = { passes: passes, failures: failures };
    }, function (e) {
        log('fail summary', 'crashed: ' + (e && e.stack || e));
        window.RESULT = { passes: passes, failures: failures + 1, crash: String(e && e.stack) };
    });
})();
