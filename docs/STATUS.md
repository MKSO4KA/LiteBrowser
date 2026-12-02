# Состояние интеграции Violentmonkey (единый источник истины)

Дата проверки: **2026-12-02**.
Сборка расширения: Violentmonkey **2.50.2**, форк `MKSO4KA/violentmonkey` (ветка `host-eval`),
патч `patches/violentmonkey-host-eval.patch`, base `2c2efb2`; `assets/violentmonkey.zip`,
build `0554518029a2`.
Стенд, на котором что-либо проверялось живьём: **WebView2 Runtime 157.0.4341.60** (движок Edge),
Windows. Обычного Chrome/Edge с тумблером «Allow User Scripts» и живого GUI у агентов задач 1–9
**не было**.

Этот файл отвечает на три вопроса: что работает, чем это подтверждено и чего мы не знаем.
Все остальные заметки (`AGENTS.md`, `README.md`, `FUTURE_WORK.md`, `plans/*`) обязаны ему не
противоречить; исторические документы помечены в конце.

## Как читать статусы

| Статус | Значение |
|---|---|
| `works` | работает на **текущем** коде репозитория, и это подтверждено автоматической проверкой (тест) либо прогоном на живом стенде |
| `partial` | работает с известным ограничением, ограничение указано в строке |
| `broken` | не работает или мета-ключ игнорируется — это подтверждено кодом |
| `unverified` | на текущем коде не проверено ни тестом, ни стендом; вывод сделан разбором кода или из прогонов **до** задач 1–9 |

Отдельная колонка «чем проверено» называет способ: `тесты` (команда в репозитории),
`код` (разбор исходников), `стенд` (живой WebView2, с датой). Формулировка «работает» без
такой пометки в этом файле запрещена.

## Таблица возможностей

