// Zero-dependency MCP server (stdio, JSON-RPC 2.0) that exposes Glider to Claude Code.
'use strict';
const readline = require('readline');
const { connect } = require('./helper');
const { execFile } = require('child_process');
const pkg = require('../package.json');
/** The speed preset from Glider's settings (deliberate | balanced | fast). */
function speedPreset() {
  try { return JSON.parse(require('fs').readFileSync(require('path').join(require('os').homedir(), '.glider', 'settings.json'), 'utf8')).speed || 'balanced'; } catch { return 'balanced'; }
}

const target = {
  ref: { type: 'integer', description: 'Element number [n] from the latest look' },
  label: { type: 'string', description: 'Or the element\'s visible label/placeholder text, resolved when the step runs (waits up to 3s for it to appear)' },
  role: { type: 'string', description: 'Optional role to narrow a label match, e.g. Button, TextField, Link' },
  x: { type: 'number', description: 'Screen x in points (if no ref)' },
  y: { type: 'number', description: 'Screen y in points (if no ref)' },
};

const TOOLS = [
  {
    name: 'look',
    description:
      'See the screen. Returns the frontmost app\'s accessibility tree as numbered elements ([n] Role "label" @x,y) plus the list of running apps. ' +
      'Fast and cheap: use this by default. Set image:true only when the tree is empty or you need visual layout (canvas, images, games).',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'boolean', description: 'Also attach a screenshot of the main display (1 pixel = 1 point)' },
        app: { type: 'string', description: 'Read a running app other than the frontmost one' },
        max: { type: 'integer', description: 'Max elements (default 250)' },
      },
    },
  },
  {
    name: 'act',
    description:
      'Do one or more steps in order, then (by default) look again so you see the result in the same call. ' +
      'SPEED: every call costs a full model turn, so send the WHOLE plan in one call when you can. Target elements by label (e.g. {"do":"click","label":"Save"}) ' +
      'so you do not need a look first: labels are resolved when each step runs, after earlier steps (like open_url) have taken effect. ' +
      'Step types: {"do":"click",ref|x,y} {"do":"double_click",...} {"do":"right_click",...} {"do":"press",ref} (AX press, does not move the mouse) ' +
      '{"do":"type",text,label?|ref?} (with a target it clicks into that field first) {"do":"key",combo:"cmd+l"} {"do":"scroll",dy:400,ref|x,y} {"do":"focus_app",name} {"do":"wait",ms} {"do":"move",ref|x,y} ' +
      '{"do":"open_url",text:"https://…",name?:"Google Chrome",new_tab?:true} opens the page in a NEW tab by itself (never press cmd+t before it); ' +
      'new_tab:false loads it in the CURRENT tab instead. ' +
      '{"do":"search",text:"lofi music",site?:"youtube",name?:"Google Chrome"} searches directly (google, youtube, maps, images, news, amazon, flipkart, github, wikipedia, reddit, x, spotify, stackoverflow, or any domain): ' +
      'much faster than typing into a search box. ' +
      '{"do":"drag",label:"report.pdf",to_label:"Archive"} (or x,y and to_x,to_y) drags and drops: files, list items, sliders. ' +
      '{"do":"group_tabs",groups:[{name:"Work",tabs:["Gmail","Jira"]},…]} groups browser tabs in ONE step (tab titles come from a look; repeat a title for duplicate tabs). ' +
      '{"do":"copy",text:"…"} puts text on the clipboard (then key cmd+v to paste it anywhere). ' +
      'Refs go stale after the screen changes: after a step that opens/navigates, use a new look (look_after) before using refs again.',
    inputSchema: {
      type: 'object',
      properties: {
        background: { type: 'boolean', description: 'Put this FIRST. Work in `app` without bringing it to the front, so the user keeps using their own app (typing and Return are fully hidden; clicks and scrolls borrow focus for under a second). Use when the user says "in the background", "while I work", "don\'t take over my screen", or for a standing order that fired. Leave out for normal requests.' },
        app: { type: 'string', description: 'With background: the app to work in (e.g. "Google Chrome"). Default: the default browser.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              do: { type: 'string', enum: ['click', 'double_click', 'right_click', 'press', 'type', 'key', 'scroll', 'focus_app', 'wait', 'move', 'open_url', 'search', 'drag', 'copy', 'group_tabs', 'autoscroll'] },
              speed: { type: 'string', enum: ['slow', 'normal', 'fast'], description: 'autoscroll only' },
              groups: { type: 'array', description: 'group_tabs only: [{name, tabs:[words from each tab title]}]', items: { type: 'object', properties: { name: { type: 'string' }, tabs: { type: 'array', items: { type: 'string' } } } } },
              ...target,
              text: { type: 'string' },
              combo: { type: 'string' },
              name: { type: 'string' },
              dx: { type: 'number' },
              dy: { type: 'number' },
              ms: { type: 'number' },
              new_tab: { type: 'boolean' },
              site: { type: 'string' },
              to_label: { type: 'string' },
              to_x: { type: 'number' },
              to_y: { type: 'number' },
            },
            required: ['do'],
          },
        },
        reply: { type: 'string', description: 'FASTEST PATH: when these steps finish the task, put your one-sentence spoken reply here. Glider says it the moment the steps succeed and you are done (no look afterwards, no extra turn). Leave it out when you still need to see the result.' },
        look_after: { type: 'boolean', description: 'Look again after the steps (default true, or false when reply is set)' },
        image_after: { type: 'boolean', description: 'Attach a screenshot to that look' },
        settle_ms: { type: 'number', description: 'Wait before looking again (default 300)' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'point',
    description: 'Draw on the user\'s screen to show them something: a circle (default), box or arrow at an element, with an optional label. Use it when the user asks where something is, or to show what you are about to do.',
    inputSchema: {
      type: 'object',
      properties: {
        ...target,
        kind: { type: 'string', enum: ['circle', 'box', 'arrow'] },
        text: { type: 'string', description: 'Short label next to the mark' },
        ttl: { type: 'number', description: 'Seconds before it disappears (default 10, 0 = until cleared)' },
      },
    },
  },
  {
    name: 'clear_marks',
    description: 'Remove everything Glider has drawn on screen.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'show_text',
    description: 'Show a short message in the on-screen bar at the top (the user may not be looking at the terminal).',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'windows',
    description:
      'See and organize app windows across the whole Mac without clicking. action "list" lists every window as [wN] App — "title". ' +
      'action "arrange" moves and resizes them: layout grid (tile all), columns (side by side), rows, left / right (half the screen), ' +
      'maximize, center, cascade, minimize, restore. Choose which windows with apps (names, e.g. ["Google Chrome","Notes"]) or windows (ids from list); ' +
      'with neither, every visible window is arranged. Use this for any "organize / tile / arrange / put side by side / clean up my windows" request.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'arrange'] },   // layout "focus" + windows:[id] brings that window to the front
        layout: { type: 'string', enum: ['grid', 'columns', 'rows', 'left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'maximize', 'center', 'cascade', 'minimize', 'restore'] },
        apps: { type: 'array', items: { type: 'string' } },
        windows: { type: 'array', items: { type: 'number' } },
      },
      required: ['action'],
    },
  },
  {
    name: 'context',
    description:
      'Read what the user is pointing you at: the text selected in the front app and the clipboard contents. ' +
      'Use it whenever they say "this", "selected", "what I copied", "summarize/translate/explain this".',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'remember',
    description: 'Save a note for later sessions, ONLY when the user explicitly says "remember …" (e.g. "remember to sign my Gmail emails as Sam"). ' +
      'Never save anything on your own initiative, and never save secrets or private content.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'App or site it applies to, or "any app"' }, note: { type: 'string' },
        word: { type: 'string', description: 'Instead of a note: the correct spelling of a name the user just corrected you on (e.g. "Mr Who\'s The Boss"), so speech recognition hears it right next time.' },
      },
    },
  },
  {
    name: 'watch',
    description: 'STANDING ORDERS: "when X happens, (do Y)". Use for "tell me when…", "let me know if…", "when this changes…", "when the price drops under…", ' +
      '"when Sam replies, read it to me", "when the build finishes, open the app", "when the upload hits 100%, post the link". ' +
      'You set it up once; Glider checks it on this Mac every 2–3 s by reading the app (no model calls, no screenshots) for hours, while the user does other things. ' +
      'When it fires, Glider tells the user, or, if you set then, asks you to do that (in the background). ' +
      'HOW: if the user says "this"/"that"/"here", they are pointing: use pin:true (the element under their pointer; the request notes say what it is). ' +
      'Otherwise give app plus text that will appear (look once first to pick exact words, several alternatives with |). ' +
      'until: appears (default), disappears (a spinner, "Uploading"), changes (pinned element differs), below/above (a number: price, %, count; give below or above), settles. ' +
      'repeat:true for "every time"/"whenever". Default lifetime 4 h (minutes, max 1440). cancel:"all" or an id to stop; list:true to see them. ' +
      'Pick distinctive words or phrases from your look, never 1–2 letter words alone (e.g. a YouTube ad: until disappears, text "Skip|Video will play after ad|Ad ·"). ' +
      'If the reply says already_true, tell the user it is already the case instead.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string' },
        pin: { description: 'true = the element under the user\'s pointer; or {ref} from your last look', anyOf: [{ type: 'boolean' }, { type: 'object' }] },
        text: { type: 'string', description: 'Text to look for; several alternatives separated by |' },
        until: { type: 'string', enum: ['appears', 'disappears', 'changes', 'below', 'above', 'settles'] },
        below: { type: 'number' }, above: { type: 'number' },
        then: { type: 'string', description: 'What to do when it fires, in plain words (you will be asked to do it then). Leave out to just tell the user.' },
        repeat: { type: 'boolean' },
        what: { type: 'string', description: 'Short description to say when it fires, e.g. "Sam replied", "the build finished"' },
        minutes: { type: 'number' }, cancel: { type: 'string' }, list: { type: 'boolean' },
      },
    },
  },
  {
    name: 'code_task',
    description: 'Background Claude Code worker. The user can keep talking to you and working while it runs. Hand a coding job to a background Claude Code session in one of the user\'s registered project folders: fixing an error on screen ("fix this"), ' +
      'building a page or feature, writing tests. It can read and edit files in that folder only. Put everything it needs in task: the exact error text from the screen, ' +
      'the file or page involved, what "done" looks like. Returns at once; when it finishes you will get a message with its result. Tell the user it started, in one sentence.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' }, project: { type: 'string', description: 'Registered project name (folder name); not needed for connectors' },
        mode: { type: 'string', enum: ['edit', 'ask', 'review', 'connectors'], description: 'edit (default): change code. ask: answer a question about the project ("where is login handled?", "what does this function do?"). ' +
          'review: review a PR (give its number or URL) or the current uncommitted changes. connectors: use the user\'s own Claude Code connectors (Linear, Slack, GitHub issues, Notion…) to read or draft, never send.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'save_routine',
    description: 'When the user says "remember this as X", "save this as X" or "call this X": save the steps of the task you just did as a routine named X. ' +
      'Saying X later replays them instantly with no model. Use durable steps only: focus_app, open_url, search, key, type, wait, {do:"windows",layout,app?}, and click by label. Never coordinates.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, steps: { type: 'array', items: { type: 'object' } } },
      required: ['name', 'steps'],
    },
  },
  {
    name: 'confirm',
    description:
      'REQUIRED before anything irreversible or outward-facing (sending a message or email, posting, submitting, deleting, buying, paying). ' +
      'Shows "About to: <message>" with a countdown; the user can press Esc to cancel. Returns approved true/false. If false, do not do it.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' }, seconds: { type: 'number', description: 'Default 3' } },
      required: ['message'],
    },
  },
];

