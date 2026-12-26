/*
 * Small HTTP(S) request helper (JSON and form bodies). Plain ES5.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';

var http = require('http');
var https = require('https');
var urlMod = require('url');
var querystring = require('querystring');
var u = require('./util');
var mdns = require('./mdns');

/*
 * request(method, url, opts, cb)
 *   opts.json     object sent as application/json
 *   opts.form     object sent as application/x-www-form-urlencoded
 *   opts.token    bearer token
 *   opts.insecure skip TLS certificate checks
 *   opts.timeout  ms (default 15000)
 * cb(err, statusCode, body) — body is parsed JSON when possible.
 */
function request(method, url, opts, cb) {
    opts = opts || {};
    var done = false;
    function finish(err, status, body) {
        if (done) return;
        done = true;
        cb(err, status, body);
    }

    var p = urlMod.parse(url);
    var secure = p.protocol === 'https:';
    var mod = secure ? https : http;
    var headers = {
        'Accept': 'application/json',
        'User-Agent': 'HomeAssistantForWebOS/1.0'
    };
    var body = null;
    if (opts.json !== undefined) {
        body = u.bufFrom(JSON.stringify(opts.json), 'utf8');
        headers['Content-Type'] = 'application/json';
    } else if (opts.form) {
        body = u.bufFrom(querystring.stringify(opts.form), 'utf8');
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (body) headers['Content-Length'] = body.length;
    if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;

    headers['Host'] = p.host;
    var reqOpts = {
        hostname: p.hostname,
        port: p.port || (secure ? 443 : 80),
        path: p.path || '/',
        method: method,
        headers: headers,
        agent: false
    };
    if (secure) {
        reqOpts.rejectUnauthorized = !opts.insecure;
        reqOpts.servername = p.hostname;
    }

    mdns.resolveHost(p.hostname, function (err, address) {
        if (err) { finish(err); return; }
        reqOpts.hostname = address;
        send(reqOpts);
    });

    function send(reqOpts) {
    var req;
    try {
        req = mod.request(reqOpts, function (res) {
            var chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                var text = Buffer.concat(chunks).toString('utf8');
                var parsed = text;
                if (text) {
                    try { parsed = JSON.parse(text); } catch (e) { /* keep text */ }
                } else {
                    parsed = null;
                }
                finish(null, res.statusCode, parsed);
            });
            res.on('error', function (err) { finish(err); });
        });
    } catch (e) {
        setTimeout(function () { finish(e); }, 0);
        return;
    }

    req.setTimeout(opts.timeout || 15000, function () {
        try { req.abort(); } catch (e) { /* ignore */ }
        finish(new Error('Request timed out'));
    });
    req.on('error', function (err) { finish(err); });
    if (body) req.write(body);
    req.end();
    }
}

function describeError(err, status, body) {
    if (err) {
        var code = err.code ? ' (' + err.code + ')' : '';
        return (err.message || String(err)) + code;
    }
    if (body && typeof body === 'object' && body.message) return 'HTTP ' + status + ': ' + body.message;
    if (body && typeof body === 'object' && body.error_description) return 'HTTP ' + status + ': ' + body.error_description;
    if (typeof body === 'string' && body.length < 200) return 'HTTP ' + status + ': ' + body;
    return 'HTTP ' + status;
}

module.exports = {
    request: request,
    describeError: describeError
};
