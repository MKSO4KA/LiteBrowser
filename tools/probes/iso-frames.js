// Probe 4: does the isolated-world bootstrap reach iframes, and how far can it?
//
// The page served at :65053 embeds two cross-origin iframes (github.com, google.com), which means
// out-of-process frames: separate CDP targets, not just separate frameIds. That is the hard case a
// plan has to answer, because a userscript runs in the frame its page lives in.
//
// Checked: whether Page.addScriptToEvaluateOnNewDocument(worldName) covers child frames of the same
// target; whether Page.createIsolatedWorld accepts a child frameId; whether an OOPIF appears as its
// own target; and whether Target.attachToTarget + a session can reach it from the same connection.
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
const SITE = '127.0.0.1:65053';
const WORLD = 'lb-frames-probe';
const BOOT = 'window.__lbBooted = document.readyState;';

const out = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

function connect(url) {
  const ws = new WebSocket(url);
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
  const ready = new Promise((resolve, reject) => {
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
  return { ws, ready, send, events };
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  console.log('all targets:', targets.map((t) => `${t.type} ${t.url}`).join('\n              '));
  const page = targets.find((t) => t.type === 'page' && t.url.includes(SITE));
  if (!page) throw new Error('test page is not open');

  const { ws, ready, send, events } = await connect(page.webSocketDebuggerUrl);
  await ready;
  await send('Page.enable');
  await send('Runtime.enable');

  const tree = await send('Page.getFrameTree');
  const kids = tree.frameTree.childFrames || [];
  out('frame tree children', kids.map((c) => ({ id: c.frame.id, url: c.frame.url })));

  // A. Does a world bootstrap installed on this target also run inside child frames?
  const added = await send('Page.addScriptToEvaluateOnNewDocument', { source: BOOT, worldName: WORLD });
  out('A. bootstrap identifier', added.identifier);
  await send('Page.reload');
  await new Promise((r) => setTimeout(r, 5000));

  const worlds = events
    .filter((e) => e.method === 'Runtime.executionContextCreated' && e.params.context.name === WORLD)
    .map((e) => ({ id: e.params.context.id, frameId: e.params.context.auxData?.frameId, origin: e.params.context.origin }));
  out('A. worlds created', worlds);
  out('A. distinct frames reached in this target', [...new Set(worlds.map((w) => w.frameId))]);

  // B. createIsolatedWorld on a child frameId of this target (same-process case).
  for (const kid of kids) {
    try {
      const w = await send('Page.createIsolatedWorld', { frameId: kid.frame.id, worldName: 'lb-frame-probe', grantUniveralAccess: true });
      const res = await send('Runtime.evaluate', { contextId: w.executionContextId, expression: 'location.href', returnByValue: true });
      out(`B. createIsolatedWorld ${kid.frame.id}`, { context: w.executionContextId, href: res.result.value });
    } catch (e) {
      out(`B. createIsolatedWorld ${kid.frame.id}`, 'FAILED ' + e.message.slice(0, 160));
    }
  }

  // C. Out-of-process frames: are they targets of their own, and can a session reach them?
  const iframeTargets = targets.filter((t) => t.type === 'iframe');
  out('C. iframe targets', iframeTargets.map((t) => ({ url: t.url, id: t.id })));

  for (const t of iframeTargets.slice(0, 1)) {
    const all = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const fresh = all.filter((x) => x.type === 'iframe');
    out('C. iframe targets now', fresh.map((x) => ({ url: x.url, id: x.id })));
    try {
      const res = await send('Target.attachToTarget', { targetId: t.id, flatten: true });
      out('C. attachToTarget', res);
      const sessionId = res.sessionId;
      const evalRes = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sessionId);
      out('C. evaluate in session', evalRes.result && evalRes.result.value);
    } catch (e) {
      out('C. attachToTarget', 'FAILED ' + e.message.slice(0, 300));
    }
  }

  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: added.identifier });
  console.log('bootstrap removed');
  ws.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
