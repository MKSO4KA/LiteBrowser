// Probe 2: the architecture test.
//
// Idea: the host installs ONE bootstrap into an isolated world (`Page.addScriptToEvaluateOnNewDocument`
// with `worldName`). That world is not an extension world, so it has no CSP of its own and `eval`
// works in it even where the page's policy forbids it. If the bootstrap can talk to the extension's
// content world by plain DOM events, then userscript code never has to travel through the host at
// all: no ExecuteScript round-trip, no frame routing in Rust, no page-realm exposure.
//
// Verified here:
//   A. the extension's own isolated world (`chrome.scripting`) cannot eval — the reason for all this;
//   B. a world created by `worldName` at document_start exists, runs before page scripts, and evals;
//   C. a DOM event fired by another world reaches the bootstrap, and its answer comes back;
//   D. the same worldName is reused on a second document, without a second world.
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

const MARK = '__lbProbe2';
const WORLD = 'lb-probe-realm';
const BOOTSTRAP = `
  // Stands in for the real bootstrap: eval what another world asks, answer by event.
  (() => {
    const w = window;
    if (w.${MARK}Seen) return;
    w.${MARK}Seen = 1;
    w.${MARK}ReadyState = document.readyState;
    w.${MARK}Eval = (() => { try { return String(eval('1+2')); } catch (e) { return 'BLOCKED: ' + e.message; } })();
    w.addEventListener('${MARK}-request', (evt) => {
      const d = evt.detail || {};
      let value, error = null;
      try { value = eval(d.code); } catch (e) { error = String((e && e.message) || e); }
      w.dispatchEvent(new CustomEvent(d.token, { detail: { value: value, error: error } }));
    }, true);
  })();
`;
// What the "extension" side sends: code that only makes sense in an isolated realm.
const CODE = `(() => {
  window.${MARK}LocalVar = 'in-isolated-world';
  return { local: window.${MARK}LocalVar, dom: document.title.slice(0, 20),
           pageSeesThis: undefined, evalOk: String(eval('40+2')) };
})()`;

const out = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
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
  return { ws, send, events };
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && /^https?:/.test(t.url));
  console.log('page:', page.url);
  const { ws, send, events } = await connect(page);
  await send('Page.enable');
  await send('Runtime.enable');

  const contextByName = (name) => events
    .filter((e) => e.method === 'Runtime.executionContextCreated' && e.params.context.name === name)
    .map((e) => e.params.context.id);

  const evaluateIn = async (contextId, expression) => {
    const res = await send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      return { threw: res.exceptionDetails.exception?.description?.split('\n')[0] || 'exception' };
    }
    return res.result.value;
  };

  // A. Does the extension's own world block eval?
  const extWorld = events.find((e) => e.method === 'Runtime.executionContextCreated'
    && e.params.context.auxData?.type === 'isolated'
    && /^chrome-extension:/.test(e.params.context.origin));
  if (extWorld) {
    out('A. extension world name', extWorld.params.context.name);
    out('A. extension world eval', await evaluateIn(extWorld.params.context.id, 'eval("1+1")'));
    out('A. extension world new Function', await evaluateIn(extWorld.params.context.id, 'new Function("return 1")()'));
  } else {
    out('A. extension world', 'none on this page');
  }

  // B. Install the realm bootstrap, then load a fresh document.
  const added = await send('Page.addScriptToEvaluateOnNewDocument', { source: BOOTSTRAP, worldName: WORLD });
  out('B. installed identifier', added.identifier);
  await send('Page.reload', { ignoreCache: false });
  await new Promise((r) => setTimeout(r, 3000));

  const worldIds = contextByName(WORLD);
  out('B. worlds named ' + WORLD, worldIds);
  if (!worldIds.length) throw new Error('bootstrap world did not appear after reload');
  const worldId = worldIds[worldIds.length - 1];
  out('B. readyState at bootstrap', await evaluateIn(worldId, `window.${MARK}ReadyState`));
  out('B. eval at bootstrap', await evaluateIn(worldId, `window.${MARK}Eval`));

  // C. The "extension" side talks to that world by DOM events. Dispatch from the page realm (as a
  //    stand-in for any other world) and take the answer on a later task.
  const answer = await send('Runtime.evaluate', {
    expression: `
      new Promise((resolve) => {
        const token = '${MARK}-answer';
        window.addEventListener(token, (evt) => resolve(evt.detail), { once: true, capture: true });
        window.dispatchEvent(new CustomEvent('${MARK}-request', {
          detail: { token, code: ${JSON.stringify(CODE)} },
        }));
        setTimeout(() => resolve({ timeout: true }), 3000);
      })`,
    awaitPromise: true,
    returnByValue: true,
  });
  out('C. answer', answer.result.value);
  out('C. page realm sees the isolated var (want "undefined")',
    (await send('Runtime.evaluate', { expression: `typeof window.${MARK}LocalVar`, returnByValue: true })).result.value);

  // D. Second document, same world name: one world, a fresh realm, no duplicate bootstrap.
  await send('Page.reload', { ignoreCache: false });
  await new Promise((r) => setTimeout(r, 3000));
  out('D. worlds after second load', contextByName(WORLD).length);
  const newest = contextByName(WORLD).pop();
  out('D. new realm still evals', await evaluateIn(newest, `window.${MARK}Eval`));

  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: added.identifier });
  console.log('removed the bootstrap again');
  ws.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
