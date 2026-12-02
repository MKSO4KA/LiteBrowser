# Изолированный мир для юзерскриптов (CDP) — план

Статус: **хост и форк сделаны** (замеры 2026-12-01 на живом WebView2 157; форк подключён,
проверен тестами 2026-12-02 — сводка в `docs/STATUS.md`). После замеров канал укреплён: обработчик
мира запечатывает `lb-realm-eval` (`stopImmediatePropagation`), id запроса одноразовый, ответы
остаются видимыми странице — см. §3.5 «Поправка после аудита». Скрипты проверок переехали из
`.tmp-probe/` в `tools/probes/` и запускаются вручную.
Заменяет собой пункт 2 из `FUTURE_WORK.md` («`@inject-into content` — изоляции нет»).

## 0. Статус реализации (обновляется)

Сделано и проверено в живом приложении (debug-сборка, реальный профиль):

- `src/userscript_realm.js` — бутстрап изолированного мира (ping/pong, `hello` → одноразовый
  токен, `lb-realm-eval` только с токеном, `lb-realm-denied` без него, ошибка кода возвращается
  текстом).
- `src/webview.rs` — установка мира на каждый webview:
  `Page.enable` + `Page.addScriptToEvaluateOnNewDocument {source, worldName: "lb-realm"}` через
  `CallDevToolsProtocolMethod`, с логированием ответа (`cdp <метод> ok: …`) — по этой строке
  видно, принял ли движок вызов.
- Прогон `tools/probes/iso-realm-live.js` на запущенном браузере: мир есть (`lb-realm`), `eval` в
  нём работает (`15`), страница его переменных не видит, ping отвечает синхронно, токен выдаётся
  один раз (второй `hello` → `null`), `eval` с токеном вернул `42`, без токена — `denied:"token"`,
  и код злоумышленника в мир не попал; `throw` вернулся как `"boom"`.

Что выяснилось по ходу (важно для того, кто продолжит):

- **WebView2 требует `Page.enable`.** В «сыром» DevTools-порту `Page.addScriptToEvaluateOnNewDocument`
  работает без него (проверено), а через `CallDevToolsProtocolMethod` без `Page.enable` вызов
  принимается и молча ничего не делает. Поэтому домен включается — это только события кадров,
  подписок на них нет.
- Мир, созданный `addScriptToEvaluateOnNewDocument(worldName)`, и `Page.createIsolatedWorld` с тем
  же именем — **разные миры** (разные `executionContextId`). См. «Почему канал нужен токен».
- Локальная сборка на этой машине (GNU-тулчейн) требует `dlltool` из msys64 и `WebView2Loader.dll`
  рядом с exe; CI собирает MSVC и статических зависимостей не требует. Команды — в `AGENTS.md`.

## 0.1. Следующий шаг: подключить форк Violentmonkey (с чего начинать)

Порядок такой, что каждый шаг проверяем сам по себе, и до последнего поведение скриптов не
меняется.

1. **Транспорт в форке.** `src/injected/host-eval.js`: рядом с `hostEvalSupported()`/`hostEval()`
   добавить вариант для мира — свой префикс событий (`lb-realm-*`), `hello` вместо `ping`, и
   токен: он приходит один раз в `detail.token` события `lb-realm-token` и хранится в модуле.
   Пока никто этот транспорт не вызывает — сборка остаётся рабочей.
2. **Capability отдельно от `userScripts`.** `src/common/browser-scripts-api.js`: завести
   `canInjectContentRealm` (хост дал мир) и **не** трогать `canInjectContentAPI`. Ловушка:
   `canInjectContentAPI` используется и в `preinject-prepare.js::isContentRealm`, и в
   `preinject-core.js::registerScriptData` (`if (__.MV3 && !canInjectContentAPI) return;`), где
   ранний выход обязателен — иначе `userScriptsAPI.register` упадёт на `undefined`.
3. **Sandbox в мире.** `src/injected/content/inject.js`: `injectPageSandbox` обобщить до
   `injectSandbox(data, realm)`; для мира vault/opener-трюки не нужны (они защищают мир страницы
   от враждебного same-origin opener). `src/injected/content/index.js`: `invokeContent` получает
   вариант «через мир». `src/injected/web/index.js`: `Plant` уже умеет асинхронный транспорт
   (ветка для моста хоста) — переиспользовать.
