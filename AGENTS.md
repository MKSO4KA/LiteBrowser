# Заметки для агентов (AGENTS.md)

## Что это

Форк LiteBrowser (linzeyan/LiteBrowser) с полной русификацией и интеграцией Violentmonkey.
Ветка разработки: `russian-vm`. Сборка: GitHub Actions (workflow `build.yml`, Windows runner) —
артефакт `LiteBrowser-windows-x64` (exe + README). Локально в Termux можно запускать только
`cargo test` (ядро кроссплатформенное; UI/WebView2 — только Windows).

**Единый источник истины о том, что работает: `docs/STATUS.md`** (таблица возможностей с датой,
статусом и способом проверки). Этот файл описывает устройство и решения; если строка расходится
с `docs/STATUS.md`, верен `STATUS.md`. Исторические заметки (`issue.md`, `INVESTIGATION_*.md`)
на истину не претендуют и помечены как снимки на дату.

## Что было сделано (2026-11-30)

1. **Русификация** — все строки `ui/app.slint` и `src/*.rs` переведены на русский.
   Юнит-тесты переписаны под русские строки (например `storage::relative_time` → «3 мин. назад»).
2. **Violentmonkey из коробки** — при первом запуске браузер распаковывает **свою сборку**
   (`crx::install_violentmonkey`, `VIOLENTMONKEY_ID = "jinjaccalgkegednnccohejagnlnfdag"`),
   вшитую в exe: `include_bytes!("../assets/violentmonkey.zip")`. Ставится обычным
   `add_extension`, переустанавливается, если версия в манифесте отличается от вшитой
   (`crx::violentmonkey_needs_install`). Почему не оригинал — см. «Почему форк Violentmonkey».
3. **Кнопка «Панель»** (`app.slint`, страница расширений) — открывает родную страницу
   управления расширения в новой вкладке. Путь читается из `options_ui.page` манифеста
   (`crx::options_page`), причём **фрагмент отбрасывается намеренно**: манифест Violentmonkey
   объявляет `options/index.html#settings`, и с фрагментом кнопка вела бы в настройки, а не в
   панель. Открывается `chrome-extension://<id>/options/index.html` — дашборд со списком скриптов,
   редактором и включателями. Кнопка показывается только у расширений, у которых options-страница
   есть (`has_panel`).
4. **Мост Violentmonkey ↔ MCP** (`src/vm_bridge.rs`). Violentmonkey 2.50 имеет встроенный
   агент-протокол: расширение подключается как WS-клиент и обслуживает инструменты
   `scripts_list/get/write/set_enabled/delete`, `tabs_list`, `tab_scripts`, `tab_reload`,
   `script_logs`, `scripts_test_match`. Мост их проксирует.
   **Порт общий с MCP:** WS-апгрейд принимает сам MCP-листенер (`mcp::serve` → `WsSink` →
   `vm_bridge::attach`), поэтому ссылка спаривания — `mcp_connect?port=<порт MCP>&token=<vm-token>`,
   один порт на клиента и на расширение. Проверено: `ws://127.0.0.1:<порт MCP>/ws`
   с `hello` отвечает `{"type":"ready"}`, а JSON-RPC `initialize` на том же порту работает.
   Свой листенер моста (`paths.vm_port()`, файл `vm-port.txt`) поднимается в `start_mcp_server`
   **только при включённой службе MCP** и **до** привязки MCP-порта: это страховка на случай, если
   порт MCP занят, но **не** на случай, если MCP выключен — при `mcp_enabled == false` функция
   делает ранний `return`, и не поднимается ни MCP, ни мост. Инструменты `vm_*` доступны только
   при включённой службе MCP.

## Почему форк Violentmonkey (важно)

Оригинальная сборка Violentmonkey в WebView2 **не работает**. Условие работы MV3-сборки —
`chrome.userScripts`, а Chrome отдаёт его расширению только после ручного включения тумблера
«Allow User Scripts» на странице деталей расширения (`extensions.settings.<id>.user_scripts_enabled`).
В WebView2 такой страницы нет (`edge://extensions/` не грузится), `chrome.developerPrivate`
недоступен, `chrome.debugger` тоже. Без API падает весь инжектор: баннер в настройках,
`hasUserScripts: false`, мост MCP висит на таймаутах.

Поэтому Violentmonkey собирается из форка (`E:\violentmonkey`, апстрим
github.com/violentmonkey/violentmonkey + патч в рабочем дереве) и вшивается в exe:

