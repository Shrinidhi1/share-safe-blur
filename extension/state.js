// Share-Safe Blur: decides whether each tab is blurred, and why.
// Pure functions (no DOM, no chrome.*), used by the service worker and the popup. See tests/state.html.
(function (root) {
  'use strict';

  const MEET_CODE = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:$|[/?#])/;

  function parse(url) {
    try {
      return new URL(url);
    } catch (_) {
      return null;
    }
  }

  /** "https://www.Example.com/x" -> "example.com"; file URLs -> "local-file"; junk -> "". */
  function siteKeyFor(url) {
    const u = parse(url);
    if (!u) return '';
    if (u.protocol === 'file:') return 'local-file';
    return u.hostname.toLowerCase().replace(/^www\./, '');
  }

  /** True when host is entryHost or one of its subdomains. */
  function hostMatches(host, entryHost) {
    if (!host || !entryHost) return false;
    return host === entryHost || host.endsWith('.' + entryHost);
  }

  /** meetingSites entries are "host" or "host/pathPrefix". */
  function isMeetingUrl(url, meetingSites) {
    const u = parse(url);
    if (!u || !/^https?:$/.test(u.protocol)) return false;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    for (const entry of meetingSites || []) {
      const slash = entry.indexOf('/');
      const entryHost = slash === -1 ? entry : entry.slice(0, slash);
      const prefix = slash === -1 ? '' : entry.slice(slash);
      if (!hostMatches(host, entryHost)) continue;
      if (!prefix) {
        if (entryHost === 'meet.google.com' && !MEET_CODE.test(u.pathname)) continue;
        return true;
      }
      if (u.pathname === prefix || u.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')) return true;
    }
    return false;
  }

  function isAlwaysSite(url, alwaysSites) {
    const host = siteKeyFor(url);
    if (!host || host === 'local-file') return false;
    return (alwaysSites || []).some((entry) => hostMatches(host, entry));
  }

  const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

  /** Start inclusive, end exclusive. A window with end <= start runs past midnight into the next day. */
  function inSchedule(schedule, date) {
    const now = date.getHours() * 60 + date.getMinutes();
    const today = date.getDay();
    const yesterday = (today + 6) % 7;
    for (const w of schedule || []) {
      const start = minutes(w.start);
      const end = minutes(w.end);
      if (end > start) {
        if (w.days.includes(today) && now >= start && now < end) return true;
      } else {
        if (w.days.includes(today) && now >= start) return true;
        if (w.days.includes(yesterday) && now < end) return true;
      }
    }
    return false;
  }

  /**
   * world: {settings, manualOn, sessions: [{tabId}], meetingTabIds: number[], scheduleOn, reveals: {site: untilMs}, now}
   * tab:   {id, url}
   */
  function tabState(world, tab) {
    const s = world.settings;
    const sessions = world.sessions || [];
    const meetingTabIds = world.meetingTabIds || [];
    const sharing = s.autoDetect && sessions.length > 0;
    const meeting = s.meetingMode && meetingTabIds.length > 0;
    const active = !!(world.manualOn || sharing || meeting || world.scheduleOn);

    let reason = null;
    if (world.manualOn) reason = 'manual';
    // The tab that shares stays readable (it is usually the meeting app), unless the share asked otherwise.
    else if (sharing && (s.blurSharingTab || !sessions.some((x) => x.tabId === tab.id && !x.blurSelf))) reason = 'sharing';
    else if (meeting && (s.blurSharingTab || !meetingTabIds.includes(tab.id))) reason = 'meeting';
    else if (world.scheduleOn) reason = 'schedule';
    else if (isAlwaysSite(tab.url, s.alwaysSites)) reason = 'always';

    const until = (world.reveals || {})[siteKeyFor(tab.url)];
    const revealed = typeof until === 'number' && until > world.now;
    return {
      active,
      blurPage: reason !== null && !revealed,
      mask: active && !!s.maskNotifications,
      reason,
    };
  }

  root.ShareSafeState = { siteKeyFor, hostMatches, isMeetingUrl, isAlwaysSite, inSchedule, tabState };
})(typeof globalThis !== 'undefined' ? globalThis : self);
