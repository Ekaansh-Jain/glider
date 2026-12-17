// Talks to the native Glider.app over its unix socket, launching it when needed.
'use strict';
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');

const SOCK = path.join(os.homedir(), '.glider', 'glider.sock');
const APP = path.join(os.homedir(), 'Applications', 'Glider.app');

class Helper extends EventEmitter {
  constructor(sock) {
    super();
    this.sock = sock;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
  }

  request(method, params = {}, timeoutMs = 20000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`glider helper timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sock.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  _data(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event) { this.emit('event', msg); this.emit(msg.event, msg); continue; }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(String(msg.error)));
      else p.resolve(msg.result);
    }
  }

  close() { this.sock.end(); }
}

function tryConnect() {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(SOCK);
    s.setEncoding('utf8');
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
}

function launchApp() {
  if (!fs.existsSync(APP)) {
    throw new Error(`Glider.app is not built. Run: npm run build (needs Xcode Command Line Tools)`);
  }
  return new Promise((resolve) => execFile('/usr/bin/open', ['-g', APP], () => resolve()));
}

async function connect({ launch = true } = {}) {
  let sock;
  try {
    sock = await tryConnect();
  } catch (e) {
    if (!launch) throw e;
    await launchApp();
    const deadline = Date.now() + 8000;
    while (!sock) {
      try { sock = await tryConnect(); } catch (err) {
        if (Date.now() > deadline) throw new Error('Glider.app did not start: ' + err.message);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  const h = new Helper(sock);
  sock.on('data', (d) => h._data(d));
  sock.on('close', () => {
    for (const p of h.pending.values()) { clearTimeout(p.timer); p.reject(new Error('glider helper disconnected')); }
    h.pending.clear();
    h.emit('close');
  });
  return h;
}

module.exports = { connect, SOCK, APP };
