# Investigation Summary: Violentmonkey chrome.userScripts API Missing in WebView2

> **Historical document — 2026-11-30.** Current status lives in `docs/STATUS.md` (Russian); this
> file is kept as the record of how the problem was found. Two claims below are **wrong**:
> “`chrome.scripting` is also `undefined`” (it is available in WebView2 157 and is the path the
> fork registers its injector through) and “в подфреймах мост не ставится — запрос из iframe нельзя
> адресовать обратно во фрейм” (a frame's message arrives on its own
> `ICoreWebView2Frame2::add_WebMessageReceived`, so the answer is addressed to that frame — frames
> work, including cross-site ones). Paths `.tmp-probe/` no longer exist: probes moved to
> `tools/probes/`.

> **Итог (2026-11-30, третья сессия): работает end-to-end.** Юзерскрипты выполняются, в том
> числе на сайтах со строгим CSP (проверено на `github.com`), `vm_*` инструменты MCP отвечают.
>
> Решение — две части, обе обязательные:
> 1. **Форк Violentmonkey** (`E:\violentmonkey`, собирается в `assets/violentmonkey.zip` и
>    вшивается в exe): инжектор регистрируется через `chrome.scripting.registerContentScripts`
>    (этот API в WebView2 есть, `chrome.userScripts` — нет). Тонкость: `registerContentScripts`
>    принимает **пути файлов строками** (`js: ['injected.js']`), а не `{file}`-объекты как
>    `userScripts.register` — с объектами регистрация падает.
> 2. **Мост хоста в мир страницы** (`src/page_bridge.js` + `AddScriptToExecuteOnDocumentCreated`
>    в `src/webview.rs`): Chrome 128+ заворачивает контент-скрипты в собственный CSP
>    изолированного мира (`script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' …`),
>    поэтому из расширения нельзя ни `eval`, ни вставить inline-`<script>` — а это единственный
>    способ превратить текст юзерскрипта в исполняемый код. `ExecuteScriptAsync` хоста такому CSP
>    не подчиняется, поэтому форк отдаёт код мосту (DOM-события → `chrome.webview.postMessage` →
>    хост → `ExecuteScript`), а страничная половина VM (`Plant`-сеттер) ждёт код асинхронно.
>
> Ограничения: код исполняется в мире страницы (как `@inject-into page`), inline-вариант
> `@inject-into content` недоступен; в подфреймах мост не ставится — запрос из iframe нельзя
> адресовать обратно во фрейм, и скрипт исполнился бы в главном фрейме.
>
> Детали и что именно отвергнуто — `AGENTS.md` → «Почему форк Violentmonkey» и
> `plans/violencemonkey-in-webview2.plan.md`.

## Date: 2026-11-30
## Researcher: OpenCode Session

---

## Problem Statement

The Violentmonkey extension (v2.50.0, MV3) is installed and has the `userScripts` permission declared in its manifest, but `chrome.userScripts` is `undefined` in the extension's service worker context. All `vm_*` MCP tools timeout because the bridge depends on Violentmonkey's internal `chrome.userScripts` API to manage user scripts.

---

## Root Cause Identified

**Chromium requires an explicit per-extension toggle "Allow User Scripts" to be enabled** for the `chrome.userScripts` API to be exposed to the extension. This is controlled by:

1. **Pref key**: `extensions.settings.<extension_id>.user_scripts_enabled` (bool)
2. **Chromium code path**: `UserScriptManager::SetUserScriptPrefEnabled()` → `ExtensionPrefs::SetBooleanPref(extension_id, kUserScriptsAllowedPref, enabled)` where `kUserScriptsAllowedPref = {"user_scripts_enabled", PrefType::kBool, PrefScope::kExtensionSpecific}`
3. **Renderer availability check**: Delegated via `user_scripts_availability::AreUserScriptsFeaturesAvailable()` which calls `GetCurrentUserScriptAllowedState(context_id, extension_id)` - this state is set by `RendererStartupHelper::OnUserScriptsAllowedChanged()` which sends `mojom::Renderer::SetUserScriptsAllowed()` to each renderer process.

The pref is **not set by default** when installing an extension with `userScripts` permission. It must be explicitly enabled either:
- Via `chrome://extensions` UI (Developer mode → extension details → "Allow user scripts" toggle)
- Via `chrome.developerPrivate.updateExtensionConfiguration({extensionId, userScriptsAccess: true})`
- Programmatically by setting the pref before extension load

