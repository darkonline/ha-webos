/*
 * Home Assistant for webOS — spatial navigation for the TV remote.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Every element with the class "focusable" can be reached with the arrow
 * keys. The geometrically nearest element in the pressed direction wins.
 * When a dialog is open, navigation stays inside it. The Magic Remote
 * pointer focuses whatever it hovers.
 */
(function (global) {
    'use strict';

    var KEY = {
        LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13,
        BACK: 461, ESC: 27, BACKSPACE: 8,
        RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
        // Desktop testing equivalents
        F1: 112, F2: 113, F3: 114, F4: 115
    };

    var current = null;
    var handlers = { color: null, back: null };

    function scope() {
        var dialogs = document.querySelectorAll('.dialog-layer.open');
        return dialogs.length ? dialogs[dialogs.length - 1] : document.getElementById('root');
    }

    function visible(el) {
        if (!el.offsetParent && el.style.position !== 'fixed') return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    }

    function candidates() {
        var s = scope();
        if (!s) return [];
        var list = s.querySelectorAll('.focusable');
        var out = [];
        for (var i = 0; i < list.length; i++) {
            if (!list[i].disabled && visible(list[i])) out.push(list[i]);
        }
        return out;
    }

    function focus(el, noScroll) {
        if (!el) return;
        if (current && current !== el) current.classList.remove('focused');
        current = el;
        el.classList.add('focused');
        try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
        if (!noScroll) reveal(el);
    }

    /* Scroll the nearest scroll container so the element is fully visible. */
    function reveal(el) {
        var p = el.parentNode;
        while (p && p !== document.body) {
            if (p.classList && p.classList.contains('scroll')) break;
            p = p.parentNode;
        }
        if (!p || p === document.body) return;
        var pr = p.getBoundingClientRect();
        var r = el.getBoundingClientRect();
        var margin = 40;
        if (r.top < pr.top + margin) p.scrollTop -= (pr.top + margin - r.top);
        else if (r.bottom > pr.bottom - margin) p.scrollTop += (r.bottom - (pr.bottom - margin));
    }

    function center(r) { return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }

    function move(dir) {
        var list = candidates();
        if (!list.length) return false;
        if (!current || list.indexOf(current) < 0) {
            focus(preferred(list));
            return true;
        }
        var from = current.getBoundingClientRect();
        var fc = center(from);
        var best = null;
        var bestScore = Infinity;
        for (var i = 0; i < list.length; i++) {
            var el = list[i];
            if (el === current) continue;
            var r = el.getBoundingClientRect();
            var c = center(r);
            var primary, secondary, overlap;
            if (dir === 'left' || dir === 'right') {
                primary = dir === 'left' ? from.left - r.right : r.left - from.right;
                if (dir === 'left' ? c.x >= fc.x - 1 : c.x <= fc.x + 1) continue;
                overlap = Math.min(from.bottom, r.bottom) - Math.max(from.top, r.top);
                secondary = overlap > 0 ? 0 : Math.abs(c.y - fc.y);
            } else {
                primary = dir === 'up' ? from.top - r.bottom : r.top - from.bottom;
                if (dir === 'up' ? c.y >= fc.y - 1 : c.y <= fc.y + 1) continue;
                overlap = Math.min(from.right, r.right) - Math.max(from.left, r.left);
                secondary = overlap > 0 ? Math.abs(r.left - from.left) * 0.1 : Math.abs(c.x - fc.x);
            }
            if (primary < -from.height / 2) primary = Math.abs(primary);
            var score = Math.max(0, primary) + secondary * 3;
            if (score < bestScore) { bestScore = score; best = el; }
        }
        if (best) { focus(best); return true; }
        return false;
    }

    function preferred(list) {
        for (var i = 0; i < list.length; i++) if (list[i].getAttribute('data-autofocus') !== null) return list[i];
        for (var j = 0; j < list.length; j++) if (list[j].classList.contains('active')) return list[j];
        return list[0];
    }

    /* Focus the first sensible element of the current scope. */
    function reset(prefer) {
        var list = candidates();
        if (prefer) {
            for (var i = 0; i < list.length; i++) if (list[i] === prefer) { focus(prefer); return; }
        }
        if (current && list.indexOf(current) >= 0 && !prefer) { focus(current); return; }
        if (list.length) focus(preferred(list));
    }

    function isTextInput(el) {
        return el && (el.tagName === 'INPUT' && /^(text|password|url|number|search|email)$/i.test(el.type || 'text') || el.tagName === 'TEXTAREA');
    }

    function activate(el) {
        if (!el) return;
        if (isTextInput(el)) return; // Enter opens the on-screen keyboard
        if (el.tagName === 'INPUT' && el.type === 'checkbox') {
            el.checked = !el.checked;
            var ev = document.createEvent('HTMLEvents');
            ev.initEvent('change', true, false);
            el.dispatchEvent(ev);
            return;
        }
        el.click();
    }

    function onKey(e) {
        var k = e.keyCode;
        var el = document.activeElement;
        var inText = isTextInput(el);

        if (k === KEY.BACK || (k === KEY.ESC) || (k === KEY.BACKSPACE && !inText)) {
            if (handlers.back && handlers.back()) {
                e.preventDefault();
                return;
            }
            // Nothing left to close: leave the app like other webOS apps do.
            e.preventDefault();
            if (k === KEY.BACK && global.PalmSystem && global.PalmSystem.platformBack) global.PalmSystem.platformBack();
            return;
        }

        var dir = null;
        if (k === KEY.LEFT) dir = 'left';
        else if (k === KEY.RIGHT) dir = 'right';
        else if (k === KEY.UP) dir = 'up';
        else if (k === KEY.DOWN) dir = 'down';

        if (dir) {
            if (inText && (dir === 'left' || dir === 'right')) {
                // Move the caret; leave the field only at its edges.
                var atStart = el.selectionStart === 0 && el.selectionEnd === 0;
                var atEnd = el.selectionStart === el.value.length;
                if (!(dir === 'left' && atStart) && !(dir === 'right' && atEnd)) return;
            }
            var target = current;
            if (target && target.getAttribute('data-' + dir)) {
                // Element handles the arrow itself (sliders).
                var fn = target.getAttribute('data-' + dir);
                if (global.Ui && global.Ui.keyAction(target, fn)) { e.preventDefault(); return; }
            }
            if (move(dir)) e.preventDefault();
            return;
        }

        if (k === KEY.ENTER) {
            if (inText) {
                if (el.getAttribute('data-submit')) {
                    // Enter on the last field submits the form.
                    var btn = document.getElementById(el.getAttribute('data-submit'));
                    if (btn) { e.preventDefault(); btn.click(); }
                }
                return;
            }
            if (current) { e.preventDefault(); activate(current); }
            return;
        }

        var color = null;
        if (k === KEY.RED || k === KEY.F1) color = 'red';
        else if (k === KEY.GREEN || k === KEY.F2) color = 'green';
        else if (k === KEY.YELLOW || k === KEY.F3) color = 'yellow';
        else if (k === KEY.BLUE || k === KEY.F4) color = 'blue';
        if (color && handlers.color) {
            if (handlers.color(color, current)) e.preventDefault();
        }
    }

    function onPointer(e) {
        var el = e.target;
        while (el && el !== document.body) {
            if (el.classList && el.classList.contains('focusable')) {
                if (el !== current && scope().contains(el)) focus(el, true);
                return;
            }
            el = el.parentNode;
        }
    }

    function init() {
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('mouseover', onPointer, false);
        document.addEventListener('focusin', function (e) {
            var el = e.target;
            if (el && el.classList && el.classList.contains('focusable') && el !== current) focus(el, true);
        }, false);
    }

    global.Nav = {
        init: init,
        focus: focus,
        reset: reset,
        move: move,
        current: function () { return current; },
        onColor: function (fn) { handlers.color = fn; },
        onBack: function (fn) { handlers.back = fn; },
        KEY: KEY
    };
})(window);
