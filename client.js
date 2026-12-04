/**
 * dsh-mvm-attach — browser half: show where each Bot's tools act.
 *
 * Reads the attachment table from the owner-only route
 * `/api/mvm-attach/attachments` and labels attached Bots in the DS Bot
 * surface without editing its bundle:
 *
 *   - bot rail rows   (`.bt-row[data-bot-id] .bt-row-title`): "<container>" after the name
 *   - narrow rail     (`.bt-tile[data-bot-id]`): a small corner tag with the container name
 *   - chat pill       (`.bt-head > .bt-pill`): "<container>" for the open Bot
 *
 * Only attributes are added (`data-mvm-attach`); the text is drawn by CSS
 * `::after`, so React keeps owning every node. A MutationObserver re-applies
 * the attributes when the surface re-renders. Bots without an attachment get
 * no label: they work on the dsh host.
 *
 * Classic script in the ModuleLoader CJS-factory form (as dsh-mobile-bot-ui).
 */
(function () {
  'use strict';

  const PLUGIN_ID = 'dsh-mvm-attach';
  const STYLE_ID = PLUGIN_ID + '/style';
  const ATTR = 'data-mvm-attach';
  const ROUTE = '/api/mvm-attach/attachments';
  const POLL_MS = 5000;

  const CSS = [
    '.bt-row-title[' + ATTR + ']::after{',
    '  content:attr(' + ATTR + ');',
    '  margin-left:6px;padding:0 6px;border-radius:8px;',
    '  font-size:0.72em;font-weight:600;line-height:1.5;vertical-align:1px;white-space:nowrap;',
    '  color:#0b5d3b;background:rgba(16,185,129,.16);border:1px solid rgba(16,185,129,.45);',
    '}',
    '.bt-tile[' + ATTR + ']{position:relative;}',
    '.bt-tile[' + ATTR + ']::after{',
    '  content:attr(' + ATTR + ');position:absolute;left:50%;bottom:-2px;transform:translateX(-50%);',
    '  max-width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;',
    '  padding:0 4px;border-radius:6px;font-size:9px;font-weight:700;line-height:14px;',
    '  color:#fff;background:#059669;box-shadow:0 0 0 2px var(--bt-bg, #fff);',
    '}',
    '.bt-head > .bt-pill[' + ATTR + ']::after{',
    '  content:attr(' + ATTR + ');',
    '  margin-left:8px;padding:0 7px;border-radius:9px;',
    '  font-size:0.78em;font-weight:600;line-height:1.6;white-space:nowrap;',
    '  color:#0b5d3b;background:rgba(16,185,129,.16);border:1px solid rgba(16,185,129,.45);',
    '}',
    '@media (prefers-color-scheme: dark){',
    '  .bt-row-title[' + ATTR + ']::after,.bt-head > .bt-pill[' + ATTR + ']::after{color:#a7f3d0;background:rgba(16,185,129,.18);}',
    '}',
  ].join('\n');

  function messageOf(error) {
    return error && error.message ? error.message : String(error);
  }

  function apply(ctx) {
    const d = typeof document === 'undefined' ? null : document;
    if (!d) return;
    /** botId -> label text */
    let labels = new Map();
    let observer = null;
    let timer = null;
    let scheduled = false;
    let stopped = false;

    function setAttr(node, value) {
      if (!node) return;
      if (value) {
        if (node.getAttribute(ATTR) !== value) node.setAttribute(ATTR, value);
      } else if (node.hasAttribute(ATTR)) {
        node.removeAttribute(ATTR);
      }
    }

    function paint() {
      scheduled = false;
      if (stopped) return;
      for (const row of d.querySelectorAll('.bt-row[data-bot-id]')) {
        setAttr(row.querySelector('.bt-row-title'), labels.get(row.getAttribute('data-bot-id')));
      }
      for (const tile of d.querySelectorAll('.bt-tile[data-bot-id]')) {
        setAttr(tile, labels.get(tile.getAttribute('data-bot-id')));
      }
      // The open Bot is the rail entry marked current; a group room has none.
      const current = d.querySelector('.bt-row[aria-current="page"][data-bot-id], .bt-tile[aria-current="page"][data-bot-id]');
      const openLabel = current ? labels.get(current.getAttribute('data-bot-id')) : undefined;
      for (const pill of d.querySelectorAll('.bt-head > .bt-pill')) {
        setAttr(pill, pill.closest('.bt-dialog') ? undefined : openLabel);
      }
    }

    function schedule() {
      if (scheduled || stopped) return;
      scheduled = true;
      setTimeout(paint, 16);
    }

    async function refresh() {
      try {
        const response = await fetch(ROUTE, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        const body = await response.json();
        const next = new Map();
        for (const entry of (body && body.attachments) || []) {
          if (entry && entry.botId && entry.instance) next.set(entry.botId, String(entry.instance));
        }
        labels = next;
        schedule();
      } catch (_ignored) {
        // Offline or the Host is restarting: keep the last labels.
      }
    }

    function install() {
      stopped = false;
      if (!d.getElementById(STYLE_ID)) {
        const style = d.createElement('style');
        style.id = STYLE_ID;
        style.textContent = CSS;
        (d.head || d.documentElement).appendChild(style);
      }
      if (typeof MutationObserver === 'function') {
        observer = new MutationObserver(schedule);
        observer.observe(d.body || d.documentElement, {
          childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'data-bot-id'],
        });
      }
      refresh();
      timer = setInterval(function () {
        if (d.visibilityState !== 'hidden') refresh();
      }, POLL_MS);
      d.addEventListener('visibilitychange', refresh);
    }

    function dispose() {
      stopped = true;
      if (observer) observer.disconnect();
      observer = null;
      if (timer) clearInterval(timer);
      timer = null;
      d.removeEventListener('visibilitychange', refresh);
      for (const node of d.querySelectorAll('[' + ATTR + ']')) node.removeAttribute(ATTR);
      const style = d.getElementById(STYLE_ID);
      if (style) style.remove();
    }

    if (ctx && typeof ctx.effect === 'function') {
      try {
        ctx.effect(function () {
          install();
          return dispose;
        }, PLUGIN_ID + ': attachment labels');
        return;
      } catch (error) {
        console.warn('[' + PLUGIN_ID + '] cannot schedule the label effect: ' + messageOf(error));
      }
    }
    install();
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    try {
      window.__ModuleLoader__.load({
        id: PLUGIN_ID,
        factory: function () {
          return { apply: apply, inject: [] };
        },
      });
    } catch (error) {
      console.warn('[' + PLUGIN_ID + '] client half failed to boot: ' + messageOf(error));
    }
  }
})();
