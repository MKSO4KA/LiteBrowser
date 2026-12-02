// Reports, for the page and every cross-site frame of it, what the realm world sees and what the
// document's own world sees: the marker proves the script ran there, the secret proves isolation.
// usage: node tools/probes/frames-check.js [url-substring]
const fs = require('node:fs');
const path = require('node:path');

const want = process.argv[2] || 'frames.html';
const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

const EXPR = 'JSON.stringify({page: document.documentElement && document.documentElement.getAttribute("data-lb-page"), content: document.documentElement && document.documentElement.getAttribute("data-lb-frames"), webview: typeof (window.chrome && window.chrome.webview), host: typeof window.__lbRealm, href: location.href})';

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').includes(want));
  if (!page) {
    console.error('no page with', want, 'have:', list.map((t) => `${t.type} ${t.url}`));
    process.exit(2);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', j, { once: true });
  });
  let lastId = 0;
  const pending = new Map();
  const contexts = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      return msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
    if (msg.method === 'Runtime.executionContextCreated') {
      const c = msg.params.context;
      contexts.push({ session: msg.sessionId || 'main', id: c.id, name: c.name || '(default)' });
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const report = async (label, sessionId) => {
    contexts.length = 0;
    try {
      await send('Runtime.enable', {}, sessionId);
    } catch (e) {
      console.log(`${label}: Runtime.enable failed: ${e.message}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
    const mine = contexts.filter((c) => c.session === (sessionId || 'main'));
    const realms = mine.filter((c) => c.name.startsWith('lb-realm'));
    const def = mine.find((c) => c.name === '(default)');
    console.log(`\n${label}  contexts: ${mine.map((c) => c.name).join(', ')}`);
    // A page target holds the top document and every same-process frame, so each realm is asked
    // separately: the one that answers is the document that realm belongs to.
    for (const realm of realms) {
      const res = await send('Runtime.evaluate', {
        expression: EXPR, contextId: realm.id, returnByValue: true,
      }, sessionId);
      console.log(`  realm      #${realm.id} ${res.result.value ?? JSON.stringify(res)}`);
    }
    for (const [tag, ctx] of [['page world', def]]) {
      if (!ctx) {
        console.log(`  ${tag.padEnd(10)} —`);
        continue;
      }
      const res = await send('Runtime.evaluate', { expression: EXPR, contextId: ctx.id, returnByValue: true }, sessionId);
      console.log(`  ${tag.padEnd(10)} ${res.result.value ?? JSON.stringify(res)}`);
    }
  };

  await report('top document');
  const { targetInfos } = await send('Target.getTargets');
  for (const t of targetInfos.filter((i) => i.type === 'iframe')) {
    let sessionId;
    try {
      ({ sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true }));
    } catch (e) {
      console.log(`\n${t.url}: attach failed: ${e.message}`);
      continue;
    }
    await report(`iframe ${t.url}`, sessionId);
    await send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
  ws.close();
})().catch((e) => {
  console.error('failed:', e.message);
  process.exit(1);
});
