// Prints everything the extension's service worker logs for a number of seconds — the closest thing
// to a console WebView2 does not give us for an extension.
//
// usage: node tools/probes/sw-console.js [seconds]
const fs = require('node:fs');
const path = require('node:path');

const seconds = Number(process.argv[2] || 20);
const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = list.find((t) => t.type === 'service_worker' && (t.url || '').includes('sw.js'));
  if (!target) {
    console.log('no service worker target — open a tab first');
    process.exit(1);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
  let id = 0;
  ws.send(JSON.stringify({ id: ++id, method: 'Runtime.enable' }));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || [])
        .map((a) => (a.value !== undefined ? a.value : a.description || a.type))
        .join(' ');
      console.log(`[${msg.params.type}]`, text);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      console.log('[exception]', d.text, d.exception && d.exception.description);
    }
  });
  setTimeout(() => process.exit(0), seconds * 1000);
})();
