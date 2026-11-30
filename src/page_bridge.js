// Runs in the page's own JavaScript world, installed by the host before any page script.
//
// Chrome 128+ wraps a content script's isolated world in a CSP of its own (`script-src 'self'
// 'wasm-unsafe-eval' 'inline-speculation-rules'`), so an extension there can neither `eval` nor
// insert an inline <script>: Violentmonkey could not run a userscript at all without the
// `chrome.userScripts` toggle, which WebView2 has no UI to turn on. The host, on the other hand,
// can evaluate code in the page through `ExecuteScriptAsync`, and that evaluation is not subject to
// the page's CSP. This bridge is the way in: it relays the extension's page-realm code to the host
// over DOM events and WebView2 messaging, and the host runs it.
//
// The extension detects the bridge with a ping and gets a synchronous answer, because a DOM event
// dispatch runs its listeners before it returns.
(() => {
  // A subframe's request cannot be routed back to that frame: WebView2 reports a message from one
  // webview, not the frame it came from, and evaluating it in the main frame would run a script in
  // the wrong place. Frames keep the unbridged path instead, which fails on a strict CSP only.
  if (window !== window.top) return;
  const wv = window.chrome && window.chrome.webview;
  if (!wv || typeof wv.postMessage !== 'function' || typeof wv.addEventListener !== 'function') return;

  const PING = 'lb-host-eval-ping';
  const PONG = 'lb-host-eval-pong';
  const REQUEST = 'lb-host-eval';
  const RESPONSE = 'lb-host-eval-done';

  const reply = (token, error) => {
    window.dispatchEvent(new CustomEvent(RESPONSE, { detail: { token, error: error || null } }));
  };

  // The host's answer to a request: the code ran, or it could not.
  wv.addEventListener('message', (evt) => {
    const msg = evt ? evt.data : null;
    if (!msg || msg.lb !== 'eval-done') return;
    reply(msg.token, msg.error);
  });

  window.addEventListener(PING, () => {
    window.dispatchEvent(new CustomEvent(PONG));
  }, true);

  window.addEventListener(REQUEST, (evt) => {
    const detail = evt ? evt.detail : null;
    if (!detail || typeof detail.code !== 'string') return;
    try {
      wv.postMessage(JSON.stringify({ lb: 'eval', token: detail.token, code: detail.code }));
    } catch (e) {
      reply(detail.token, String((e && e.message) || e));
    }
  }, true);
})();
