// Registered through chrome.scripting.registerContentScripts to prove it runs.
try {
  chrome.runtime.sendMessage({ probe: 'content-ran', url: location.href, href: location.href });
} catch (e) { /* SW may be asleep; ignore */ }
