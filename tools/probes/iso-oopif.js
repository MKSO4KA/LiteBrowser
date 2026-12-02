// Probe 5: can a single CDP connection drive an out-of-process iframe (OOPIF) through a session?
//
// The isolated-world bootstrap installed on the page target only reached the top document: an OOPIF
// is a target of its own. A host that wants a userscript realm inside a cross-origin frame therefore
// needs a session. /json/list hands out target ids that do not survive between calls, so this uses
// Target.getTargets on the live connection, then Target.attachToTarget(flatten) and a session-scoped
// Runtime.evaluate / Page.createIsolatedWorld.
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
const SITE = '127.0.0.1:65053';
const WORLD = 'lb-oopif-probe';

const out = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && t.url.includes(SITE));
  if (!page) throw new Error('test page is not open');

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
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    const msg = { id: msgId, method, params };
    if (sessionId) msg.sessionId = sessionId;
    ws.send(JSON.stringify(msg));
  });

  await send('Target.setDiscoverTargets', { discover: true }).catch((e) => out('setDiscoverTargets', e.message));
  let list;
  try {
    list = await send('Target.getTargets');
  } catch (e) {
    out('Target.getTargets', 'FAILED ' + e.message);
    return ws.close();
  }
  out('Target.getTargets', list.targetInfos.map((t) => ({ id: t.targetId, type: t.type, url: t.url })));

  const oopif = list.targetInfos.find((t) => t.type === 'iframe' && /github\.com/.test(t.url))
    || list.targetInfos.find((t) => t.type === 'iframe');
  if (!oopif) { out('oopif', 'none'); return ws.close(); }
  out('chosen target', { id: oopif.targetId, url: oopif.url, type: oopif.type });

  let sessionId;
  try {
    ({ sessionId } = await send('Target.attachToTarget', { targetId: oopif.targetId, flatten: true }));
    out('attachToTarget', sessionId);
  } catch (e) {
    out('attachToTarget', 'FAILED ' + e.message);
    return ws.close();
  }

  try {
    const href = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sessionId);
    out('session evaluate', href.result && href.result.value);
  } catch (e) {
    out('session evaluate', 'FAILED ' + e.message);
  }

  try {
    const tree = await send('Page.getFrameTree', {}, sessionId);
    const world = await send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id, worldName: WORLD, grantUniveralAccess: true,
    }, sessionId);
    const probe = async (expression) => (await send('Runtime.evaluate', {
      contextId: world.executionContextId, expression, returnByValue: true,
    }, sessionId)).result.value;
    out('session isolated world', world.executionContextId);
    out('session isolated eval', await probe('eval("1+1")'));
    out('session isolated DOM', await probe('document.body && document.body.tagName'));
    out('session isolated marker', await probe('window.__lb = 1; typeof window.__lb'));
  } catch (e) {
    out('session isolated world', 'FAILED ' + e.message.slice(0, 300));
  }

  ws.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
