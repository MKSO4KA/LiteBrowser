// ==UserScript==
// @name         Realm probe
// @namespace    lb.probe
// @version      3
// @description  Proves a content-realm script runs in the host's isolated world
// @match        *://*/*
// @inject-into  content
// @run-at       document-start
// @grant        GM_info
// @grant        GM_setValue
// @grant        GM_getValue
// ==/UserScript==

// v3: the DOM marker and the global are touched before anything else, so a failure anywhere later
// still leaves a trace the page-world probe can read.
const put = (value) => {
  const el = document.documentElement || document.body;
  if (el) el.setAttribute('data-lb-probe', value);
  else addEventListener('DOMContentLoaded', () => put(`${value}+later`), { once: true });
};
put('v3-start');
window.__lbSecret = 'v3';
console.log('[lb-realm-probe] v3 start', document.readyState,
  'host=' + typeof window.__lbRealm, 'chrome=' + typeof globalThis.chrome);

try {
  console.log('[lb-realm-probe] GM_info', GM_info.script.name + '/' + GM_info.script.version);
} catch (e) {
  console.log('[lb-realm-probe] GM_info failed:', String(e));
}
try {
  GM_setValue('lbProbe', 'gm-ok');
  console.log('[lb-realm-probe] GM_getValue', String(GM_getValue('lbProbe')));
  put('v3-gm-ok');
} catch (e) {
  console.log('[lb-realm-probe] GM failed:', String(e));
}