4. **Флип.** `preinject-prepare.js::isContentRealm` → `val === CONTENT && (canInjectContentAPI ||
   canInjectContentRealm)`.

Критерий готовности (проверять на живом стенде): скрипт с `@inject-into content` и
`@run-at document-start` (а) выполнился, (б) `window.<его переменная>` из консоли страницы —
`undefined`, (в) GM API работает (`GM_info`, `GM_setValue`), (г) на странице со строгим CSP тоже.

Что не входит: подфреймы (этап 3, отложен) — до него в фреймах content-режим идёт нынешним
путём через мир страницы.

## 0.2. Что осталось

1. Ничего обязательного: этапы 0–3 сделаны, `@inject-into content` изолирован и в верхнем
   документе, и во фреймах.
2. По вкусу дальше: этап 4 (убрать `page_bridge` совсем, см. ниже), мелочи вроде `@unwrap`,
   тайминги `@inject-into` в мире.

## 0.3. Этап 2 сделан: `@inject-into content` исполняется в мире хоста (2026-12-01)

Проверено на живом стенде (`github.com` — строгий CSP), критерий готовности из 0.1 выполнен
целиком: скрипт с `@inject-into content` и `@run-at document-start` выполняется в `lb-realm`
(`document.readyState === 'loading'`, `typeof window.__lbRealm === 'object'`, `chrome` там
`undefined`), `GM_info`/`GM_setValue`/`GM_getValue` работают, переменные скрипта из мира страницы
не видны, а DOM-метка видна — DOM общий, как и задумано.

Что в форке (патч `patches/violentmonkey-host-eval.patch`, коммит форка `0fc6a5c`):

- `src/injected/host-eval.js` — транспорт `lb-realm-*`: `realmInit()` (hello → токен, синхронно,
  один раз на документ), `realmSupported()`, `realmEval(code)` (ответ приходит задачей позже;
  отказ мира возвращается текстом ошибки, а не висит до таймаута).
- `src/common/browser-scripts-api.js` — `canInjectContentRealm` + `setContentRealm`, отдельно от
  `canInjectContentAPI`: у того ранний выход в `registerScriptData` обязателен.
- `src/injected/web/index.js` — ветка мира: бандл, установленный в `lb-realm`, берёт
  `bridge.setMode(CONTENT)` и канал `bindEvents`, как у мира страницы.
- `src/injected/content/inject.js` — `injectRealmSandbox()` (установка бандла в мир по токену),
  `realmAll`/`realmList`/`realmLater` (доставка кода, тайминги `document-end`/`idle`),
  `inject(..., toRealm)`, маршрутизация `bridge.post(..., CONTENT)` в мир.
- `src/injected/content/index.js` — `realmInit()` на модуле (раньше `GetInjected`), `realm` в запросе.
- `src/background/utils/preinject-prepare.js` — `isContentRealm` учитывает мир; код едет в нагрузке
  (`scr.code = scr[__CODE]`), когда исполнять его будет не фон.
- `src/background/utils/preinject.js` — `GetInjected`/`InjectionFeedback` несут `realm`;
  `GetWrappedCode` отдаёт обёрнутый код по id.
- `src/background/utils/preinject-core.js` — `injectContentRealm` не компилирует код без
  `chrome.userScripts`; `getWrappedCode` для фолбэка.

Две ловушки, которые стоили времени:

1. **Service worker переживает пересборку расширения.** Контент-скрипты подхватывают новый zip
   сразу, а SW продолжает работать старым кодом: правки в фоне «не действуют», новые команды
   отвечают `The message port closed before a response was received`. После каждой пересборки:
   `node tools/cdp-eval.js sw.js <файл с 'chrome.runtime.reload()'>`.
2. **Быстрые пути готовят данные до документа** (`prepareXhrBlob`), где про мир ещё нечего знать.
   Поэтому `GetWrappedCode` — штатный фолбэк, а не отладочный костыль: если в нагрузке кода нет,
   контент-скрипт спрашивает его у фона.

