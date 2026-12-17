'use strict';
const { callTool } = require('../src/mcp');
const L = (c) => c.filter((x) => x.type === 'text').map((x) => x.text).join('\n').split('\n');
const tabs = (c) => L(c).filter((l) => /TabButton/.test(l)).length;
const hdr = (c) => L(c).filter((l) => /^App:|Keyboard focus|FAILED/.test(l)).join(' | ');
(async () => {
  let c = await callTool('act', { steps: [{ do: 'focus_app', name: 'TextEdit' }, { do: 'key', combo: 'cmd+end' }, { do: 'type', text: ' [keys ok]' }] });
  console.log('TextEdit:', hdr(c), '|', (L(c).find((l) => /TextArea/.test(l)) || '').slice(-40));
  c = await callTool('act', { steps: [{ do: 'focus_app', name: 'Google Chrome' }] });
  const before = tabs(c);
  console.log('Chrome before:', hdr(c), '| tabs:', before);
  c = await callTool('act', { steps: [{ do: 'key', combo: 'cmd+t' }, { do: 'wait', ms: 500 }] });
  console.log('after cmd+t:', hdr(c), '| tabs:', tabs(c));
  if (tabs(c) > before) await callTool('act', { steps: [{ do: 'key', combo: 'cmd+w' }], look_after: false });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