- `scripts/manifest-helper.js` — в MV3-манифест добавлен permission `scripting`.
- `src/common/browser-scripts-api.js` — `registerInjector` регистрирует инжектор через
  `chrome.userScripts`, если проба `probeUserScripts()` (`getScripts`) реально ответила, и через
  `chrome.scripting.registerContentScripts` (ISOLATED-мир, ровно как в MV2) во всех остальных
  случаях — в том числе когда объект `chrome.userScripts` есть, а вызовы падают (тумблер выключен).
  Конфигураций две (`INJECTOR_FILES` — пути строками, `INJECTOR_USER_SCRIPTS` — `{ file }`), потому
  что каждый API отвергает чужую форму. `executeScript` тоже спрашивает пробу: без рабочего
  `userScripts` код уходит в мир страницы через мост хоста (`relayToPage` →
  `chrome.scripting.executeScript` → `page_bridge.js`). За `userScripts` остаются только
  предварительная регистрация кода (`registerScriptData` в `preinject-core.js`) и inline-путь.
- `src/background/utils/preinject-core.js` — inline-регистрация (`ffInject`) без API просто
  не выполняется (инъекция идёт классическим путём через `GetInjected`). CSP-nonce из заголовков
  собирается **только для Firefox** (флаг `ffCsp`, `detectStrictCsp`): на Chromium при строгом CSP
  без `unsafe-inline` вместо nonce ставится `forceContent`, а код исполняет мост хоста.
- `src/background/sw.js` — `registerInjector()` при старте SW (иначе регистрация появляется
  только по событию установки).
- `src/injected/host-eval.js` — общий протокол «исполнить код в мире страницы через хост»
  (ping/pong + запрос/ответ DOM-событиями), им пользуются оба бандла расширения.
- `src/injected/content/inject.js` — `inject()` отдаёт код мосту хоста вместо `<script>`-элемента,
  `injectPageSandbox` ждёт асинхронного хендшейка (`pageSandbox` создаётся один раз на документ,
  его ждут и `Expose`, и `injectScripts`).
- `src/injected/web/index.js` — `Plant` не снимает сеттер `window[winKey]` сразу (`await 0` +
  `delete`), если есть мост хоста: код приходит отдельной задачей.

Проверено пробой в WebView2 157: `chrome.scripting` есть, `registerContentScripts` работает,
`world:'USER_SCRIPT'` не поддерживается (только ISOLATED/MAIN), `eval`/`new Function` в
изолированном мире и в SW заблокированы CSP. Поэтому `chrome.userScripts` в WebView2 не нужен:
изоляцию для `@inject-into content` даёт **свой изолированный мир хоста** `lb-realm`
(`src/userscript_realm.js`, CDP `Page.addScriptToEvaluateOnNewDocument {worldName}`), в котором
контент-скрипт сам исполняет код строкой. Ограничения этого решения, его остаточный риск и
признак «мир недоступен» описаны в `plans/isolated-userscript-realm.plan.md` §3.5 и в
`docs/STATUS.md` (строки 2, 6, 16). Если мир не поднялся, скрипт уходит в мир страницы — терять
скрипт нельзя.

### Мост хоста: зачем и как (не удалять)

Chrome 128+ заворачивает контент-скрипт в CSP изолированного мира
(`script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' …`). Поэтому из расширения
нельзя ни `eval`, ни вставить inline-`<script>` — а без этого текст юзерскрипта не превратить
в исполняемый код. `ExecuteScript`/`ExecuteScriptAsync` **хоста** такому CSP не подчиняется
(проверено: `eval` внутри host-injected скрипта и `ExecuteScriptAsync` работают на github.com).

- `src/page_bridge.js` — крошечный скрипт в мир страницы, ставится
  `ICoreWebView2::AddScriptToExecuteOnDocumentCreated` при создании каждой webview
  (`webview.rs::PageBridge::install`, вызывается из `WebView::attach`). Слушает DOM-события
  `lb-host-eval-ping` (отвечает `lb-host-eval-pong`, синхронно — это и есть проверка
  доступности) и `lb-host-eval` (`{token, code}`), пересылает запрос хосту через
  `chrome.webview.postMessage`, а ответ `eval-done` возвращает событием `lb-host-eval-done`.
  Это единственный выход из документа: в изолированном мире расширения `chrome.webview` нет
  (проверено в живом контент-скрипте), поэтому контент-скрипт сам до хоста не достучится.