| # | Возможность | Статус | Чем проверено | Ограничение / обходной путь |
|---|---|---|---|---|
| 1 | page-режим (`@inject-into page`, мост `lb-host-eval`) | `works` | стенд WebView2 157 (2026-12-01, сборка **до** задач 1–9); `тесты` форка: 195 тестов / 22 сюита | код исполняется `ExecuteScript`-ом хоста, CSP страницы ему не указ; после задач 4–5 живьём не перепроверялся, регрессий там нет по тестам `test/injected/inject-realm-status.test.js` |
| 2 | content-режим (`@inject-into content` в мире `lb-realm`) | `works` | `тесты`: `node --test tools/tests/userscript-realm.test.mjs` (6/6, шим DOM) + `код` (`src/userscript_realm.js`, `src/injected/content/inject.js`) | на живом WebView2 текущий код не прогонялся: Task 9 поправил `seal()`, после правки стенда не было. Остаточный риск один: если контент-скрипт не успел на `document_start`, токен достаётся скрипту страницы (см. `plans/isolated-userscript-realm.plan.md` §3.5) |
| 3 | `@inject-into auto` | `unverified` | `код`: `isContentRealm()` в `preinject-prepare.js` — при отсутствии `chrome.userScripts` и мира `auto` уходит в мир страницы | на стенде отдельно не мерился; ведёт себя как page-режим, пока документ не сообщил о мире (`GetInjected`/`InjectionFeedback`) |
| 4 | XML-документы (принудительный content) | `unverified` | `код`: `forceContent` → `isContentRealm(val, force) = val !== PAGE`; при отсутствии мира/`userScripts` скрипт уходит в page (Task 4) | на стенде не проверялось; «молча потерять скрипт» путь не должен (Task 4/5 докладывают `MarkFailed`), но это не измерено |
| 5 | фреймы same-process | `works` | стенд WebView2 157 (2026-12-01): `tools/probes/frames-check.js` — метка в фрейме есть, в мире страницы мира не видно | прогон ручной, автоматической проверки в CI нет; режим `allFrames` у инжектора |
| 6 | OOPIF / кросс-доменные фреймы | `unverified` | стенд WebView2 157 (2026-12-01): `tools/probes/iso-frames.js`, `iso-oopif.js` | мир ставится в сессии фрейма (`Target.setAutoAttach` + `waitForDebuggerOnStart`); на текущем коде после задач 1–9 живьём не повторялось |
| 7 | Строгий CSP (`script-src 'self'`) | `works` | стенд WebView2 157 (2026-12-01) на `github.com` и локальной странице с CSP | работает только через мост хоста (`page_bridge.js` + `ExecuteScript`); CSP-nonce в сборке **не** собирается на Chromium — это путь Firefox (`ffCsp` в `preinject-core.js`) |
| 8 | `@unwrap` | `works` | `тесты`: `test/injected/inject-realm-status.test.js` (кейс «unwrap + realm даёт `Run`»); живой стенд — нет | порядок «код → `Run`» обеспечивается ожиданием `inject()`; на живом WebView2 текущий код не прогонялся |
| 9 | `@noframes` | `works` | `код`: `preinject-prepare.js` (`noframes: custom.noframes`) + стенд 2026-12-01 (скрипт в фрейм не идёт) | проверка ручная, в CI не автоматизирована |
| 10 | `@noinactiveframes` | `broken` | `код`: в `src/` форка мета-ключа нет (поиск по `noinactiveframes` пуст) — ключ игнорируется | поведение не реализовано; на стенде не проверялось и проверять нечего |
| 11 | `@run-at` (`document-start`/`body`/`end`/`idle`) | `unverified` | `код`: `realmAll`/`realmList`/`realmLater` в `inject.js`; частично `тесты` Task 5 | живая матрица page/content × start/body/end/idle × top/frame не мерилась; известный баг: бейдж `runningIds` может показать на 1 больше при падении после `Run` |
| 12 | GM API (`GM_info`, `GM_setValue`, `GM_getValue`, `GM_log`) | `works` | стенд WebView2 157 (2026-12-01, `plans/isolated-userscript-realm.plan.md` §0.3): работает и в мире страницы, и в `lb-realm` | в `lb-realm` нет `chrome.*` — обмен с фоном идёт теми же сообщениями, что и для мира страницы |
| 13 | MCP-спаривание и авто-восстановление | `partial` | `тесты`: `test/background/mcp-restore.test.js` (7 кейсов, fake timers) + `код` (`mcp.js`: `rememberConnection`, лестница `mcp-restore:<шаг>` 1/5/15/60 мин, `runtime.onStartup`/`onInstalled`) | подтверждение нужно один раз, пока нет записи; перезапуск браузера живьём не проверялся, подтверждение — только логи `vm bridge: … paired` и тесты. Модель держится на том, что хост поднят раньше воркера — обратное не измерено |
| 14 | Путь `chrome.userScripts` | `unverified` | `тесты`: `test/common/browser-scripts-api.test.js` (6 кейсов: форма `js` у обоих API, проба, fallback, отсутствие дублей) | в WebView2 API включить нечем, поэтому в живом окружении этот путь не исполняется вообще; настоящий Chrome с тумблером не проверялся |
| 15 | Fallback на `chrome.scripting` | `works` | `тесты` Task 1 + `код` (`registerInjectorInScripting`); наличие `chrome.scripting` в WebView2 157 подтверждено пробой | `registerContentScripts` берёт пути строками; ошибка `chrome.scripting` больше не маскируется подсказкой про тумблер |
| 16 | Fallback при сбое мира (`lb-realm` умер) | `works` | `тесты`: `test/injected/inject-realm-status.test.js` (кейс «мёртвый мир → page») + `код` (Task 4/5: `fallbackToPage`, `isRealmGone`) | на живом WebView2 не проверялось; отказ мира отличается от падения скрипта по двум текстам ошибок из `host-eval.js` — контракт не закреплён тестом |
| 17 | Кэш скриптов между документами (нет мутации при триаже) | `works` | `код`: Task 3 — на границе инъекции каждый скрипт получает копию (`{ ...script, [META_STR]: script[META_STR].slice() }`) | автоматического регрессионного теста нет: импорт `preinject-prepare.js` тянет почти весь фон (см. `FUTURE_WORK.md`). Сценарий «документ без мира → документ с миром» живьём не мерился |
| 18 | `about:blank`, `srcdoc`, sandboxed-фрейм | `unverified` | `код`: мост ставится хостом в каждый документ (`page_bridge.js`), мир — `Page.addScriptToEvaluateOnNewDocument` | живьём не мерилось; у пустого/песочного документа нет своего URL, поэтому `@match` может не дать ни одного скрипта — это поведение страницы, а не потеря |
| 19 | MCP на IPv6 (`::1`) | `partial` | `код`: расширение ходит только на `127.0.0.1` (`HOST` в `mcp.js`); `Config::sanitized()` сводит loopback-IPv6 к `127.0.0.1` (Task 10) | настроить `mcp_host = "::1"` нельзя: значение подменяется на `127.0.0.1`, чтобы спаривание не ломалось молча. Внешние адреса по-прежнему за пользователем |
| 20 | Ошибка при двух одновременных `hostEval`/`realmEval` | `works` | `тесты`: `tools/tests/page-bridge.test.mjs` (6/6) и `userscript-realm.test.mjs` (8/8) | карта `token -> state` вместо одного слота: ошибка привязывается к запросу, только когда он один, иначе уходит в консоль. Живьём не проверялось |

