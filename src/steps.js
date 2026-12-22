// The hands: runs one step, then reports what REALLY happened. Used for Claude's steps (streamed or not), instant
// commands and routines, so all of them are checked the same way.
//
// A step returns { result: 'ok' | 'unverified', what, note } or throws. 'ok' means the screen changed the way that kind
// of step should change it (or the step is one that never shows anything, like copy). Anything else is 'unverified',
// and Glider never tells you a task is done on the strength of an unverified step.
'use strict';
const { execFile } = require('child_process');
const { hasCardNumber, redact } = require('./redact');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (o, keys) => { const r = {}; for (const k of keys) if (o[k] !== undefined) r[k] = o[k]; return r; };

// Chrome-family and Safari only (AppleScript); a blank tab is the new-tab page or about:blank.
function useBlankTab(app, url) {
  const chromium = /chrome|brave|edge|arc|vivaldi|opera|chromium|comet|dia/i.test(app);
  const safari = /^safari$/i.test(app);
  if (!chromium && !safari) return Promise.resolve(false);
  const q = (x) => '"' + String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const script = chromium
    ? `tell application ${q(app)}\nif (count of windows) is 0 then return "no"\nset t to active tab of front window\nset u to URL of t\nif u starts with "chrome://newtab" or u starts with "chrome://new-tab-page" or u is "about:blank" or u is "" then\nset URL of t to ${q(url)}\nreturn "yes"\nend if\nreturn "no"\nend tell`
    : `tell application "Safari"\nif (count of windows) is 0 then return "no"\nset t to current tab of front window\nset u to ""\ntry\nset u to URL of t\nend try\nif u is missing value or u is "" or u is "favorites://" or u is "about:blank" then\nset URL of t to ${q(url)}\nreturn "yes"\nend if\nreturn "no"\nend tell`;
  return new Promise((res) => execFile('/usr/bin/osascript', ['-e', script], { timeout: 3000 }, (e, out) => res(!e && String(out).trim() === 'yes')));
}

/** Chrome tab groups in one step: select each group's tabs (click, then ⌘-click), right-click,
 *  "Add Tabs to New Group" (or "… to Group ▸ New Group" when groups exist), type the name, Return. */
async function groupTabs(h, s) {
  if (s.name) await h.request('focus_app', { name: s.name });
  const menu = async (label, secs) => { try { return await h.request('find', { label, timeout: secs }, (secs + 3) * 1000); } catch { return null; } };
  const done = [];
  for (const g of s.groups || []) {
    const { tabs } = await h.request('tabs');
    const used = new Set();
    const picked = [];
    for (const want of g.tabs || []) {
      const w = String(want).toLowerCase();
      const i = tabs.findIndex((t, k) => !used.has(k) && t.title.toLowerCase().includes(w));
      if (i >= 0) { used.add(i); picked.push(tabs[i]); }
    }
    if (!picked.length) throw new Error(`no tab titles contain ${JSON.stringify(g.tabs)} (group "${g.name}"); done so far: ${done.join(', ') || 'none'}`);
    await h.request('click', { x: picked[0].x, y: picked[0].y });
    for (const t of picked.slice(1)) await h.request('click', { x: t.x, y: t.y, modifiers: 'cmd' });
    await h.request('right_click', { x: picked[0].x, y: picked[0].y });
    let item = await menu('to new group', 1.2);
    if (!item) {
      const sub = await menu('to group', 1.0);
      if (!sub) { await h.request('key', { combo: 'escape' }).catch(() => {}); throw new Error(`Chrome's tab menu has no group option (group "${g.name}")`); }
      await h.request('click', { x: sub.x, y: sub.y });
      item = await menu('new group', 1.5);
    }
    if (!item) { await h.request('key', { combo: 'escape' }).catch(() => {}); throw new Error(`could not find "New Group" in Chrome's menu (group "${g.name}")`); }
    await h.request('click', { x: item.x, y: item.y });
    await new Promise((r) => setTimeout(r, 350));   // the name editor opens with its field focused
    await h.request('type', { text: String(g.name || '') + '\n' });
    await new Promise((r) => setTimeout(r, 250));
    done.push(`${g.name} (${picked.length} tab${picked.length === 1 ? '' : 's'})`);
  }
  return { ok: true, groups: done };
}

const PRESSABLE = new Set(['AXButton', 'AXLink', 'AXMenuItem', 'AXMenuBarItem', 'AXCheckBox', 'AXRadioButton', 'AXTab', 'AXPopUpButton', 'AXDisclosureTriangle', 'AXMenuButton']);
const CHANGES_SCREEN = new Set(['focus_app', 'open_url', 'search', 'focus_window']);