Повторить проверку: `tools/probes/realm-probe.user.js` (ставится обычной установкой по URL),
`node tools/probes/contexts.js github.com` (контексты мира и страницы),
`node tools/probes/watch-console.js github.com` (консоль обоих миров).


## 1. Что предлагается

Хост (LiteBrowser) один раз на webview ставит в документ **свой изолированный мир** через CDP:
`Page.addScriptToEvaluateOnNewDocument({ source: бутстрап, worldName: 'lb-realm' })`.
В этом мире нет ни CSP изолированного мира расширения, ни `chrome.*`, но есть общий DOM и
работают `eval`/`Function`. Мир говорит с миром расширения обычными DOM-событиями, поэтому
код юзерскрипта **не проходит через хост** — хост нужен ровно для установки бутстрапа.

Это закрывает единственную функциональную дыру форка: `@inject-into content` сейчас
принудительно уводится в мир страницы (`preinject-prepare.js::isContentRealm`), потому что
`chrome.userScripts` в WebView2 включить нельзя.

## 2. Что проверено на живом стенде

Стенд: запущенный LiteBrowser, CDP-порт из
`%LOCALAPPDATA%\LiteBrowser\webview2\EBWebView\DevToolsActivePort`. Скрипты проверки лежат в
`tools/probes/iso-*.js` (`iso-cdp.js`, `iso-realm.js`, `iso-csp-proof.js`, `iso-frames.js`,
`iso-oopif.js`). Тестовые страницы: `github.com` (строгий CSP), локальная страница с двумя
кросс-оригин iframe.

| # | Проверка | Результат |
|---|----------|-----------|
| 1 | `Page.createIsolatedWorld {worldName}` | работает → `executionContextId 4`; DOM доступен (`document.body` → `BODY`), `location` есть, `chrome.runtime`/`chrome.webview` — нет |
| 2 | Изоляция от страницы | маркер, поставленный в мире, из мира страницы не виден (`typeof window.__lbProbeIso` → `"undefined"`) |
| 3 | `eval`/`new Function` в этом мире | на github.com (строгий CSP) — **работают** (`3`, `9`) |
| 4 | `eval` в мире расширения (контроль) | настоящий контент-скрипт через `chrome.scripting.executeScript` из SW: `EvalError … 'unsafe-eval' is not an allowed source of script: script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' …`; в самом SW то же |
| 5 | `Page.addScriptToEvaluateOnNewDocument {worldName}` | работает: код выполняется при `document.readyState === 'loading'` (document_start), `eval` там же работает; мир по одному на документ и переиспользуется по имени при следующей загрузке; снимается `Page.removeScriptToEvaluateOnNewDocument` по `identifier` |
| 6 | Канал между мирами (DOM-события) | событие из другого мира доходит до листенера в изолированном мире, ответ приходит обратно; сам код исполнялся в изолированном мире и вернул `{local:'in-isolated-world', dom:'GitHub - violentmonk', evalOk:'42'}`; в мире страницы его переменная не видна |
| 7 | Подфреймы | `addScriptToEvaluateOnNewDocument` на таргете страницы покрывает **только главный документ**; кросс-оригин iframe — отдельный таргет (`type:"iframe"`) и мира не получил |
| 8 | OOPIF через сессию | `Target.getTargets` → `Target.attachToTarget {flatten:true}` → `sessionId`; в сессии работают `Page.getFrameTree`, `Page.createIsolatedWorld` (мир 3), `Runtime.evaluate`, `eval` → `2` |
| 9 | Стабильность target id | `/json/list` отдаёт **разные** id на каждый запрос (id iframe менялся между вызовами); `Target.getTargets` на живом соединении — стабильны |
| 10 | Хост-API в `webview2-com-sys 0.39.1` | есть `ICoreWebView2::CallDevToolsProtocolMethod` и `ICoreWebView2_11::CallDevToolsProtocolMethodForSession` |

