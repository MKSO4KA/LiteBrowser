// Probe v3: waits for a real tab, then checks whether arbitrary code can be executed in a
// tab's isolated world with only chrome.scripting (the VM content-realm replacement).
const REPORT_URL = 'http://127.0.0.1:47811/report';

async function report(tag, data) {
  const payload = JSON.stringify({ tag, data });
  for (let i = 0; i < 8; i++) {
    try {
      await fetch(REPORT_URL, { method: 'POST', body: payload });
      return;
    } catch (e) {
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitForTab(timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tabs = await chrome.tabs.query({});
      const ok = tabs.filter(t => /^https?:/.test(t.url || '') && !t.discarded);
      if (ok.length) return ok[0];
    } catch (e) { /* SW may be starting */ }
    await sleep(500);
  }
  return null;
}

const evalBootstrap = (code) => {
  try {
    return ['ok', String((0, eval)(code))];
  } catch (e) {
    return [`err:${e.name}`, String(e.message).slice(0, 160)];
  }
};

// chrome.scripting serializes `func`; if that goes through a plain .toString() lookup we can
// hand it any source text.
function spoofedFunc(source) {
  const fn = function () {};
  return new Proxy(fn, {
    get(target, key, receiver) {
      if (key === 'toString') return () => source;
      return Reflect.get(target, key, receiver);
    },
  });
}

async function inject(tabId, opts, name, data) {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId }, ...opts });
    data[name] = JSON.stringify(res?.map(r => r.result ?? r.error ?? null)).slice(0, 240);
  } catch (e) {
    data[name] = `err:${e.name}:${String(e.message).slice(0, 200)}`;
  }
}

async function runProbes() {
  const data = {};
  const tab = await waitForTab();
  data.tab = tab ? `${tab.id} ${tab.url}` : 'none';
  if (!tab) {
    await report('probe3', data);
    return;
  }
  await inject(tab.id, { func: (a) => a + 1, args: [41] }, 'funcValue', data);
  await inject(tab.id, { func: evalBootstrap, args: ['"EVALOK"'] }, 'evalIsolated', data);
  await inject(tab.id, { world: 'MAIN', func: evalBootstrap, args: ['"EVALOK"'] }, 'evalMain', data);
  await inject(tab.id, { func: () => [typeof chrome, typeof chrome.runtime, typeof chrome.runtime?.id] }, 'chromeInIsolated', data);
  await inject(tab.id, { func: spoofedFunc('function(){window.__spoofI=42;return "SPOOF-OK"}') }, 'spoofIsolated', data);
  await inject(tab.id, { world: 'MAIN', func: spoofedFunc('function(){window.__spoofM=42;return "SPOOF-MAIN-OK"}') }, 'spoofMain', data);
  await inject(tab.id, { func: () => [window.__spoofI, window.__spoofM] }, 'spoofSeen', data);
  // A page with no CSP at all, to see whether eval blocking comes from the page.
  try {
    const plain = await chrome.tabs.create({ url: 'https://example.com/', active: false });
    await sleep(3000);
    await inject(plain.id, { func: evalBootstrap, args: ['"EVALOK"'] }, 'plainEval', data);
    await chrome.tabs.remove(plain.id);
  } catch (e) {
    data.plainEval = `err:${String(e.message).slice(0, 120)}`;
  }
  await report('probe3', data);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.probe) report('content', msg);
});
runProbes();
