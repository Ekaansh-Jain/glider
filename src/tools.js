// The tools Claude gets. Few, distinct, and each says when to use it.
'use strict';
const at = {
  ref: { type: 'integer', description: 'Element number [n] from a screen read' },
  label: { type: 'string', description: 'Or its visible text; found when the step runs, waiting up to 3 s for it' },
  role: { type: 'string', description: 'Narrows a label: Button, TextField, Link…' },
  x: { type: 'number' }, y: { type: 'number' },
};
const reply = { type: 'string', description: 'If this finishes the request: what to tell the user, one short sentence. Glider says it once the call succeeds, and you are done.' };

const TOOLS = [
  {
    name: 'look',
    description: 'Read the screen: the open windows (wN) and the front window\'s elements ([n] Role "label" @x,y) in reading order. Not needed when the request already came with a [Screen] that has what you need.',
    inputSchema: { type: 'object', properties: {
      app: { type: 'string', description: 'Read this running app instead of the front one (without switching to it)' },
      max: { type: 'integer', description: 'Most elements to list (default 250)' },
      image: { type: 'boolean', description: 'Add a screenshot: only for pictures, canvases, games, or when the text read is empty' },
    } },
  },
  {
    name: 'act',
    description: `Do steps in order. Every call costs seconds, so send the whole plan at once.
Steps ("do"):
click | double_click | triple_click | right_click: ref or label
type: text, into ref/label or the focused field; clear:true replaces what is there; end the text with \\n to press Return
key: combo ("cmd+t", "return")
scroll: dy (400 = down), optional ref
drag: ref/label to to_label
open_url: text (URL), opens a new tab; new_tab:false = in the current tab; name = which browser
search: text, site (google, youtube, maps, images, news, amazon, flipkart, github, wikipedia, reddit, x, spotify, stackoverflow, or a domain); faster than using a search box; same options as open_url
focus_app: name
arrange: layout for windows:[ids] or apps:[names] (none = all): grid, columns, rows, left, right, top, bottom, top-left, top-right, bottom-left, bottom-right, maximize, center, minimize, restore
confirm: message ("Send this to Riya"); shows a countdown the user can cancel; put it right before sending, posting, submitting, buying or deleting
copy: text, to the clipboard
autonext: on YouTube Shorts and similar, go to the next video each time one ends, until the user says stop or asks for something else
wait: ms, only for something about to load
You get each step's real outcome. "NOT CONFIRMED" means nothing visibly happened: do not count on it.`,
    // Order matters: Glider starts running steps while they are still being written, and needs these first.
    inputSchema: { type: 'object', properties: {
      where: { type: 'string', description: 'Write this first. "front" = the window in front now. "w3" = that window, brought to the front first: use it when they mean a window that isn\'t in front, or an app with several windows. "background: Google Chrome" = work in that app while their own stays in front: only if they ask for it, or for a standing order.' },
      steps: { type: 'array', items: { type: 'object', properties: {
        do: { type: 'string', enum: ['click', 'double_click', 'triple_click', 'right_click', 'type', 'key', 'scroll', 'drag', 'open_url', 'search', 'focus_app', 'arrange', 'confirm', 'copy', 'wait', 'group_tabs', 'autoscroll', 'autonext'] },
        ...at, text: { type: 'string' }, clear: { type: 'boolean' }, combo: { type: 'string' }, name: { type: 'string' }, site: { type: 'string' }, new_tab: { type: 'boolean' },
        dy: { type: 'number' }, to_label: { type: 'string' }, to_x: { type: 'number' }, to_y: { type: 'number' }, layout: { type: 'string' },
        windows: { type: 'array', items: { type: 'integer' } }, apps: { type: 'array', items: { type: 'string' } }, message: { type: 'string' }, ms: { type: 'number' },
        speed: { type: 'string' }, groups: { type: 'array', items: { type: 'object' } },
      }, required: ['do'] } },
      expect: { type: 'string', description: 'With reply: words that will be on screen only if it worked, e.g. "Added to cart", a page title, the text you typed. "a|b" = either; "gone: Uploading" = no longer there. Leave out if nothing visible changes.' },
      reply,
    }, required: ['where', 'steps'] },
  },
  {
    name: 'point',
    description: 'Draw a circle, box or arrow on the screen to show the user something. clear:true removes all marks.',
    inputSchema: { type: 'object', properties: { ...at, kind: { type: 'string', enum: ['circle', 'box', 'arrow'] }, text: { type: 'string', description: 'Short label next to it' }, ttl: { type: 'number', description: 'Seconds (default 10)' }, clear: { type: 'boolean' } } },
  },
  {
    name: 'context',
    description: 'Read the selected text and the clipboard. For "this text", "what I selected", "what I copied".',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'watch',
    description: 'Wait for something and then act: "when/if X happens, tell me / do Y". Glider checks it on this Mac every few seconds, for hours, at no cost. ' +
      'pin:true watches the element under the pointer ("this"); or {ref:n}; or give app + text that will appear (exact, distinctive words from the screen; a|b for either). For a number (below/above): pin it with {ref:n}, or give the words right next to it as text. cancel: an id or "all". list:true shows them.',
    inputSchema: { type: 'object', properties: {
      app: { type: 'string' },
      pin: { description: 'true, or {"ref":n}', anyOf: [{ type: 'boolean' }, { type: 'object' }] },
      text: { type: 'string' },
      until: { type: 'string', enum: ['appears', 'disappears', 'changes', 'below', 'above', 'settles'] },
      below: { type: 'number' }, above: { type: 'number' },
      then: { type: 'string', description: 'What to do when it happens, in plain words. Leave out to just tell the user.' },
      what: { type: 'string', description: 'Short name for it: "Sam replied"' },
      repeat: { type: 'boolean', description: 'Every time, not once' }, minutes: { type: 'number', description: 'How long to keep watching (default 240)' },
      cancel: { type: 'string' }, list: { type: 'boolean' }, reply,
    } },
  },
  {
    name: 'code_task',
    description: 'Start a background Claude Code session in one of the user\'s registered project folders. Returns at once; its result comes to you later.',
    inputSchema: { type: 'object', properties: {
      task: { type: 'string', description: 'Everything it needs: exact error text, file or page, what done looks like' }, project: { type: 'string' },
      mode: { type: 'string', enum: ['edit', 'ask', 'review', 'connectors'], description: 'edit (default) changes code; ask answers about it; review checks a PR or their changes; connectors reads Linear, Slack, GitHub… through their connectors, never sends' }, reply,
    }, required: ['task'] },
  },
  {
    name: 'remember',
    description: 'Save a lasting preference (note, with the app it is for) or the right spelling of a name (word), when the user states or asks for one.',
    inputSchema: { type: 'object', properties: { app: { type: 'string', description: 'App or site, or "any app"' }, note: { type: 'string' }, word: { type: 'string' }, reply } },
  },
  {
    name: 'save_routine',
    description: 'Save steps under a name so that saying the name replays them instantly. Labels only, no refs or coordinates.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, steps: { type: 'array', items: { type: 'object' } }, reply }, required: ['name', 'steps'] },
  },
];
module.exports = { TOOLS };