Важное методологическое замечание: **`Runtime.evaluate` с `contextId` CSP обходит** (это путь
DevTools). Замер «`eval` в мире расширения через `Runtime.evaluate`» даёт ложное «работает» —
судить можно только по настоящему контент-скрипту (пункт 4). То же касается юзерскриптов:
«оно вроде eval-ится через DevTools» не значит «оно поедет в продакшене».

## 3. Что в `user_findings.md` верно, а что нет

Верно: изоляция есть, делается через CDP, DOM у миров общий, JS-обёртки/V8-контексты разные,
`worldId 0` — мир страницы.

Неточно или неполно:

- `Page.createIsolatedWorld` сам по себе **не** даёт «до загрузки страницы». Для document_start и
  переиспользования по имени нужен `Page.addScriptToEvaluateOnNewDocument` с `worldName`;
  `createIsolatedWorld` нужен только когда мир требуется в уже загруженном документе.
- `Runtime.evaluate {contextId}` — путь DevTools, он обходит CSP (см. выше), не даёт document_start
  и требует знать `contextId`, то есть держать `Runtime.enable` и разбирать
  `Runtime.executionContextCreated`. Включённый `Runtime` держит консольные аргументы живыми —
  у нас это уже отмечено комментарием в `webview.rs::set_page_log`, и это причина не включать его
  в обычном режиме.
- «Общаться с приложением через `page_bridge.js`» — лишнее звено. Бутстрап в изолированном мире
  говорит с миром расширения напрямую DOM-событиями (пункт 6); участие хоста в обмене не нужно.
- Про подфреймы не сказано ничего, а это самая дорогая часть: главный документ и OOPIF — разные
  CDP-таргеты (пункты 7–8).
- Мир, созданный хостом, — **не мир расширения**: `chrome.*` там нет, поэтому GM API и обмен с
  background остаются на стороне расширения (события + существующий мост сообщений).

## 3.5. Почему канал нужен токен (найдено при реализации)

Отличить, какой мир прислал DOM-событие, нельзя — страница может отправить те же события.
Значит мир не должен исполнять код «по любому событию»: иначе страница попросит исполнить свой
код и получит доступ к тому, что лежит в мире (GM API скрипта с его грантами). Хост тут не
помощник: в изолированном мире `chrome.webview` **нет** (проверено), поэтому расширение может
говорить с хостом только через DOM-события — тем же каналом, что и страница; и `postMessage`
страница тоже умеет, а отправителя хост различить не может.

Решение — одноразовый токен, выданный на `document_start`:

- бутстрап мира ждёт `lb-realm-hello`;
- расширение на `document_start` (гарантированно раньше любого скрипта страницы) шлёт `hello` и
  **синхронно** получает `lb-realm-token` (dispatch синхронен — проверено);
- мир снимает обработчик `hello` и дальше принимает `lb-realm-eval` только с этим токеном,
  иначе отвечает `lb-realm-denied`;
- страница могла бы узнать токен только своим листенером, а на `document_start` её скриптов ещё
  нет.

Отказ безопасен: нет токена — content-режим уходит в мир страницы, как сейчас.

**Поправка после аудита.** Утверждение выше верно только для хендшейка. Первая реализация клала
`auth` в `detail` **каждого** `lb-realm-eval`, а обработчик мира не останавливал всплытие,
поэтому скрипт страницы, повесивший листенер после `document_start` (в том числе для
`@run-at document-end`/`document-idle`), читал `detail.auth` и мог отправить свой
`lb-realm-eval` — то есть выполнить код в изолированном мире. Теперь:

- обработчики мира вызывают `stopImmediatePropagation()` и `preventDefault()` на
  `lb-realm-ping`, `lb-realm-hello` и `lb-realm-eval`; бутстрап мира ставит их раньше любых
  скриптов страницы, а листенеры выполняются в порядке регистрации, поэтому более поздние
  страничные листенеры события с `auth` уже не получают — и это не зависит от `@run-at`;
- id запроса одноразовый: мир запоминает обработанные id и повторный запрос отклоняет
  (`reason: 'replay'`), чтобы один и тот же код нельзя было запустить дважды;
- ответы (`lb-realm-done`/`lb-realm-denied`) остаются видимыми странице; id в них узнаётся
  только после завершения запроса, поэтому подсмотреть id будущего запроса нельзя.

