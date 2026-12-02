// Watches a page's console, including the isolated worlds, while the page reloads.
// usage: node tools/probes/watch-console.js <url-substring> [seconds]
const fs = require('node:fs');
const path = require('node:path');

const [, , match, secondsArg] = process.argv;
const seconds = Number(secondsArg) || 12;
const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = list.find((t) => t.type === 'page' && (t.url || '').includes(match));
  if (!target) {
    console.error('no page matching', match, '- have:', list.filter((t) => t.type === 'page').map((t) => t.url));
    process.exit(2);
  }
  console.error('watching', target.url);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const send = (method, params = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));
  const print = (tag, text) => console.log(`${tag} ${text}`.slice(0, 900));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.consoleAPICalled') {
      const args = (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      print(`[console.${msg.params.type}]`, args);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      print('[exception]', `${d.text} ${d.exception?.description || ''} @${d.url || ''}:${d.lineNumber}`);
    } else if (msg.method === 'Log.entryAdded') {
      print(`[log.${msg.params.entry.level}]`, `${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  send('Runtime.enable');
  send('Log.enable');
  send('Page.enable');
  send('Page.reload', { ignoreCache: true });
  await new Promise((r) => setTimeout(r, seconds * 1000));
  ws.close();
})().catch((e) => {
  console.error('failed:', e.message);
  process.exit(1);
});
