Итог: **решено, всё работает**. Юзерскрипты Violentmonkey выполняются в LiteBrowser, включая
сайты со строгим CSP (проверено на `github.com`), инструменты `vm_*` через MCP отвечают,
мост расширение↔агент держится.

## Почему не работало (три отдельные причины, все подтверждены живьём)

1. **Тумблер «Allow User Scripts» в WebView2 включить нечем.** `chrome.userScripts` есть только
   после включения на странице деталей расширения, а `edge://extensions/` в WebView2 не грузится,
   `chrome.developerPrivate` и `chrome.debugger` недоступны, правка `Preferences`/префа
   `extensions.settings.<id>.user_scripts_enabled` и включение `developer_mode` результата не дают.
   Без API инжектор MV3-сборки VM не регистрируется вообще.
2. **CSP изолированного мира (Chrome 128+).** Контент-скрипт живёт в мире, которому Chrome выдаёт
   CSP `script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' …`. В нём нельзя ни
   `eval`/`new Function`, ни вставить inline-`<script>` — то есть превратить текст юзерскрипта в
   исполняемый код нечем. Обычный Chrome для этого и даёт `userScripts.configureWorld({csp})`.
3. **Мост MV ↔ LiteBrowser терял клиента.** В `src/vm_bridge.rs` при `hello` создавался новый
   mpsc-канал, приёмник которого сразу забывался, поэтому `call()` писал в никуда и все `vm_*`
   отвечали «Violentmonkey не ответил вовремя». Плюс в `browser-scripts-api.js` инжектор
   регистрировался с `js: [{file: …}]`, а `chrome.scripting.registerContentScripts` ждёт
   **пути файлов строками** — регистрация молча падала.

## Что сделано

**Форк Violentmonkey** (`E:\violentmonkey`, собирается в `assets/violentmonkey.zip`, вшивается в
exe, ставится при старте): инжектор регистрируется через `chrome.scripting` (ISOLATED-мир, как в
MV2), `@inject-into content` недоступен.

**Мост хоста в мир страницы** (`src/page_bridge.js` + `webview.rs::install_page_bridge`):
крошечный скрипт ставится в страницу через `AddScriptToExecuteOnDocumentCreated`; расширение по
DOM-событию отдаёт ему код, он пересылает его хосту `chrome.webview.postMessage`, а хост исполняет
через `ExecuteScript` — это не подчиняется CSP страницы (проверено: на github.com `eval` внутри
host-injected скрипта даёт результат). В форке поправлен `Plant`: он больше не снимает сеттер
`window[winKey]` сразу, потому что код приходит отдельной задачей.

**Мост MCP**: клиент регистрируется один раз (общий канал на соединение), токен MCP-эндпоинта
хранится в `mcp-token.txt`, Violentmonkey переустанавливается при смене вшитой сборки.

## Как пользоваться

1. Запустить `lite-browser.exe` — расширение ставится само.
2. Открыть настройки → Violentmonkey → «Открыть подключение» (или вставить адрес из лога
   `Violentmonkey bridge listening on …`) и подтвердить в открывшейся вкладке. Токен моста новый
   на каждый запуск, поэтому подтверждение нужно повторять.
3. Работать с `vm_*` инструментами.

## Ограничения

- Код исполняется в мире страницы (как `@inject-into page`); `@inject-into content` и аварийный
  переход в него на страницах со строгим CSP недоступны.
- В подфреймах мост не ставится: `WebMessageReceived` не сообщает, из какого фрейма пришёл запрос,
  и скрипт из iframe исполнился бы в главном фрейме.
- Ошибки исполнения `ExecuteScript` хост не возвращает (результат `null`) — так же ведёт себя и
  Chrome-путь VM.
