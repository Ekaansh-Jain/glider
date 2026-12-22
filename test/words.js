// Local, instant checks of how speech is understood: no Mac, no model.  node test/words.js
'use strict';
const fs = require('fs'), real = fs.readdirSync;
const APPS = ['Google Chrome', 'Photos', 'Notes', 'Music', 'Safari', 'Spotify', 'TextEdit', 'Calendar', 'Finder', 'Claude'];
fs.readdirSync = (d, ...a) => (/Applications/.test(String(d)) ? (d === '/Applications' ? APPS.map((x) => x + '.app') : []) : real(d, ...a));
const { match } = require('../src/instant'), { incomplete, bare } = require('../src/ears'), { topics } = require('../src/prompt');
let bad = 0; const ok = (c, what) => { if (!c) { bad++; console.log('✗ ' + what); } };
const label = (t) => match(t)?.label || null;
// Handled at once, and as what.
for (const [t, want] of [['Scroll down', 'Scrolled down'], ['scroll down a bit please', 'Scrolled down'], ['Google Docs', 'Opened google docs'], ['open Google Chrome', 'Opened Google Chrome'], ['google best earbuds', 'Searching Google'],
  ['search YouTube for lofi', 'Searching youtube'], ['open spotfy', 'Opened Spotify'], ['open photos', 'Opened Photos'], ['put Chrome on the left', 'Moved Google Chrome to the left'], ['yes next tab', 'Next tab'], ['put this window on the right', 'Moved to the right'],
  ['open youtube and search for rock and roll', 'Searching youtube'], ['turn the volume up', 'Volume up'], ['go back', 'Back'], ['Shift to the Claude window', 'Opened Claude'], ['go to Claude', 'Opened Claude'], ['switch to the Safari window', 'Opened Safari']]) ok(label(t) === want, `"${t}" → ${label(t)}, wanted ${want}`);
// Must reach Claude.
for (const t of ['Scroll down to the comments and tell me the top comment', 'Search YouTube for lofi beats and play the first one', 'open the photo', 'open the note', 'search amazon for this', 'google this error', 'search Amazon for a bottle and sort by price', 'scroll up to the title',
  'put the logo on the left', 'move the resume to the right', 'go to the last tab', 'open my last email', 'open the second result', 'google docs and make a new one', 'search youtube for that song', 'open Spotify and play my gym playlist']) ok(!match(t), `"${t}" should go to Claude, got ${label(t)}`);
// Held until you go on / complete as they are.
for (const t of ['open the', 'arrange those tabs in a', 'search for', 'send it to', 'I want you to', 'open Chrome and']) ok(incomplete(t), `"${t}" should be held`);
for (const t of ['zoom in', 'log in', 'turn it on', 'turn that on', 'open Safari please', 'do it now', 'and that one also', 'press play', 'tell me what this is', 'what is this for', 'who is this from', 'click search', 'close it', 'sign me in', 'where the files are']) ok(!incomplete(t), `"${t}" is complete`);
ok(bare('YouTube.') === bare('you tube') && bare('add it') !== bare('add it no'), 'bare');
// Extra instructions only when they apply.
for (const [t, w] of [['Tell me when this price drops', 'STANDING'], ['when is my dentist appointment', ''], ['open the first one', ''], ['show me how to hide a layer', 'TEACHING'], ['fix this error', 'CODE'], ['which one should I buy', 'ADVICE'], ['group my tabs', 'TABS'], ['remember I use Chrome', 'MEMORY'], ['whenever Sam replies tell me', 'STANDING']]) ok(w ? topics(t).includes(w) : !topics(t), `topic of "${t}": ${topics(t).slice(0, 30)}`);
console.log(bad ? `${bad} wrong` : '✓ words'); process.exit(bad ? 1 : 0);
