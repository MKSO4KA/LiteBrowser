/**
 * The page bridge under `node --test`: the half of `lb-host-eval` that lives in the page, relays a
 * request to the host and reports the host's answer together with the error the code raised.
 *
 * The concurrent case is what this file is for. The host evaluates each code string in its own
 * task, so two requests can be in flight at once; with a single slot for "the request being run",
 * an error raised by one of them was answered as the other's result. The bridge now keeps a
 * request per token and attaches an error only while that is unambiguous.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWindow, ShimEvent } from './dom-shim.mjs';

const SOURCE = readFileSync(new URL('../../src/page_bridge.js', import.meta.url), 'utf8');

/** A clock the test drives by hand: "the host never answered" is then a step, not 15 seconds. */
function createClock() {
  let next = 0;
  const timers = new Map();
  return {
    set(fn) {
      next += 1;
      timers.set(next, fn);
      return next;
    },
    clear(id) {
      timers.delete(id);
    },
    /** Fires everything still scheduled, the way an unanswered request ages out. */
    runAll() {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    },
    get size() {
      return timers.size;
    },
  };
}

/** The host's end of the bridge: it takes `lb: 'eval'` messages and answers them by token. */
function createHost() {
  const listeners = [];
  const sent = [];
  return {
    sent,
    postMessage(text) {
      sent.push(JSON.parse(text));
    },
    addEventListener(type, fn) {
      listeners.push({ type, fn });
    },
    /** Writes the `lb: 'eval-done'` message the host posts for a finished request. */
    answer(token, { error = null, value } = {}) {
      const evt = { data: { lb: 'eval-done', token, error, value } };
      for (const entry of listeners.filter(l => l.type === 'message')) entry.fn(evt);
    },
  };
}

/** A `window` event as the bridge's own handlers see it. */
function errorEvent(fields) {
  return Object.assign(new ShimEvent('error'), fields);
}

function request(win, token, code = '1') {
  win.dispatchEvent(new ShimEvent('lb-host-eval', { detail: { token, code } }));
}

function collectReplies(win) {
  const replies = [];
  win.addEventListener('lb-host-eval-done', evt => replies.push(evt.detail), true);
  return replies;
}

function install(win, host, clock, logs) {
  win.chrome = { webview: host };
  const fakeConsole = { error: (...args) => logs.push(args.join(' ')) };
  new Function('window', 'CustomEvent', 'console', 'setTimeout', 'clearTimeout', SOURCE)(
    win, ShimEvent, fakeConsole, fn => clock.set(fn), id => clock.clear(id),
  );
}

test('the bridge announces itself, and a request reaches the host as it is', () => {
  const win = createWindow();
  const host = createHost();
  const replies = collectReplies(win);
  install(win, host, createClock(), []);

  const pong = [];
  win.addEventListener('lb-host-eval-pong', () => pong.push(1), true);
  win.dispatchEvent(new ShimEvent('lb-host-eval-ping'));
  assert.equal(pong.length, 1, 'the extension learns the bridge is there before dispatch returns');

  request(win, 'a', 'globalThis.x = 1');
  assert.deepEqual(host.sent, [{ lb: 'eval', token: 'a', code: 'globalThis.x = 1' }]);
  host.answer('a', { value: 1 });
  assert.deepEqual(replies, [{ token: 'a', error: null, value: 1 }]);
});

test('two requests in flight never take each other\'s error', () => {
  const win = createWindow();
  const host = createHost();
  const logs = [];
  const replies = collectReplies(win);
  install(win, host, createClock(), logs);

  request(win, 'a');
  request(win, 'b');
  // Nothing says which of the two raised this, so it must not be written into either answer.
  win.dispatchEvent(errorEvent({ message: 'boom', filename: 'page.js', lineno: 3, colno: 4 }));
  host.answer('a', { value: 1 });
  host.answer('b', { value: 2 });

  assert.deepEqual(replies, [
    { token: 'a', error: null, value: 1 },
    { token: 'b', error: null, value: 2 },
  ]);
  assert.equal(logs.length, 1, 'the unattributable error went to the console');
  assert.match(logs[0], /boom/);
});

test('with one request in flight its error is answered with it', () => {
  const win = createWindow();
  const host = createHost();
  const logs = [];
  const replies = collectReplies(win);
  install(win, host, createClock(), logs);

  request(win, 'a');
  win.dispatchEvent(errorEvent({ message: 'boom', filename: 'page.js', lineno: 3, colno: 4 }));
  host.answer('a', { error: null });

  assert.deepEqual(replies, [{ token: 'a', error: 'boom (page.js:3:4)' }]);
  assert.deepEqual(logs, [], 'one request was under way, so the error is unambiguous');
});

test('an error with no request under way is not kept for the next one', () => {
  const win = createWindow();
  const host = createHost();
  const logs = [];
  const replies = collectReplies(win);
  install(win, host, createClock(), logs);

  win.dispatchEvent(errorEvent({ message: 'stray', filename: 'page.js', lineno: 9, colno: 9 }));
  request(win, 'a');
  host.answer('a');

  assert.deepEqual(replies, [{ token: 'a', error: null }]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /stray/);
});

test('an answered request leaves no timer and no record behind', () => {
  const win = createWindow();
  const host = createHost();
  const clock = createClock();
  const logs = [];
  const replies = collectReplies(win);
  install(win, host, clock, logs);

  request(win, 'a');
  assert.equal(clock.size, 1, 'the request is kept while the host works on it');
  host.answer('a');
  assert.equal(clock.size, 0, 'the answer cleared its timeout');
  assert.deepEqual(replies, [{ token: 'a', error: null }]);
});

test('a request the host never answers does not stay in the map forever', () => {
  const win = createWindow();
  const host = createHost();
  const clock = createClock();
  const logs = [];
  const replies = collectReplies(win);
  install(win, host, clock, logs);

  request(win, 'a');
  clock.runAll();
  // The record is gone, so a later error is unattributable rather than attached to a dead request.
  win.dispatchEvent(errorEvent({ message: 'late', filename: 'page.js', lineno: 1, colno: 1 }));
  // A host answer that arrives anyway is still relayed, without an error of its own.
  host.answer('a', { value: 7 });

  assert.deepEqual(replies, [{ token: 'a', error: null, value: 7 }]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /late/);
});
