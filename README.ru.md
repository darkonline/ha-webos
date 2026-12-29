<p align="center"><img src="assets/icon-256.png" width="128" alt=""></p>

# Home Assistant for webOS

[English](README.md) | **Русский**

Неофициальный клиент [Home Assistant](https://www.home-assistant.io/) для телевизоров LG на webOS.

- **Ваши дашборды из Home Assistant**, в том же порядке, что в боковой панели веб-версии, с видами в виде вкладок. Карточки рисуются по вашей конфигурации и управляются стрелками и OK (указка Magic Remote тоже работает). Правки в веб-версии подхватываются сразу.
- **Настоящий веб-интерфейс HA** открывается в окне приложения без повторного входа: приложение передаёт HA свой токен, как официальные мобильные приложения.
- **Телевизор становится устройством в Home Assistant**, как телефон с официальным Companion App (интеграция `mobile_app`). Его сенсоры: питание, приложение на экране, громкость, звук выключен, вывод звука, воспроизведение, ТВ-канал, режим изображения.
- **Уведомления в фоне**: `notify.mobile_app_<имя_тв>` доставляется по локальному WebSocket (облако не нужно). Поддерживаются кнопки-действия и команды управления ТВ.
- **Root не нужен.** С root (Homebrew Channel) доступно больше: автозапуск при включении ТВ, системные окна с кнопками и все источники состояния.

Идея взята у [Butler](https://github.com/cassidyjames/butler) (Cassidy James Blaede), компаньона Home Assistant для GNOME. Лицензия та же, GPL-3.0.

| Дашборд | Устройство | Этот ТВ в HA |
|---|---|---|
| ![](assets/screenshots/dashboard.jpg) | ![](assets/screenshots/dialog.jpg) | ![](assets/screenshots/tv.jpg) |

> **Статус: ранняя версия.** Проверено на LG webOS 6.5 и Home Assistant 2026.11, логика покрыта автотестами (см. [Тесты](#тесты)). Если что-то не работает, откройте issue и приложите «Журнал сервиса» (экран «Этот телевизор»).

## Установка

### Через Homebrew Channel (рекомендуется)

1. На ТВ откройте **Homebrew Channel → Settings → Extra repositories** и добавьте:
   ```
   https://darkonline.github.io/ha-webos/apps.json
   ```
   Запасной адрес, если GitHub Pages недоступен: `https://raw.githubusercontent.com/darkonline/ha-webos/main/repo/apps.json`.
2. Вернитесь в список приложений и установите **Home Assistant for webOS**. Обновления будут приходить оттуда же.

### Вручную

Скачайте `com.hawebos.app_<версия>_all.ipk` со страницы [Releases](https://github.com/darkonline/ha-webos/releases) и установите любым способом:

```bash
ares-install --device tv com.hawebos.app_1.1.0_all.ipk
```

Также подойдёт [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop). С root можно поставить прямо на ТВ по SSH:

```bash
luna-send-pub -i 'luna://com.webos.appInstallService/dev/install' '{"id":"com.ares.defaultName","ipkUrl":"/tmp/com.hawebos.app_1.1.0_all.ipk","subscribe":true}'
```

## Первый запуск

1. Введите адрес сервера, например `http://192.168.1.10:8123`, `homeassistant.local` или `ha.example.com`. Если схема не указана, приложение само пробует варианты: для доменов сначала `https://`, для адресов в локальной сети — `http://…:8123`. Имена `.local` разрешаются через mDNS (системный резолвер webOS их не знает).
2. Выберите способ входа:
   - **Логин и пароль** Home Assistant (поддерживается 2FA). Приложение получает refresh-токен и само его обновляет.
   - **Trusted networks**, если настроены: вход выбором пользователя, без пароля.
   - **Долгоживущий токен**: создайте его в профиле HA (*Безопасность → Долгоживущие токены доступа*). Длинный токен удобно вставить с телефона через LG ThinQ.
3. Телевизор сам зарегистрируется в HA. Появится устройство с сенсорами и сервис `notify.mobile_app_<имя>`. Точное имя сервиса показано на экране **«Этот телевизор»**.

## Дашборды

В боковой панели показаны дашборды из HA: порядок и скрытые пункты берутся из настроек боковой панели вашего пользователя, первым идёт дашборд по умолчанию. Виды дашборда стоят вкладками над содержимым (стрелка вверх из карточек). Приложение открывается на дашборде по умолчанию; в **Настройках** можно выбрать «последний открытый».

Поддерживаются раскладки sections, masonry, panel и sidebar, значки (badges), фон вида и условия видимости. Карточки:

- `tile` с функциями (переключатель, яркость, цветовая температура, громкость, числовой ввод, целевая температура, шторы, выбор варианта), `button`, `entity`, `heading`, `markdown` (шаблоны считает HA), `entities`, `glance`;
- `gauge`, `sensor`, `history-graph`, `statistics-graph`, `logbook`, `distribution`, `clock`;
- `weather-forecast`, `media-control`, `picture-entity`, `picture`, `todo-list`, `calendar`, `thermostat`, `light`, `alarm-panel`;
- `grid`, `vertical-stack`, `horizontal-stack`, `conditional`, `entity-filter`, `area`.

Действия по нажатию (`tap_action`) выполняются как в HA: переключение, вызов действия, переход на другой дашборд, ссылка. Сторонние карточки (`custom:…`) показываются списком сущностей, которые в них используются, а остальное открывается кнопкой в веб-интерфейсе. Иконки MDI и названия состояний приходят с вашего сервера HA, на его языке.

Имя ТВ в Home Assistant меняется в **Настройках**. Кириллица допустима: HA транслитерирует её так же, как приложение показывает.

## Пульт

| Кнопка | Действие |
|---|---|
| Стрелки / указка | Перемещение |
| OK | Действие карточки из HA (`tap_action`). Если его нет: переключить свет или розетку, запустить сцену или скрипт; для остального открывается карточка устройства |
| ◀ ▶ на слайдере | Яркость, цветовая температура, громкость |
| 🟦 Синяя | Открыть карточку устройства |
| 🟨 Жёлтая | Открыть текущую страницу в веб-интерфейсе HA |
| 🟥 Красная | Переподключиться и обновить |
| 🟩 Зелёная | Уведомления |
| Назад | Закрыть окно, перейти на предыдущий экран, выйти. В веб-интерфейсе: назад по истории, затем возврат в приложение |

## Уведомления

Пример:

```yaml
action: notify.mobile_app_lg_webos_tv_oled55c1
data:
  title: Стиральная машина
  message: Стирка завершена
```

Дополнительные ключи `data`:

| Ключ | Что делает |
|---|---|
| `actions` | Кнопки, как в Companion App: `[{action: OPEN, title: Открыть}]`. Нажатие вызывает событие `mobile_app_notification_action` |
| `style` | `toast` (всплывающее, по умолчанию) или `alert` (окно с кнопками) |
| `tag` | Новое уведомление с тем же тегом заменяет старое. `message: clear_notification` удаляет его |
| `always: true` | Показать, даже когда экран выключен. Иначе уведомление ждёт включения экрана |
| `persistent: true` | Оставить в центре уведомлений webOS |
| `url` | Открыть ссылку в браузере ТВ по клику |
| `app_id` | Запустить приложение по клику |

Окно с кнопками (`createAlert`) webOS обычно разрешает только привилегированным сервисам. Без root вместо него показывается всплывающее уведомление, а кнопки доступны в приложении, в разделе «Уведомления».

Ответ на кнопку:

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

### Команды телевизору

Сообщение, начинающееся с `command_`, выполняется как команда и в историю не попадает:

| `message` | `data` | |
|---|---|---|
| `command_launch_app` | `app_id: netflix` (опционально `params`) | Запустить приложение |
| `command_close_app` | `app_id: ...` | Закрыть приложение |
| `command_open_url` | `url: https://...` | Открыть в браузере |
| `command_volume` | `volume: 15` / `step: up` / `mute: true` | Громкость |
| `command_screen_off`, `command_screen_on` | | Экран (питание остаётся включённым) |
| `command_power_off` | | Выключить ТВ |
| `command_toast` | `text: ...` | Просто всплывающее сообщение |
| `command_open_app` | `view: notifications` | Открыть это приложение |
| `command_update_sensors` | | Отправить сенсоры сейчас |

## Сенсоры

| Сенсор | Значения |
|---|---|
| Power state | `on`, `screen_off`, `screen_saver`, `turning_off`, `standby` (атрибуты: `raw_state`, `processing`) |
| Screen (binary) | включён / выключен |
| Foreground app | название приложения (атрибуты: `app_id`, `is_input`, `is_live_tv`) |
| Volume | 0–100 (атрибуты: `muted`, `sound_output`) |
| Muted (binary) | |
| Sound output | `tv_speaker`, `external_arc`, `bt_soundbar`… |
| Playback | `playing`, `paused`, `idle`… |
| TV channel | номер и название канала |
| Picture mode | `cinema`, `vivid`… |

Пример автоматизации: приглушать свет, когда на ТВ что-то играет.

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

Если webOS не даёт сервису доступ к какому-то источнику (часто так с ТВ-каналом на новых прошивках), сенсор показывает `unavailable`, а в приложении рядом стоит пометка «нет доступа».

## Работа в фоне

После первого запуска приложения фоновый сервис (`com.hawebos.app.service`) остаётся работать, даже когда приложение закрыто. Пока ТВ включён, он держит соединение с HA, отправляет сенсоры и показывает уведомления. Когда ТВ уходит в дежурный режим, сервис сразу передаёт `standby`, а после включения переподключается и показывает уведомления, накопившиеся за это время.

**Автозапуск.** Без root webOS не умеет запускать сторонние сервисы при включении ТВ. Сервис регистрирует периодическую задачу в ActivityManager, которая будит его раз в 15 минут (некоторые прошивки это запрещают). Чтобы всё работало сразу после включения, откройте приложение хотя бы раз или используйте root:

### С root (Homebrew Channel)

1. В приложении: **Этот телевизор → Дать root-права**. Сервис перезапустится с правами root через Homebrew Channel. То же самое по SSH:
   ```bash
   /media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service com.hawebos.app.service
   ```
   Это открывает все источники состояния и окна с кнопками. На webOS 6 и новее без root сервису недоступны состояние питания экрана и открытое приложение. Установка новой версии сбрасывает права; если вы их уже выдавали, сервис сам запросит их снова при первом запуске.
2. В приложении: **Этот телевизор → Включить автозапуск (root)**. Сервис положит скрипт в `/var/lib/webosbrew/init.d/hawebos`, и Homebrew Channel будет запускать его при загрузке.

## Веб-интерфейс Home Assistant

Пункт **«Веб-интерфейс HA»** и жёлтая кнопка открывают обычный интерфейс HA в окне приложения. Входить заново не нужно: скрипт `app/webOSUserScripts/userScript.js` реализует для HA протокол external auth (как в приложениях для Android и iOS) и берёт токен у сервиса. Кнопка «Назад» идёт по истории страниц, а с первой страницы возвращает в приложение на тот же экран.

В **Настройках** можно выбрать «В браузере ТВ». Тогда откроется системный браузер, и войти в HA придётся там.

## Безопасность и данные

- Токены хранятся только на ТВ, в файле настроек сервиса (путь виден на экране «Этот телевизор»).
- Приложение обращается только к вашему серверу HA.
- Для самоподписанных сертификатов есть опция «Не проверять SSL-сертификат». Включайте её только в доверенной сети.

## Сборка

Node.js и ares-cli не нужны, хватит Python 3:

```bash
python3 tools/check.py           # синтаксис + проверка, что код ES5 (старые webOS)
python3 tools/build.py           # dist/*.ipk, dist/*.manifest.json, repo/apps.json
gjs -m tools/render-icons.js     # иконки из assets/icon.svg (если меняли)
```

Выпуск версии: поднимите `version` в `app/appinfo.json` и `service/package.json`, затем:

```bash
python3 tools/build.py && gh release create v1.1.0 dist/*1.1.0* dist/*.manifest.json && git commit -am "Release 1.1.0" && git push
```

### Тесты

```bash
python3 -m http.server 8766
```

- <http://localhost:8766/tools/test/> — сервис целиком (вход, регистрация `mobile_app`, сенсоры, push, действия, команды, режим ожидания, повторная регистрация) с имитацией HA и luna-шины;
- <http://localhost:8766/tools/test/ws.html> — WebSocket-клиент (кадры, маскирование, фрагментация, ping/pong, close);
- <http://localhost:8766/app/> — интерфейс в демо-режиме (вне webOS включается автоматически).

## Устройство проекта

```
app/                 веб-приложение webOS (ES5, без зависимостей)
  js/app.js          экраны и действия
  js/lovelace.js     дашборды HA: загрузка конфигурации, раскладки, карточки
  js/mdi.js          иконки MDI с сервера HA
  js/hass.js         WebSocket API Home Assistant + демо-данные
  js/nav.js          пространственная навигация пультом
  js/luna.js         вызовы luna через PalmServiceBridge
  webOSUserScripts/  скрипт для веб-интерфейса HA (вход без пароля, кнопка «Назад»)
service/             фоновый JS-сервис (Node.js, ES5)
  service.js         luna-API сервиса, связка модулей
  lib/hass.js        вход (login flow / токен), WebSocket-соединение
  lib/mobileapp.js   регистрация mobile_app, сенсоры, webhook
  lib/tv.js          подписки на состояние ТВ, управление, toast/alert
  lib/notifications.js  push-уведомления, действия, команды
  lib/ws.js          WebSocket-клиент без зависимостей
  lib/icons.js       кэш путей иконок MDI с сервера HA
repo/apps.json       репозиторий для Homebrew Channel (публикуется на GitHub Pages)
tools/               сборка IPK, проверки, тесты, tv-eval.py (JS в приложении на ТВ через DevTools)
```

## Лицензия

GPL-3.0-or-later, см. [LICENSE](LICENSE). Home Assistant — торговая марка Nabu Casa, Inc. Проект не связан с Home Assistant, Nabu Casa и LG Electronics.
