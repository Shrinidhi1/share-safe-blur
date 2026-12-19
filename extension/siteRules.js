// Share-Safe Blur: built-in rules that blur whole regions of well-known sites.
// Load after state.js. Rules only ever ADD blur; pattern scanning still runs everywhere.
//
// Selectors are best-effort and sites change their markup. Prefer stable hooks (ids, ARIA,
// data-qa / data-testid) over generated class names. When a rule stops working, check the
// `note` for what it is meant to cover and update its selectors.
(function (root) {
  'use strict';

  const OUTLOOK = ['outlook.office.com', 'outlook.live.com', 'outlook.office365.com'];

  const RULES = [
    {
      id: 'gmail-list',
      site: 'Gmail',
      label: 'Inbox list (senders and previews)',
      hosts: ['mail.google.com'],
      selectors: ['tr.zA'],
      note: 'Each row of the message list: sender, subject and preview snippet.',
    },
    {
      id: 'gmail-message',
      site: 'Gmail',
      label: 'Open message and sender',
      hosts: ['mail.google.com'],
      selectors: ['div.a3s', 'span.gD', 'span.g2'],
      note: 'Body of an opened email (div.a3s), sender name (span.gD) and recipients (span.g2).',
    },
    {
      id: 'outlook-list',
      site: 'Outlook',
      label: 'Message list',
      hosts: OUTLOOK,
      selectors: ['[data-app-section="MessageList"]'],
      note: 'The list of emails with senders and previews.',
    },
    {
      id: 'outlook-reading',
      site: 'Outlook',
      label: 'Reading pane',
      hosts: OUTLOOK,
      selectors: ['#ReadingPaneContainerId'],
      note: 'The opened email on the right or bottom.',
    },
    {
      id: 'slack-sidebar',
      site: 'Slack',
      label: 'Channel and DM sidebar',
      hosts: ['app.slack.com'],
      selectors: ['.p-channel_sidebar__list'],
      note: 'Left sidebar listing channels and direct-message names.',
    },
    {
      id: 'slack-messages',
      site: 'Slack',
      label: 'Messages',
      hosts: ['app.slack.com'],
      selectors: ['.c-virtual_list__scroll_container[role="list"]'],
      note: 'The scrolling list of messages in the open channel or DM.',
    },
    {
      id: 'whatsapp-chats',
      site: 'WhatsApp Web',
      label: 'Chat list',
      hosts: ['web.whatsapp.com'],
      selectors: ['#pane-side'],
      note: 'Left pane with contact names and last-message previews.',
    },
    {
      id: 'whatsapp-conversation',
      site: 'WhatsApp Web',
      label: 'Open conversation',
      hosts: ['web.whatsapp.com'],
      selectors: ['#main'],
      note: 'The open chat with its messages and header.',
    },
    {
      id: 'teams-chats',
      site: 'Teams',
      label: 'Chat list',
      hosts: ['teams.microsoft.com', 'teams.live.com'],
      selectors: ['[data-tid="chat-list"]', '[data-tid="simple-collab-dnd-rail"]'],
      note: 'The list of chats with names and previews.',
    },
    {
      id: 'discord-dms',
      site: 'Discord',
      label: 'Direct-message list',
      hosts: ['discord.com'],
      selectors: ['nav[aria-label="Private channels"]', '[aria-label="Direct Messages"]'],
      note: 'The list of direct-message conversations.',
    },
    {
      id: 'github-settings',
      site: 'GitHub',
      label: 'Settings pages',
      hosts: ['github.com'],
      path: /(^|\/)settings(\/|$)/,
      selectors: ['main'],
      note: 'All account and repository settings pages (emails, keys, secrets, tokens).',
    },
    {
      id: 'aws-account',
      site: 'AWS console',
      label: 'Account menu and account ID',
      hosts: ['console.aws.amazon.com'],
      selectors: [
        '[data-testid="awsc-nav-account-menu-button"]',
        '#nav-usernameMenu',
        '[data-testid="awsc-copy-accountid"]',
      ],
      note: 'The account name/ID button in the top bar and the account ID in its menu.',
    },
  ];

  /** Comma-joined selectors of the rules that apply to url. A rule is on unless enabled[id] === false. */
  function rulesFor(url, enabled) {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return '';
    }
    const S = root.ShareSafeState;
    const host = S.siteKeyFor(url);
    const on = enabled || {};
    const out = [];
    for (const rule of RULES) {
      if (on[rule.id] === false) continue;
      if (!rule.hosts.some((h) => S.hostMatches(host, h))) continue;
      if (rule.path && !rule.path.test(u.pathname)) continue;
      out.push(...rule.selectors);
    }
    return out.join(', ');
  }

  /** Every enabled rule's selectors, whatever the site. Used by the demo page (test.html). */
  function allRules(enabled) {
    const on = enabled || {};
    return RULES.filter((rule) => on[rule.id] !== false)
      .flatMap((rule) => rule.selectors)
      .join(', ');
  }

  root.ShareSafeSiteRules = { RULES, rulesFor, allRules };
})(typeof globalThis !== 'undefined' ? globalThis : self);