Остаточный риск, принятый осознанно: если контент-скрипт расширения почему-то не успел на
`document_start` и `hello` отправит скрипт страницы первым, токен уйдёт ему. Поэтому
`realmInit()` вызывается как можно раньше, а мир отдаёт токен строго один раз (второй `hello`
получает `null`). Ручная проверка атаки — `tools/probes/realm-token-attack.html`.

Побочно проверено: `Page.createIsolatedWorld` с тем же `worldName` **не** возвращает мир,
созданный `addScriptToEvaluateOnNewDocument` (вернулся другой `executionContextId`, маркер
бутстрапа в нём не виден). Поэтому схема «хост подложит nonce в мир» потребовала бы
`Runtime.enable` и слежения за `Runtime.executionContextCreated` — токен-хендшейк избавляет и от
этого, и от `Runtime.enable` в обычном режиме.

## 4. Целевая архитектура

```
контент-мир расширения (chrome.scripting, есть chrome.runtime)   ← injected.js, bridge.js
        │  DOM-события lb-realm-* (синхронный ping, ответ задачей позже)
        ▼
изолированный мир хоста (CDP, есть eval, нет CSP)               ← бутстрап + injected-web.js
        │  GMI/мост VM (те же сообщения, что и для мира страницы)
        ▼
юзерскрипт с `@inject-into content`

мир страницы (world 0)                                          ← page_bridge.js + ExecuteScript
        └ юзерскрипт с `@inject-into page` (как сейчас, не трогаем)
```

То есть у VM появляется **третий транспорт «другого мира»**: сегодня «дальний мир» — это мир
страницы (`src/page_bridge.js` + `ExecuteScript`), а добавляется «дальний мир = изолированный
мир», куда код кладёт бутстрап по CDP. Вся логика VM про два мира (`injectedInfo[PAGE]` /
`injectedInfo[CONTENT]`, `bridge.mode`, `Run(id, realm)`) уже есть.

## 5. Этапы

### Этап 0. Смоук-тест хост-API (0,5 дня) — **сделано**

Итог: WebView2 пропускает `Page.addScriptToEvaluateOnNewDocument` через
`CallDevToolsProtocolMethod`, но **только после `Page.enable`** — без него вызов принимается и
молча ничего не делает. Оба вызова делаются одним хелпером `cdp()` в `src/webview.rs`, ответ
движка пишется в лог (`cdp <метод> ok: …`). Запасной путь через WS к `DevToolsActivePort` не
понадобился.

Подтвердить, что WebView2 пропускает нужные методы через свой API, а не только через
DevTools-порт.

- В `src/webview.rs` рядом с `set_page_log` добавить `fn cdp(&self, method, params, done)`.
- Временно в `WebView::attach` (debug-уровень лога): `Page.enable` →
  `Page.addScriptToEvaluateOnNewDocument {source: "window.__lbCdp=1", worldName: "lb-probe"}` →
  `Runtime.enable` и посмотреть `Runtime.executionContextCreated` в `GetDevToolsProtocolEventReceiver` →
  `Page.removeScriptToEvaluateOnNewDocument`.
- Критерий: в консоли мира `lb-probe` видно `window.__lbCdp === 1`, мир появляется после навигации.
- Если WebView2 отказывает (`Page.*` не поддержан) — запасной путь: WS-клиент к
  `DevToolsActivePort`. Порт уже включён (`devtools.rs::DEVTOOLS_ARGS`), `tungstenite` уже в
  зависимостях, `Target.attachToTarget`/сессии по нему проверены (пункты 8–9). Тогда этап 1
  делается на нём, а `CallDevToolsProtocolMethod` остаётся для простых случаев.

### Этап 1. Бутстрап мира + «эхо» (1 день, без изменений в VM) — **сделано**

Итог: `src/userscript_realm.js` вшит через `include_str!` и ставится из `WebView::attach`; протокол
сделан с одной поправкой к замыслу — токен выдаётся событием `lb-realm-token` в ответ на `hello`
и только один раз (почему именно так — раздел 3.5). Прогон `tools/probes/iso-realm-live.js`
подтверждает все пункты на живом браузере.

