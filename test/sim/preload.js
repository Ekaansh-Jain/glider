// Loaded into Glider (and its MCP process) with NODE_OPTIONS=--require. It points Glider at a private ~/.glider and
// sends "open this URL" / AppleScript to the simulated Mac, so the real, unmodified code runs without touching yours.
'use strict';
const os = require('os'), net = require('net'), path = require('path'), cp = require('child_process');
const HOME = process.env.GLIDER_SIM_HOME;
if (HOME && /glider\.js$/.test(process.argv[1] || '')) {
  os.homedir = () => HOME;
  const ask = (method, params) => new Promise((res) => {
    const c = net.createConnection(path.join(HOME, '.glider', 'glider.sock')); let b = '';
    c.on('connect', () => c.write(JSON.stringify({ id: 1, method, params }) + '\n'));
    c.on('data', (d) => { b += d; if (b.includes('\n')) { c.destroy(); res(JSON.parse(b.split('\n')[0]).result || {}); } });
    c.on('error', () => res({}));
  });
  const real = cp.execFile;
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (file === '/usr/bin/open') {
      const url = args.find((a) => /^(https?|file):/.test(a)), i = args.indexOf('-a');
      ask('sim_open', { url, app: i >= 0 ? args[i + 1] : undefined, bg: args.includes('-g') }).then(() => cb(null, '', '')); return;
    }
    if (file === '/usr/bin/osascript') { ask('sim_script', { script: args[1] }).then((r) => cb(null, r.out || '', '')); return; }
    return real(file, args, opts, cb);
  };
  // Background coding workers: pretend, and remember what was asked.
  const spawn = cp.spawn;
  cp.spawn = (cmd, args, opts) => {
    if (cmd === 'claude' && args[0] === '-p' && args[1] !== '--input-format') {
      ask('sim_worker', { prompt: args[1], cwd: opts.cwd });
      return spawn('/bin/sh', ['-c', 'sleep 2; echo \'{"result":"Fixed the undefined user check in auth.js.","is_error":false}\''], opts);
    }
    return spawn(cmd, args, opts);
  };
}
