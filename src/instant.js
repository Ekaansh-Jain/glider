// Instant commands: short, unambiguous requests ("scroll down", "next tab", "open Safari",
// "search YouTube for lofi") run locally in milliseconds, with no call to Claude.
// Anything that does not match exactly goes to Claude as before.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

/** Lowercase, drop punctuation and polite padding ("hey glider, can you please …"). */
function normalize(text) {
  let t = String(text).toLowerCase().replace(/[“”"',!?।]|\.(?!\w)/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) {
    t = t.replace(/^(hey |ok |okay |yo )?(glider|claude) /, '')
      .replace(/^(?:yes|yeah|i said|no i said) (?=\S+ ?\S*)/, '')
      .replace(/^(please |kindly |can you |could you |would you |will you |just |now |and |so |quickly |go ahead and |i want to |i wanna |i'd like to |i would like to |let's |lets |let us |try to )/, '')
      .replace(/ (please|now|for me|karo|kar do|kardo|zara|real quick|quickly|right now|thanks|thank you)$/, '')
      .trim();
  }
  return canonical(t);
}

/** Map common variations onto the phrasings the rules know (no model, ~0.1 ms). */
const SYNONYMS = [
  [/\b(fresh|blank|empty|another|one more|1 more)( new)? tab\b/g, 'new tab'],
  [/^(pull up|bring up|fire up|load up|start up|boot up|show me|show) /, 'open '],
  [/^(take me to|navigate to|head to|head over to|go over to|jump to|switch over to|bring me to) /, 'go to '],
  [/^(shut|kill|get rid of|remove) (this |the |that )?tab$/, 'close tab'],
  [/^(go|move|scroll) (a (little |bit )?)?(lower|further down|down a bit|down a little)$/, 'scroll down'],
  [/^(go|move) down( a bit| a little)?$/, 'scroll down'],
  [/^(go|move) up( a bit| a little)?$/, 'scroll up'],
  [/^scroll (a (little )?bit|a little) (down|up)$/, 'scroll $3'],
  [/^make it (louder|quieter)$/, '$1'],
  [/^turn (the )?(volume|sound) (up|down)$/, 'volume $3'],
  [/^(turn off|kill) (the )?(sound|audio)$/, 'mute'],
  [/^(make|go) (it |this )?full ?screen$/, 'full screen'],
  [/^(refresh|reload) (it|this|that)$/, 'reload'],
  [/^(what was|go to) (the )?previous page$/, 'go back'],
  [/^(.+?) (khol do|kholo|open kar do|open karo|chalu karo)$/, 'open $1'],
  [/^(.+?) tab (band karo|band kar do|close karo)$/, 'close tab'],
  [/^(upar|oopar) (jao|karo|scroll karo)$/, 'scroll up'],
  [/^(neeche|niche) (jao|karo|scroll karo)$/, 'scroll down'],
];
function canonical(t) {
  for (const [re, to] of SYNONYMS) t = t.replace(re, to);
  return t.replace(/\s+/g, ' ').trim();
}

/** Levenshtein distance, for app names misheard by a letter or two ("spotfy", "safar"). */
function dist(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const SITES = 'google|youtube|maps|images|news|amazon|flipkart|github|wikipedia|reddit|x|twitter|spotify|stack ?overflow|duckduckgo';

const BROWSERS = 'chrome|google chrome|safari|firefox|brave|arc|edge|microsoft edge|opera|vivaldi';
const BROWSER_APPS = /chrome|safari|firefox|brave|arc|edge|opera|vivaldi|chromium|orion|zen/i;

const KNOWN_SITES = {
  youtube: 'https://www.youtube.com/', gmail: 'https://mail.google.com/', google: 'https://www.google.com/',
  github: 'https://github.com/', twitter: 'https://x.com/', x: 'https://x.com/', instagram: 'https://www.instagram.com/',
  linkedin: 'https://www.linkedin.com/', reddit: 'https://www.reddit.com/', netflix: 'https://www.netflix.com/',
  amazon: 'https://www.amazon.in/', flipkart: 'https://www.flipkart.com/', chatgpt: 'https://chatgpt.com/',
  'google maps': 'https://maps.google.com/', maps: 'https://maps.google.com/', 'google drive': 'https://drive.google.com/',
  drive: 'https://drive.google.com/', 'google docs': 'https://docs.google.com/', calendar: 'https://calendar.google.com/',
  'google calendar': 'https://calendar.google.com/', wikipedia: 'https://www.wikipedia.org/', 'stack overflow': 'https://stackoverflow.com/',
  stackoverflow: 'https://stackoverflow.com/', 'whatsapp web': 'https://web.whatsapp.com/', hotstar: 'https://www.hotstar.com/',
  'google sheets': 'https://sheets.google.com/', 'google slides': 'https://slides.google.com/', 'google meet': 'https://meet.google.com/',
  'google photos': 'https://photos.google.com/', 'google translate': 'https://translate.google.com/', 'google keep': 'https://keep.google.com/', 'google news': 'https://news.google.com/',
  'prime video': 'https://www.primevideo.com/', notion: 'https://www.notion.so/', figma: 'https://www.figma.com/',
};
/** A URL for a site name or a domain ("github.com"), or null. */
function siteUrl(name) {
  const n = name.trim().toLowerCase();
  if (KNOWN_SITES[n]) return KNOWN_SITES[n];
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|in|org|net|io|dev|ai|app|co|me|gg|tv|edu|gov|so|xyz)$/.test(n)) return `https://${n}/`;
  return null;
}