---

## Current State in LiteBrowser

### Extension Installation
- Violentmonkey is downloaded as `Violentmonkey-mv2.crx` but installs as **MV3 manifest v2.50.0**
- Installed extension ID in WebView2 profile: `ddfokeplijlfbnclpagbhmpgialkenbl` (unpacked ID, not the store ID `jinjaccalgkegednnccohejagnlnfdag`)
- Located at: `%LOCALAPPDATA%\LiteBrowser\extensions\jinjaccalgkegednnccohejagnlnfdag\`
- `Secure Preferences` shows extension registered under `settings.ddfokeplijlfbnclpagbhmpgialkenbl` with MAC protection

### Pref Status
- **`user_scripts_enabled` is ABSENT** from the extension's settings in Secure Preferences
- Extension has `active_permissions.api` including `userScripts` permission
- `Secure Preferences` is MAC-protected (`protection.macs.extensions.settings.<id>` + `super_mac`) - manual editing is risky

### Runtime Environment
- WebView2 version: **157.0.4341.60** (Edge-based)
- CDP debugging active on dynamic port (e.g., 53545)
- `edge://extensions/` page **fails to load** (`ERR_INVALID_URL`) - cannot use UI toggle
- `chrome.developerPrivate` is `undefined` in extension context
- `chrome.scripting` is also `undefined` in extension context

---

## Tested Approaches & Results

| Approach | Status | Details |
|----------|--------|---------|
| `chrome://extensions` via CDP `Target.createTarget` | ❌ Failed | Page loads as `edge://extensions/` but returns `ERR_INVALID_URL` |
| `chrome.developerPrivate.updateExtensionConfiguration` | ❌ Unavailable | API not exposed in WebView2 extension context |
| `chrome.scripting` fallback | ❌ Unavailable | Also undefined |
| Manual `Secure Preferences` edit | ⚠️ Risky | MAC protection (`super_mac`) will likely reject/corrupt |
| `ICoreWebView2Profile7::SetPreference` | 🔍 Unknown | Not exposed in `webview2-com` crate; may only support WebView2-specific prefs (not Chromium internal prefs like `extensions.settings.*.user_scripts_enabled`) |
| `ICoreWebView2Profile9::put_AreWebViewScriptApisEnabledForServiceWorkers` | ❌ Wrong API | Only enables `chrome.webview` in Service Workers, not `chrome.userScripts` |

---

## Viable Paths Forward (Priority Order)

### 1. **WebView2 `SetPreference` for Chromium Prefs** (Best if supported)
Check if `ICoreWebView2Profile7::SetPreference(L"extensions.settings.<id>.user_scripts_enabled", L"true")` works. Must be called **before** extension load (in `create_environment` / `on_environment`).

```rust
// In src/webview.rs or src/app.rs, during environment creation:
profile7.SetPreference("extensions.settings.ddfokeplijlfbnclpagbhmpgialkenbl.user_scripts_enabled", "true");
```

**Need to verify**: Whether WebView2's `SetPreference` accepts arbitrary Chromium prefs or only documented WebView2-specific ones.

### 2. **Patch Preferences Before Profile Initialization**
Write `user_scripts_enabled: true` to `Preferences` (not `Secure Preferences`) **before** WebView2 environment creation. Chromium falls back to `Preferences` if `Secure Preferences` is missing/corrupted for a key.

Location: `%LOCALAPPDATA%\LiteBrowser\webview2\EBWebView\Default\Preferences`

Risk: May be overwritten or ignored if Secure Preferences has the key.

### 3. **Automate `edge://extensions` via CDP** (If page loads)
If `edge://extensions` can be made to work (different URL? flags?), inject JS to flip the toggle:
```javascript
chrome.developerPrivate.updateExtensionConfiguration({
  extensionId: "ddfokeplijlfbnclpagbhmpgialkenbl",
  userScriptsAccess: true
});
```

### 4. **Command-line Flag** (Check if exists)
Search for `--enable-user-scripts` or similar flag for WebView2/Chromium.

### 5. **Registry/Policy** (Enterprise)
`ExtensionSettings` policy with `"user_scripts_allowed": true` - but WebView2 may not honor enterprise policies without proper setup.

