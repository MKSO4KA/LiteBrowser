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
//
// Why the token never reaches the page: listeners run in registration order, and this world's
// listeners are installed by the host before the document has any script of its own, so
// `stopImmediatePropagation` here keeps every later page listener from seeing an event's detail —
// including the `auth` that every request carries. Ordering, not timing, is what makes that hold
// for `document-end` and `document-idle` scripts too. Only the answers stay page-visible, and they
// carry a request id the page can learn only after that request is already over.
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
  /**
   * Requests under way, by id, so a throw is reported with the answer of the request it belongs to.
   *
   * The code string itself is evaluated synchronously, so at most one entry is live at a time; a
   * task that the code left behind (a timer, a promise) runs between requests, when the map is
   * empty. The map exists for the answers to stay apart anyway: a single slot made the reply of
   * one request depend on which request happened to be in it.
   */
  const pending = new Map();
  /** Request ids already under way or answered: a repeat of one must not run code a second time. */
  const answered = new Set();

  /** Keeps a page's later listeners from ever seeing this event's detail. */
  const seal = (evt) => {
    evt.stopImmediatePropagation();
    evt.preventDefault();
  };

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
    noteError(`${evt.message} (${evt.filename}:${evt.lineno}:${evt.colno})`);
  }, true);

  /**
   * Attaches an uncaught error to the request it belongs to, and only when that is unambiguous.
   *
   * Nothing in the event says which request an error came from. With exactly one request under way
   * it is that one; with none, or several, a guess would put the wrong text in someone's answer,
   * which is worse than no text at all, so the error goes to the console instead.
   */
  function noteError(message) {
    if (pending.size !== 1) {
      console.error('lb-realm: an uncaught error outside a single request:', message);
      return;
    }
    const [state] = pending.values();
    if (!state.error) state.error = message;
  }

  // The extension asks whether a realm exists; answering before dispatch returns makes that a
  // synchronous check, so it never has to wait for a task. Nothing secret travels here, and sealing
  // would also keep the extension's own answer listener out (it registers after this one).
  window.addEventListener(PING, () => {
    window.dispatchEvent(new CustomEvent(PONG, { detail: { kind: 'isolated' } }));
  }, true);

  // The handshake, answered at most once: the extension runs at document_start, so a page script
  // cannot be listening yet, and a later caller only learns that the token is gone. Deliberately
  // not sealed: the token is handed over by this dispatch, and the extension's listener for it is
  // registered after this handler, so sealing would lock out the only world that may have it.
  const onHello = () => {
    window.removeEventListener(HELLO, onHello, true);
    window.dispatchEvent(new CustomEvent(TOKEN, { detail: { kind: 'isolated', token } }));
  };
  window.addEventListener(HELLO, onHello, true);

  window.addEventListener(REQUEST, (evt) => {
    // Sealed before anything is read: the detail carries `auth`, and a page listener that ran after
    // this one would be able to reuse it. Everything below stays invisible to the document.
    seal(evt);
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
    if (typeof request !== 'string' || answered.has(request)) {
      // A repeated id would run the same code twice, and the page can only learn an id once its
      // request is over, so a repeat is either a bug or a replay.
      window.dispatchEvent(new CustomEvent(DENIED, { detail: { token: request, reason: 'replay' } }));
      return;
    }
    answered.add(request);
    const state = { token: request, error: null };
    pending.set(request, state);
    let value;
    let thrown = null;
    try {
      // A name at the end of the code is what devtools shows for it, as for a real script.
      value = geval(detail.sourceURL ? `${detail.code}\n//# sourceURL=${detail.sourceURL}` : detail.code);
    } catch (e) {
      thrown = String((e && e.message) || e);
    }
    // Dropped before the answer is dispatched: a listener of `lb-realm-done` that throws must not
    // be reported as this request's failure.
    pending.delete(request);
    reply(request, thrown || state.error, thrown ? undefined : value);
  }, true);

  // Minted after the listeners exist: a token is worthless if the realm cannot answer with it.
  token = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  window[MARK] = { version: 1 };
  window.dispatchEvent(new CustomEvent('lb-realm-ready', { detail: { kind: 'isolated' } }));
})();
