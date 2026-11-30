// Evaluate JavaScript inside a DevTools target of the running LiteBrowser — a page or, more
// usefully, an extension's service worker (WebView2 has no extension inspector of its own).
//
// usage: node tools/cdp-eval.js <url-substring> <file-with-expression>
//        prefix the substring with `=` to match a target's URL exactly, which is how to tell a
//        dashboard (`…/options/index.html`) from its settings tab (`…#settings/mcp`).
//
// `Runtime.evaluate` is used with awaitPromise, so the expression may be an async IIFE.
const fs = require('node:fs');
const path = require('node:path');

const [, , match, exprFile] = process.argv;
if (!match || !exprFile) {
  console.error('usage: node cdp-eval.js <url-substring> <expression-file>');
  process.exit(2);
}

// Chromium writes the port it picked (`--remote-debugging-port=0`) next to the profile.
const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
const expr = fs.readFileSync(exprFile, 'utf8');

const listTargets = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json());

/** A service worker goes idle within seconds, so wait for it instead of racing it. */
async function findTarget(seconds) {
  const exact = match.startsWith('=');
  const wanted = exact ? match.slice(1) : match;
  let targets = [];
  for (let i = 0; i < seconds * 4; i++) {
    targets = await listTargets();
    const found = targets.find((t) => (exact ? t.url === wanted : (t.url || '').includes(wanted)));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 250));
  }
  console.error('no target matching', match, '- have:', targets.map((t) => `${t.type} ${t.url}`));
  return null;
}

(async () => {
  const target = await findTarget(20);
  if (!target) process.exit(2);
  console.error('target:', target.type, target.url);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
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

  await send('Runtime.enable');
  const res = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    console.log('EXCEPTION:', JSON.stringify(res.exceptionDetails, null, 2).slice(0, 4000));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(res.result?.value ?? res.result, null, 2).slice(0, 8000));
  }
  ws.close();
})().catch((e) => {
  console.error('failed:', e.message);
  process.exit(1);
});
