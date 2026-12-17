'use strict';
const { callTool } = require('../src/mcp');
(async () => {
  const c = await callTool('act', { steps: [{ do: 'focus_app', name: 'TextEdit' }, { do: 'key', combo: 'cmd+down' }, { do: 'type', text: ' Ünïcode ✓ 🚀 #$%&*(A-Z)' }] });
  const L = c.map((x) => x.text || '').join('\n').split('\n');
  console.log(L.filter((l) => /^\d\.|FAILED|Keyboard focus/.test(l)).join(' / '));
  console.log('text ends with:', (L.find((l) => /TextArea/.test(l) && /value=/.test(l)) || '(no text area)').replace(/ \(focused\).*/, '').slice(-45));
  process.exit(0);
})();
