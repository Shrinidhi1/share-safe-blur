// A stand-in for the chrome.* APIs the content script uses, so it can run in a plain test page.
(function () {
  'use strict';
  const closedRoots = new WeakMap();
  const realAttach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = realAttach.call(this, init);
    closedRoots.set(this, root);
    return root;
  };
  const msgListeners = [];
  const storageListeners = [];
  const stub = {
    local: {},
    sent: [],
    closedRoots,
    helloState: { active: false, blurPage: false, mask: false, reason: null },
    respond(msg) {
      if (msg && msg.type === 'hello') return { state: stub.helloState };
      return null;
    },
    // Delivers a runtime message; the first sendResponse value is returned.
    deliver(msg) {
      let reply;
      for (const f of msgListeners.slice()) {
        f(msg, {}, (r) => {
          if (reply === undefined) reply = r;
        });
      }
      return reply;
    },
  };
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  window.__stub = stub;
  window.chrome = {
    runtime: {
      id: 'test-extension',
      getURL: (p) => p,
      sendMessage: async (msg) => {
        stub.sent.push(msg);
        return stub.respond(msg);
      },
      onMessage: {
        addListener: (f) => msgListeners.push(f),
        removeListener: (f) => msgListeners.splice(msgListeners.indexOf(f) >>> 0, 1),
      },
    },
    storage: {
      local: {
        get: async (keys) => {
          const list = keys == null ? Object.keys(stub.local) : [].concat(keys);
          const out = {};
          for (const k of list) if (k in stub.local) out[k] = clone(stub.local[k]);
          return out;
        },
        set: async (items) => {
          const changes = {};
          for (const [k, v] of Object.entries(items)) {
            changes[k] = { oldValue: clone(stub.local[k]), newValue: clone(v) };
            stub.local[k] = clone(v);
          }
          for (const f of storageListeners.slice()) f(changes, 'local');
        },
      },
      onChanged: {
        addListener: (f) => storageListeners.push(f),
        removeListener: (f) => storageListeners.splice(storageListeners.indexOf(f) >>> 0, 1),
      },
    },
    dom: {
      openOrClosedShadowRoot: (el) => el.shadowRoot || closedRoots.get(el) || null,
    },
  };
})();
