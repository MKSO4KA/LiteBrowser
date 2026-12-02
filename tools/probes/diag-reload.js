// Reload a page while every console message, exception and new execution context of the page and
// of the extension's service worker is printed. WebView2 has no extension inspector, so this is the
// only window into what a content script does.
//
// usage: node tools/probes/diag-reload.js <page-url-substring> [seconds]
const fs = require('node:fs');
const path = require('node:path');

const [, , match, secondsArg] = process.argv;
const seconds = Number(secondsArg || 6);
const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

const log = (...args) => console.log(...args);
const fmt = (v) => JSON.stringify(v);

(async () => {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let id = 0;
  const pending = new Map();
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId && { sessionId }) }));
    setTimeout(() => { pending.delete(msgId); reject(new Error(`timeout ${method}`)); }, 15000);
  });

  const contexts = new Map();
  const describe = (sessionId) => (sessionId ? `[${String(sessionId).slice(0, 6)}]` : '[br]');

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    const { method, params, sessionId } = msg;
    if (!params) return;
    if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context;
      contexts.set(`${sessionId}:${ctx.id}`, ctx);
      log(`${describe(sessionId)} context#${ctx.id} ${ctx.origin} name=${fmt(ctx.name)} aux=${fmt(ctx.auxData && ctx.auxData.type)}`);
    } else if (method === 'Runtime.consoleAPICalled') {
      const args = (params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type));
      log(`${describe(sessionId)} console.${params.type}: ${args.join(' ')}`);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = params.exceptionDetails || {};
      const ex = d.exception || {};
      log(`${describe(sessionId)} EXCEPTION ${ex.description || ex.value || d.text}`);
      if (d.stackTrace) log('   at', (d.stackTrace.callFrames || []).slice(0, 6).map((f) => `${f.functionName || '<anon>'}@${f.url}:${f.lineNumber}`).join(' | '));
    } else if (method === 'Log.entryAdded') {
      const e = params.entry;
      log(`${describe(sessionId)} log.${e.level}/${e.source}: ${e.text} ${e.url || ''}`);
    }
  });

  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').includes(match));
  if (!page) {
    log('no page target for', match, 'have:', list.map((t) => `${t.type} ${t.url}`));
    process.exit(2);
  }
  const pageSession = (await send('Target.attachToTarget', { targetId: page.id, flatten: true })).sessionId;
  log('page session', pageSession, page.url);

  const swTarget = list.find((t) => t.type === 'service_worker' && (t.url || '').includes('sw.js'));
  let swSession = null;
  if (swTarget) {
    swSession = (await send('Target.attachToTarget', { targetId: swTarget.id, flatten: true })).sessionId;
    log('sw session', swSession, swTarget.url);
    await send('Runtime.enable', {}, swSession).catch((e) => log('sw enable:', e.message));
  }

  await send('Runtime.enable', {}, pageSession).catch((e) => log('page enable:', e.message));
  await send('Log.enable', {}, pageSession).catch((e) => log('log enable:', e.message));
  await send('Page.enable', {}, pageSession).catch(() => {});
  await send('Network.enable', {}, pageSession).catch(() => {});

  await send('Page.reload', { ignoreCache: false }, pageSession).catch((e) => log('reload:', e.message));
  await new Promise((r) => setTimeout(r, seconds * 1000));

  const probe = await send('Runtime.evaluate', {
    expression: `({ attr: document.documentElement.dataset.vmE2e || null, title: document.title,
      scripts: Array.from(document.querySelectorAll('script')).map((s) => (s.src || s.textContent || '').slice(0, 80)) })`,
    returnByValue: true,
  }, pageSession).catch((e) => ({ error: e.message }));
  log('PROBE', fmt(probe.result ? probe.result.value : probe));
  ws.close();
})().catch((e) => {
  console.error('failed:', e.message);
  process.exit(1);
});
