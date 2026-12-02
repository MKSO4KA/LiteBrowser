// Probe 10: does the HOST-installed realm work end to end?
//
// Same checks as iso-realm-selfhost.js, but with nothing installed by this script: the `lb-realm`
// world has to come from the running LiteBrowser build itself. That makes it the test of the Rust
// side — `CallDevToolsProtocolMethod("Page.addScriptToEvaluateOnNewDocument")` — and of the
// bootstrap in one run.
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
const WORLD = 'lb-realm';

const out = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && /^https?:/.test(t.url));
  if (!page) throw new Error('no http(s) page open — open any site in the browser first');
  console.log('page:', page.url);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  const events = [];
  let id = 0;
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (!msg.id) { events.push(msg); return; }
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

  await send('Page.enable');
  await send('Runtime.enable');

  const findRealm = () => events.filter((e) => e.method === 'Runtime.executionContextCreated'
    && e.params.context.name === WORLD).pop();

  let realm = findRealm();
  if (!realm) {
    // The document was loaded before this build started: one reload is enough, the host installs
    // the realm for every document it creates from now on.
    await send('Page.reload');
    await new Promise((r) => setTimeout(r, 3000));
    realm = findRealm();
  }
  if (!realm) {
    out('A. realm world', 'MISSING — the host did not install it (see the LiteBrowser log)');
    process.exitCode = 1;
    return ws.close();
  }
  const realmId = realm.params.context.id;
  out('A. realm world', { id: realmId, frameId: realm.params.context.auxData?.frameId });

  const inRealm = async (expression) => {
    const res = await send('Runtime.evaluate', { contextId: realmId, expression, returnByValue: true });
    if (res.exceptionDetails) return { threw: res.exceptionDetails.exception?.description?.split('\n')[0] };
    return res.result.value;
  };
  const inPage = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) return { threw: res.exceptionDetails.exception?.description?.split('\n')[0] };
    return res.result.value;
  };

  out('A. realm marker', await inRealm('typeof window.__lbRealm'));
  out('A. eval in realm (page CSP does not apply)', await inRealm('eval("10+5")'));
  out('A. page blind to realm globals', await inPage('typeof window.__lbRealm'));

  out('B. ping answered synchronously', await inPage(`
    (() => {
      let kind = null;
      const on = (e) => { kind = e.detail && e.detail.kind; };
      window.addEventListener('lb-realm-pong', on, true);
      window.dispatchEvent(new CustomEvent('lb-realm-ping'));
      window.removeEventListener('lb-realm-pong', on, true);
      return kind;
    })()`));

  const token = await inPage(`
    (() => {
      let t = null;
      const on = (e) => { t = e.detail && e.detail.token; };
      window.addEventListener('lb-realm-token', on, true);
      window.dispatchEvent(new CustomEvent('lb-realm-hello'));
      window.removeEventListener('lb-realm-token', on, true);
      return t;
    })()`);
  out('C. token issued at document_start', token ? token.length + ' hex chars' : 'MISSING');

  out('C. second hello gets nothing', await inPage(`
    (() => {
      let t = null;
      const on = (e) => { t = e.detail && e.detail.token; };
      window.addEventListener('lb-realm-token', on, true);
      window.dispatchEvent(new CustomEvent('lb-realm-hello'));
      window.removeEventListener('lb-realm-token', on, true);
      return t;
    })()`));

  out('C. authenticated eval', await inPage(`
    new Promise((resolve) => {
      const id = 'r1';
      const on = (e) => { if (e.detail && e.detail.token === id) resolve({ value: e.detail.value, error: e.detail.error }); };
      window.addEventListener('lb-realm-done', on, true);
      window.dispatchEvent(new CustomEvent('lb-realm-eval', {
        detail: { token: id, auth: ${JSON.stringify(token)},
          code: '(window.__ranInRealm = 1, document.documentElement.dataset.lbRealmProbe = "yes", 6*7)' },
      }));
      setTimeout(() => resolve('timeout'), 2000);
    })`));
  out('C. realm touched the DOM', await inRealm('document.documentElement.dataset.lbRealmProbe'));
  out('C. page never sees the realm global', await inPage('typeof window.__ranInRealm'));

  out('D. spoof without the token refused', await inPage(`
    new Promise((resolve) => {
      const id = 'r2';
      let denied = null;
      window.addEventListener('lb-realm-denied', (e) => { if (e.detail && e.detail.token === id) denied = e.detail.reason; }, true);
      window.addEventListener('lb-realm-done', () => resolve('RAN (bad)'), true);
      window.dispatchEvent(new CustomEvent('lb-realm-eval', {
        detail: { token: id, auth: 'guessed', code: 'window.__spoofed = 1' },
      }));
      setTimeout(() => resolve({ denied }), 500);
    })`));
  out('D. spoofed code never ran', await inRealm('typeof window.__spoofed'));

  out('E. a throw comes back as text', await inPage(`
    new Promise((resolve) => {
      const id = 'r3';
      window.addEventListener('lb-realm-done', (e) => { if (e.detail && e.detail.token === id) resolve(e.detail.error); }, true);
      window.dispatchEvent(new CustomEvent('lb-realm-eval', {
        detail: { token: id, auth: ${JSON.stringify(token)}, code: 'throw new Error("boom")' },
      }));
      setTimeout(() => resolve('timeout'), 2000);
    })`));

  ws.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
