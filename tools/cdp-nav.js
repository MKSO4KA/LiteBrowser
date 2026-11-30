// Navigate a DevTools target of the running LiteBrowser to a URL (keeps it inside the tab the
// browser already manages, unlike Target.createTarget which opens a separate WebView).
//
// usage: node tools/cdp-nav.js <url-substring> <url-to-open>
const fs = require('node:fs');
const path = require('node:path');

const [, , match, url] = process.argv;
if (!match || !url) {
  console.error('usage: node cdp-nav.js <url-substring> <url>');
  process.exit(2);
}

const portFile = path.join(process.env.LOCALAPPDATA, 'LiteBrowser', 'webview2', 'EBWebView', 'DevToolsActivePort');
const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = list.find((t) => t.type === 'page' && (t.url || '').includes(match));
  if (!target) {
    console.error('no page matching', match, '- have:', list.filter((t) => t.type === 'page').map((t) => t.url));
    process.exit(2);
  }
  console.error('navigating', target.url, '->', url);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url } }));
  await new Promise((r) => setTimeout(r, 1500));
  ws.close();
  const after = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .filter((t) => t.type === 'page').map((t) => t.url);
  console.log(after.join('\n'));
})();
