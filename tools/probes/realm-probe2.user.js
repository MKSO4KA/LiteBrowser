// ==UserScript==
// @name         Realm probe 2
// @namespace    lb.probe
// @version      1
// @description  Proves a content-realm script runs in the host's isolated world
// @match        https://github.com/*
// @inject-into  content
// @run-at       document-start
// @grant        GM_info
// @grant        GM_setValue
// @grant        GM_getValue
// ==/UserScript==

// Marker and global first, so a failure anywhere later still leaves a trace the page-world probe
// can read. The realm has no `chrome.*`, so `typeof chrome` tells the page and the realm apart.
const put = (value) => {
  const el = document.documentElement || document.body;
  if (el) el.setAttribute('data-lb-probe', value);
  else addEventListener('DOMContentLoaded', () => put(`${value}+later`), { once: true });
};
put('v4-start');
window.__lbSecret2 = 'v4';
console.log('[lb-realm-probe] v4 start', document.readyState,
  'host=' + typeof window.__lbRealm, 'chrome=' + typeof globalThis.chrome);

try {
  console.log('[lb-realm-probe] GM_info', GM_info.script.name + '/' + GM_info.script.version);
  GM_setValue('lbProbe', 'gm-ok');
  console.log('[lb-realm-probe] GM_getValue', String(GM_getValue('lbProbe')));
  put('v4-gm-ok');
} catch (e) {
  console.log('[lb-realm-probe] GM failed:', String(e));
}
