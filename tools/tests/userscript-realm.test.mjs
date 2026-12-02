/**
 * The automated half of `tools/probes/realm-token-attack.html`: a page script that listens for the
 * world's service events must not learn the token that authorises code, and must not be able to make
 * the world run its code.
 *
 * The manual probe is still the only way to check this inside a real WebView2 (worlds, CSP, CDP), but
 * the protocol itself is plain DOM and runs here under `node --test`.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWindow, ShimEvent } from './dom-shim.mjs';

const SOURCE = readFileSync(new URL('../../src/userscript_realm.js', import.meta.url), 'utf8');

/** Runs the world's script in a fresh window, the way the host bootstraps it at `document_start`. */
function installRealm(win, console = globalThis.console) {
  // The file is an IIFE over `window`, `CustomEvent`, `crypto`, an evaluator and the console.
  new Function('window', 'CustomEvent', 'crypto', 'eval', 'console', SOURCE)(
    win, ShimEvent, globalThis.crypto, eval, console,
  );
}

/** A listener that records every detail it is given, standing in for a script of the page. */
function collect(win, type) {
  const seen = [];
  win.addEventListener(type, evt => seen.push(evt.detail), true);
  return seen;
}

/** A listener that resolves with the first detail it is given, standing in for the extension. */
function nextDetail(win, type) {
  return new Promise((resolve) => {
    const onEvent = (evt) => {
      win.removeEventListener(type, onEvent, true);
      resolve(evt.detail);
    };
    win.addEventListener(type, onEvent, true);
  });
}

/** The handshake an authenticated request needs, done once per document. */
async function handshake(win) {
  const token = nextDetail(win, 'lb-realm-token');
  win.dispatchEvent(new ShimEvent('lb-realm-hello'));
  return (await token).token;
}

test('the world announces itself and hands out one token', async () => {
  const win = createWindow();
  // Registered before the install: the announcement is dispatched at the end of bootstrap.
  const ready = collect(win, 'lb-realm-ready');
  installRealm(win);
  assert.equal(ready.length, 1);
  assert.equal(typeof win.__lbRealm, 'object');
  const token = await handshake(win);
  assert.match(token, /^[0-9a-f]{32}$/);
});

test('a repeated handshake gets nothing: the handler is gone', async () => {
  const win = createWindow();
  installRealm(win);
  await handshake(win);
  const again = collect(win, 'lb-realm-token');
  win.dispatchEvent(new ShimEvent('lb-realm-hello'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(again, []);
});

test('the page never sees a request, and the request still runs', async () => {
  const win = createWindow();
  installRealm(win);
  const token = await handshake(win);
  // Registered after the world's own listeners, as an inline script of the page would be.
  const pageSaw = collect(win, 'lb-realm-eval');
  const done = nextDetail(win, 'lb-realm-done');
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r1', code: 'globalThis.__lbRan = 1', auth: token },
  }));
  const answer = await done;
  assert.equal(answer.token, 'r1');
  assert.equal(answer.error, null);
  assert.equal(globalThis.__lbRan, 1, 'the code ran in the world');
  assert.deepEqual(pageSaw, [], 'the page saw neither the code nor the auth');
  delete globalThis.__lbRan;
});

test('a request without the token is refused and runs nothing', async () => {
  const win = createWindow();
  installRealm(win);
  await handshake(win);
  const denied = nextDetail(win, 'lb-realm-denied');
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r2', code: 'globalThis.__lbRan = 2' },
  }));
  assert.equal((await denied).reason, 'token');
  assert.equal(globalThis.__lbRan, undefined);
});

test('a stolen token bought at the page level is still refused', async () => {
  const win = createWindow();
  installRealm(win);
  const token = await handshake(win);
  const denied = nextDetail(win, 'lb-realm-denied');
  // What a hostile page does with a token it should never have had: it does not have this one.
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r3', code: 'globalThis.__lbRan = 3', auth: `${token.slice(0, -1)}0` },
  }));
  assert.equal((await denied).reason, 'token');
  assert.equal(globalThis.__lbRan, undefined);
});

test('the same request id cannot run code twice', async () => {
  const win = createWindow();
  installRealm(win);
  const token = await handshake(win);
  const first = nextDetail(win, 'lb-realm-done');
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r4', code: 'globalThis.__lbCount = (globalThis.__lbCount || 0) + 1', auth: token },
  }));
  await first;
  const denied = nextDetail(win, 'lb-realm-denied');
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r4', code: 'globalThis.__lbCount = (globalThis.__lbCount || 0) + 1', auth: token },
  }));
  assert.equal((await denied).reason, 'replay');
  assert.equal(globalThis.__lbCount, 1);
  delete globalThis.__lbCount;
});

test('an error raised while one request runs is answered with that request', async () => {
  const win = createWindow();
  const logs = [];
  installRealm(win, { error: (...args) => logs.push(args.join(' ')) });
  const token = await handshake(win);
  // The code runs in the realm's global scope, so this is how it can make the world raise an error
  // synchronously: a listener the code fired throws, which lands in `window.onerror`.
  globalThis.__lbRaise = message => win.dispatchEvent(Object.assign(new ShimEvent('error'), {
    message, filename: 'page.js', lineno: 2, colno: 5,
  }));
  const done = nextDetail(win, 'lb-realm-done');
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r5', code: "globalThis.__lbRaise('during')", auth: token },
  }));
  const answer = await done;
  delete globalThis.__lbRaise;
  assert.equal(answer.error, 'during (page.js:2:5)');
  assert.deepEqual(logs, [], 'one request was under way, so the error is unambiguous');
});

test('a stray error is answered to nobody, not to the next request', async () => {
  const win = createWindow();
  const logs = [];
  installRealm(win, { error: (...args) => logs.push(args.join(' ')) });
  const token = await handshake(win);
  // Nothing runs now, so the error belongs to no request: dropping it silently would hide a real
  // failure, and keeping it would put it into the answer of whatever comes next.
  win.dispatchEvent(Object.assign(new ShimEvent('error'), {
    message: 'stray', filename: 'page.js', lineno: 7, colno: 1,
  }));
  const done = nextDetail(win, 'lb-realm-done');
  win.dispatchEvent(new ShimEvent('lb-realm-eval', {
    detail: { token: 'r6', code: '1', auth: token },
  }));
  const answer = await done;
  assert.equal(answer.error, null, 'the stray error must not become this answer');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /stray/);
});
