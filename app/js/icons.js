/*
 * Home Assistant for webOS — line icons (24×24, stroke = currentColor).
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
    'use strict';

    var P = {
        bulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z"/>',
        power: '<path d="M12 3v9M6.3 6.3a8 8 0 1 0 11.4 0"/>',
        fan: '<circle cx="12" cy="12" r="2"/><path d="M12 10c0-4 1-7 4-7s3 4-2 7M14 12c4 0 7 1 7 4s-4 3-7-2M12 14c0 4-1 7-4 7s-3-4 2-7M10 12c-4 0-7-1-7-4s4-3 7 2"/>',
        thermo: '<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z"/>',
        play: '<path d="M8 5v14l11-7z"/>',
        pause: '<path d="M8 5v14M16 5v14"/>',
        playpause: '<path d="M4 5v14l9-7zM16 5v14M20 5v14"/>',
        media: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
        cover: '<path d="M4 3h16M5 3v18M19 3v18M5 7h14M5 11h14M5 15h14"/>',
        scene: '<path d="M12 3l1.8 4.7 4.7 1.8-4.7 1.8L12 16l-1.8-4.7-4.7-1.8 4.7-1.8zM19 15l.8 2.2 2.2.8-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
        script: '<path d="M8 6l-6 6 6 6M16 6l6 6-6 6"/>',
        bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
        lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
        unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
        door: '<path d="M6 21V3h12v18M4 21h16M14 12h.01"/>',
        drop: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
        gauge: '<path d="M4 18a8 8 0 1 1 16 0M12 18l4-6"/>',
        person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
        vacuum: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/>',
        shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
        button: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>',
        tv: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
        bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 21h4"/>',
        gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
        home: '<path d="M3 11l9-8 9 8M5 9.5V21h14V9.5"/>',
        star: '<path d="M12 3l2.8 5.8 6.2.9-4.5 4.4 1.1 6.2L12 17.4l-5.6 2.9 1.1-6.2L3 9.7l6.2-.9z"/>',
        globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
        grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        minus: '<path d="M5 12h14"/>',
        prev: '<path d="M6 5v14M19 5l-10 7 10 7z"/>',
        next: '<path d="M18 5v14M5 5l10 7-10 7z"/>',
        up: '<path d="M6 15l6-6 6 6"/>',
        down: '<path d="M6 9l6 6 6-6"/>',
        stop: '<rect x="6" y="6" width="12" height="12" rx="1"/>',
        volume: '<path d="M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
        mute: '<path d="M4 9v6h4l5 4V5L8 9zM17 9l5 6M22 9l-5 6"/>',
        eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
        refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
        logout: '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>',
        check: '<path d="M5 12l5 5 9-10"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
        sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5"/>',
        slider: '<path d="M4 12h16"/><circle cx="10" cy="12" r="3"/>',
        list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
        snow: '<path d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7"/>',
        flame: '<path d="M12 22a7 7 0 0 0 7-7c0-4-3-6-4-10-2 2-3 4-3 6-1-1-2-2-2-4-2 2-5 5-5 8a7 7 0 0 0 7 7z"/>',
        trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14"/>',
        dots: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
        back: '<path d="M19 12H5M11 5l-7 7 7 7"/>',
        log: '<path d="M6 3h9l4 4v14H6zM9 10h7M9 14h7M9 18h4"/>'
    };

    function icon(name, cls) {
        var body = P[name] || P.info;
        return '<svg class="icon' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
            'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
    }

    var DEVICE_CLASS = {
        temperature: 'thermo', humidity: 'drop', moisture: 'drop', door: 'door', window: 'door',
        garage_door: 'door', opening: 'door', motion: 'eye', occupancy: 'eye', presence: 'eye',
        power: 'bolt', energy: 'bolt', battery: 'bolt', illuminance: 'sun', smoke: 'flame',
        gas: 'flame', safety: 'shield', lock: 'lock', plug: 'power', outlet: 'power'
    };

    var DOMAIN = {
        light: 'bulb', 'switch': 'power', fan: 'fan', climate: 'thermo', media_player: 'media',
        cover: 'cover', scene: 'scene', script: 'script', automation: 'bolt', lock: 'lock',
        sensor: 'gauge', binary_sensor: 'eye', person: 'person', device_tracker: 'person',
        vacuum: 'vacuum', alarm_control_panel: 'shield', button: 'button', input_button: 'button',
        input_boolean: 'power', input_number: 'slider', number: 'slider', input_select: 'list',
        select: 'list', water_heater: 'flame', humidifier: 'drop', siren: 'bell', weather: 'sun',
        remote: 'tv', sun: 'sun', zone: 'home', update: 'refresh', camera: 'eye'
    };

    function forEntity(entityId, stateObj) {
        var domain = entityId.split('.')[0];
        var a = (stateObj && stateObj.attributes) || {};
        if (domain === 'lock' && stateObj && stateObj.state === 'unlocked') return 'unlock';
        if (a.device_class && DEVICE_CLASS[a.device_class]) return DEVICE_CLASS[a.device_class];
        if (domain === 'climate' && stateObj && stateObj.state === 'cool') return 'snow';
        return DOMAIN[domain] || 'info';
    }

    global.Icons = { icon: icon, forEntity: forEntity };
})(window);
