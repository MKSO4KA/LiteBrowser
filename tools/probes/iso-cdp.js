// Probe: can the host create a CDP isolated world in this WebView2, and is `eval` allowed there?
//
// Answers, in one run, the two questions the user_findings note raises:
//   1. does WebView2 implement Page.createIsolatedWorld / Page.addScriptToEvaluateOnNewDocument
//      with worldName (so a world can exist before page scripts and be reused per document);
//   2. does a CDP-created world escape the Chrome 128+ isolated-world CSP that blocks `eval`
//      in an extension content script's world — otherwise there is no point moving there.
//
// Everything is read-only apart from a marker property, and the added script is removed again.
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

const out = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  console.log('targets:', targets.map((t) => `${t.type} ${t.url}`).join('\n         '));
  // A normal web page, not our own UI and not an extension page.
  const page = targets.find((t) => t.type === 'page' && /^https?:/.test(t.url));
  if (!page) throw new Error('no http(s) page target open');
  console.log('using:', page.url);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  const events = [];
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (!msg.id) { events.push(msg); return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${msg.method || ''} ${JSON.stringify(msg.error)}`));
    else p.resolve(msg.result);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  await send('Page.enable');
  await send('Runtime.enable');

  const tree = await send('Page.getFrameTree');
  out('frameTree', { id: tree.frameTree.frame.id, url: tree.frameTree.frame.url,
    children: (tree.frameTree.childFrames || []).map((c) => ({ id: c.frame.id, url: c.frame.url })) });
  const mainFrameId = tree.frameTree.frame.id;

  // 1. Create a world by hand and see what it lets us do.
  const world = await send('Page.createIsolatedWorld', {
    frameId: mainFrameId,
    worldName: 'lb-probe',
    grantUniveralAccess: true,
  });
  out('createIsolatedWorld -> executionContextId', world.executionContextId);

  const probe = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      contextId: world.executionContextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      return { threw: res.exceptionDetails.exception?.description?.split('\n')[0]
        || JSON.stringify(res.exceptionDetails).slice(0, 200) };
    }
    return res.result.value;
  };

  out('isolated: eval', await probe('eval("1+2")'));
  out('isolated: new Function', await probe('new Function("return 4+5")()'));
  out('isolated: window frozen?', await probe('Object.isFrozen(window)'));
  out('isolated: DOM reachable', await probe('document.body ? document.body.tagName : document.readyState'));
  out('isolated: location', await probe('location.href'));
  // Separate JS wrappers on one DOM: our marker must not be visible from the page realm.
  await probe('window.__lbProbeIso = 42; 1');
  out('isolated: sees chrome.runtime?', await probe('typeof chrome !== "undefined" && typeof chrome.runtime'));
  out('isolated: sees chrome.webview?', await probe('typeof chrome !== "undefined" ? typeof chrome.webview : "no chrome"'));
  const pageSide = await send('Runtime.evaluate', {
    expression: 'typeof window.__lbProbeIso', returnByValue: true,
  });
  out('page realm sees isolated marker (want "undefined")', pageSide.result.value);

  // 2. A world installed before any page script, reusing one worldName across documents.
  const added = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__lbProbeAdded = (window.__lbProbeAdded || 0) + 1;',
    worldName: 'lb-probe-boot',
  });
  out('addScriptToEvaluateOnNewDocument(worldName) -> identifier', added.identifier);
  const removed = await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: added.identifier }).catch((e) => e.message);
  out('removeScriptToEvaluateOnNewDocument', removed === undefined ? 'ok' : removed);

  // 3. Do the world's contexts show up as events (how a host would track them per frame)?
  const created = events.filter((e) => e.method === 'Runtime.executionContextCreated');
  out('executionContextCreated', created.map((e) => ({
    id: e.params.context.id,
    name: e.params.context.name,
    origin: e.params.context.origin,
    aux: e.params.context.auxData,
  })));

  // 4. Same-origin iframes of this document, if any, are separate frameIds in one target.
  out('childFrameIds', (tree.frameTree.childFrames || []).map((c) => c.frame.id));

  ws.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