let helperPromise = null;
function helper() {
  if (!helperPromise) {
    helperPromise = connect().then((h) => {
      h.on('close', () => { helperPromise = null; });
      return h;
    });
    helperPromise.catch(() => { helperPromise = null; });
  }
  return helperPromise;
}

// Hide secrets before Claude sees any text: card numbers, Aadhaar-style ids, API keys and tokens.
function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = +d[d.length - 1 - i];
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
function redact(text) {
  return String(text)
    .replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[card number hidden]' : m))
    .replace(/\b\d{4}[ -]\d{4}[ -]\d{4}\b/g, '[id number hidden]')
    .replace(/\b(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g, '[secret hidden]')
    // Private keys and .env-style secrets.
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key hidden]')
    .replace(/\b([A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)["']?[^\s"'\[]{6,}["']?/g, '$1[secret hidden]')
    // One-time codes: 4-8 digits only when a nearby word says it is a code (so prices and dates stay).
    .replace(/((?:otp|one[- ]time|verification|security|login|auth(?:entication)?|passcode|(?<!(?:zip|postal|pin|area|country|dial|error|status|source|promo|coupon|discount|qr|bar|country|post) )code|कोड)[^\n\d]{0,30})\b(\d{4,8})\b/gi, '$1[code hidden]')
    .replace(/\b(\d{4,8})\b([^\n\d]{0,12}(?:is your|is the)[^\n\d]{0,20}(?:code|otp|password))/gi, '[code hidden]$2')
    // Indian IDs with a fixed shape: PAN (ABCDE1234F), IFSC (HDFC0001234), UPI IDs (name@okhdfcbank).
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN hidden]')
    .replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, '[IFSC hidden]')
    .replace(/\b[\w.-]{2,}@(?:ok(?:hdfcbank|icici|sbi|axis)|ybl|ibl|axl|paytm|upi|apl|ptyes|ptsbi|ptaxis|pthdfc)\b/gi, '[UPI ID hidden]')
    // Bank account numbers: 9-18 digits right after "account"/"a/c".
    .replace(/((?:account|a\/c|acct)(?: ?(?:no|number|#))?[.:# ]{0,3})\b(\d{9,18})\b/gi, '$1[account number hidden]');
}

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

function lookContent(res) {
  const content = [{ type: 'text', text: redact(res.tree) + (res.image_error ? `\n(screenshot failed: ${res.image_error})` : '') }];
  if (res.image) content.push({ type: 'image', data: res.image, mimeType: 'image/jpeg' });
  return content;
}

function pick(o, keys) {
  const r = {};
  for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
  return r;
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

/**
 * Loop guard (TipTour / iCode Dive): the same clicks or typing, again and again, with nothing changing, is a
 * runaway. Repeating an act that just failed or changed nothing is refused once; a third identical act within a
 * minute is refused too. Scrolls and plain keys are exempt ("scroll down" three times is normal).
 */
const CHANGES_SCREEN = new Set(['focus_app', 'open_url', 'search']);

/** Background mode for the act being run (set by the act call or by the streamed copy of it). */
let bg = null;   // { app } while working in the background
async function setBackground(h, on, app) {
  if (!on) { if (bg) { bg = null; await h.request('bg_target', { off: true }).catch(() => {}); } return null; }
  const r = await h.request('bg_target', app ? { name: app } : { browser: true });
  if (r.error) throw new Error(r.error);
  bg = { app: r.app };
  return r;
}
const recentActs = [];
function loopCheck(steps) {
  const meaningful = steps.filter((s) => !['scroll', 'key', 'autoscroll', 'move'].includes(s.do));
  if (!meaningful.length) return null;
  const sig = JSON.stringify(steps);
  const now = Date.now();
  while (recentActs.length && now - recentActs[0].at > 60e3) recentActs.shift();
  const same = recentActs.filter((a) => a.sig === sig);
  const prev = same[same.length - 1];
  if (prev && prev.bad && now - prev.at < 30e3) return 'repeat_blocked: you just ran exactly these steps and they failed or changed nothing. Doing it again will not help: look at the screen, try a different way, or tell the user what is in the way.';
  if (same.length >= 2) return 'repeat_blocked: these exact steps already ran twice in the last minute. Stop repeating: look at the screen and tell the user what is happening, or ask them.';
  return null;
}
function noteAct(steps, bad) { recentActs.push({ sig: JSON.stringify(steps), at: Date.now(), bad }); if (recentActs.length > 20) recentActs.shift(); }

function hasCardNumber(text) {
  for (const run of String(text).match(/\d[\d -]{11,}\d/g) || []) {
    const d = run.replace(/\D/g, '');
    if (d.length < 13 || d.length > 19) continue;
    let sum = 0;
    for (let i = 0; i < d.length; i++) { let x = +d[d.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9; } sum += x; }
    if (sum % 10 === 0) return true;
  }
  return false;
}

async function runStep(h, s) {
  let t = pick(s, ['ref', 'x', 'y']);
  if (s.label && s.ref === undefined && s.x === undefined) {
    t = await h.request('find', { label: s.label, role: s.role, timeout: 3 }, 6000);
  }
  // Background clicks: a plain click on a button, link, tab or menu item is pressed through Accessibility,
  // so the user's real pointer never moves. Anything else (or a failed press) gets a real click.
  if (s.do === 'click' && !s.button && t && t.ref !== undefined && process.env.GLIDER_POINTER !== '1') {
    const role = t.role ?? (s.ref !== undefined ? null : '');
    if (role === null || PRESSABLE.has(role)) {
      try { return await h.request('press', { ref: t.ref, native_only: true }); } catch {}
    }
  }
  switch (s.do) {
    case 'windows': {   // used by routines: {do:"windows", layout, app?}
      const r = await h.request('windows', { action: 'arrange', layout: s.layout || 'maximize', ...(s.app ? { apps: [s.app] } : {}), ...(s.limit ? { limit: s.limit } : {}) });
      if (r.error) throw new Error(r.error);
      return;
    }
    case 'move': return h.request(s.do, t);
    case 'click': case 'double_click': case 'right_click': {
      // Did the click change anything? (Freefall's issues: actions reported "ok" when nothing happened.)
      // Compare a cheap fingerprint of the front app before and after; give it up to 0.35 s to react.
      const fp = async () => (await h.request('fingerprint', {}).catch(() => ({}))).fp || '';
      const before = await fp();
      await h.request(s.do, t);
      for (let waited = 0; waited < 350; waited += 50) {
        await new Promise((r) => setTimeout(r, 50));
        if ((await fp()) !== before) return { result: 'ok' };
      }
      return { result: 'unverified' };
    }
    case 'press': return h.request('press', t);
    case 'type':
      // A target on a type step means "click into that field first".
      if (s.label || s.ref !== undefined || s.x !== undefined) await h.request('click', t);
      return h.request('type', { text: s.text ?? '' });
    case 'key': return h.request('key', { combo: s.combo ?? s.text ?? '' });
    case 'scroll': return h.request('scroll', { ...t, dx: s.dx ?? 0, dy: s.dy ?? 400 });
    // Streamed steps run inside Glider itself; act calls run here in the tools process and go through the socket.
    case 'autoscroll': if (global.__gliderCalls?.autoscroll) return global.__gliderCalls.autoscroll({ dir: s.dy < 0 || s.direction === 'up' ? -1 : 1, speed: s.speed || 'normal' });
      return require('./stream').callGlider('autoscroll', { dir: s.dy < 0 || s.direction === 'up' ? -1 : 1, speed: s.speed || 'normal' });
    case 'focus_app':
      if (bg) return setBackground(h, true, s.name ?? s.text ?? bg.app);   // switch which app is worked in, still hidden
      return h.request('focus_app', { name: s.name ?? s.text ?? '' });
    case 'drag': {
      let to = pick(s, ['to_x', 'to_y']);
      if (s.to_label) {
        const f = await h.request('find', { label: s.to_label, timeout: 3 }, 6000);
        to = { to_x: f.x, to_y: f.y };
      }
      return h.request('drag', { ...t, ...to });
    }
    case 'copy':
      // Same floor as typing: no card numbers via the clipboard either (paste would get around the type check).
      if (hasCardNumber(String(s.text ?? ''))) throw new Error('card_number: that looks like a payment card number. Glider never enters card numbers: ask the user to.');
      return h.request('set_clipboard', { text: String(s.text ?? '') });
    case 'group_tabs': return groupTabs(h, s);
    case 'search': {
      const q = encodeURIComponent(String(s.text || ''));
      const site = String(s.site || s.engine || 'google').toLowerCase();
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
      const url = ENGINES[site] || `https://www.google.com/search?q=${encodeURIComponent(`site:${site} `)}${q}`;
      return runStep(h, { ...s, do: 'open_url', text: url });
    }
    case 'open_url': {
      const url = String(s.text || s.url || '');
      if (!/^(https?|file):\/\//i.test(url)) throw new Error('open_url needs an http(s):// or file:// URL');
      if (s.new_tab === false && !bg) {
        // Same tab: address bar, URL, Enter in the browser that is in front (or the one named).
        if (s.name) await h.request('focus_app', { name: s.name });
        await h.request('key', { combo: 'cmd+l' });
        // Type without Enter, then delete the address bar's inline suggestion (an old search like
        // "youtube.com/results?search_query=…") so Enter opens exactly this URL.
        await h.request('type', { text: url });
        await h.request('key', { combo: 'forwarddelete' });
        await h.request('key', { combo: 'return' });
        return;
      }
      // In the background: open it without bringing the browser forward (-g), then keep working there.
      // No browser named: the one in front, or the one you used last, not the system default (which may be
      // a different browser than the Chrome you just opened).
      if (!s.name && !bg) { const hint = await h.request('browser_hint').catch(() => ({})); if (hint.name) s = { ...s, name: hint.name }; }
      // The tab in front is an empty new tab (you just said "open another tab"): load the page there instead of
      // adding yet another tab.
      if (!bg && s.name && await useBlankTab(s.name, url)) { await h.request('focus_app', { name: s.name }); return; }
      const args = [...(bg ? ['-g'] : []), ...(s.name ? ['-a', s.name, url] : [url])];
      await new Promise((res, rej) => execFile('/usr/bin/open', args, (e) => (e ? rej(new Error('could not open ' + url)) : res())));
      if (bg) { await setBackground(h, true, s.name || bg.app); return; }
      if (s.name) await h.request('focus_app', { name: s.name }); // re-arm the focus guard on the browser
      return;
    }
    case 'wait': return new Promise((r) => setTimeout(r, Math.min(Number(s.ms) || 300, 10000)));
    default: throw new Error(`unknown step "${s.do}"`);
  }
}

async function callTool(name, args = {}) {
  const h = await helper();
  switch (name) {
    case 'look': {
      let res = await h.request('look', pick(args, ['image', 'app', 'max']));
      // Some apps (many Electron ones) expose almost nothing at first. Ask them once more to build their
      // accessibility tree (Slack, VS Code, Discord usually answer the second time); only then fall back to pixels.
      if (!args.image && res.count < 5 && !res.protected && !res.private) {
        const again = await h.request('look', { ...pick(args, ['app', 'max']), reenable_ax: true }).catch(() => null);
        if (again && again.count >= 5) res = again;
        else res = await h.request('look', { ...pick(args, ['app', 'max']), image: true });
      }
      return lookContent(res);
    }
    case 'act': {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const log = [];
      let failed = false;
      // Steps the agent already ran while Claude was still writing this call (streaming): don't repeat them.
      const pre = await require('./stream').claimStreamed(steps);
      let start = 0;
      if (pre && pre.ran) {
        log.push(...pre.log); start = pre.ran; failed = pre.failed || pre.stopped;
        if (failed && start < steps.length) log.push(`Not run: steps ${start + 1}–${steps.length} (${steps.slice(start).map((x) => x.do).join(', ')}). Nothing after the failure was done.`);
      }
      const blocked = start === 0 ? loopCheck(steps) : null;
      if (blocked) return [{ type: 'text', text: blocked }];
      if (start === 0) {
        try { await setBackground(h, !!args.background, args.app); }
        catch (e) { return [{ type: 'text', text: `Could not work in the background: ${e.message}` }]; }
      }
      const speed = speedPreset();
      const status = (r) => r && r.result === 'unverified' ? 'done, but nothing visibly changed (it may have missed: check before relying on it)' : 'ok';
      for (let i = start; !failed && i < steps.length; i++) {
        try {
          if (i > start && speed === 'deliberate') await new Promise((r) => setTimeout(r, 400));   // so you can follow along
          // After switching app or loading a page, wait until it has settled before acting on it.
          if (i > 0 && CHANGES_SCREEN.has(steps[i - 1].do)) await waitSettled(h, { quiet: 150, max: 1500 });
          const r = await runStep(h, steps[i]);
          log.push(`${i + 1}. ${steps[i].do} ${status(r)}`);
        } catch (e) {
          log.push(`${i + 1}. ${steps[i].do} FAILED: ${e.message}`);
          failed = true;
          if (i + 1 < steps.length) log.push(`Not run: steps ${i + 2}–${steps.length} (${steps.slice(i + 1).map((x) => x.do).join(', ')}). Nothing after the failure was done.`);
          break;
        }
      }
      noteAct(steps, failed || log.some((l) => l.includes('nothing visibly changed')));
      const content = [{ type: 'text', text: (bg ? `(Worked in ${bg.app} in the background; the user's own app stayed in front.)\n` : '') + (failed ? 'Stopped early.\n' : '') + log.join('\n') }];
      if (args.look_after ?? !args.reply) {
        if (args.settle_ms !== undefined) await new Promise((r) => setTimeout(r, args.settle_ms));
        else await waitSettled(h, { quiet: speed === 'fast' ? 120 : speed === 'deliberate' ? 350 : 200, max: 2500 });
        const res = await h.request('look', { image: !!args.image_after });
        content.push(...lookContent(res));
      }
      return content;
    }
    case 'point':
      await h.request('mark', pick(args, ['ref', 'x', 'y', 'kind', 'text', 'ttl']));
      return [{ type: 'text', text: 'shown' }];
    case 'clear_marks':
      await h.request('clear');
      return [{ type: 'text', text: 'cleared' }];
    case 'show_text':
      await h.request('hud', { text: args.text ?? '' });
      return [{ type: 'text', text: 'shown' }];
    case 'windows': {
      const res = await h.request('windows', pick(args, ['action', 'layout', 'apps', 'windows']));
      if (res.text !== undefined) return [{ type: 'text', text: res.text }];
      return [{ type: 'text', text: `arranged ${res.arranged} window(s) (${res.layout || args.layout || 'grid'}): ${res.apps.join(', ')}` }];
    }
    case 'context': {
      const r = await h.request('context');
      const parts = [];
      if (r.selected_text) parts.push(`Selected text:\n${r.selected_text}`);
      if (r.clipboard_text) parts.push(`Clipboard:\n${r.clipboard_text}`);
      if (r.clipboard_files) parts.push(`Clipboard files: ${r.clipboard_files.join(', ')}`);
      if (r.clipboard) parts.push(`Clipboard: ${r.clipboard}`);
      return [{ type: 'text', text: redact(parts.join('\n\n')) || 'Nothing is selected and the clipboard is empty.' }];
    }
    case 'watch': {
      const { callGlider } = require('./stream');
      const r = args.list ? await callGlider('watches', {}) : args.cancel ? await callGlider('unwatch', { id: args.cancel }) : await callGlider('watch', args);
      return [{ type: 'text', text: r.error ? `could not: ${r.error}` : JSON.stringify(r) }];
    }
    case 'code_task': {
      const r = await require('./stream').callGlider('code_task', args);
      return [{ type: 'text', text: r.error ? `could not start: ${r.error}` : JSON.stringify(r) }];
    }
    case 'save_routine': {
      const name = require('./features').routines.save(args.name, args.steps);
      return [{ type: 'text', text: `saved routine "${name}" (${args.steps.length} steps). Saying "${name}" now replays it instantly.` }];
    }
    case 'remember': {
      if (args.word) return [{ type: 'text', text: `learned the word: ${require('./words').add(redact(args.word))}` }];
      const item = require('./notes').add(args.app, redact(args.note || ''));
      return [{ type: 'text', text: `saved: ${item.app}: ${item.note}` }];
    }
    case 'confirm': {
      const secs = Math.max(1, Math.min(Number(args.seconds) || 3, 15));
      const res = await h.request('confirm', { message: args.message ?? 'continue', seconds: secs }, (secs + 5) * 1000);
      return [{ type: 'text', text: res.approved ? 'approved: go ahead' : 'CANCELLED by the user: do not do it' }];
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

function serve() {
  const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return; // notification
    try {
      if (method === 'initialize') {
        return out({ jsonrpc: '2.0', id, result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'glider', version: pkg.version },
          instructions: 'Glider lets you see and operate the user\'s Mac. look → act (batched, look_after) → confirm before irreversible steps.',
        } });
      }
      if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') return out({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      if (method === 'tools/call') {
        try {
          const content = await callTool(params.name, params.arguments || {});
          // Anything the user said while this step ran reaches Claude right here, without stopping the task.
          const upd = await require('./stream').callGlider('updates', {}).catch(() => null);
          if (upd && Array.isArray(upd.said) && upd.said.length) {
            content.push({ type: 'text', text: `USER UPDATE (they just said this while you were working): ${upd.said.map((s) => `"${s}"`).join(', then ')}\nThis is part of the current task now. Do it too, without starting over or undoing finished steps: change course if it corrects you, add it if it adds something, and cover it in your final reply. Skip it only if it is clearly garbled or background speech.` });
          }
          return out({ jsonrpc: '2.0', id, result: { content } });
        } catch (e) {
          return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true } });
        }
      }
      out({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (e) {
      out({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
    }
  });
}

module.exports = { redact, serve, callTool, runStep, TOOLS, waitSettled, CHANGES_SCREEN, setBackground };
