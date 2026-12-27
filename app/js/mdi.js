/*
 * Home Assistant for webOS — Material Design Icons ("mdi:…") on demand.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Paths come from the user's Home Assistant through the background service
 * (luna method "icons") and are kept in localStorage, so a dashboard draws
 * its icons instantly the next time. Until a path arrives an empty
 * placeholder <svg data-mdi> stands in and is filled in place.
 */
(function (global) {
    'use strict';

    var STORE_KEY = 'hawebos-mdi';
    var cache = {};      // name -> path, '' when HA does not know it
    var queue = {};
    var timer = null;
    var saveTimer = null;

    try { cache = JSON.parse(global.localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { cache = {}; }

    function save() {
        if (saveTimer) return;
        saveTimer = setTimeout(function () {
            saveTimer = null;
            try { global.localStorage.setItem(STORE_KEY, JSON.stringify(cache)); } catch (e) { /* full: keep in memory */ }
        }, 2000);
    }

    function nameOf(icon) {
        if (!icon || typeof icon !== 'string') return null;
        var m = /^(mdi|hass):([a-z0-9-]+)$/.exec(icon);
        return m ? m[2] : null;
    }

    function svgFor(path, cls) {
        return '<svg class="icon mdi' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="' + path + '"/></svg>';
    }

    /*
     * svg("mdi:lightbulb", cls, fallback) — fallback is a line icon name
     * from Icons, drawn when the icon is unknown or cannot be loaded.
     */
    function svg(icon, cls, fallback) {
        var name = nameOf(icon);
        if (!name) return global.Icons.icon(fallback || 'info', cls);
        var p = cache[name];
        if (p) return svgFor(p, cls);
        if (p === '') return global.Icons.icon(fallback || 'info', cls);
        request(name);
        return '<svg class="icon mdi pending' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" data-mdi="' + name + '"' +
            (fallback ? ' data-fallback="' + fallback + '"' : '') + ' aria-hidden="true"></svg>';
    }

    function request(name) {
        queue[name] = true;
        if (!timer) timer = setTimeout(flush, 30);
    }

    function flush() {
        timer = null;
        var names = Object.keys(queue);
        queue = {};
        if (!names.length) return;
        global.Luna.service('icons', { names: names }, function (err, p) {
            var map = (p && p.icons) || {};
            for (var i = 0; i < names.length; i++) {
                var path = map[names[i]];
                // A failed request is retried next time; an unknown name is remembered.
                if (path) cache[names[i]] = path;
                else if (!err && map.hasOwnProperty(names[i])) cache[names[i]] = '';
            }
            save();
            fill(names, !!err);
        });
    }

    function fill(names, failed) {
        for (var i = 0; i < names.length; i++) {
            var list = document.querySelectorAll('svg[data-mdi="' + names[i] + '"]');
            for (var j = 0; j < list.length; j++) {
                var el = list[j];
                var path = cache[names[i]];
                var cls = (el.getAttribute('class') || '').replace(/\b(icon|mdi|pending)\b/g, '').replace(/\s+/g, ' ').replace(/^ | $/g, '');
                var html = path ? svgFor(path, cls) : (failed && !el.getAttribute('data-fallback') ? null : global.Icons.icon(el.getAttribute('data-fallback') || 'info', cls));
                if (!html) continue;
                var tmp = document.createElement('div');
                tmp.innerHTML = html;
                if (el.parentNode) el.parentNode.replaceChild(tmp.firstChild, el);
            }
        }
    }

    global.Mdi = { svg: svg, nameOf: nameOf };
})(window);