- `webview.rs::PageBridge` — принимает запросы и отвечает в **тот документ, который спросил**.
  Никакой идентификации для этого не нужно: сообщение подфрейма приходит не в
  `ICoreWebView2::WebMessageReceived`, а в `ICoreWebView2Frame2::add_WebMessageReceived`
  (проверено и для same-process, и для кросс-доменного фрейма), а событие webview несёт только
  верхний документ — значит отправитель события и есть цель ответа. Раньше здесь жили
  `window.__lbFrameId`, `hello` и маршруты, теперь нет. `PageBridge` подписывается на
  `FrameCreated` у webview и у каждого фрейма (`ICoreWebView2Frame7`) и держит карту
  «серийник → фрейм»; уничтожение фрейма убирает запись.
- Ошибка внутри исполняемого кода приходит не из `ExecuteScript` (тот отдаёт `null`), а ловится
  там, где возникает: `try { wrapper::fn(...) } catch (e) { logging.error(e) }` в
  `src/injected/web/index.js` форка. Наблюдаемый результат — `console.error` со стеком в консоли
  страницы, как у обычного скрипта.

Что из ограничений можно доделать, какими API и как это проверить — `FUTURE_WORK.md`
(почему `@inject-into content` без `chrome.userScripts` не изолировать, почему спаривание MCP
после перезапуска требует подтверждения, батчинг инъекций).

Сами изменения форка лежат здесь же патчем: `patches/violentmonkey-host-eval.patch` —
это `git format-patch` от базового коммита апстрима (трейлер `base-commit: 2c2efb2…`, 12 писем,
только коммиты форка), поэтому он применяется командой `git am` к чистому клону на этом коммите;
`git apply` тоже работает. У форка **есть** свой remote (`mine` = `MKSO4KA/violentmonkey`, рабочая
ветка локально `master`, на remote `host-eval`), но патч всё равно хранится в этом репозитории:
по нему CI (job `extension`) собирает расширение из исходников и сверяет артефакт. Собранный zip
(`assets/violentmonkey.zip`) тоже в репозитории, так что exe собирается без отдельного checkout
форка. Проверка артефакта: `make vm-check`.

Заодно в этом патче — изолированный мир хоста для `@inject-into content` (см.
`plans/isolated-userscript-realm.plan.md`): хост ставит в каждый документ мир `lb-realm`
(`src/userscript_realm.js`) — и в верхний, и в кросс-доменные фреймы (`Target.setAutoAttach` с
`waitForDebuggerOnStart`, чтобы мир появлялся до документа), форк исполняет в нём контент-скрипты,
отдаёт токен только контент-скрипту на `document_start` и берёт код из `GetWrappedCode`, если
нагрузка его не несла.

**После каждой пересборки расширения перезагружайте его service worker.** Контент-скрипты читаются
с диска сразу, а SW продолжает работать старым кодом: правки в фоне «не действуют», а новые команды
отвечают `The message port closed before a response was received`. Перезагрузка:
`node tools/cdp-eval.js sw.js <файл с 'chrome.runtime.reload()'>`.

## Как работает мост (протокол, из исходников Violentmonkey 2.50)

- Пользователь в настройках Violentmonkey (раздел MCP) вставляет адрес подключения —
  кнопка «Открыть подключение» в настройках LiteBrowser открывает
  `https://violentmonkey.github.io/mcp_connect?port=<порт>&token=<токен>` — расширение
  перехватывает этот URL и показывает окно подтверждения.
- После подтверждения расширение подключается на `ws://127.0.0.1:<порт>/ws` (это порт MCP, см.
  выше; отдельный листенер моста на `vm-port.txt` поднимается только при включённой службе MCP и
  страхует лишь занятый порт MCP) и шлёт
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
2. **Панель**: кнопка «Панель» открывает вкладку `chrome-extension://<id>/options/index.html` — родной
   дашборд VM (список скриптов, редактор, «Settings | Backup», «Recycle Bin», установка из
   OpenUserJS/GreasyFork). `crx::options_page` **отбрасывает фрагмент** из `options_ui.page`:
   манифест VM объявляет `options/index.html#settings`, и с ним кнопка вела в настройки, а не в панель.
   — дашборд со скриптами. Если открылась пустая/ошибка — смотреть, что WebView2 вообще
   разрешает `chrome-extension://` URL в обычной вкладке (в Chrome работает; в WebView2
   должен, но не проверено). Запасной вариант: открывать через `execute_js` на любой странице
   либо поднимать прокси-страницу.