/** Each rule: regex on the normalized text → steps (same format as the act tool) and a short label. */
const RULES = [
  [/^(?:scroll )?(?:down|neeche|niche)(?: scroll)?(?: (a lot|more|a bit|a little|further|a page|one page|fast))?$|^page down$/, (m, t) => ({ steps: [{ do: 'scroll', dy: /a lot|page/.test(t) ? 1200 : 500 }], label: 'Scrolled down', harmless: true })],
  [/^(?:scroll )?(?:up|upar|oopar)(?: scroll)?(?: (a lot|more|a bit|a little|further|a page|one page|fast))?$|^page up$/, (m, t) => ({ steps: [{ do: 'scroll', dy: /a lot|page/.test(t) ? -1200 : -500 }], label: 'Scrolled up', harmless: true })],
  // Bare "top" / "bottom" are ambiguous (page or window?): they need a verb or "of the page", or the window context below.
  [/^(go |scroll )(to )?(the )?(top|very top)( of (the )?page)?$|^(the )?top of (the )?page$/, () => ({ steps: [{ do: 'key', combo: 'cmd+up' }], label: 'Top of page', harmless: true })],
  [/^(go |scroll )(to )?(the )?(bottom|end)( of (the )?page)?$|^(the )?(bottom|end) of (the )?page$/, () => ({ steps: [{ do: 'key', combo: 'cmd+down' }], label: 'Bottom of page', harmless: true })],
  // "keep scrolling (slowly) until I say stop": one smooth scroll that runs until you speak or press Esc.
  [/^(?:(?:keep|continue|start|auto) ?scroll(?:ing)?|scroll (?:continuously|slowly|nonstop|automatically))(?: (down|up))?(?: (slowly|slow|fast|faster|quickly))?(?: (?:until|till) i (?:say|tell you)(?: to)? stop)?$/,
    (m) => ({ autoscroll: { dir: m[1] === 'up' ? -1 : 1, speed: /slow/.test(m[0]) ? 'slow' : /fast|quick/.test(m[0]) ? 'fast' : 'normal' }, label: `Scrolling${/slow/.test(m[0]) ? ' slowly' : ''} (say stop)`, harmless: true })],
  [/^(go )?back$|^peeche( jao)?$|^previous page$/, () => ({ steps: [{ do: 'key', combo: 'cmd+[' }], label: 'Back', browser: true })],
  [/^(go )?forward$|^aage( jao)?$/, () => ({ steps: [{ do: 'key', combo: 'cmd+]' }], label: 'Forward', browser: true })],
  [/^(go to |switch to )?(the )?next tab$|^agla tab$/, () => ({ steps: [{ do: 'key', combo: 'ctrl+tab' }], label: 'Next tab', harmless: true })],
  [/^(go to |switch to )?(the )?previous tab$|^pichla tab$/, () => ({ steps: [{ do: 'key', combo: 'ctrl+shift+tab' }], label: 'Previous tab', harmless: true })],
  [/^(open )?(a )?new tab$|^naya tab( kholo)?$/, () => ({ steps: [{ do: 'key', combo: 'cmd+t' }], label: 'New tab', browser: true })],
  [/^close (this |the )?tab$|^tab band( karo)?$/, () => ({ steps: [{ do: 'key', combo: 'cmd+w' }], label: 'Closed tab', browser: true })],
  [/^(reopen|restore) (the )?(last |closed )*tab$/, () => ({ steps: [{ do: 'key', combo: 'cmd+shift+t' }], label: 'Reopened tab', browser: true })],
  [/^(reload|refresh)( (the |this )?page)?$/, () => ({ steps: [{ do: 'key', combo: 'cmd+r' }], label: 'Reloaded', browser: true })],
  [/^zoom in$/, () => ({ steps: [{ do: 'key', combo: 'cmd+=' }], label: 'Zoomed in', harmless: true })],
  [/^zoom out$/, () => ({ steps: [{ do: 'key', combo: 'cmd+-' }], label: 'Zoomed out', harmless: true })],
  [/^(reset zoom|actual size)$/, () => ({ steps: [{ do: 'key', combo: 'cmd+0' }], label: 'Zoom reset', harmless: true })],
  [/^undo( that)?$/, () => ({ steps: [{ do: 'key', combo: 'cmd+z' }], label: 'Undo' })],
  [/^redo( that)?$/, () => ({ steps: [{ do: 'key', combo: 'cmd+shift+z' }], label: 'Redo' })],
  [/^select all$/, () => ({ steps: [{ do: 'key', combo: 'cmd+a' }], label: 'Selected all' })],
  [/^(copy|copy that|copy this)$/, () => ({ steps: [{ do: 'key', combo: 'cmd+c' }], label: 'Copied' })],
  [/^(paste|paste it|paste that)$/, () => ({ steps: [{ do: 'key', combo: 'cmd+v' }], label: 'Pasted' })],
  [/^(find|search) (on |in )?(this |the )?page$/, () => ({ steps: [{ do: 'key', combo: 'cmd+f' }], label: 'Find', browser: true })],
  [/^(go )?full ?screen$/, () => ({ steps: [{ do: 'key', combo: 'ctrl+cmd+f' }], label: 'Full screen', notBrowser: true })],
  [/^new window$/, () => ({ steps: [{ do: 'key', combo: 'cmd+n' }], label: 'New window' })],
  // "put it on the left", "move this window to the bottom right", "isko left mein karo"
  [/^(?:put|move|snap|send|place|keep) (.+?) (?:on|to|at|in)? ?(?:the )?(left|right|top|bottom|top left|top right|bottom left|bottom right)(?: (?:side|half|corner))?(?: again)?$/, (m) => {
    const what = m[1].replace(/^(?:the|this|that|my) /, ''), layout = m[2].replace(' ', '-'), label = `Moved to the ${m[2]}`;
    if (/^(?:window|window back)$/.test(what)) return { windows: { action: 'arrange', layout, limit: 1 }, label };
    // "it", "this": a window only if one was just moved. On a slide or a canvas it is something else.
    if (/^(?:it|this|that|it back)$/.test(m[1])) return { windows: { action: 'arrange', layout, limit: 1 }, label, afterWindow: true };
    const app = findApp(what, true);
    return app ? { windows: { action: 'arrange', layout, apps: [app], limit: 1 }, label: `Moved ${app} to the ${m[2]}` } : null;
  }],
  [/^maximi[sz]e(?: (?:it|this|(?:this |the )?window))?$|^make (?:this|the) window (?:big|bigger|full)$/, () => ({ windows: { action: 'arrange', layout: 'maximize', limit: 1 }, label: 'Maximized' })],
  [/^make it (?:big|bigger|full)$/, () => ({ windows: { action: 'arrange', layout: 'maximize', limit: 1 }, label: 'Maximized', afterWindow: true })],
  [/^(put (them |these |windows )?)?side by side$|^split (the )?screen$/, () => ({ windows: { action: 'arrange', layout: 'columns', limit: 2 }, label: 'Side by side' })],
  [/^(volume|sound) up$|^louder$/, () => ({ volume: +12, label: 'Volume up', harmless: true })],
  [/^(volume|sound) down$|^(quieter|softer)$/, () => ({ volume: -12, label: 'Volume down', harmless: true })],
  [/^(mute|unmute)$/, (m) => ({ mute: m[1] === 'mute', label: m[1] === 'mute' ? 'Muted' : 'Unmuted' })],
  // search youtube for X / search X on youtube / youtube pe X search karo / google X
  [new RegExp(`^search (${SITES}) for (.+)$`), (m) => ({ steps: [{ do: 'search', site: site(m[1]), text: m[2] }], label: `Searching ${m[1]}` })],
  [new RegExp(`^search (?:for )?(.+?) on (${SITES})$`), (m) => ({ steps: [{ do: 'search', site: site(m[2]), text: m[1] }], label: `Searching ${m[2]}` })],
  [new RegExp(`^(${SITES}) (?:pe|par|mein) (.+?) (?:search|dhundo|chalao)(?: karo)?$`), (m) => ({ steps: [{ do: 'search', site: site(m[1]), text: m[2] }], label: `Searching ${m[1]}` })],
  // "google docs", "google chrome": a thing with that name, not a search for "docs".
  [/^(google .+)$/, (m) => {
    const url = siteUrl(m[1]); if (url) return { steps: [{ do: 'open_url', text: url }], label: `Opened ${m[1]}` };
    const app = findApp(m[1], true); return app ? { steps: [{ do: 'focus_app', name: app }], label: `Opened ${app}` } : null;
  }],
  [/^google (.+)$/, (m) => ({ steps: [{ do: 'search', site: 'google', text: m[1] }], label: 'Searching Google' })],
  // "open a chrome tab", "new tab in safari": that browser, then a new tab.
  [new RegExp(`^(?:open |start )?(?:a )?(?:new )?(${BROWSERS}) tab$|^(?:open |start )?(?:a )?new tab (?:in|on) (${BROWSERS})$`), (m) => {
    const app = findApp(m[1] || m[2]);
    return app ? { steps: [{ do: 'focus_app', name: app }, { do: 'wait', ms: 150 }, { do: 'key', combo: 'cmd+t' }], label: `New ${app} tab` } : null;
  }],
  // "open youtube and search for lofi", "youtube pe lofi chalao" handled above; this is the "open … and search" form.
  [new RegExp(`^(?:open|go to) (${SITES}) and (?:search|look) (?:for )?(.+)$`), (m) => ({ steps: [{ do: 'search', site: site(m[1]), text: m[2] }], label: `Searching ${m[1]}` })],
  // "open youtube", "go to github.com", "open gmail in chrome": a website, unless an app by that name is installed.
  [new RegExp(`^(?:open|go to|visit|launch) (?:the )?([a-z0-9. -]+?)(?: website| site| dot com)?(?: (?:in|on) (${BROWSERS}))?$`), (m) => {
    if (!m[2] && findApp(m[1], true)) return null;   // an installed app wins; the next rule opens it
    const url = siteUrl(m[1]);
    if (!url) return null;
    const step = { do: 'open_url', text: url };
    if (m[2]) step.name = findApp(m[2]) || undefined;
    return { steps: [step], label: `Opened ${url.replace(/^https:\/\/(www\.)?/, '').replace(/\/$/, '')}` };
  }],
  // open / switch to <installed app>
  [/^(?:open|launch|start|switch to|go to|shift to|move to) (?:the )?(.+?)(?: app| window)?$|^(.+?) (?:kholo|open karo|chalao)$/, (m) => {
    const app = findApp(m[1] || m[2], /\b(?:the|my|this|that) /.test(m[0]));   // "open the photo" is not Photos
    return app ? { steps: [{ do: 'focus_app', name: app }], label: `Opened ${app}` } : null;
  }],
];

