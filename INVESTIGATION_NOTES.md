# Инвестигация: Violentmonkey "Allow User Scripts" в LiteBrowser

> **Исторический документ.** Черновик раскопок от **2026-11-30**. Это не описание текущего
> состояния: актуальные статусы и выводы перенесены в `docs/STATUS.md`. Ниже сохранены гипотезы,
> которые **не подтвердились** (например, `ICoreWebView2Profile7::SetPreference` для
> `extensions.settings.<id>.user_scripts_enabled`, правка `Preferences` до старта, автоклик по
> `chrome://extensions`) — включать `chrome.userScripts` в WebView2 так и не удалось, и форк
> работает без него. Упоминаний `.tmp-chromium/` и `.tmp-probe` в репозитории больше нет: выкачанные
> исходники Chromium не хранятся, проверочные скрипты лежат в `tools/probes/`.

## Проблема
Violentmonkey 2.50.0 установлен, в манифесте есть разрешение `userScripts`, но в рантайме `chrome.userScripts` недоступен (`hasUserScripts: false`). Появляется баннер: *"Please enable 'Allow User Scripts' in details for Violentmonkey in chrome://extensions and reload the tab"*. Без этого API MCP-мост не работает — `vm_scripts_list` и остальные `vm_*` инструменты возвращают таймаут.

---

## Что проверено

### 1. Установленное расширение
- Папка: `%LOCALAPPDATA%\LiteBrowser\extensions\jinjaccalgkegednnccohejagnlnfdag\`
- `manifest.json` — MV3, `permissions` содержит `"userScripts"`
- `Secure Preferences` профиля WebView2 — расширение загружено, `active_permissions.api` содержит `"userScripts"`
- `creation_flags: 38` (обычная установка, не forced)

### 2. Код Violentmonkey (клонирован в `E:\violentmonkey\`)
**Ключевой файл:** `src/common/browser-scripts-api.js`

```javascript
export const registerInjector = async (isInstall) => {
  let api;
  try {
    api = chrome.userScripts;  // ← Если undefined — ошибка
    if (isInstall || !(await api.getScripts({ ids: [INJECTED_API_ID] }))[0]?.js[0].file) {
      await Promise.all([
        api.configureWorld({...}),
        api.unregister().then(() => api.register([{...}])),
      ]);
    }
  } catch (err) {
    if (!api || /'userScripts\.\w+' is not available|No changes to loaded/.test(err.message)) {
      err = +navigator.userAgent.match(/chrom\D+(\d{3,})/i)?.[1] >= 138
        ? i18n('userScriptsPermissionNote')  // "Please enable 'Allow User Scripts'..."
        : i18n('userScriptsPermissionNoteOld'); // "Please enable 'Developer Mode'..."
    }
    if (isInstall) console.error(err);
    return err;
  }
};
```

**Локализация** (`_locales/en/messages.yml`):
```
userScriptsPermissionNote: "Please enable \"Allow User Scripts\" in details for Violentmonkey in chrome://extensions and reload the tab"
userScriptsPermissionNoteOld: "Please enable \"Developer Mode\" in chrome://extensions and reload the tab"
```

**Вывод:** Violentmonkey сам проверяет наличие `chrome.userScripts` при старте. Если API нет — показывает ошибку с инструкцией зайти в `chrome://extensions` и включить тумблер вручную.

### 3. WebView2 / Chromium — как включить программно
Искал в исходниках Chromium (`E:\LiteBrowser\.tmp-chromium\` — выкачанные `extension_prefs.cc/.h`, `developer_private_api.cc`, `_api_features.json`):
- Нет явного преференса типа `user_scripts_allowed` или `extensions.user_scripts_enabled`
- `chrome.userScripts` API появился в Chrome 135+, требует MV3 + разрешение `userScripts` в манифесте + **включённый тумблер "Allow User Scripts" на странице деталей расширения**

### 4. WebView2 API для управления преференсами
В `src/webview.rs` есть:
- `create_environment()` — принимает `browser_args` (командная строка Chromium)
- `options.set_are_browser_extensions_enabled(true)` — включает расширения в целом
- `ICoreWebView2Profile7` — профиль, через который можно ставить преференсы (`SetPreference`), но **имя преференса для userScripts не найдено**

Командной строки Chromium для этого тоже нет (пересмотрел известные списки switch'ей).

---

## Гипотезы решения

| Подход | Описание | Сложность |
|--------|----------|-----------|
| **1. Преференс профиля** | Найти имя префа (например `extensions.user_scripts_allowed_for_extensions` или похожий) и выставить через `ICoreWebView2Profile7.SetPreference()` после создания среды, до загрузки расширения | Нужно узнать точное имя префа |
| **2. Автоматизация chrome://extensions** | Открыть `chrome://extensions/?id=jinjaccalgkegednnccohejagnlnfdag` в скрытой вкладке, выполнить JS клик по тумблеру "Allow User Scripts" | Костыль, но гарантированно сработает |
| **3. Предустановленный профиль** | Подготовить профиль с уже включённой настройкой, скопировать в `webview_data` при первом запуске | Сложнее в поддержке |
| **4. WebView2 User Data Folder** | Найти, где в профиле хранится эта настройка (SQLite/JSON в `Default/`), пропатчить файл до запуска | Грязно, но может сработать |

---

## Что попробовать следующим (план)

1. **Найти точное имя преференса** — загрузить Chrome/Edge с тем же профилем, включить тумблер вручную, сделать дамп `Preferences`/`Secure Preferences` до/после, найти дельту
2. **Проверить `ICoreWebView2Profile7.SetPreference`** — добавить в `webview.rs` вызов после создания environment, передать найденное имя префа
3. **Если преф не найдётся** — реализовать вариант 2 (автоклик через `execute_js` на странице `chrome://extensions`)

---

## Файлы для правки (когда найдём решение)
- `src/webview.rs` — в `create_environment` callback или после `on_environment` в `app.rs`
- `src/app.rs` — `on_environment` → после `self.env = Some(env)` вызвать настройку профиля
- `src/config.rs` — возможно, добавить флаг в конфиг

---

## Полезные ссылки
- Violentmonkey source: `E:\violentmonkey\src\common\browser-scripts-api.js:22-45`
- WebView2 environment creation: `E:\LiteBrowser\src\webview.rs:311-335`
- App environment ready: `E:\LiteBrowser\src\app.rs:957-985`
- Extension install: `E:\LiteBrowser\src\crx.rs:70-95` (`install_violentmonkey`)

---

*Обновлено: 2026-11-30*