## Что это значит на практике

- Юзерскрипты в LiteBrowser **работают** и в главном фрейме, и в подфреймах — включая сайты со
  строгим CSP, — потому что код исполняет хост (`ExecuteScript` не подчиняется CSP страницы).
- `@inject-into content` **изолирован**: код исполняется в мире `lb-realm`, переменные скрипта из
  мира страницы не видны (подтверждено тестами и прогоном 2026-12-01).
- Чего нет: `@noinactiveframes`, живого подтверждения восстановления MCP после перезапуска
  браузера, автоматических проверок для фреймов, XML, `about:blank`/`srcdoc` и таймингов `@run-at`.

## Открытые вопросы (то, что помечено `unverified`/`broken`)

1. `@noinactiveframes` в форке отсутствует; надо либо реализовать, либо явно записать как
   неподдерживаемое в `README.md`.
2. Восстановление MCP-спаривания после перезапуска браузера: есть тесты, нет живого прогона
   «перезапустил → подключилось без подтверждения».
3. XML-документы, `about:blank`, `srcdoc`, sandboxed-фреймы: поведение описано по коду, не измерено.
4. Матрица `@run-at` (start/body/end/idle) × (page/content) × (top/frame).
5. Регрессионный тест на кэш скриптов (Task 3) не написан — нужен отдельный harness для фона.

## Как проверить руками (то, что автоматизировать не удалось)

```sh
# канал изолированного мира и мост страницы без браузера (в CI — job js-tests)
node --test tools/tests/userscript-realm.test.mjs tools/tests/page-bridge.test.mjs

# артефакт расширения собран из этого репозитория
node tools/check-violentmonkey-zip.mjs assets/violentmonkey.zip

# в живом LiteBrowser (нужен запущенный браузер; CDP-порт — в %LOCALAPPDATA%\LiteBrowser\webview2\EBWebView\DevToolsActivePort)
node tools/cdp-wake.js                                        # разбудить service worker
node tools/probes/frames-check.js                             # фреймы: метки во всех документах
node tools/probes/realm-probe.user.js                         # поставить как обычный юзерскрипт
```

Проверки форка (в `E:\violentmonkey`): `pnpm.cmd run lint` и `pnpm.cmd run test` — 195 тестов /
22 сюита.

## Чек-лист ревью документации

Перед коммитом любой правки в `*.md`:

- [ ] **Нет утверждений, не проверенных кодом или стендом.** Каждое «работает» в этом файле
      имеет пометку `тесты` / `код` / `стенд`; в остальных заметках — ссылку на эту таблицу.
- [ ] **Указана дата и версия.** В новом утверждении видно, на какой дате и на какой сборке
      (расширение 2.50.2 / build / WebView2 157 / «только тесты») оно проверено.
- [ ] **Не противоречит другой заметке.** Если строка расходится с `docs/STATUS.md`, верен
      `STATUS.md`; исторические файлы помечены и на них не опираются.

## Исторические документы (не источник истины)

| Файл | Что это | Что в нём устарело |
|---|---|---|
| `issue.md` | отчёт «почему Violentmonkey не работал» на 2026-11-30 | «изоляции нет», «подтверждение нужно каждый раз», маршрутизация фреймов по имени документа |
| `INVESTIGATION_NOTES.md` | черновик раскопок 2026-11-30 | гипотезы про `SetPreference` и патч `Preferences` не подтвердились |
| `INVESTIGATION_SUMMARY.md` | тот же период, англоязычный | «`chrome.scripting` тоже `undefined`», «в подфреймах мост не ставится» — оба неверны |
| `plans/isolated-userscript-realm.plan.md` | план и замеры мира `lb-realm` на 2026-12-01 | статусы этапов обновлены 2026-12-02; ссылки на `.tmp-probe/` заменены на `tools/probes/` |