/**
 * Wait until the front app stops changing, instead of a fixed sleep (Steelman / mac-cua): quick apps are read
 * after ~0.2 s, a page that is still loading gets up to `max`. "Stopped changing" = the same fingerprint (front app,
 * window title, focused element, window contents count) for `quiet` ms.
 */
async function waitSettled(h, { quiet = 200, max = 2500, poll = 60 } = {}) {
  const t0 = Date.now();
  let last = null, since = t0;
  while (Date.now() - t0 < max) {
    const fp = (await h.request('fingerprint', {}).catch(() => ({}))).fp || '';
    if (fp !== last) { last = fp; since = Date.now(); }
    else if (Date.now() - since >= quiet) return Date.now() - t0;
    await new Promise((r) => setTimeout(r, poll));
  }
  return Date.now() - t0;
}

/** Background mode for the act being run (set by the act call or by the streamed copy of it). */
let bg = null;   // { app } while working in the background
async function setBackground(h, on, app) {
  if (!on) { if (bg) { bg = null; await h.request('bg_target', { off: true }).catch(() => {}); } return null; }
  const r = await h.request('bg_target', app ? { name: app } : { browser: true });
  if (r.error) throw new Error(r.error);
  bg = { app: r.app };
  return r;
}
const background = () => bg;

/** Go where the steps should happen: "front", "w3", or "background: Google Chrome". */
async function goTo(h, where) {
  const w = String(where || 'front').trim();
  const b = w.match(/^background(?:\s*[:,-]?\s*(.*))?$/i);
  await setBackground(h, !!b, b?.[1]);
  if (/^\[?w?\d+\]?$/i.test(w)) await focusWindow(h, w);
}

