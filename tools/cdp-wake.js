// Wake the extensions' service workers by reloading every open page (a content script messages its
// background on document start), so `cdp-eval.js` finds the worker in /json/list.
//
// usage: node tools/cdp-wake.js
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

const list = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json());

function reload(target) {
  return new Promise((resolve) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    const done = (why) => { try { ws.close(); } catch (e) { /* already closed */ } resolve(why); };
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Page.reload', params: { ignoreCache: false } }));
      setTimeout(() => done('reloaded'), 500);
    });
    ws.addEventListener('error', () => done('error'));
  });
}

(async () => {
  const pages = (await list()).filter((t) => t.type === 'page');
  console.error('pages:', pages.map((t) => t.url).join(', ') || 'none');
  await Promise.all(pages.map(reload));
  for (let i = 0; i < 40; i++) {
    const workers = (await list()).filter((t) => t.type === 'service_worker');
    if (workers.length) {
      console.log(workers.map((w) => w.url).join('\n'));
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log('no service worker woke up');
})();