function site(s) { return s.replace(/ /g, '') === 'twitter' ? 'x' : s.replace(/ /g, ''); }

let appCache = null;
/** Installed apps by lowercase name. Only an exact app name counts, so "open my last email" still goes to Claude. */
function findApp(name, exact = false) {
  if (!appCache) {
    appCache = new Map();
    for (const dir of ['/Applications', '/System/Applications', '/System/Applications/Utilities', '/Applications/Utilities', path.join(os.homedir(), 'Applications')]) {
      let list = [];
      try { list = fs.readdirSync(dir); } catch { continue; }
      for (const f of list) if (f.endsWith('.app')) appCache.set(f.slice(0, -4).toLowerCase(), f.slice(0, -4));
    }
    for (const [alias, real] of [['chrome', 'google chrome'], ['vs code', 'visual studio code'], ['vscode', 'visual studio code'], ['settings', 'system settings'], ['whatsapp', 'whatsapp']]) {
      if (appCache.has(real)) appCache.set(alias, appCache.get(real));
    }
  }
  const q = String(name).toLowerCase().trim().replace(/^the /, '').replace(/ app$/, '');
  if (appCache.has(q)) return appCache.get(q);
  // One letter off for short names, two for long ones; only when exactly one app is that close.
  if (exact || q.length < 4) return null;
  const plural = (a, b) => a === b + 's' || b === a + 's';
  const close = [...new Set([...appCache.entries()].filter(([k]) => !plural(q, k) && dist(q, k) <= (q.length >= 7 ? 2 : 1)).map(([, v]) => v))];
  return close.length === 1 ? close[0] : null;
}

