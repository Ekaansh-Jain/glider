// Local speech-to-text with whisper.cpp: your voice never leaves the Mac, and Hindi/Hinglish
// come out much better than with Apple's recognizer. Optional: `glider whisper-setup` installs it.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const DIR = path.join(os.homedir(), '.glider');
const MODELS = path.join(DIR, 'models');
const TMP = path.join(DIR, 'tmp');
// large-v3-turbo (quantized, 547 MB): close to the best Whisper for Hindi, ~1 s per sentence on Apple silicon.
const DEFAULT_MODEL = 'large-v3-turbo-q5_0';
const MODEL_URL = (m) => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${m}.bin`;

function binary() {
  for (const p of ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli']) if (fs.existsSync(p)) return p;
  try { return execFileSync('/usr/bin/which', ['whisper-cli']).toString().trim() || null; } catch { return null; }
}
const modelPath = (m = DEFAULT_MODEL) => path.join(MODELS, `ggml-${m}.bin`);

function status(m) {
  return { binary: binary(), model: fs.existsSync(modelPath(m)) ? modelPath(m) : null };
}

/** Delete any recordings left behind (a crash between recording and transcribing). */
function sweep() {
  try { for (const f of fs.readdirSync(TMP)) if (f.endsWith('.wav')) fs.rmSync(path.join(TMP, f), { force: true }); } catch {}
}

// Whisper "hears" these in silence or noise; never treat them as a request.
const HALLUCINATION = /^\s*(\[.*\]|\(.*\)|thank you\.?|thanks for watching!?|you\.?|bye\.?|so\.?|सब्सक्राइब.*|धन्यवाद\.?|\.+|…|haan,? theek hai.*)\s*$/i;

// One whisper-server per Glider session keeps the model loaded (about 1.2 s per sentence instead of 1.6 s, and no slow first run).
// It listens on a private unix socket in ~/.glider, never on a network port, and dies with Glider.
const SOCK = path.join(DIR, 'whisper.sock');
let server = null;
let ready = null;

function serverBin() {
  const b = binary();
  const s = b && path.join(path.dirname(b), 'whisper-server');
  return s && fs.existsSync(s) ? s : null;
}

function post(file, fields) {
  const http = require('http');
  const boundary = 'glider' + Date.now();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`));
  parts.push(fs.readFileSync(file), Buffer.from(`\r\n--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, path: '/inference', method: 'POST', timeout: 30000,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } }, (res) => {
      let out = ''; res.setEncoding('utf8'); res.on('data', (c) => (out += c));
      res.on('end', () => { try { resolve(JSON.parse(out).text || ''); } catch { reject(new Error('bad reply from whisper-server')); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('whisper-server timed out')));
    req.end(body);
  });
}

/** Start the server (once) and resolve when the model is loaded. */
function start(model) {
  if (ready) return ready;
  const bin = serverBin();
  if (!bin) return (ready = Promise.resolve(false));
  fs.rmSync(SOCK, { force: true });
  server = require('child_process').spawn(bin, ['-m', modelPath(model), '--host', SOCK, '-ac', '768', '-bs', '1', '-t', String(Math.min(8, os.cpus().length))], { stdio: 'ignore' });
  server.on('exit', () => { server = null; ready = null; });
  const stop = () => { try { server && server.kill(); } catch {} fs.rmSync(SOCK, { force: true }); };
  process.on('exit', stop);
  ready = new Promise((resolve) => {
    const t0 = Date.now();
    const poll = () => {
      if (!server) return resolve(false);
      if (fs.existsSync(SOCK)) {
        const http = require('http');
        const r = http.get({ socketPath: SOCK, path: '/' }, (res) => { res.resume(); resolve(true); });
        r.on('error', () => (Date.now() - t0 > 60000 ? resolve(false) : setTimeout(poll, 300)));
        return;
      }
      if (Date.now() - t0 > 60000) return resolve(false);
      setTimeout(poll, 300);
    };
    poll();
  });
  return ready;
}

function cli(file, { lang, model, prompt }) {
  return new Promise((resolve) => {
    const args = ['-m', modelPath(model), '-f', file, '-l', lang, '-nt', '-np', '-ac', '768', '-bs', '1', '-t', String(Math.min(8, os.cpus().length))];
    if (prompt) args.push('--prompt', prompt);
    execFile(binary(), args, { timeout: 30000 }, (err, stdout) => (err ? resolve({ error: err.message.split('\n')[0] }) : resolve({ text: stdout })));
  });
}

/**
 * Transcribe one recording and delete it straight away (it is never kept).
 * lang: 'en', 'hi' or 'auto'. prompt: words to expect (app names), which steers spelling.
 */
async function transcribe(file, { lang = 'auto', model, prompt = '' } = {}) {
  let r;
  try {
    if (await start(model)) {
      try { r = { text: await post(file, { language: lang, prompt, response_format: 'json', temperature: '0' }) }; }
      catch { r = await cli(file, { lang, model, prompt }); }   // server hiccup: fall back to the one-shot tool
    } else r = await cli(file, { lang, model, prompt });
  } finally {
    fs.rmSync(file, { force: true });
  }
  if (r.error) return r;
  const text = r.text.replace(/\s+/g, ' ').trim();
  return { text: HALLUCINATION.test(text) ? '' : text };
}

module.exports = { start, binary, status, transcribe, sweep, modelPath, MODEL_URL, DEFAULT_MODEL, MODELS, TMP };