- Новый `src/userscript_realm.js` (вшивается `include_str!`, как `page_bridge.js`), протокол:
  - `lb-realm-ping` → синхронный `lb-realm-pong` с `{kind:'isolated'}` (проверка доступности);
  - `lb-realm-hello` один раз при старте (расширение узнаёт о мире, даже если стартовало позже);
  - `lb-realm-eval {token, code, sourceURL}` → `(0, eval)(code + '\n//# sourceURL=…')`,
    ошибки ловятся по месту (`window.addEventListener('error')` как в `page_bridge.js`),
    ответ `lb-realm-done {token, error, value}`.
- Установка: один вызов на webview сразу после создания (`Page.addScriptToEvaluateOnNewDocument`),
  с логом при ошибке. Никакого `Runtime.enable` и никакой маршрутизации по фреймам.
- Проверка: в мире расширения на любой странице
  `window.dispatchEvent(new CustomEvent('lb-realm-ping'))` → приходит `pong`;
  `node tools/probes/iso-realm.js` уже показывает ожидаемое поведение (пункт 6).

### Этап 2. `@inject-into content` в изолированном мире (ядро, 2–3 дня)

Форк Violentmonkey (`E:\violentmonkey`, патч в `patches/`, сборка `make vm`):

1. `src/common/browser-scripts-api.js`: разделить возможности. Сейчас `canInjectContentAPI`
   значит «есть `chrome.userScripts`» и используется в двух разных местах:
   - `preinject-prepare.js::isContentRealm` — «можно ли вообще content-режим»;
   - `preinject-core.js::registerScriptData` — «регистрируем код заранее через `userScripts`»,
     там ранний `return` обязателен, иначе вызов упадёт.

   Ввести отдельный флаг `canInjectContentRealm` (хост дал изолированный мир) и использовать его
   только в `isContentRealm`; `registerScriptData` оставить строго на `userScriptsAPI`.
   **Это главная ловушка этапа**: если включить изоляцию одним общим флагом, регистрация
   «заранее» начнёт падать на `userScriptsAPI?.register`.

2. `src/injected/host-eval.js`: `hostEvalSupported(realm)` / `hostEval(code, realm)` — `ping`
   отдельного префикса на каждый мир (`lb-host-eval-*` для мира страницы, `lb-realm-*` для
   изолированного).

3. `src/injected/content/inject.js`: `injectPageSandbox` обобщить в `injectSandbox(data, realm)`.
   Для изолированного мира vault/opener-трюки не нужны (они защищают от враждебного
   same-origin opener в мире страницы) — там путь уже короче, как сейчас в ветке
   `hostEvalSupported()`.
4. `src/injected/content/index.js`: `invokeContent` (сейчас — вызов `VMInitInjection` в
   контент-мире) дополнить вариантом «через изолированный мир», выбор по `scr[INJECT_INTO]`.
5. `src/background/utils/preinject-prepare.js`: `isContentRealm` принимает и `userScripts`, и мир.
6. `src/injected/web/index.js`: `Plant` не снимает сеттер сразу, если транспорт асинхронный
   (эта ветка уже есть для моста хоста — переиспользовать).

Результат: скрипт с `@inject-into content` (и `@inject-into auto` на страницах, где мир страницы
непригоден) получает GM API, `@unwrap`, обёртку — но в изоляции, и его переменные не видны
странице.

### Этап 3. Подфреймы — **сделано (2026-12-01)**

> Исходный вопрос «надо ли это вообще» решился замером: обычный (same-process) фрейм уже был
> покрыт установкой на таргете страницы — в его документе мир появлялся сам. Не хватало только
> кросс-доменных фреймов, а это ровно то, что видит человек на живых сайтах (встраиваемые плееры,
> виджеты, оплата), так что оставлять их без изоляции смысла не было.

Что проверено на живом стенде (страница с двумя фреймами):

- same-origin фрейм — **не** отдельный CDP-таргет, `Page.addScriptToEvaluateOnNewDocument` на
  таргете страницы покрывает и его документ (в контекстах страницы два `lb-realm`);