/** Bring one window ("w3", 3) to the front, so keys, typing and clicks go to it and not to its neighbour. */
async function focusWindow(h, win) {
  const id = parseInt(String(win).replace(/^\[?w/i, ''), 10);
  if (!id) throw new Error(`"${win}" is not a window number like w2`);
  const r = await h.request('windows', { action: 'arrange', layout: 'focus', windows: [id] });
  return { result: 'ok', what: r.front ? `w${id} ${redact(r.front)}` : `w${id}` };
}

// ---- Did it work? ----
const fingerprint = async (h, ref) => (await h.request('fingerprint', { deep: true, ...(ref !== undefined ? { ref } : {}) }).catch(() => ({}))).fp || '';
/** Do it, then watch for a change for up to `wait` ms. */
async function changes(h, ref, wait, action) {
  const before = await fingerprint(h, ref);
  await action();
  const t0 = Date.now();
  do { if ((await fingerprint(h, ref)) !== before) return true; await sleep(50); } while (Date.now() - t0 < wait);
  return false;
}
// Keys that normally change nothing you can see: they can't be checked, so they count as done.
const SILENT_KEY = /^(?:(?:cmd|command)\+(?:shift\+)?[acxsz]|(?:shift\+)*(?:tab|space|escape|esc|left|right|up|down|home|end|pageup|pagedown|backspace|delete|forwarddelete)|(?:cmd|command|alt|option|ctrl)\+(?:shift\+)?(?:left|right|up|down))$/i;

const plain = (t) => String(t).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ');
/** Wait for the words that prove it worked: "Added to cart", "a|b" for either, "gone: Uploading" for disappeared.
 *  unchanged: the last step changed nothing, so words that are there already prove nothing; only new ones count.
 *  true / false, or null when the window can't be read (a private app). */
async function expected(h, expect, max = 2500, unchanged = false) {
  const gone = /^gone:\s*/i.test(expect);
  const words = plain(String(expect).replace(/^gone:\s*/i, '')).split('|').map((x) => x.trim()).filter(Boolean);
  if (!words.length) return true;
  // "X" or "12" has to stand by itself: as a piece of a longer word or number it is on every screen.
  const found = (seen, w) => (w.length > 2 ? seen.includes(w) : new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(seen));
  const t0 = Date.now();
  let first = true;
  do {
    const r = await h.request('look', { max: 600, keep_refs: true }).catch(() => null);
    if (r && (r.protected || r.private)) return null;   // its contents are hidden from Glider: nothing to check
    // Only the window's own title, address and contents: not Glider's notes around them.
    const seen = plain(`${r?.window || ''}\n${decode(r?.page || '')}\n${String(r?.tree || '').split('\n').filter((l) => /^(?:\[|Browser:|Tabs:|Keyboard focus:)/.test(l)).map((l) => l.replace(/^\[\d+\] /, '').replace(/ @-?\d+,-?\d+$/, '')).join('\n')}`);
    const has = words.some((w) => found(seen, w));
    if (r && has !== gone) return !(unchanged && first);
    if (r) first = false;
    await sleep(120);
  } while (Date.now() - t0 < max);
  return false;
}
const decode = (u) => { try { return decodeURIComponent(u.replace(/\+/g, ' ')); } catch { return u; } };

// ---- A pause before anything that can't be taken back, whatever Claude planned ----
const RISKY = /^(?:send(?: (?:now|message|email|reply|invite))?|submit(?: .*)?|post(?: now)?|publish|tweet|delete(?: .*)?|erase(?: .*)?|move to trash|empty trash|buy(?: now| it now)?|place (?:your )?order|pay(?: .*)?|confirm (?:order|purchase|payment|and pay)|book now|unsubscribe)$/i;
const MESSAGE_FIELD = /^(?:message|reply|type a message|write a (?:message|reply|comment)|add a comment|comment|tweet|post your reply)\b/i;
async function confirmFirst(h, what) {
  const r = await h.request('approved', { consume: true }).catch(() => ({}));
  if (r.ok_to_go) return;
  const c = await h.request('confirm', { message: what, seconds: 3 }, 20000);
  if (!c.approved) throw new Error('CANCELLED by the user: do not do it, and do not try another way.');
  await h.request('approved', { consume: true }).catch(() => {});
}

/** Turn a label or [n] into the thing itself, with its real name. */
async function target(h, s) {
  if (s.label && s.ref === undefined && s.x === undefined) {
    const t = await h.request('find', { label: s.label, role: s.role, timeout: 3 }, 6000);
    // "Send" found only inside "Send feedback to Google": probably not what was meant.
    const loose = t.exact === false && t.name && String(s.label).length < t.name.length * 0.5;
    return { at: pick(t, ['ref', 'x', 'y']), role: t.role, name: t.name || s.label, loose };
  }
  const at = pick(s, ['ref', 'x', 'y']);
  if (s.ref !== undefined) { const d = await h.request('describe', { ref: s.ref }); return { at: { ref: s.ref }, role: d.role, name: d.name || '' }; }
  return { at, name: '' };
}
const named = (t) => (t.name ? `“${redact(t.name).slice(0, 60)}”` : t.at.x !== undefined ? `(${t.at.x},${t.at.y})` : '');

async function click(h, s) {
  const t = await target(h, s);
  if (s.do !== 'right_click' && RISKY.test(String(t.name).trim())) await confirmFirst(h, `Click ${named(t)}`);
  const done = (ok, note) => ({ result: ok && !t.loose ? 'ok' : 'unverified', what: named(t), note: t.loose ? `only partly matches "${s.label}"` : note });
  // A plain click on a native button, tab or menu item is pressed through Accessibility, so your pointer never
  // moves. Anything else (or a press that does nothing) gets a real click.
  if ((s.do === 'click' || s.do === 'press') && t.at.ref !== undefined && process.env.GLIDER_POINTER !== '1' && PRESSABLE.has(t.role)) {
    try { await h.request('press', { ref: t.at.ref, native_only: true }); return done(true); } catch {}
  }
  const text = /TextField|TextArea|ComboBox|SearchField/.test(t.role || '');
  const ok = await changes(h, t.at.ref, 500, () => h.request(s.do === 'press' ? 'click' : s.do, t.at));
  return done(ok || text, 'nothing changed on screen');
}

async function type(h, s) {
  let text = String(s.text ?? ''), where = null;
  if (s.label || s.ref !== undefined || s.x !== undefined) { where = await target(h, s); await h.request('click', where.at); await sleep(60); }
  const f = await h.request('focus_info').catch(() => ({}));
  const field = f.label || where?.name || '';
  if (s.clear) { await h.request('key', { combo: 'cmd+a' }); }
  // In a message box Return sends: line breaks inside the text must not, and a final one is a send.
  if (MESSAGE_FIELD.test(field) && text.includes('\n')) {
    const send = /\n\s*$/.test(text), lines = text.trim().split('\n');
    for (let i = 0; i < lines.length; i++) { if (i) await h.request('key', { combo: 'shift+return' }); if (lines[i]) await h.request('type', { text: lines[i] }); }
    if (send) { await confirmFirst(h, `Send “${lines.join(' ').slice(0, 80)}”`); await h.request('key', { combo: 'return' }); }
  } else await h.request('type', { text });
  const nowhere = !where && !f.editable && (f.none || /Button|WebArea|Window|Link|Group/.test(f.role || ''));
  return { result: nowhere ? 'unverified' : 'ok', what: field ? `into “${redact(field).slice(0, 40)}”` : '', note: 'no text field had focus, so it may have gone nowhere' };
}

async function key(h, s) {
  const combo = String(s.combo ?? s.text ?? '');
  if (/^(?:return|enter)$/i.test(combo)) {
    const f = await h.request('focus_info').catch(() => ({}));
    if (MESSAGE_FIELD.test(f.label || '')) await confirmFirst(h, `Send this message${f.window ? ` in ${redact(f.window).slice(0, 40)}` : ''}`);
  }
  if (SILENT_KEY.test(combo)) { await h.request('key', { combo }); return { result: 'ok', what: combo }; }
  const ok = await changes(h, undefined, 700, () => h.request('key', { combo }));
  const f = await h.request('focus_info').catch(() => ({}));
  return { result: ok ? 'ok' : 'unverified', what: `${combo}${f.app ? ` in ${f.app}${f.window ? ` “${redact(f.window).slice(0, 40)}”` : ''}` : ''}`, note: 'nothing changed on screen' };
}

function searchUrl(s) {
  const q = encodeURIComponent(String(s.text || ''));
  const site = String(s.site || s.engine || 'google').toLowerCase().replace(/^www\.|\.(?:com|in|org)$/g, '');
  const ENGINES = {
    google: `https://www.google.com/search?q=${q}`,
    youtube: `https://www.youtube.com/results?search_query=${q}`,
    maps: `https://www.google.com/maps/search/${q}`,
    images: `https://www.google.com/search?tbm=isch&q=${q}`,
    news: `https://news.google.com/search?q=${q}`,
    amazon: `https://www.amazon.in/s?k=${q}`,
    flipkart: `https://www.flipkart.com/search?q=${q}`,
    github: `https://github.com/search?q=${q}`,
    wikipedia: `https://en.wikipedia.org/w/index.php?search=${q}`,
    reddit: `https://www.reddit.com/search/?q=${q}`,
    x: `https://x.com/search?q=${q}`,
    spotify: `https://open.spotify.com/search/${q}`,
    stackoverflow: `https://stackoverflow.com/search?q=${q}`,
    duckduckgo: `https://duckduckgo.com/?q=${q}`,
  };
  return ENGINES[site] || `https://www.google.com/search?q=${encodeURIComponent(`site:${s.site} `)}${q}`;
}

async function openUrl(h, s) {
  const url = String(s.text || s.url || '');
  if (!/^(https?|file):\/\//i.test(url)) throw new Error('open_url needs an http(s):// or file:// URL');
  const what = url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60);
  if (s.new_tab === false && !bg) {
    // Same tab: address bar, URL, Return in the browser that is in front (or the one named).
    if (s.name) await h.request('focus_app', { name: s.name });
    await h.request('key', { combo: 'cmd+l' });
    // Delete the address bar's inline suggestion, so Return opens exactly this URL.
    await h.request('type', { text: url });
    await h.request('key', { combo: 'forwarddelete' });
    await h.request('key', { combo: 'return' });
    return { result: 'ok', what };
  }
  // No browser named: the one in front, or the one you used last, not the system default.
  if (!s.name && !bg) { const hint = await h.request('browser_hint').catch(() => ({})); if (hint.name) s = { ...s, name: hint.name }; }
  // An empty new tab in front: load the page there instead of adding yet another tab.
  if (!bg && s.name && await useBlankTab(s.name, url)) { await h.request('focus_app', { name: s.name }); return { result: 'ok', what }; }
  const args = [...(bg ? ['-g'] : []), ...(s.name ? ['-a', s.name, url] : [url])];
  await new Promise((res, rej) => execFile('/usr/bin/open', args, (e) => (e ? rej(new Error('could not open ' + url)) : res())));
  if (bg) await setBackground(h, true, s.name || bg.app);
  else if (s.name) await h.request('focus_app', { name: s.name });   // re-arm the focus guard on the browser
  return { result: 'ok', what };
}

/** Steps run in Glider itself (streamed) or in the tools process (through the socket). */
const askGlider = async (call, a) => (global.__gliderCalls?.[call] ? global.__gliderCalls[call](a) : require('./stream').callGlider(call, a));

async function runStep(h, s) {
  switch (s.do) {
    case 'click': case 'double_click': case 'triple_click': case 'right_click': case 'press': return click(h, s);
    case 'type': return type(h, s);
    case 'key': return key(h, s);
    case 'focus_window': return focusWindow(h, s.window ?? s.windows?.[0]);
    case 'arrange': case 'windows': {   // "windows" is the older name, still in saved routines
      const ids = (s.windows || (s.window ? [s.window] : [])).map((w) => parseInt(String(w).replace(/^\[?w/i, ''), 10)).filter(Boolean);
      const apps = s.apps || (s.app ? [s.app] : undefined);
      const r = await h.request('windows', { action: 'arrange', layout: s.layout || (s.do === 'windows' ? 'maximize' : 'grid'), ...(ids.length ? { windows: ids } : apps ? { apps } : {}), ...(s.limit ? { limit: s.limit } : {}) });
      return { result: 'ok', what: `${s.layout || 'grid'}: ${(r.apps || []).join(', ')}` };
    }
    case 'confirm': {
      const r = await h.request('confirm', { message: s.message ?? s.text ?? 'continue', seconds: Math.max(1, Math.min(Number(s.seconds) || 3, 15)) }, 25000);
      if (!r.approved) throw new Error('CANCELLED by the user: do not do it, and do not try another way.');
      return { result: 'ok', what: 'approved' };
    }
    case 'move': { const t = await target(h, s); await h.request('move', t.at); return { result: 'ok', what: named(t) }; }
    case 'scroll': { const t = s.label || s.ref !== undefined ? await target(h, s) : { at: pick(s, ['x', 'y']) }; await h.request('scroll', { ...t.at, dx: s.dx ?? 0, dy: s.dy ?? 400 }); return { result: 'ok' }; }
    // Streamed steps run inside Glider itself; act calls run in the tools process and go through the socket.
    case 'autonext': {
      const r = await askGlider('autonext', {});
      if (r?.error) throw new Error(r.error);
      return { result: 'ok' };
    }
    case 'autoscroll': {
      const a = { dir: s.dy < 0 || s.direction === 'up' ? -1 : 1, speed: s.speed || 'normal' };
      await askGlider('autoscroll', a);
      return { result: 'ok' };
    }
    case 'focus_app': {
      const name = s.name ?? s.app ?? s.text ?? '';
      if (bg) { await setBackground(h, true, name || bg.app); return { result: 'ok', what: bg.app }; }   // still hidden
      const r = await h.request('focus_app', { name }); return { result: 'ok', what: r?.note || r?.app || name };
    }
    case 'drag': {
      const t = await target(h, s);
      const to = s.to_label ? await h.request('find', { label: s.to_label, timeout: 3 }, 6000) : { x: s.to_x, y: s.to_y };
      const ok = await changes(h, undefined, 700, () => h.request('drag', { ...t.at, to_x: to.x, to_y: to.y }));
      return { result: ok ? 'ok' : 'unverified', what: `${named(t)}${to.name ? ` to “${to.name.slice(0, 40)}”` : ''}`, note: 'nothing changed on screen' };
    }
    case 'copy':
      // Same floor as typing: no card numbers via the clipboard either (paste would get around the type check).
      if (hasCardNumber(String(s.text ?? ''))) throw new Error('card_number: that looks like a payment card number. Glider never enters card numbers: ask the user to.');
      await h.request('set_clipboard', { text: String(s.text ?? '') }); return { result: 'ok' };
    case 'group_tabs': { const r = await groupTabs(h, s); return { result: 'ok', what: r.groups.join(', ') }; }
    case 'search': return openUrl(h, { ...s, text: searchUrl(s) });
    case 'open_url': return openUrl(h, s);
    case 'wait': {
      const ms = Math.min(Number(s.ms) || 300, 10000), end = Date.now() + ms;
      // A long wait ends the moment you say something: you should never have to talk to a Glider that is only waiting.
      while (ms > 1000 && end - Date.now() > 250) {
        await sleep(200);
        if ((await askGlider('heard', {}).catch(() => null))?.heard) return { result: 'heard', what: 'cut short, the user spoke' };
      }
      await sleep(Math.max(0, end - Date.now()));
      return { result: 'ok' };
    }
    default: throw new Error(`unknown step "${s.do}"`);
  }
}

/** One line per step for Claude: what was hit, and whether it did anything. */
const report = (n, s, r) => `${n}. ${s.do}${r?.what ? ` ${r.what}` : ''}: ${!r || r.result !== 'unverified' ? 'ok' : `NOT CONFIRMED (${r.note || 'nothing changed'})`}`;

module.exports = { runStep, report, waitSettled, goTo, setBackground, background, focusWindow, expected, CHANGES_SCREEN, RISKY, MESSAGE_FIELD, sleep };
