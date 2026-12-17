# Contributing to Glider

Thanks for helping. A few things keep Glider safe and fast:

- **Safety rules are load-bearing.** Glider never types into terminals, password managers, System Settings or permission prompts, and only types into the Claude app for dictation (your exact words, sent only when you say "send"). Changes that loosen these need a clear reason in the PR.
- **Privacy first.** Screen content and audio stay in memory and are never written to disk, except short-lived Whisper clips that are deleted right after transcription. Don't add logging of screen text, window titles or audio.
- **Speed matters.** If a change adds a model turn or a wait, say how long it takes (`glider logs` shows timings).

## Setup

```bash
npm install            # builds the native helper (needs Xcode Command Line Tools)
npm test               # smoke test of the helper and tools
node bin/glider.js     # run it
node bin/glider.js logs
```

Swift files live in `native/`, the Node side in `bin/` and `src/`. Rebuild the helper with `npm run build` after changing Swift.

## Pull requests

Keep them focused, describe how you tested on a real Mac, and include before/after timings for speed work.