- кросс-доменный фрейм (`example.com`) — отдельный таргет `type:"iframe"`, где мира не было;
- `Page.reload` в сессии фрейма не работает (`Command can only be executed on top-level targets`) —
  перезагружать надо страницу, поэтому проверка шла через `Page.reload` верхнего документа.

Как сделано (`src/webview.rs`):

- `Target.setAutoAttach {autoAttach, waitForDebuggerOnStart, flatten, filter:[{type:"iframe"}]}`:
  фрейм приходит **на паузе**, поэтому мир успевает появиться до документа, и контент-скрипт
  фрейма сразу находит свой мир — гонки, ради которой пришлось бы повторять `hello`, нет;
- на `Target.attachedToTarget` в сессии фрейма: `Page.enable` +
  `Page.addScriptToEvaluateOnNewDocument {source, worldName:"lb-realm"}` +
  `Runtime.runIfWaitingForDebugger` (всегда, иначе приостановленный таргет ничего не загрузит);
- команды в сессию идут через `ICoreWebView2_11::CallDevToolsProtocolMethodForSession`, поэтому
  `cdp_session()` отдельный, а `CdpHandler` получил `verbose`: вызовы на каждый фрейм не пишутся в
  лог, если всё хорошо (страница с рекламой иначе забивает его);
- `filter` оставляет только `iframe`: воркеры не приостанавливаются и мира не требуют.

В форке для этого не потребовалось **ни одной** правки: контент-скрипт и так работает во всех
фреймах (`allFrames`), а порядок обеспечивает пауза таргета.

Проверка (`tools/probes/frames-check.js`, `Frames probe` из `target/probe-site/frames-probe.user.js`):
метки `gm-ok:top`, `gm-ok:frame:/frames-child.html` и `gm-ok:frame:/` (на `example.com`) — во всех
трёх документах скрипт исполнился в мире (`host: object`), а собственный мир каждого документа
маркера не видит (`host: undefined`), `GM_info`/`GM_setValue` работают.

---

Ниже — исходные заметки этапа, они остаются верными как справка.

Сейчас на каждый скрипт в фрейме — round-trip через `PageBridge` (работает, проверено).
Для изолированного мира во фрейме:

- один и тот же процесс (same-process iframe): `Page.createIsolatedWorld {frameId}` на таргете
  страницы — по идее покрывается тем же соединением, требует проверки (в стенде оба фрейма были
  OOPIF, поэтому этот случай не проверен — первым делом его и мерить);
- OOPIF: `Target.getTargets` → `Target.attachToTarget {flatten:true}` →
  `CallDevToolsProtocolMethodForSession` (`Page.addScriptToEvaluateOnNewDocument` в сессии),
  повторно подписываться на новые iframe-таргеты. Хост уже получает `FrameCreated` для каждого
  фрейма (`webview.rs::PageBridge::adopt`) — это точка, где заводить сессию.

До этапа 3 во фреймах остаётся сегодняшний путь (мир страницы). Это осознанный компромисс:
top-документ получает изоляцию сразу.

### Этап 4. Убрать из моста всё, что не нужно — **сделано (2026-12-01)**

План обещал убрать `page_bridge` целиком, заменив `ExecuteScript` на `Runtime.evaluate` с
`contextId`. Замеры показали, что это не даёт того, что обещано, а один вывод оказался неверным:

- **`chrome.webview` в изолированном мире расширения нет** (в контент-скрипте `typeof
  chrome.webview === 'undefined'`, проверено на живой сборке). Значит запрос всё равно должен
  выносить код из мира страницы: мост как транспорт остаётся, убрать его нельзя.
- **Идентификация отправителя не нужна вообще**: сообщение из фрейма приходит на
  `FrameWebMessageReceived` этого фрейма (замер: `frame 1` — same-origin, `frame 2` — кросс-доменный
  `localhost`), а событие webview несёт только верхний документ. То есть `hello`, `top`,
  `window.__lbFrameId`, `routes` и опрос `identify()` — мёртвый код, и он ещё и исполнял
  `ExecuteScript` в чужих документах, пока искал нужный.