const COMPOUND = /\b(?:and|then|aur|phir)\b.*\b(?:open|play|click|tell|show|read|sort|add|find|get|give|compare|pick|choose|select|put|make|send|write|copy|close|go|scroll|watch|buy|order|filter|save|download|summari[sz]e|check|see|do|karo|chalao|kholo|batao)\b|\bthen\b/;
const POINTS_AT = /^(?:it|this|that|these|those|them|him|her|here|there|more)$|\b(?:this|that|these|those) (?:one|person|guy|product|song|video|word|name|place|thing|item|error|page|channel|actor)\b/;

/** Returns a plan for text, or null when Claude should handle it. */
function match(text) {
  const t = normalize(text);
  if (!t || t.split(' ').length > 12) return null;
  for (const [re, make] of RULES) {
    const m = t.match(re);
    if (!m) continue;
    // More than the rule understands: a second request inside the first ("search YouTube for X and play the first
    // one"), or something only the screen explains ("search Amazon for this").
    const parts = m.slice(1).filter(Boolean);
    if (parts.some((x) => COMPOUND.test(x) || POINTS_AT.test(x) && !/^(?:put|move|snap|send|place|keep) /.test(t))) return null;
    const plan = make(m, t);
    if (plan) return plan;
  }
  return null;
}

