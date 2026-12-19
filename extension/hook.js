// Share-Safe Blur: runs in the page's own JavaScript world (MAIN) at document_start.
// - Notices screen shares started with getDisplayMedia and when they end.
// - Hides notification text while masking is on.
// - Announces new shadow roots so the content script can look inside them.
// Talks to content.js only through window.postMessage and DOM events.
(() => {
  'use strict';
  if (window.__shareSafeBlurHook) return;
  try {
    Object.defineProperty(window, '__shareSafeBlurHook', { value: true });
  } catch (_) {
    return;
  }

  const TAG = 'share-safe-blur';
  const post = (msg) => {
    try {
      window.postMessage(Object.assign({ [TAG]: true, dir: 'up' }, msg), '*');
    } catch (_) {}
  };

  /* ---------- screen share detection ---------- */

  const sessions = new Map(); // id -> { tracks: Set<MediaStreamTrack>, surface, timer }
  const owner = new WeakMap(); // track -> session id
  let seq = 0;

  function surfaceOf(track) {
    try {
      return (track.getSettings && track.getSettings().displaySurface) || 'unknown';
    } catch (_) {
      return 'unknown';
    }
  }

  function check(id) {
    const s = sessions.get(id);
    if (!s) return;
    for (const t of s.tracks) if (t.readyState !== 'ended') return;
    clearInterval(s.timer);
    sessions.delete(id);
    post({ type: 'share-stop', id });
  }

  function adopt(track, id) {
    owner.set(track, id);
    track.addEventListener('ended', () => check(id));
  }

  function watch(stream) {
    try {
      const videos = stream.getVideoTracks();
      if (!videos.length) return;
      const id = 's' + Date.now().toString(36) + '-' + ++seq;
      const s = { tracks: new Set(videos), surface: surfaceOf(videos[0]), timer: 0 };
      sessions.set(id, s);
      videos.forEach((t) => adopt(t, id));
      // "ended" covers Chrome's own Stop sharing bar; polling covers everything else.
      s.timer = setInterval(() => check(id), 1500);
      post({ type: 'share-start', id, surface: s.surface });
    } catch (_) {}
  }

  const MD = window.MediaDevices && window.MediaDevices.prototype;
  if (MD && typeof MD.getDisplayMedia === 'function') {
    const original = MD.getDisplayMedia;
    MD.getDisplayMedia = function getDisplayMedia() {
      const p = original.apply(this, arguments);
      try {
        p.then(watch, () => {});
      } catch (_) {}
      return p;
    };
  }

  const MST = window.MediaStreamTrack && window.MediaStreamTrack.prototype;
  if (MST) {
    const originalStop = MST.stop;
    if (typeof originalStop === 'function') {
      MST.stop = function stop() {
        const r = originalStop.apply(this, arguments);
        const id = owner.get(this);
        if (id) queueMicrotask(() => check(id));
        return r;
      };
    }
    const originalClone = MST.clone;
    if (typeof originalClone === 'function') {
      MST.clone = function clone() {
        const c = originalClone.apply(this, arguments);
        const id = owner.get(this);
        const s = id && sessions.get(id);
        if (s) {
          s.tracks.add(c);
          adopt(c, id);
        }
        return c;
      };
    }
  }

  window.addEventListener(
    'pagehide',
    () => {
      for (const [id, s] of sessions) {
        clearInterval(s.timer);
        post({ type: 'share-stop', id });
      }
      sessions.clear();
    },
    true
  );

  /* ---------- shadow roots ---------- */

  // Tell the content script about each new shadow root (it can open closed ones with chrome.dom).
  const EP = window.Element && window.Element.prototype;
  if (EP && typeof EP.attachShadow === 'function') {
    const originalAttach = EP.attachShadow;
    EP.attachShadow = function attachShadow() {
      const root = originalAttach.apply(this, arguments);
      try {
        this.dispatchEvent(new CustomEvent('share-safe-blur-shadow', { bubbles: true, composed: true }));
      } catch (_) {}
      return root;
    };
  }

  /* ---------- notification masking ---------- */

  let mask = false;
  const HIDDEN_TITLE = 'New notification';
  const HIDDEN_BODY = 'Hidden while you share your screen.';

  function clean(title, options) {
    if (!mask) return [title, options];
    const o = Object.assign({}, options || {});
    o.body = HIDDEN_BODY;
    delete o.image;
    delete o.icon;
    return [HIDDEN_TITLE, o];
  }

  if (typeof window.Notification === 'function') {
    try {
      const Real = window.Notification;
      const proxy = new Proxy(Real, {
        construct(target, args, newTarget) {
          const [t, o] = clean(args[0], args[1]);
          return Reflect.construct(target, [t, o], newTarget === proxy ? target : newTarget);
        },
      });
      window.Notification = proxy;
    } catch (_) {}
  }

  const SWR = window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype;
  if (SWR && typeof SWR.showNotification === 'function') {
    const originalShow = SWR.showNotification;
    SWR.showNotification = function showNotification(title, options) {
      const [t, o] = clean(title, options);
      return originalShow.call(this, t, o);
    };
  }

  /* ---------- messages from the content script ---------- */

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || d[TAG] !== true || d.dir !== 'down') return;
    if (d.type === 'mask') {
      mask = !!d.on;
    } else if (d.type === 'sync') {
      for (const [id, s] of sessions) post({ type: 'share-start', id, surface: s.surface });
    }
  });

  post({ type: 'hook-ready' });
})();
