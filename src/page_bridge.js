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
//
// A userscript runs in the frame its page lives in, so this file runs in every frame and names
// itself: WebView2 reports that a message came from this webview, not from which frame, so the
// host finds the frame by the name below before it answers.
(() => {
  const wv = window.chrome && window.chrome.webview;
  if (!wv || typeof wv.postMessage !== 'function' || typeof wv.addEventListener !== 'function') return;

  const PING = 'lb-host-eval-ping';
  const PONG = 'lb-host-eval-pong';
  const REQUEST = 'lb-host-eval';
  const RESPONSE = 'lb-host-eval-done';

  // Read back by the host to tell this frame apart from its siblings.
  const frameId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  window.__lbFrameId = frameId;

  /** The request being relayed, so an uncaught error inside it is reported with the reply. */
  let running = null;

  const describe = (err) => {
    if (!err) return null;
    const where = err.source ? ` (${err.source}:${err.line}:${err.column})` : '';
    return `${err.message}${where}`;
  };

  const noteError = (err) => {
    if (running && !running.error) running.error = err;
  };

  // A code string is run as a whole script, so a throw lands here rather than in the reply.
  window.addEventListener('error', (evt) => {
    noteError({ message: evt.message, source: evt.filename, line: evt.lineno, column: evt.colno });
  }, true);
  window.addEventListener('unhandledrejection', (evt) => {
    const reason = evt.reason;
    noteError({ message: reason && reason.message || String(reason), source: '', stack: reason && reason.stack });
  }, true);

  // The host's answer to a request: the code ran, or it could not.
  wv.addEventListener('message', (evt) => {
    const msg = evt ? evt.data : null;
    if (!msg || msg.lb !== 'eval-done') return;
    const mine = running && running.token === msg.token ? running : null;
    if (mine) running = null;
    reply(msg.token, msg.error || describe(mine && mine.error), msg.value);
  });

  const reply = (token, error, value) => {
    const detail = { token, error: error || null };
    if (value !== undefined) detail.value = value;
    window.dispatchEvent(new CustomEvent(RESPONSE, { detail }));
  };

  window.addEventListener(PING, () => {
    window.dispatchEvent(new CustomEvent(PONG));
  }, true);

  window.addEventListener(REQUEST, (evt) => {
    const detail = evt ? evt.detail : null;
    if (!detail || typeof detail.code !== 'string') return;
    running = { token: detail.token, error: null };
    try {
      wv.postMessage(JSON.stringify({ lb: 'eval', id: frameId, token: detail.token, code: detail.code }));
    } catch (e) {
      running = null;
      reply(detail.token, String((e && e.message) || e));
    }
  }, true);

  // Told who this frame is; the host can now route requests here instead of rejecting them.
  wv.postMessage(JSON.stringify({
    lb: 'hello',
    id: frameId,
    url: location.href,
    // Only the top document may run code that arrives on the webview's own message event.
    top: window === window.top,
  }));
})();