// Right after a window was moved, a bare position ("bottom right", "no, left I said") moves it again.
const WINDOW_FOLLOWUP = /^(?:no |now |and |i said |actually )*(?:on |to |at )?(?:the )?(left|right|top|bottom|top left|top right|bottom left|bottom right|bottom-left|bottom-right|top-left|top-right)(?: (?:side|half|corner))?(?: (?:i said|please|instead|one))*$/;

const AGAIN = /^(again|do (it|that) again|once more|one more time|repeat( that)?|phir se|fir se|dobara|ek baar aur)$/;

// Right after a scroll or volume change: "a little more", "more", "a lot more", "too far", "back a bit", "less".
const MORE = /^(?:(?:a )?(?:little|bit|tiny bit|touch|wee bit) more|(?:a )?(?:little|bit) (?:more|further)|more|keep going|further|a lot more|way more|much more|thoda aur|aur|aur thoda|zyada)$/;
const LESS = /^(?:too (?:far|much)|(?:go )?back(?: a (?:bit|little))?|(?:a )?(?:little|bit) less|less|thoda kam|kam|wapas)$/;
function adjust(last, n) {
  if (!last) return null;
  const more = MORE.test(n), less = !more && LESS.test(n);
  if (!more && !less) return null;
  const big = /lot|way|much|zyada/.test(n), small = /little|bit|touch|thoda/.test(n);
  const k = big ? 2 : small ? 0.5 : 1;
  const sc = last.steps?.length === 1 && last.steps[0].do === 'scroll' ? last.steps[0] : null;
  if (sc) {
    const base = last.base ?? sc.dy;   // always relative to what you first asked for, so "more, more" doesn't shrink
    const dy = Math.round(base * (less ? -0.5 : k));
    return { base, steps: [{ do: 'scroll', dy }], label: less ? (dy < 0 ? 'Back up a bit' : 'Back down a bit') : `Scrolled ${dy > 0 ? 'down' : 'up'} ${small ? 'a little ' : ''}more` };
  }
  if (last.volume) {
    const base = last.base ?? last.volume;
    const v = Math.round(Math.abs(base) * (less ? 0.5 : k)) * Math.sign(base) * (less ? -1 : 1);
    return { base, volume: v, label: v > 0 ? 'Louder' : 'Quieter' };
  }
  return null;
}

