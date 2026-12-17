// Streaming steps: start each step of an act call the moment Claude has finished writing it,
// instead of waiting for the whole tool call (Freefall's "run each streamed line once", for Claude Code).
//
// The agent sees Claude's tool input as it is written (--include-partial-messages). Each complete step
// object in "steps" is run right away, in order. When Claude Code then calls the act tool, the MCP server
// asks this runner (over a private unix socket) what already ran, and only runs what is left.
'use strict';
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Complete objects in the top-level "steps" array of a partial JSON string, from character `from`. */
function completeSteps(buf) {
  const k = buf.search(/"steps"\s*:\s*\[/);
  if (k < 0) return [];
  let i = buf.indexOf('[', k) + 1;
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (; i < buf.length; i++) {
    const c = buf[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') { if (depth++ === 0) start = i; }
    else if (c === '}') { if (--depth === 0 && start >= 0) { try { out.push(JSON.parse(buf.slice(start, i + 1))); } catch {} start = -1; } }
    else if (c === ']' && depth === 0) break;
  }
  return out;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

class StreamRunner {
  constructor({ h, runStep, onStep = () => {}, shouldStop = () => false }) {
    this.h = h; this.runStep = runStep; this.onStep = onStep; this.shouldStop = shouldStop;
    this.blocks = new Map();   // content block index → stream
    this.recent = [];          // finished streams, waiting for the MCP server to claim them
    this.ids = new Set();      // tool_use ids whose steps were streamed
    this.sock = path.join(os.homedir(), '.glider', `agent-${process.pid}.sock`);
    fs.mkdirSync(path.dirname(this.sock), { recursive: true, mode: 0o700 });
    // Remove sockets left by Glider processes that no longer exist (a crash or a force quit).
    for (const f of fs.readdirSync(path.dirname(this.sock))) {
      const m = f.match(/^agent-(\d+)\.sock$/);
      if (m) { try { process.kill(+m[1], 0); } catch { fs.rmSync(path.join(path.dirname(this.sock), f), { force: true }); } }
    }
    try { fs.rmSync(this.sock, { force: true }); } catch {}
    this.server = net.createServer((c) => {
      let buf = '';
      c.setEncoding('utf8');
      c.on('data', (d) => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) return;
        let req; try { req = JSON.parse(buf.slice(0, i)); } catch { return c.end('{}\n'); }
        if (req.logs) return c.end(JSON.stringify({ lines: global.__gliderLogs || [] }) + '\n');
        if (req.call) {
          // A tool asking Glider itself to do something long-lived (watch a window, run a coding task).
          const fn = (global.__gliderCalls || {})[req.call];
          if (!fn) return c.end(JSON.stringify({ error: `Glider cannot do "${req.call}" in this mode` }) + '\n');
          return Promise.resolve().then(() => fn(req.args || {})).then((r) => c.end(JSON.stringify(r ?? {}) + '\n'), (e) => c.end(JSON.stringify({ error: e.message }) + '\n'));
        }
        this.claim(req.steps || []).then((r) => c.end(JSON.stringify(r) + '\n'));
      });
      c.on('error', () => {});
    });
    this.server.listen(this.sock, () => { try { fs.chmodSync(this.sock, 0o600); } catch {} });
    process.on('exit', () => { try { fs.rmSync(this.sock, { force: true }); } catch {} });
  }

  /** Feed one stream-json message from Claude Code. */
  feed(m) {
    if (m.type !== 'stream_event') return;
    const e = m.event || {};
    if (e.type === 'message_start') this.blocks.clear();
    if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use' && /(^|__)act$/.test(e.content_block.name)) {
      this.ids.add(e.content_block.id);
      this.blocks.set(e.index, { id: e.content_block.id, buf: '', steps: [], log: [], failed: false, queue: Promise.resolve(), closed: false, started: Date.now() });
    } else if (e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta') {
      const s = this.blocks.get(e.index);
      if (!s) return;
      s.buf += e.delta.partial_json || '';
      this.pump(s);
    } else if (e.type === 'content_block_stop') {
      const s = this.blocks.get(e.index);
      if (!s) return;
      this.pump(s);
      s.closed = true;
      this.blocks.delete(e.index);
      this.recent.push(s);
      if (this.recent.length > 5) this.recent.shift();
    }
  }

  pump(s) {
    const found = completeSteps(s.buf);
    for (let i = s.steps.length; i < found.length; i++) {
      const step = found[i];
      s.steps.push(step);
      const n = i + 1;
      s.queue = s.queue.then(async () => {
        if (s.failed || this.shouldStop()) { s.stopped = true; return; }
        if (n === 1) {
          // Background or not is decided by the keys written before "steps" (the schema puts them first).
          const head = s.buf.slice(0, s.buf.indexOf('"steps"'));
          const on = /"background"\s*:\s*true/.test(head);
          const app = (head.match(/"app"\s*:\s*"([^"]+)"/) || [])[1];
          try { await require('./mcp').setBackground(this.h, on, app); } catch (err) { s.log.push(`Could not work in the background: ${err.message}`); s.failed = true; return; }
        }
        const prev = s.steps[n - 2];
        if (prev) {
          const { waitSettled, CHANGES_SCREEN } = require('./mcp');
          if (CHANGES_SCREEN.has(prev.do)) await waitSettled(this.h, { quiet: 150, max: 1500 });
        }
        this.onStep(step);
        try {
          const r = await this.runStep(this.h, step);
          s.log.push(`${n}. ${step.do} ${r && r.result === 'unverified' ? 'done, but nothing visibly changed (it may have missed: check before relying on it)' : 'ok'}`);
        }
        catch (err) { s.log.push(`${n}. ${step.do} FAILED: ${err.message}`); s.failed = true; }
        s.ran = n;
      });
    }
  }

  /** The MCP server's act call: report what already ran for these steps (waiting for it to finish). */
  async claim(steps) {
    const deadline = Date.now() + 1500;
    let s;
    // The act call can arrive a moment before content_block_stop; wait briefly for the matching stream.
    while (!(s = this.recent.find((x) => !x.claimed && x.steps.length && x.steps.every((st, i) => same(st, steps[i]))))) {
      if (Date.now() > deadline) return { ran: 0, log: [] };
      await new Promise((r) => setTimeout(r, 30));
    }
    s.claimed = true;
    await s.queue;
    return { ran: s.log.length, log: s.log, failed: s.failed, stopped: !!s.stopped };
  }
}

