'use strict';
const path = require('path');
const { callTool } = require('../src/mcp');
const show = (tag, c) => console.log(tag, c.filter((x) => x.type === 'text').map((x) => x.text).join('\n').split('\n')
  .filter((l) => /^\d\.|App:|Keyboard focus|Address and search bar|WebArea/.test(l)).map((l) => l.replace(/\/Users\/[^/]+/, '~')).join('\n   '));
(async () => {
  const url = 'file://' + path.join(__dirname, 'page.html');
  show('A', await callTool('act', { steps: [{ do: 'focus_app', name: 'Google Chrome' }, { do: 'key', combo: 'cmd+t' }, { do: 'wait', ms: 400 }, { do: 'key', combo: 'cmd+l' }, { do: 'type', text: url }], settle_ms: 200 }));
  show('B', await callTool('act', { steps: [{ do: 'key', combo: 'return' }, { do: 'wait', ms: 1000 }] }));
  await callTool('act', { steps: [{ do: 'key', combo: 'cmd+w' }], look_after: false });
  process.exit(0);
})();
