// Drives the MCP server over stdio the way Claude Code does, and checks each answer.
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const steps = process.argv.slice(2);
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'glider.js'), 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', id = 0;
const waiting = new Map();
srv.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); }
});
const rpc = (method, params) => new Promise((r) => { const n = ++id; waiting.set(n, r); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
const call = async (name, args) => {
  const t = Date.now();
  const m = await rpc('tools/call', { name, arguments: args });
  const ms = Date.now() - t;
  const c = m.result?.content || [];
  const text = c.filter((x) => x.type === 'text').map((x) => x.text).join(' | ');
  const img = c.find((x) => x.type === 'image');
  console.log(`${m.result?.isError ? '✗' : '✓'} ${name} ${ms}ms: ${text.slice(0, 400).replace(/\n/g, '\n    ')}${img ? `\n    [image ${Math.round(img.data.length * 0.75 / 1024)} KB]` : ''}`);
  return m;
};
(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  console.log('✓ initialize:', init.result.serverInfo);
  const list = await rpc('tools/list', {});
  console.log('✓ tools:', list.result.tools.map((t) => t.name).join(', '));
  for (const s of steps.length ? steps : ['basic']) {
    if (s === 'basic') {
      await call('show_text', { text: '🧪 Glider smoke test: drawing a circle, box and arrow' });
      await call('point', { x: 400, y: 400, kind: 'circle', text: 'circle', ttl: 4 });
      await call('point', { x: 700, y: 400, kind: 'box', text: 'box', ttl: 4 });
      await call('point', { x: 1000, y: 400, kind: 'arrow', text: 'arrow', ttl: 4 });
      await call('confirm', { message: 'finish the smoke test', seconds: 2 });
      await call('clear_marks', {});
      await call('show_text', { text: '' });
    } else if (s === 'look') {
      await call('look', {});
      await call('look', { image: true });
    }
  }
  srv.kill();
})();
