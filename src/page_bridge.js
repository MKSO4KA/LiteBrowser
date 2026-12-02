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
// This file is also the only way out of a document: an isolated world has no `chrome.webview` of
// its own, so the extension cannot reach the host except from here.
//
// The extension detects the bridge with a ping and gets a synchronous answer, because a DOM event
// dispatch runs its listeners before it returns.
//
// Nothing here says which document it is: the host learns that from the event the message arrives
// on, which is the frame's own for a frame and the webview's for the top document.
(() => {
  const wv = window.chrome && window.chrome.webview;
  if (!wv || typeof wv.postMessage !== 'function' || typeof wv.addEventListener !== 'function') return;

  const PING = 'lb-host-eval-ping';
  const PONG = 'lb-host-eval-pong';
  const REQUEST = 'lb-host-eval';
  const RESPONSE = 'lb-host-eval-done';

  /**
   * Requests the host is still working on, by token, so an uncaught error inside one of them is
   * reported with that one's reply.
   *
   * One variable was not enough: the host evaluates each code string in its own task, so two
   * requests can be in flight at once, and with a single slot the error raised by the first was
   * answered with the second one's result.
   */
  const pending = new Map();
  /**
   * How long an unanswered request is kept. The extension gives up on an answer after 5 s
   * (`hostEval` in the fork's `src/injected/host-eval.js`); an entry nothing will ever answer must
   * not stay in the map, so this outlives that timeout and then drops it.
   */
  const FORGET_AFTER = 15000;

  const describe = (err) => {
    if (!err) return null;
    const where = err.source ? ` (${err.source}:${err.line}:${err.column})` : '';
    return `${err.message}${where}`;
  };

  /**
   * Attaches an uncaught error to the request it belongs to, and only when that is unambiguous.
   *
   * Nothing in the event says which request a page error came from. With exactly one request under
   * way it is that one; with none or several, a guess would put the wrong text in someone's answer,
   * which is worse than no text at all, so the error goes to the console instead.
   */
  const noteError = (err) => {
    if (pending.size !== 1) {
      console.error('lb-host-eval: an uncaught error outside a single request:', describe(err));
      return;
    }
    const [state] = pending.values();
    if (!state.error) state.error = err;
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
    const mine = pending.get(msg.token) || null;
    if (mine) {
      clearTimeout(mine.timer);
      pending.delete(msg.token);
    }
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
    const state = { token: detail.token, error: null, timer: 0 };
    // Registered before the host is asked, so an error raised while it runs has somewhere to go.
    pending.set(state.token, state);
    state.timer = setTimeout(() => pending.delete(state.token), FORGET_AFTER);
    try {
      wv.postMessage(JSON.stringify({ lb: 'eval', token: detail.token, code: detail.code }));
    } catch (e) {
      clearTimeout(state.timer);
      pending.delete(state.token);
      reply(detail.token, String((e && e.message) || e));
    }
  }, true);
})();
