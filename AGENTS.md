# Заметки для агентов (AGENTS.md)

## Что это

Форк LiteBrowser (linzeyan/LiteBrowser) с полной русификацией и интеграцией Violentmonkey.
Ветка разработки: `russian-vm`. Сборка: GitHub Actions (workflow `build.yml`, Windows runner) —
артефакт `LiteBrowser-windows-x64` (exe + README). Локально в Termux можно запускать только
`cargo test` (ядро кроссплатформенное; UI/WebView2 — только Windows).

## Что было сделано (2026-11-30)

1. **Русификация** — все строки `ui/app.slint` и `src/*.rs` переведены на русский.
   Юнит-тесты переписаны под русские строки (например `storage::relative_time` → «3 мин. назад»).
2. **Violentmonkey из коробки** — при первом запуске браузер сам скачивает
   `Violentmonkey-mv2.crx` с GitHub-релиза (`crx::install_violentmonkey`, константы
   `VIOLENTMONKEY_ID = "jinjaccalgkegednnccohejagnlnfdag"`, `VIOLENTMONKEY_URL`) и ставит
   через обычный `add_extension`. Это реальное расширение, ничего не портировано.
3. **Кнопка «Панель»** (`app.slint`, страница расширений) — открывает родную страницу
   управления расширения в новой вкладке. Путь читается из `options_ui.page` манифеста
   (`crx::options_page`). У Violentmonkey это `options/index.html#settings` — там дашборд
   со списком скриптов, редактором и включателями. Кнопка показывается только у расширений,
   у которых options-страница есть (`has_panel`).
4. **Мост Violentmonkey ↔ MCP** (`src/vm_bridge.rs`, WebSocket-сервер на 127.0.0.1:29527+).
   Violentmonkey 2.50 имеет встроенный агент-протокол: расширение подключается как
   WS-клиент и обслуживает инструменты `scripts_list/get/write/set_enabled/delete`,
   `tabs_list`, `tab_scripts`, `tab_reload`, `script_logs`, `scripts_test_match`.
   Мост их проксирует. Пару раз проверить руками НЕ удалось (нет живого Windows-стенда).

## Как работает мост (протокол, из исходников Violentmonkey 2.50)

- Пользователь в настройках Violentmonkey (раздел MCP) вставляет адрес подключения —
  кнопка «Открыть подключение» в настройках LiteBrowser открывает
  `https://violentmonkey.github.io/mcp_connect?port=<порт>&token=<токен>` — расширение
  перехватывает этот URL и показывает окно подтверждения.
- После подтверждения расширение подключается на `ws://127.0.0.1:<порт>/ws` и шлёт
  `{"type":"hello","protocol":1,"token":"...","client":{"name":"Violentmonkey","version":"..."},"tools":[...]}`.
- Мост отвечает `{"type":"ready"}`, после чего шлёт `{"type":"call","id":N,"tool":"...","params":{...}}`,
  расширение отвечает `{"type":"result","id":N,"ok":true,"data":...}` или
  `{"type":"result","id":N,"ok":false,"error":{"code":404,"message":"..."}}`.
- Статус подключения показывается в настройках (галочка обновляется каждые 2 с, `Event::Tick`).

## MCP-инструменты, видимые LLM-клиенту

Базовые (работали до нас): `list_tabs`, `new_tab`, `close_tab`, `activate_tab`, `navigate`,
`go_back`, `go_forward`, `reload`, `get_page_text`, `get_page_html`, `execute_js`, `screenshot`.

Добавлены мостом (префикс `vm_` снимается и хвост идёт в расширение как есть):
`vm_scripts_list` (query — фильтр), `vm_scripts_get` (id), `vm_scripts_write` (code, id?, enabled?),
`vm_scripts_set_enabled` (id, enabled), `vm_scripts_delete` (id), `vm_tabs_list`,
`vm_tab_scripts` (tabId), `vm_tab_reload` (tabId), `vm_script_logs` (tabId),
`vm_scripts_test_match` (code, url).

## Что проверить на живом Windows-стенде (TODO)

1. **Установка Violentmonkey**: при первом запуске в `%LOCALAPPDATA%\LiteBrowser\extensions\`
   появляется папка `jinjaccalgkegednnccohejagnlnfdag`, на странице расширений видно
   «Violentmonkey» с кнопкой «Панель».
2. **Панель**: кнопка «Панель» открывает вкладку `chrome-extension://<id>/options/index.html#settings`
   — дашборд со скриптами. Если открылась пустая/ошибка — смотреть, что WebView2 вообще
   разрешает `chrome-extension://` URL в обычной вкладке (в Chrome работает; в WebView2
   должен, но не проверено). Запасной вариант: открывать через `execute_js` на любой странице
   либо поднимать прокси-страницу.
3. **Мост**: Настройки → Violentmonkey → «Открыть подключение» → подтвердить в открывшейся
   вкладке Violentmonkey → в настройках появляется «Violentmonkey подключён».
   Если нет — сверить порт/токен (лог: «Violentmonkey bridge listening on …»), убедиться,
   что версия VM ≥ 2.50 (агент-протокол появился там).
4. **MCP→vm_***: включить MCP в настройках, подключить клиента (Claude и т.п.) к `mcp-url.txt`,
   вызвать `vm_scripts_list` — должен прийти список скриптов. Ошибки «не подключён» —
   значит мост не спарен.
5. **Русификация по мелочи**: меню правой кнопки на вкладке, меню ⋮, редактор закладок
   (отдельное окно), страница импорта. Всё переведено, но живым глазом не видено.

## Известные ограничения

- `execute_js`/`screenshot` в MCP работают только с живой вкладкой (не выгруженной).
- Инструменты `vm_*` требуют, чтобы Violentmonkey сам подключился к мосту — это делает
  пользователь один раз. Автоспаривания нет (у Violentmonkey окно подтверждения).
- `installed_extensions` маппит folder→id; кнопка «Панель» ищет id→folder обратным проходом.
- Сборка exe возможна только на Windows/Actions (Slint+winit+WebView2).
- В Termux `cargo test` работает; `vm_bridge` оставлен без `#[cfg(windows)]` ради тестов.

## Команды

```sh
cargo test                # Termux: 111 тестов, должно быть зелёным
gh workflow run build.yml --repo MKSO4KA/LiteBrowser --ref russian-vm   # запустить сборку exe
gh run list --repo MKSO4KA/LiteBrowser --limit 1                        # статус
gh run download <run-id> --repo MKSO4KA/LiteBrowser -n LiteBrowser-windows-x64
```

Пуш в `main` не триггерит Actions сразу после форка — если запуски пропадают, дёргать
`gh workflow run`. Actions в репозитории включены.