function osa(script) {
  return new Promise((res) => execFile('/usr/bin/osascript', ['-e', script], () => res()));
}

/** Run a plan through the helper. `runStep` comes from steps.js so instant steps behave exactly like Claude's. */
async function run(h, plan, runStep) {
  // Plans that start by switching or opening (open Chrome tab, open youtube, search, volume) don't touch the
  // app in front, so it doesn't matter what that is (even Claude). Others act in the app you're looking at.
  const first = plan.steps?.[0]?.do;
  const standalone = ['focus_app', 'open_url', 'search'].includes(first) || plan.volume || plan.mute !== undefined;
  const front = standalone ? null : await h.request('adopt_front');   // refused for protected apps
  // Freefall's rule, adopted: ⌘R, ⌘[, ⌘T, ⌘W… mean other things outside a browser (Reply in Mail, Run in Xcode),
  // so these run instantly only when a browser is in front. Otherwise Claude decides.
  if (plan.browser && !BROWSER_APPS.test(front?.app || '')) return false;
  if (plan.notBrowser && BROWSER_APPS.test(front?.app || '')) return false;   // "make it full screen": the video, probably
  let seen = true;
  if (plan.steps) for (const s of plan.steps) { const r = await runStep(h, s); if (r?.result === 'unverified') seen = false; }
  if (plan.windows) await h.request('windows', plan.windows);
  if (plan.autoscroll) global.__gliderCalls?.autoscroll?.(plan.autoscroll);
  if (plan.volume && !(await global.__gliderVolume?.(plan.volume))) await osa(`set volume output volume ((output volume of (get volume settings)) + ${plan.volume})`);
  if (plan.mute !== undefined) await osa(`set volume output muted ${plan.mute}`);
  return { seen };
}

class Instant {
  constructor(h, runStep) { this.h = h; this.runStep = runStep; this.last = null; }
  /** Try to handle text locally. Resolves to the label when handled, or null. */
  async handle(text) {
    // A routine you saved ("standup") replays its steps locally, no model.
    const rt = require('./features').routines.match(text);
    if (rt) {
      const t0 = Date.now();
      for (const [i, s] of rt.steps.entries()) {
        // Half a routine is worse than none: say where it stopped, and let Claude finish it.
        try { await this.runStep(this.h, s); } catch (e) { return { stuck: `The routine "${rt.name}" stopped at step ${i + 1} of ${rt.steps.length} (${e.message}). Steps before that are done. Finish it: ${JSON.stringify(rt.steps.slice(i))}` }; }
        await new Promise((r) => setTimeout(r, 120));
      }
      return { label: `Ran “${rt.name}” (${rt.steps.length} steps)`, ms: Date.now() - t0 };
    }
    const n = normalize(text);
    let plan = AGAIN.test(n) ? this.last : match(text);
    if (!plan && Date.now() - (this.lastAt || 0) < 15000) plan = adjust(this.last, n);
    const windowsNow = Date.now() - Math.max(this.windowAt || 0, global.__gliderWindowAt || 0) < 45000;
    if (plan?.afterWindow && !windowsNow) return null;
    const wm = !plan && windowsNow && n.match(WINDOW_FOLLOWUP);
    if (wm) plan = { windows: { action: 'arrange', layout: wm[1].replace(' ', '-'), limit: 1 }, label: `Moved to the ${wm[1].replace('-', ' ')}` };
    if (!plan) return null;
    const t0 = Date.now();
    const ran = await run(this.h, plan, this.runStep);
    if (ran === false) return null;
    this.last = plan; this.lastAt = Date.now();
    if (plan.windows) this.windowAt = Date.now();
    return { label: ran.seen ? plan.label : `Pressed ${plan.steps.at(-1).combo || plan.steps.at(-1).do}, but nothing changed`, seen: ran.seen, ms: Date.now() - t0 };
  }
  /** Claude moved a window: bare positions said next refer to that window. */
  noteWindowMove() { this.windowAt = Date.now();
  }
}

const isCommand = (text) => { const n = normalize(text); return AGAIN.test(n) || MORE.test(n) || LESS.test(n) || !!match(text) || WINDOW_FOLLOWUP.test(n); };

module.exports = { Instant, match, normalize, isCommand };
