# Violentmonkey в LiteBrowser: почему не работал и что сделано

Итог: **решено**. Юзерскрипты Violentmonkey выполняются в LiteBrowser — в главном фрейме и в
подфреймах, в том числе на сайтах со строгим CSP (проверено на `github.com` и на локальной
странице с `Content-Security-Policy: script-src 'self'`), GM API и `@unwrap`/`@noframes`
работают, ошибки скриптов видны в консоли, инструменты `vm_*` через MCP отвечают.

## Почему не работало (все причины подтверждены живьём)

1. **Тумблер «Allow User Scripts» в WebView2 включить нечем.** `chrome.userScripts` появляется
   только после включения на странице деталей расширения, а `edge://extensions/` в WebView2 не
   грузится; `chrome.developerPrivate` и `chrome.debugger` недоступны; правка `Preferences`
   (`extensions.settings.<id>.user_scripts_enabled`, `extensions.ui.developer_mode`) и
   `ICoreWebView2Profile7::SetPreference` результата не дают — настройка хранится в
   `Secure Preferences` за MAC. Схема API в рантайме есть (`msedge.dll`), но объявлена всегда:
   гейт живёт в самой настройке. Без API инжектор MV3-сборки VM не регистрируется вообще.
2. **CSP изолированного мира (Chrome 128+).** Контент-скрипт живёт в мире с CSP
   `script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' …`. В нём нельзя ни
   `eval`/`new Function`, ни вставить inline-`<script>`, то есть превратить текст юзерскрипта в
   исполняемый код нечем. Штатный Chrome для этого и даёт `userScripts.configureWorld({csp})`.
3. **Мост MV ↔ LiteBrowser терял клиента.** В `src/vm_bridge.rs` при `hello` создавался новый
   mpsc-канал, приёмник которого сразу забывался, поэтому `call()` писал в никуда и все `vm_*`
   отвечали «Violentmonkey не ответил вовремя». Плюс в `browser-scripts-api.js` инжектор
   регистрировался с `js: [{file: …}]`, а `chrome.scripting.registerContentScripts` ждёт **пути
   файлов строками** — регистрация молча падала.

## Что сделано

**Форк Violentmonkey** (`E:\violentmonkey`, собирается в `assets/violentmonkey.zip`, вшивается в
exe, ставится при старте):

- инжектор регистрируется через `chrome.scripting.registerContentScripts` (ISOLATED-мир, как в
  MV2), поэтому `chrome.userScripts` не нужен;
- страничная половина VM получает код через мост хоста (см. ниже), `Plant` не снимает сеттер
  сразу (код приходит отдельной задачей), `injectPageList` ждёт инъекции — от этого зависит
  `@unwrap`;
- без `chrome.userScripts` скрипт с `@inject-into content` выполняется штатным путём мира
  страницы (изоляции от страницы нет — см. ограничения);
- исключение юзерскрипта ловится в `onCodeSet` и логируется, поэтому оно видно в консоли;
- NM-«запомнить подключение»: подтверждённое спаривание MCP пишется в хранилище расширения и
  восстанавливается при старте воркера.

**Мост хоста в мир страницы** (`src/page_bridge.js` + `src/webview.rs::PageBridge`): крошечный
скрипт ставится в каждый документ через `AddScriptToExecuteOnDocumentCreated`; расширение по
DOM-событию отдаёт ему код, он пересылает его хосту `chrome.webview.postMessage`, а хост
исполняет через `ExecuteScript` — это не подчиняется CSP страницы. Ответ адресуется тому фрейму,
чьё сообщение пришло (`ICoreWebView2Frame2::add_WebMessageReceived`/`PostWebMessageAsJson`), а
главный фрейм принимает код только под своим именем — код фрейма в главном документе не
исполнится никогда.

**Прочее**: токен моста MCP теперь постоянный (`mcp-token.txt`), токен моста VM — тоже
(`vm-token.txt`); вшитая сборка помечается `build-id.txt` (хеш файлов), поэтому пересборка форка
доезжает до установленной копии, а пользовательские скрипты при переустановке сохраняются.

**Панель Violentmonkey** (`chrome-extension://<id>/options/index.html`) — родной дашборд со списком
скриптов, редактором (CodeMirror, Save/Save & Close), переключателями включения, «Settings |
Backup», «About», «Recycle Bin» и установкой из OpenUserJS/GreasyFork — открывается и работает.
Кнопка «Панель» в LiteBrowser ведёт именно в дашборд: `crx::options_page` отбрасывает фрагмент
`#settings`, объявленный в `options_ui.page` манифеста. Ссылка на страницу расширения в самой
панели в WebView2 ведёт на `litebrowser://extensions`: `chrome://extensions` здесь не грузится.

## Как пользоваться

1. Запустить `lite-browser.exe` — расширение ставится само.
2. Открыть настройки → Violentmonkey → «Открыть подключение» (или адрес из строки лога
   `Violentmonkey bridge listening on …`) и подтвердить в открывшейся вкладке. После перезапуска
   браузера подтверждение нужно повторить: авто-переподключение пока не срабатывает.
3. Работать с `vm_*` инструментами и ставить скрипты как обычно (панель Violentmonkey).

## Ограничения

- Код исполняется в мире страницы, поэтому `@inject-into content` не даёт изоляции от страницы —
  такой скрипт выполняется, но с обычными условиями мира страницы.
- Спаривание MCP после перезапуска браузера требует подтверждения (токен при этом не меняется).
- Страница расширений WebView2 не показывает кнопку расширения: сам интерфейс VM открывается
  кнопкой «Панель».

Подробности и планы — `FUTURE_WORK.md`; схема моста — `AGENTS.md` → «Мост хоста: зачем и как»;
патч форка — `patches/violentmonkey-host-eval.patch`.