3. **Мост**: Настройки → Violentmonkey → «Открыть подключение» → подтвердить в открывшейся
   вкладке Violentmonkey (это нужно **один раз**: дальше подключение восстанавливается само) →
   в настройках появляется «Violentmonkey подключён».
   Если нет — сверить порт/токен (лог: «Violentmonkey bridge listening on …»), убедиться,
   что версия VM ≥ 2.50 (агент-протокол появился там).
4. **MCP→vm_***: включить MCP в настройках, подключить клиента (Claude и т.п.) к `mcp-url.txt`,
   вызвать `vm_scripts_list` — должен прийти список скриптов. Ошибки «не подключён» —
   значит мост не спарен.
5. **Русификация по мелочи**: меню правой кнопки на вкладке, меню ⋮, редактор закладок
   (отдельное окно), страница импорта. Всё переведено, но живым глазом не видено.

## Известные ограничения

- `execute_js`/`screenshot` в MCP работают только с живой вкладкой (не выгруженной).
- Инструменты `vm_*` требуют, чтобы Violentmonkey был спарен с мостом. Подтверждение нужно **один
  раз**: подтверждённое подключение пишется в хранилище расширения (`rememberConnection`, один ключ
  `mcp`), и после перезапуска расширение подключается само — `restoreSavedConnection` делает раунд
  из 10 попыток по 1 с, при неудаче оставляет одноразовый будильник `mcp-restore:<шаг>` с лестницей
  1 → 5 → 15 → 60 минут, а `runtime.onStartup`/`onInstalled` начинают новый раунд. Тесты:
  `test/background/mcp-restore.test.js`. Живой прогон «перезапустил браузер → подключилось» не
  делался — подтверждение только по тестам и строкам `vm bridge: … paired` в логе.
- `@noinactiveframes` в форке не реализован (мета-ключ просто игнорируется); `@noframes` работает.
- `installed_extensions` маппит folder→id; кнопка «Панель» ищет id→folder обратным проходом.
- Сборка exe возможна только на Windows/Actions (Slint+winit+WebView2).
- В Termux `cargo test` работает; `vm_bridge` оставлен без `#[cfg(windows)]` ради тестов.

## Команды

```sh
cargo test                # Termux: 111 тестов, должно быть зелёным
make vm                   # пересобрать форк Violentmonkey в assets/violentmonkey.zip
make vm-check             # проверить, что zip собран из этого репозитория (build-id + маркеры)
make js-test              # node --test tools/tests — канал мира без браузера (6 кейсов)
node tools/cdp-wake.js    # разбудить service worker расширения (для отладки)
node tools/cdp-eval.js <подстрока-url> <файл-с-выражением>   # выполнить JS в SW расширения
gh workflow run build.yml --repo MKSO4KA/LiteBrowser --ref russian-vm   # запустить сборку exe
gh run list --repo MKSO4KA/LiteBrowser --limit 1                        # статус
gh run download <run-id> --repo MKSO4KA/LiteBrowser -n LiteBrowser-windows-x64
```

Отладка расширения: своего инспектора у WebView2 нет, но CDP включён (порт лежит в
`%LOCALAPPDATA%\LiteBrowser\webview2\EBWebView\DevToolsActivePort`). Состояние `vm_*`
проверяется в контексте service worker расширения: `node tools/cdp-wake.js`, затем
`node tools/cdp-eval.js <id-расширения> <файл>` — id взять из `extensions.json`.

### Локальная сборка на Windows (проверено 2026-12-01)

На этой машине стоит GNU-тулчейн, и он требует двух вещей, которых нет из коробки:

```powershell
# dlltool из msys64, иначе windows-* крейты не соберутся («Invalid bfd target»)
$env:PATH = "C:\msys64\mingw64\bin;C:\msys64\usr\bin;$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo build
# GNU-сборка линкует WebView2Loader.dll динамически: без неё exe падает с
# «WebView2Loader.dll was not found». Лежит в артефактах крейта, копируется рядом с exe:
Copy-Item (Get-ChildItem target\debug\build\webview2-com-sys -Recurse -Filter WebView2Loader.dll |
  Where-Object FullName -like '*x64*' | Select-Object -First 1).FullName target\debug\
```

CI собирает MSVC — там ничего этого не нужно. Перезапуск после сборки: старый процесс держит
`target\debug\lite-browser.exe`, поэтому `Stop-Process lite-browser` до `cargo build`.

Пуш в `main` не триггерит Actions сразу после форка — если запуски пропадают, дёргать
`gh workflow run`. Actions в репозитории включены.