/** For the MCP server: ask the agent what it already ran. Resolves null when there is no agent. */
function claimStreamed(steps) {
  const sock = process.env.GLIDER_AGENT_SOCK;
  if (!sock || !fs.existsSync(sock)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const c = net.createConnection(sock);
    let buf = '';
    const done = (v) => { clearTimeout(t); c.destroy(); resolve(v); };
    const t = setTimeout(() => done(null), 30000);
    c.setEncoding('utf8');
    c.on('connect', () => c.write(JSON.stringify({ steps }) + '\n'));
    c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { try { done(JSON.parse(buf.slice(0, i))); } catch { done(null); } } });
    c.on('error', () => done(null));
  });
}

/** From the MCP tool process: ask the Glider process to do something (see global.__gliderCalls). */
function callGlider(call, args) {
  const sock = process.env.GLIDER_AGENT_SOCK;
  if (!sock || !fs.existsSync(sock)) return Promise.resolve({ error: 'only available when Glider is running' });
  return new Promise((resolve) => {
    const c = net.createConnection(sock);
    let buf = '';
    const done = (v) => { clearTimeout(t); c.destroy(); resolve(v); };
    const t = setTimeout(() => done({ error: 'Glider did not answer' }), 15000);
    c.setEncoding('utf8');
    c.on('connect', () => c.write(JSON.stringify({ call, args }) + '\n'));
    c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { try { done(JSON.parse(buf.slice(0, i))); } catch { done({ error: 'bad answer' }); } } });
    c.on('error', () => done({ error: 'Glider is not reachable' }));
  });
}

module.exports = { StreamRunner, claimStreamed, completeSteps, callGlider };
