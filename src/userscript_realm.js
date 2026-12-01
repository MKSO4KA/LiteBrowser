// Runs in an isolated world the host creates through CDP, in every document it loads.
//
// Why a second realm at all: Chrome 128+ wraps a content script's isolated world in a CSP of its
// own, so the extension can neither `eval` nor insert an inline <script>, and `chrome.userScripts`
// (the API meant for exactly this) has no switch in WebView2. A world created through CDP has no
// such policy and no page CSP either, while its DOM is the page's own — which is where a userscript
// that asked for `@inject-into content` has to run.
//
// Why both halves talk over DOM events: `chrome.webview` does not exist in this world, and the
// page's own realm is the wrong place for a code string. Events cross worlds, and a dispatch runs
// its listeners before it returns, which is what makes the handshake below possible.
//
// Why the handshake carries a token: nothing in a DOM event says which world sent it, so a page
// script can fire the same events. The token is issued once, on `document_start`, before any page
// script exists, and every request must carry it. Without it the realm refuses (see
// plans/isolated-userscript-realm.plan.md, "Почему канал нужен токен").
(() => {
  // The host installs this once per webview; a second install on the same document must not stack
  // listeners, and must not be able to reset the token.
  const MARK = '__lbRealm';
  if (window[MARK]) return;

  const PING = 'lb-realm-ping';
  const PONG = 'lb-realm-pong';
  const HELLO = 'lb-realm-hello';
  const TOKEN = 'lb-realm-token';
  const REQUEST = 'lb-realm-eval';
  const RESPONSE = 'lb-realm-done';
  const DENIED = 'lb-realm-denied';

  /** Indirect eval: a code string runs in this world's global scope, like a script element would. */
  const geval = eval;
  /** The one secret this realm shares with the extension; null until the handshake. */
  let token = null;
  /** The request being run, so a throw is reported with the answer instead of the console. */
  let running = null;

  const reply = (token, error, value) => {
    const detail = { token, error: error || null };
    /* Only a primitive survives the trip into the extension's world inside one event: a code string
     * evaluates to the function it assigned, and an object or a function in `detail` makes the whole
     * answer unreadable there, which leaves the caller waiting for its timeout. */
    const kind = typeof value;
    if (value !== undefined && kind !== 'function' && (kind !== 'object' || value === null)) {
      detail.value = value;
    }
    window.dispatchEvent(new CustomEvent(RESPONSE, { detail }));
  };

  // A code string is run as a whole script, so a throw lands here rather than in the reply.
  window.addEventListener('error', (evt) => {
    if (running && !running.error) {
      running.error = `${evt.message} (${evt.filename}:${evt.lineno}:${evt.colno})`;
    }
  }, true);

  // The extension asks whether a realm exists; answering before dispatch returns makes that a
  // synchronous check, so it never has to wait for a task.
  window.addEventListener(PING, () => {
    window.dispatchEvent(new CustomEvent(PONG, { detail: { kind: 'isolated' } }));
  }, true);

  // The handshake, answered at most once: the extension runs at document_start, so a page script
  // cannot be listening yet, and a later caller only learns that the token is gone.
  const onHello = () => {
    window.removeEventListener(HELLO, onHello, true);
    window.dispatchEvent(new CustomEvent(TOKEN, { detail: { kind: 'isolated', token } }));
  };
  window.addEventListener(HELLO, onHello, true);

  window.addEventListener(REQUEST, (evt) => {
    const detail = evt ? evt.detail : null;
    if (!detail || typeof detail.code !== 'string') return;
    const { auth } = detail;
    if (!token) {
      // Not handed out yet: the caller may be early, and minting a token for it would let any
      // world take the realm. Wait for the handshake instead.
      window.dispatchEvent(new CustomEvent(DENIED, { detail: { token: detail.token, reason: 'handshake' } }));
      return;
    }
    if (auth !== token) {
      window.dispatchEvent(new CustomEvent(DENIED, { detail: { token: detail.token, reason: 'token' } }));
      return;
    }
    const request = detail.token;
    running = { token: request, error: null };
    let value;
    try {
      // A name at the end of the code is what devtools shows for it, as for a real script.
      value = geval(detail.sourceURL ? `${detail.code}\n//# sourceURL=${detail.sourceURL}` : detail.code);
    } catch (e) {
      running = null;
      reply(request, String((e && e.message) || e), undefined);
      return;
    }
    const error = running && running.error;
    running = null;
    reply(request, error, value);
  }, true);

  // Minted after the listeners exist: a token is worthless if the realm cannot answer with it.
  token = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  window[MARK] = { version: 1 };
  window.dispatchEvent(new CustomEvent('lb-realm-ready', { detail: { kind: 'isolated' } }));
})();
