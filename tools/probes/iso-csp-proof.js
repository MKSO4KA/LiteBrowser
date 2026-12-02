// Probe 3: is the extension's own isolated world really unable to eval?
//
// `Runtime.evaluate` on a context is how DevTools runs code, and DevTools bypasses CSP — so
// evaluating `eval("1+1")` through it proves nothing. A real content script does not run that way:
// `chrome.scripting.executeScript` injects a genuine content script through the normal path. So ask
// the extension's service worker to inject a function that tries `eval`, and read back its verdict.
//
// Also asks whether the SW itself can eval (it is where Violentmonkey builds the page bundle).
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

const EXPR = `(async () => {
  const tabs = await chrome.tabs.query({ url: '*://github.com/*' });
  const tab = tabs[0];
  const out = { tabId: tab && tab.id, sw: {}, content: {} };
  try { out.sw.eval = String(eval('1+1')); } catch (e) { out.sw.eval = 'BLOCKED: ' + e.message; }
  try { out.sw.fn = String(new Function('return 2')()); } catch (e) { out.sw.fn = 'BLOCKED: ' + e.message; }
  if (!tab) return out;
  out.content.hasUserScripts = typeof chrome.userScripts;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const r = {};
        try { r.eval = String(eval('1+1')); } catch (e) { r.eval = 'BLOCKED: ' + e.message; }
        try { r.fn = String(new Function('return 2')()); } catch (e) { r.fn = 'BLOCKED: ' + e.message; }
        r.cspMeta = [...document.querySelectorAll('meta[http-equiv], meta')].length;
        return r;
      },
    });
    out.content = res.result;
  } catch (e) { out.content.error = e.message; }
  return out;
})()`;

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const sw = targets.find((t) => t.type === 'service_worker' && /\/sw\.js$/.test(t.url));
  if (!sw) throw new Error('no extension service worker target');
  console.log('sw:', sw.url);

  const ws = new WebSocket(sw.webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
    else p.resolve(msg.result);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
  const res = await send('Runtime.evaluate', { expression: EXPR, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    console.error('EXCEPTION:', JSON.stringify(res.exceptionDetails).slice(0, 1500));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(res.result.value, null, 2));
  }
  ws.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