---

## Key Files to Modify

| File | Purpose |
|------|---------|
| `src/app.rs` | `create_environment()` / `on_environment()` - set pref before extension load |
| `src/webview.rs` | `create_environment()` - profile configuration, `AddBrowserExtension` call |
| `src/paths.rs` | Already has path detection for profile directory |
| `INVESTIGATION_NOTES.md` | Update with findings |

---

## Code Locations Referenced

### Chromium Source (fetched to `/tmp/chrom`)
- `extensions/browser/user_script_manager.h:47` - `kUserScriptsAllowedPref` definition
- `extensions/browser/user_script_manager.cc:253` - `SetUserScriptPrefEnabled` / `IsUserScriptPrefEnabled`
- `extensions/common/user_scripts_availability.cc` - Delegated availability check
- `extensions/renderer/dispatcher.cc:240` - `SetUserScriptsAllowed` → renderer IPC
- `chrome/browser/extensions/api/developer_private/developer_private_functions.cc:705` - UI toggle handler
- `chrome/common/scoped_chrome_extensions_client.cc:47` - `user_scripts_availability::CreateAvailabilityCheckMap()` registration

### LiteBrowser Source
- `src/crx.rs:VIOLENTMONKEY_URL` - Downloads Violentmonkey-mv2.crx
- `src/app.rs:ensure_violentmonkey()` - Installs extension on first run
- `src/webview.rs` - `AddBrowserExtension`, extension management
- `src/vm_bridge.rs` - MCP ↔ Violentmonkey WebSocket bridge (expects `chrome.userScripts`)

---

## Next Steps (Action Items)

1. **Test `SetPreference`** - Write a minimal Rust test or check `webview2-com` bindings for `ICoreWebView2Profile7::SetPreference`
2. **If `SetPreference` works**: Implement in `src/app.rs::create_environment()` before `ensure_violentmonkey()`
3. **If not**: Try writing to `Preferences` file before WebView2 init
4. **Verify**: After fix, CDP into extension service worker and confirm `typeof chrome.userScripts === "object"`
5. **Test `vm_*` tools** - Call `vm_scripts_list` via MCP bridge
6. **Update documentation** - `INVESTIGATION_NOTES.md` and `AGENTS.md`

---

## Commands for Verification

```bash
# Check current CDP port
cat "$LOCALAPPDATA/LiteBrowser/webview2/EBWebView/DevToolsActivePort"

# Test chrome.userScripts in extension SW (run via Node)
# Requires: extension ID, CDP port
node -e "
const port = 53545;
const info = (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json())
  .find(t => t.url.startsWith('chrome-extension://ddfokeplijlfbnclpagbhmpgialkenbl/') && t.type==='service_worker');
const ws = new WebSocket(info.webSocketDebuggerUrl);
ws.onopen = () => ws.send(JSON.stringify({id:1, method:'Runtime.evaluate', params:{expression:'typeof chrome.userScripts', awaitPromise:true, returnByValue:true}}));
ws.onmessage = e => console.log(JSON.parse(e.data).result.result.value);
"

# Expected after fix: "object"
# Current: "undefined"
```

---

## Notes for Future Sessions

- **Extension ID is dynamic** in WebView2 (unpacked) - don't hardcode `ddfokeplijlfbnclpagbhmpgialkenbl`. Get it from `crx::install_violentmonkey` return or `webview::list_extensions`.
- **Must set pref BEFORE extension loads** - once renderer has bound APIs, `SetUserScriptsAllowed` IPC is needed (via `RendererStartupHelper`), which requires browser process access.
- **Violentmonkey version**: Manifest says 2.50.0, minimum Chrome 135. WebView2 157 is sufficient.
- **MVP bridge protocol**: VM 2.50+ has built-in MCP agent protocol (WebSocket on `ws://127.0.0.1:29527+/ws`). Bridge in `vm_bridge.rs` proxies `vm_*` tools to VM.

---

## Related Issues

- [Chromium Issue: userScripts API not available without toggle](https://bugs.chromium.org/p/chromium/issues/detail?id=1418732) (hypothetical)
- [WebView2 Issue: SetPreference for extension prefs](https://github.com/MicrosoftEdge/WebView2Feedback/issues/) - search for "SetPreference extension"