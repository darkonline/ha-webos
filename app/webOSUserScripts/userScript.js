/*
 * Home Assistant for webOS — glue for the real Home Assistant frontend.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * webOS injects webOSUserScripts/userScript.js into every page this app
 * loads. When the app opens the HA web UI in its own window (Settings →
 * "Web interface: in the app"), this script plays the part of a companion
 * app: HA's frontend asks window.externalApp for a token ("external auth",
 * the same contract the Android and iOS apps use), so there is no second
 * login. Tokens come from this app's service; the page URL carries one for
 * the first load. Back returns to the app's own screens.
 */
(function () {
    'use strict';

    if (location.protocol === 'file:') return;       // our own UI
    if (window.__hawebos) return;
    window.__hawebos = true;

    var SERVICE = 'luna://com.hawebos.app.service/';
    var KEY = 'hawebos-auth';
    var bridges = [];

    function readHash() {
        var m = /[#&]hawebos=([^&]*)/.exec(location.hash);
        if (!m) return null;
        try {
            var v = JSON.parse(decodeURIComponent(m[1]));
            var rest = location.hash.replace(/[#&]hawebos=[^&]*/, '');
            // Keep the token out of history and screenshots.
            history.replaceState(history.state, '', location.pathname + location.search + (rest && rest !== '#' ? rest : ''));
            return { token: v.t, expires: Date.now() + (v.e || 1800) * 1000 };
        } catch (e) { return null; }
    }

    function stored() {
        try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
    }

    function store(a) {
        try { sessionStorage.setItem(KEY, JSON.stringify(a)); } catch (e) { /* ignore */ }
    }

    var first = readHash();
    if (first) store(first);

    function callService(method, params, cb) {
        if (typeof window.PalmServiceBridge !== 'function') { cb(new Error('no bridge')); return; }
        var b = new window.PalmServiceBridge();
        bridges.push(b);
        var done = false;
        var timer = setTimeout(function () { finish(new Error('timeout')); }, 8000);
        function finish(err, res) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            var i = bridges.indexOf(b);
            if (i >= 0) bridges.splice(i, 1);
            cb(err, res);
        }
        b.onservicecallback = function (text) {
            var p;
            try { p = JSON.parse(text); } catch (e) { finish(e); return; }
            if (p.returnValue === false) finish(new Error(p.errorText || 'error'));
            else finish(null, p);
        };
        b.call(SERVICE + method, JSON.stringify(params || {}));
    }

    function getToken(force, cb) {
        var a = stored();
        if (!force && a && a.token && a.expires - Date.now() > 60000) { cb(null, a); return; }
        callService('getAccessToken', { force: !!force }, function (err, p) {
            if (err || !p || !p.accessToken) {
                // No bridge on this page: the token from the URL is all we have.
                if (a && a.token) cb(null, a);
                else cb(err || new Error('no token'));
                return;
            }
            var n = { token: p.accessToken, expires: Date.now() + (p.expiresIn || 1800) * 1000 };
            store(n);
            cb(null, n);
        });
    }

    function reply(callback, ok, payload) {
        var fn = window[callback];
        if (typeof fn === 'function') fn(ok, payload);
    }

    window.externalApp = {
        getExternalAuth: function (json) {
            var o = {};
            try { o = JSON.parse(json); } catch (e) { /* ignore */ }
            getToken(!!o.force, function (err, a) {
                if (err) { reply(o.callback, false, err.message); return; }
                reply(o.callback, true, { access_token: a.token, expires_in: Math.max(60, Math.round((a.expires - Date.now()) / 1000)) });
            });
        },
        revokeExternalAuth: function (json) {
            var o = {};
            try { o = JSON.parse(json); } catch (e) { /* ignore */ }
            try { sessionStorage.removeItem(KEY); } catch (e2) { /* ignore */ }
            reply(o.callback, true);
            // "Log out" in the web UI: back to the app.
            setTimeout(leave, 100);
        },
        externalBus: function (json) {
            var msg;
            try { msg = JSON.parse(json); } catch (e) { return; }
            if (msg.type === 'config/get') {
                answer({ id: msg.id, type: 'result', success: true, result: {
                    hasSettingsScreen: false, canWriteTag: false, hasExoPlayer: false, canCommissionMatter: false,
                    canImportThreadCredentials: false, hasAssist: false, hasBarCodeScanner: 0, canSetupImprov: false
                } });
            } else if (msg.id !== undefined && msg.type !== 'result') {
                answer({ id: msg.id, type: 'result', success: true, result: null });
            }
        }
    };

    function answer(obj) {
        setTimeout(function () { if (typeof window.externalBus === 'function') window.externalBus(obj); }, 0);
    }

    function leave() {
        location.href = 'file:///media/developer/apps/usr/palm/applications/com.hawebos.app/index.html';
    }

    // Back: like the browser's, and out of HA at its first page.
    var entries = 0;
    var push = history.pushState;
    history.pushState = function () { entries++; return push.apply(history, arguments); };
    window.addEventListener('popstate', function () { if (entries > 0) entries--; });

    window.addEventListener('keydown', function (e) {
        if (e.keyCode !== 461) return;
        e.preventDefault();
        e.stopPropagation();
        // HA keeps its dialogs in history too, so Back closes them first.
        if (entries > 0) history.back();
        else if (history.length > 1) history.back();
        else leave();
    }, true);
})();
