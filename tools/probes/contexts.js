// Lists every JS context of a page (the page world and each isolated world) and evaluates the same
// probe in each, after a reload. This is the only way to see what a world the page cannot reach
// actually holds.
// usage: node tools/probes/contexts.js <url-substring> [seconds]
const fs = require('node:fs');
const path = require('node:path');

const [, , match, secondsArg] = process.argv;
const seconds = Number(secondsArg) || 10;
const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
const EXPR = 'JSON.stringify({'
  + 'realm: typeof window.__lbRealm,'
  + 'secret: typeof window.__lbSecret,'
  + 'probe: document.documentElement && document.documentElement.getAttribute("data-lb-probe"),'
  + 'origin: location.origin})';

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = list.find((t) => t.type === 'page' && (t.url || '').includes(match));
  if (!target) {
    console.error('no page matching', match, '- have:', list.filter((t) => t.type === 'page').map((t) => t.url));
    process.exit(2);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const contexts = new Map();
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const msgId = ++id;
    const onMessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== msgId) return;
      ws.removeEventListener('message', onMessage);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.executionContextCreated') {
      const c = msg.params.context;
      contexts.set(c.id, c);
    } else if (msg.method === 'Runtime.executionContextDestroyed') {
      contexts.delete(msg.params.executionContextId);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.reload', { ignoreCache: true });
  // The event loop keeps running inside this socket, so a plain timer is enough to let the worlds
  // appear and the scripts run.
  await new Promise((r) => setTimeout(r, seconds * 1000));
  console.log('contexts:', contexts.size);
  for (const [ctxId, ctx] of contexts) {
    let value;
    try {
      const res = await send('Runtime.evaluate', { expression: EXPR, contextId: ctxId, returnByValue: true });
      value = res.exceptionDetails ? `THREW ${res.exceptionDetails.text}` : res.result.value;
    } catch (e) {
      value = `ERR ${e.message}`;
    }
    console.log(`#${ctxId} name=${ctx.name || '-'} origin=${ctx.origin || '-'} ${value}`);
  }
  ws.close();
})().catch((e) => {
  console.error('failed:', e.message);
  process.exit(1);
});
