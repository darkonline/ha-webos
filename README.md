<p align="center"><img src="assets/icon-256.png" width="128" alt=""></p>

# Home Assistant for webOS

**English** | [Русский](README.ru.md)

An unofficial [Home Assistant](https://www.home-assistant.io/) client for LG webOS TVs.

- **Your own Home Assistant dashboards**, in the same order as the sidebar of the web UI, with views as tabs. Cards are drawn from your configuration and driven with the arrow keys and OK (the Magic Remote pointer works too). Changes made in the web UI show up right away.
- **The real HA web UI** opens inside the app with no second sign-in: the app hands HA its token, the way the official mobile apps do.
- **The TV becomes a device in Home Assistant**, like a phone running the official Companion App (the `mobile_app` integration). Its sensors: power, foreground app, volume, mute, sound output, playback, TV channel, picture mode.
- **Background notifications**: `notify.mobile_app_<tv_name>` is delivered over the local WebSocket (no cloud needed). Action buttons and TV commands are supported.
- **No root needed.** With root (Homebrew Channel) you get more: autostart when the TV powers on, system dialogs with buttons, and every state source.

Inspired by [Butler](https://github.com/cassidyjames/butler) by Cassidy James Blaede, a Home Assistant companion for GNOME. Same license, GPL-3.0.

| Dashboard | Device | This TV in HA |
|---|---|---|
| ![](assets/screenshots/dashboard.jpg) | ![](assets/screenshots/dialog.jpg) | ![](assets/screenshots/tv.jpg) |

> **Status: early release.** Tested on LG webOS 6.5 with Home Assistant 2026.11; the logic is covered by automated tests (see [Tests](#tests)). If something does not work, open an issue and attach the **Service log** (on the **This TV** screen).

## Installation

### From Homebrew Channel (recommended)

1. On the TV open **Homebrew Channel → Settings → Extra repositories** and add:
   ```
   https://darkonline.github.io/ha-webos/apps.json
   ```
   Fallback address if GitHub Pages is down: `https://raw.githubusercontent.com/darkonline/ha-webos/main/repo/apps.json`.
2. Go back to the app list and install **Home Assistant for webOS**. Updates arrive the same way.

### Manually

Download `com.hawebos.app_<version>_all.ipk` from [Releases](https://github.com/darkonline/ha-webos/releases) and install it any way you like:

```bash
ares-install --device tv com.hawebos.app_1.1.0_all.ipk
```

[webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop) works too. With root you can install it on the TV itself over SSH:

```bash
luna-send-pub -i 'luna://com.webos.appInstallService/dev/install' '{"id":"com.ares.defaultName","ipkUrl":"/tmp/com.hawebos.app_1.1.0_all.ipk","subscribe":true}'
```

## First run

1. Enter the server address, for example `http://192.168.1.10:8123`, `homeassistant.local` or `ha.example.com`. Without a scheme the app tries the options itself: `https://` first for domain names, `http://…:8123` for local addresses. `.local` names are resolved over mDNS (the webOS system resolver does not know them).
2. Choose how to sign in:
   - **Home Assistant username and password** (2FA is supported). The app gets a refresh token and renews it by itself.
   - **Trusted networks**, if configured: pick a user, no password.
   - **Long-lived access token**: create one in your HA profile (*Security → Long-lived access tokens*). A long token is easiest to paste from a phone through LG ThinQ.
3. The TV registers itself in HA. A device with sensors appears, along with a `notify.mobile_app_<name>` action. The exact action name is shown on the **This TV** screen.

## Dashboards

The sidebar lists your HA dashboards: the order and hidden items come from your user's sidebar settings, and the default dashboard comes first. A dashboard's views are tabs above the content (press Up from the cards). The app opens on the default dashboard; in **Settings** you can choose **Last opened** instead.

Supported: the sections, masonry, panel and sidebar layouts, badges, view backgrounds and visibility conditions. Cards:

- `tile` with features (toggle, brightness, color temperature, volume, numeric input, target temperature, covers, select options), `button`, `entity`, `heading`, `markdown` (templates are rendered by HA), `entities`, `glance`;
- `gauge`, `sensor`, `history-graph`, `statistics-graph`, `logbook`, `distribution`, `clock`;
- `weather-forecast`, `media-control`, `picture-entity`, `picture`, `todo-list`, `calendar`, `thermostat`, `light`, `alarm-panel`;
- `grid`, `vertical-stack`, `horizontal-stack`, `conditional`, `entity-filter`, `area`.

Tap actions (`tap_action`) work as in HA: toggle, perform an action, navigate to another dashboard, open a link. Third-party cards (`custom:…`) are shown as a list of the entities they use; anything else gets a button that opens it in the web UI. MDI icons and state names come from your HA server, in its language.

The TV's name in Home Assistant can be changed in **Settings**. Non-Latin names are fine: HA transliterates them the same way the app shows.

## Remote

| Button | Action |
|---|---|
| Arrows / pointer | Move |
| OK | The card's action from HA (`tap_action`). Without one: toggle a light or switch, run a scene or script; anything else opens the device card |
| ◀ ▶ on a slider | Brightness, color temperature, volume |
| 🟦 Blue | Open the device card |
| 🟨 Yellow | Open the current page in the HA web UI |
| 🟥 Red | Reconnect and refresh |
| 🟩 Green | Notifications |
| Back | Close a dialog, go to the previous screen, exit. In the web UI: back through the history, then return to the app |

## Notifications

Example:

```yaml
action: notify.mobile_app_lg_webos_tv_oled55c1
data:
  title: Washing machine
  message: The wash is done
```

Extra `data` keys:

| Key | What it does |
|---|---|
| `actions` | Buttons, as in the Companion App: `[{action: OPEN, title: Open}]`. Pressing one fires the `mobile_app_notification_action` event |
| `style` | `toast` (pop-up, the default) or `alert` (dialog with buttons) |
| `tag` | A new notification with the same tag replaces the old one. `message: clear_notification` removes it |
| `always: true` | Show it even when the screen is off. Otherwise the notification waits until the screen is on |
| `persistent: true` | Keep it in the webOS notification center |
| `url` | Open the link in the TV browser on click |
| `app_id` | Launch an app on click |

webOS usually allows dialogs with buttons (`createAlert`) only for privileged services. Without root a pop-up is shown instead, and the buttons are available in the app under **Notifications**.

Handling a button:

```yaml
triggers:
  - trigger: event
    event_type: mobile_app_notification_action
    event_data:
      action: OPEN_DOOR
actions:
  - action: lock.unlock
    target:
      entity_id: lock.front_door
```

### TV commands

A message starting with `command_` is run as a command and is not kept in the history:

| `message` | `data` | |
|---|---|---|
| `command_launch_app` | `app_id: netflix` (optionally `params`) | Launch an app |
| `command_close_app` | `app_id: ...` | Close an app |
| `command_open_url` | `url: https://...` | Open in the browser |
| `command_volume` | `volume: 15` / `step: up` / `mute: true` | Volume |
| `command_screen_off`, `command_screen_on` | | Screen (the TV stays powered on) |
| `command_power_off` | | Turn the TV off |
| `command_toast` | `text: ...` | Just a pop-up message |
| `command_open_app` | `view: notifications` | Open this app |
| `command_update_sensors` | | Send the sensors now |

## Sensors

| Sensor | Values |
|---|---|
| Power state | `on`, `screen_off`, `screen_saver`, `turning_off`, `standby` (attributes: `raw_state`, `processing`) |
| Screen (binary) | on / off |
| Foreground app | app name (attributes: `app_id`, `is_input`, `is_live_tv`) |
| Volume | 0–100 (attributes: `muted`, `sound_output`) |
| Muted (binary) | |
| Sound output | `tv_speaker`, `external_arc`, `bt_soundbar`… |
| Playback | `playing`, `paused`, `idle`… |
| TV channel | channel number and name |
| Picture mode | `cinema`, `vivid`… |

Example automation: dim the lights when something is playing on the TV.

```yaml
triggers:
  - trigger: state
    entity_id: sensor.lg_webos_tv_oled55c1_playback
    to: playing
conditions:
  - condition: state
    entity_id: sun.sun
    state: below_horizon
actions:
  - action: light.turn_on
    target:
      entity_id: light.living_room
    data:
      brightness_pct: 15
```

If webOS does not let the service read some source (often the TV channel on newer firmware), the sensor reports `unavailable`, and the app marks it **access denied**.

## Running in the background

After the app's first run the background service (`com.hawebos.app.service`) keeps running even when the app is closed. While the TV is on it keeps the connection to HA, sends the sensors and shows notifications. When the TV goes to standby the service reports `standby` at once; after power-on it reconnects and shows the notifications that arrived in the meantime.

**Autostart.** Without root webOS cannot start third-party services when the TV powers on. The service registers a periodic ActivityManager job that wakes it every 15 minutes (some firmware forbids this). For everything to work right after power-on, open the app at least once, or use root:

### With root (Homebrew Channel)

1. In the app: **This TV → Grant root**. The service restarts as root through Homebrew Channel. The same over SSH:
   ```bash
   /media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service com.hawebos.app.service
   ```
   This unlocks every state source and dialogs with buttons. On webOS 6 and later, without root the service cannot see screen power or the open app. Installing a new version drops root; if you granted it before, the service asks for it again on its first start.
2. In the app: **This TV → Enable autostart (root)**. The service puts a script in `/var/lib/webosbrew/init.d/hawebos`, and Homebrew Channel runs it at boot.

## Home Assistant web UI

The **HA web interface** item and the yellow button open the regular HA web UI inside the app window. There is no second sign-in: the script `app/webOSUserScripts/userScript.js` implements HA's external auth protocol (as the Android and iOS apps do) and gets the token from the service. Back goes through the page history, and from the first page returns to the same screen of the app.

In **Settings** you can choose **In the TV browser**. The system browser then opens instead, and you sign in to HA there.

## Security and data

- Tokens are stored only on the TV, in the service's settings file (its path is shown on the **This TV** screen).
- The app talks only to your HA server.
- For self-signed certificates there is a **Do not verify the SSL certificate** option. Turn it on only on a trusted network.

## Building

No Node.js or ares-cli needed, Python 3 is enough:

```bash
python3 tools/check.py           # syntax + check that the code is ES5 (old webOS)
python3 tools/build.py           # dist/*.ipk, dist/*.manifest.json, repo/apps.json
gjs -m tools/render-icons.js     # icons from assets/icon.svg (if you changed it)
```

Releasing: bump `version` in `app/appinfo.json` and `service/package.json`, then:

```bash
python3 tools/build.py && gh release create v1.1.0 dist/*1.1.0* dist/*.manifest.json && git commit -am "Release 1.1.0" && git push
```

### Tests

```bash
python3 -m http.server 8766
```

- <http://localhost:8766/tools/test/>: the whole service (sign-in, `mobile_app` registration, sensors, push, actions, commands, standby, re-registration) against a fake HA and luna bus;
- <http://localhost:8766/tools/test/ws.html>: the WebSocket client (frames, masking, fragmentation, ping/pong, close);
- <http://localhost:8766/app/>: the UI in demo mode (turned on automatically outside webOS).

## Project layout

```
app/                 the webOS web app (ES5, no dependencies)
  js/app.js          screens and actions
  js/lovelace.js     HA dashboards: config loading, layouts, cards
  js/mdi.js          MDI icons from the HA server
  js/hass.js         Home Assistant WebSocket API + demo data
  js/nav.js          spatial navigation with the remote
  js/luna.js         luna calls through PalmServiceBridge
  webOSUserScripts/  script for the HA web UI (no second sign-in, Back key)
service/             background JS service (Node.js, ES5)
  service.js         the service's luna API, wiring of the modules
  lib/hass.js        sign-in (login flow / token), WebSocket connection
  lib/mobileapp.js   mobile_app registration, sensors, webhook
  lib/tv.js          TV state subscriptions, control, toast/alert
  lib/notifications.js  push notifications, actions, commands
  lib/ws.js          dependency-free WebSocket client
  lib/icons.js       cache of MDI icon paths from the HA server
repo/apps.json       Homebrew Channel repository (published on GitHub Pages)
tools/               IPK build, checks, tests, tv-eval.py (run JS in the app on the TV over DevTools)
```

## License

GPL-3.0-or-later, see [LICENSE](LICENSE). Home Assistant is a trademark of Nabu Casa, Inc. This project is not affiliated with Home Assistant, Nabu Casa or LG Electronics.