- **`Runtime.evaluate` не лучше `ExecuteScript`**: `ExecuteScript` на `ICoreWebView2Frame2` уже
  адресует нужный документ и не подчиняется CSP, а CDP-путь потребовал бы `Runtime.enable` на
  постоянной основе (живые консольные аргументы) плюс отслеживание контекстов ради same-process
  фреймов, у которых нет своей сессии. Больше механизмов за тот же результат.

Что сделано вместо этого: из `PageBridge` и `page_bridge.js` удалено всё, что существовало только
из-за недоверия к источнику сообщения (имя документа, `hello`, маршруты, поиск фрейма опросом,
сброс маршрутов при навигации). Отправитель теперь берётся из самого события, а исполнение и ответ
остались прежними (`ExecuteScript` + `PostWebMessageAsJson`).

Урок на будущее: «убрать мост целиком» невозможно, пока расширение не получит свой канал к хосту;
если это когда-нибудь понадобится, начинать надо не с CDP, а с вопроса «чем контент-скрипт может
постучаться в хост».

## 6. Риски и как их снимать

| Риск | Снятие |
|------|--------|
| WebView2 не пропускает `Page.addScriptToEvaluateOnNewDocument` через `CallDevToolsProtocolMethod` | этап 0; запасной путь — WS к `DevToolsActivePort` (проверено, что движок умеет) |
| Порядок: бутстрап мира vs контент-скрипт на document_start | `ping` синхронен (пункт 6), плюс `lb-realm-hello`; расширение ждёт (у VM уже есть ожидание до 3 с в `injectPageSandbox`) |
| Мир «пропадает» после навигации/пересоздания WebView2 | `addScriptToEvaluateOnNewDocument` живёт на таргет, документы новые, мир пересоздаётся сам (пункт 5); при пересоздании webview — поставить заново |
| Обновление WebView2/Edge меняет CDP | методы стабильные (`page`/`runtime` домены), но проверка «мир есть» должна быть на каждом документе, с откатом в мир страницы как сейчас |
| Утечка/лишняя память | один мир на документ, `Runtime` не включаем, скрипт снимается вместе с документом |
| Регрессия в `@inject-into page` | путь не трогается: мир страницы и `page_bridge.js` остаются как есть до этапа 4 |

## 7. Минимальный дифф (этапы 0–2)

LiteBrowser:
- `src/userscript_realm.js` — новый файл (бутстрап), `include_str!` рядом с `PAGE_BRIDGE`.
- `src/webview.rs` — установка мира (`Page.addScriptToEvaluateOnNewDocument`) + `cdp()` хелпер;
  `PageBridge` не меняется.
- `AGENTS.md` / `FUTURE_WORK.md` — обновить раздел про `@inject-into content`.

Fork (`E:\violentmonkey`, патч в `patches/violentmonkey-host-eval.patch` → новый хунк):
- `src/common/browser-scripts-api.js` — `canInjectContentRealm`, `relayToRealm` вместо
  `relayToPage` для content-режима.
- `src/injected/host-eval.js` — параметр «какой мир».
- `src/injected/content/inject.js` — `injectSandbox(data, realm)`.
- `src/injected/content/index.js` — выбор транспорта для content-режима.
- `src/background/utils/preinject-prepare.js` — `isContentRealm`.
- `src/injected/web/index.js` — `Plant` для асинхронного транспорта (ветка есть).

## 8. Как проверять руками

```
# мир существует в документе (два контекста с нужными именами)
node tools/cdp-eval.js <url-подстрока> tools/probes/expr-контексты.js   # Runtime.executionContextCreated
# эхо-проверка мира снаружи
node tools/probes/iso-realm.js
# настоящий контент-скрипт против мироздания CSP (контроль, что ограничение на месте)
node tools/probes/iso-csp-proof.js
# подфреймы/сессии
node tools/probes/iso-frames.js && node tools/probes/iso-oopif.js
```

В exe после этапа 2: поставить скрипт с `@inject-into content`, у которого `@run-at document-start`,
и убедиться, что (а) он выполнился, (б) `window.<его переменная>` из консоли страницы —
`undefined`, (в) GM API работает (`GM_info`, `GM_setValue`).
