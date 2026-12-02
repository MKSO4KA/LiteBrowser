/**
 * Just enough of a browser window to run `src/userscript_realm.js` under `node --test`.
 *
 * The realm relies on two DOM details and nothing else: listeners run in registration order, and
 * `stopImmediatePropagation` from one of them keeps every later listener out. That ordering is the
 * protection under test, so the shim models it rather than approximating it.
 */

/** The event object the realm sees: a `CustomEvent` with a detail, plus the two stops. */
export class ShimEvent {
  constructor(type, { detail } = {}) {
    this.type = type;
    this.detail = detail;
    this.defaultPrevented = false;
    this.immediateStopped = false;
    this.target = null;
    this.currentTarget = null;
  }

  stopImmediatePropagation() {
    this.immediateStopped = true;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }
}

/** @return {{addEventListener: Function, removeEventListener: Function, dispatchEvent: Function}} */
export function createWindow() {
  const listeners = [];
  const win = {
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'object' ? !!opts.capture : !!opts;
      const once = typeof opts === 'object' && !!opts.once;
      listeners.push({ type, fn, capture, once });
    },
    removeEventListener(type, fn) {
      const i = listeners.findIndex(entry => entry.type === type && entry.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    dispatchEvent(evt) {
      evt.target = win;
      evt.currentTarget = win;
      // A copy: a listener that removes itself must not disturb this dispatch, exactly as in a browser.
      for (const entry of listeners.filter(l => l.type === evt.type)) {
        if (evt.immediateStopped) break;
        if (entry.once) win.removeEventListener(entry.type, entry.fn);
        entry.fn.call(win, evt);
      }
      return !evt.defaultPrevented;
    },
  };
  return win;
}
