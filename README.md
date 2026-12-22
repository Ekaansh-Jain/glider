# Glider

**Talk to Claude Code. Watch it use your Mac.**

Glider gives Claude Code eyes, hands, a voice channel and an on-screen overlay. Say what you want; Claude does it with a visible cursor, checks that it worked, answers in one short sentence, shows what it's doing in an island around your notch, and stops the moment you click or hit Esc twice.

```bash
npm i -g glider-cc
glider setup     # grant Accessibility (+ Screen Recording, Mic, Speech)
glider           # start talking
```

Runs on your own `claude` install, so it uses whatever plan or API key Claude Code already uses. No extra account, no server, zero npm dependencies.

## Standing orders: an agent that waits

Every voice agent forgets you the moment you stop talking. Glider can be given **standing orders**:

- "When Sam replies on Slack, read it to me."
- "When **this** drops under 40,000, tell me." (point at a price while you say it)
- "When the build finishes, open the app and tell me if it crashed."
- "Whenever this upload hits 100%, post the link in the group."

You say it once and keep working. Claude turns the sentence into a small check once (this element, its number,
below 40,000); then **your Mac runs that check every 2–3 seconds by reading the app through Accessibility, with no
model calls and no screenshots**, for hours. Claude is only called again when it happens, to do the "then" part, in
the background so your screen isn't taken over. Anything that sends, posts, buys or deletes still asks first.
Screenshot-based agents would pay for every look, so they can't watch for hours; Glider's watching costs nothing.

- **Keep a corner of the window showing.** Chrome and Electron apps stop updating what they report while their window
  is fully covered. Glider tells you when that happens instead of pretending to watch.
- **Pointing:** "this", "that", "here" mean what is under your pointer.
- **By voice:** "what are you watching?", "stop watching". The island shows a small 👁 with the count while it waits.
- **Nothing is stored:** the last value is kept in memory to notice a change, and dropped when the order ends.
  Orders last 4 hours by default (up to 24) and end when Glider quits.

## Background mode: it works next to you, not instead of you

Say "…in the background" or "…while I work" (and standing orders always do this): Glider works in another app
without bringing it to the front. Typing into fields and pressing Return happen fully hidden through Accessibility
and events sent straight to that app. Clicks and scrolls in web pages need the app to be active for a moment, so
Glider waits for a pause in your typing, borrows focus for under a second, then puts your app and your pointer back;
keys you press meanwhile are held and replayed into your app. Native buttons are pressed with nothing moving at all.
Your clicks during background work are yours: they don't stop the task, and Esc goes to your app.

## What it does

- **Voice in, English or Hindi.** Apple's speech recognition with its own end-of-sentence detection: about 1s of silence, longer after words like "the", "to" or "aur" so a pause mid-sentence doesn't cut you off. `--lang hi` listens in Hindi (Hinglish works too). Claude is told the text is speech-to-text and to work out what you meant; a sentence split in two is merged. Filler ("um", "so like") and stray single words from the room are ignored.
- **Instant commands, no model.** Short, exact requests run locally in about 20 ms with no Claude call: scroll up/down, top/bottom, back/forward, next/previous/new/close/reopen tab, reload, zoom, undo/redo, select all, copy/paste, find, full screen, maximize, side by side, volume, mute, "open Safari" (any installed app), "search YouTube for …" / "google …", and "again". Hinglish works too ("neeche", "agla tab", "youtube pe lofi search karo"). Also "open a chrome tab", "open youtube", "go to github.com", "open gmail in chrome", "open youtube and search for …". Like Freefall, browser keys (⌘R, ⌘[, ⌘T, ⌘W) run instantly only when a browser is in front, because they mean something else in Mail or Xcode. Anything else goes to Claude. `--no-instant` turns this off.
- **Fast path.** Measured: a spoken "open a new tab in Chrome" goes from end of speech to text in about 1 s and opens the tab 0.25 s later, with no model. Requests that need Claude run in a lean session (about 5.6k tokens a turn instead of 67k: no built-in tools, other MCP servers or skills), and Claude puts its spoken reply inside its action, so Glider answers the moment the steps succeed instead of waiting for another turn (a search in Chrome: 3.9 s → 2.4 s). Coding mode (`--allow …`) keeps the full Claude Code setup.
- **Smarter instant matching, still no model.** Variations are mapped onto known commands locally: "can you open a fresh tab in chrome please", "pull up YouTube", "take me to github.com", "go down a little", "spotify khol do", and app names misheard by a letter ("open spotfy").
- **It starts thinking before you finish.** When you pause, Claude starts on what you've said so far, but nothing on your Mac is touched until the sentence is final. If you go on ("… no, the second one"), it starts over with the whole sentence.
- **It checks before it says done.** Every step reports what it really hit and whether anything changed, and Claude names what should be on screen if it worked. If that isn't there, you don't hear "done".
- **Steps start while Claude is still writing.** Each step of an action runs the moment Claude has finished writing it, not after the whole plan; the tool call then reuses what already ran. Measured: 3.1 s → 2.7 s for a two-step task, more for longer ones.
- **Tab groups in one step.** "Group my tabs by topic": Claude reads the tab titles once, then Glider selects and groups each set itself (⌘-click, the group menu in whichever wording Chrome shows, the name). About 12 s for 4 tabs instead of 40+ s of menu-by-menu retries.
- **Background clicks.** Buttons, menu items, tabs and checkboxes in native apps are pressed directly through Accessibility, so your real pointer stays where it is. Inside web pages and Electron apps Glider uses a real click, because Chrome accepts Accessibility presses there but silently ignores them. `--pointer` uses the real pointer for everything.
- **Guide mode.** Say "show me how to …" and Glider points at the next control with a numbered label and explains it; say "next" for the following step, or "just do it". `--guide` makes every request work this way (Claude can't click or type).
- **Notes, only when you ask.** "Remember to sign my Gmail emails as …" saves a note that Claude follows in later sessions. Notes stay in `~/.glider/notes.json` (only you can read it); manage them with `glider note list / add / remove <n> / clear`.
- **Local Whisper (optional).** `glider whisper-setup` installs whisper.cpp and a 550 MB model; then run Glider with `--stt whisper`: your voice is transcribed on your Mac (about 1.2 s a sentence) and never sent anywhere, and Hindi/Hinglish come out much better. Each sentence is held in a private temp file only until it's transcribed, then deleted. Apple's recognizer stays the default because in real use it handled names, pauses and Hinglish better. With `--stt whisper`, Apple's recognizer still shows your words live on the island while Whisper writes the text Claude gets. With Dictation off, those live words come from Apple's servers: `--private-voice` turns them off so your voice never leaves the Mac.
- **Voice out (off by default).** Replies show on screen. `glider speak on` also reads them aloud, one short sentence, with the best installed voice in your language. Glider doesn't listen while it talks, so it never hears itself. Esc silences it.
- **The island.** Glider lives in your notch (or the top of the screen) and stays out of the way: a small orb and a status mark in the "ears" beside the notch while it works, nothing while it sleeps. Point at the notch to open it: what you said, the current step, background tasks (with cancel), a stop button, a 🔒 count of what the privacy shield kept from Claude, and a gear for settings. Results pop out briefly only if you want them (`glider popups on|off`). It respects "Reduce motion".
- **Questions, only when it must.** When Glider genuinely can't tell what you meant, a small glass card appears in an empty part of the screen with the likely answers as buttons. Click one or just say it. It never takes focus from your app.
- **Interrupt anytime.** Talk while it works and it adjusts, in the same live Claude Code session; say "stop" and it stops. A long list of steps is cut short when you say something new, so it never makes you wait for the old plan.
- **Hands-free Shorts.** "Go to the next one when this ends" on YouTube Shorts: Glider watches the video's own progress bar on your Mac (no Claude calls) and moves on each time one ends, until you say stop. Esc Esc stops the task. Click anywhere and it hands control back to you.
- **Fast eyes.** It reads the accessibility tree (plain text, much faster than an image) instead of screenshots by default; screenshots only when needed.
- **Batched hands.** One tool call can click, type, press keys and then look again, so it needs fewer round trips to the model.
- **Overlay.** A ghost cursor, circles, boxes, arrows and labels.
- **Safety pause.** Before sending, posting, deleting or buying, it shows "About to: …" with a countdown you can cancel with Esc.
- **Hard limits, enforced in the native helper (not just the prompt).** Glider never operates System Settings, macOS permission or security prompts, terminals, password managers or the Claude app. Keys that quit apps, log out or force-quit are refused. Before every click and keystroke it checks that the app it's working in is still in front and is the one under the cursor; otherwise nothing is sent.
- **Right app, every time.** It switches to the copy of an app that is already running instead of launching another one from Spotlight.
- **It's still Claude Code.** Run it inside your repo with `--allow "Edit Bash(npm test:*)"` and it can test your app in the browser, then fix the code.

## Commands

| | |
|---|---|
| `glider` | Voice mode: double-tap ⌘ to talk (and again to put it to sleep) |
| `glider quit` | Close Glider completely: the helper, its Claude session, Whisper, sockets and temp files (also: say "quit Glider", or Quit in settings) |
| `glider start` | Start the background Glider again after quitting |
| `glider speak on\|off` · `glider popups on\|off` · `glider duck on\|off` | Spoken replies, result pop-outs, lowering media (also in the settings window: the gear in the notch) |
| `glider type` | Same, but typed |
| `glider say "when this drops under 40000, tell me"` | Send a request to the running Glider as if you said it |
| `glider run "open Safari and find the weather in Paris"` | One task, then exit |
| `glider doctor` | Show permission status |
| `glider mcp` | Run as an MCP server only |
| `glider forget` | Permanently delete any sessions saved with `--save-history` (asks first) |

Flags: `--model haiku` (fastest), `--lang hi` (Hindi), `--quiet` (no spoken replies), `--speak` (spoken replies in `type`/`run`), `--allow "<tools>"`, `--no-takeover`, `--save-history` (keep sessions; off by default).

### Only want the tools inside normal Claude Code?

```bash
claude mcp add glider -- glider mcp
```

Then in any Claude Code session: *"look at my screen and click the Deploy button"*.

## How it works

```
 you ──voice──▶ Glider.app (Swift, background)
                 ├─ speech recognition → utterance events
                 ├─ speech synthesis (short replies)
                 ├─ accessibility tree + screenshots (eyes)
                 ├─ CGEvent mouse/keyboard (hands)
                 ├─ notch island (SwiftUI) + overlay (cursor, marks)
                 └─ watches for Esc / your clicks
                       ▲ unix socket (JSON lines)
                       │
 glider CLI ──one live process──▶ claude -p --input-format stream-json --no-session-persistence
             ◀──stream-json──      └─▶ glider mcp (tools: look, act, point, watch, …)
```

## Permissions

| Permission | Why |
|---|---|
| Accessibility | Read what's on screen, click and type, Esc Esc |
| Screen Recording | Screenshots (optional; the accessibility tree covers most apps) |
| Microphone + Speech Recognition | Voice mode |

With **Dictation turned on** (System Settings → Keyboard → Dictation), speech is recognized on your Mac. With it off, Glider falls back to Apple's server-based recognition, which sends your voice audio to Apple. `glider mic` tests the microphone and speech recognition on their own.

### Privacy

- **Nothing you say and nothing on your screen is written to disk.** No recordings, screenshots or transcripts. In `~/.glider` there are only your own settings, the notes, words, routines and folders you asked it to keep, and `last-session.log`: at most 300 lines saying what kind of step ran and how long it took, with every word replaced by its length.
- **Claude Code sessions are not saved by default.** Glider runs Claude Code with `--no-session-persistence`, so what Claude saw on your screen is not kept in `~/.claude/projects`.
- **Saving is opt-in, and one command deletes it.** Run with `--save-history` if you want Claude Code to keep the sessions. Glider remembers only their ids (no content) in `~/.glider/sessions`, and `glider forget` deletes those sessions for good.
- If you use `glider mcp` inside your own Claude Code session, that session is saved as usual, like any other Claude Code session.
- **Privacy shield.** Private apps are never read or pictured: WhatsApp, Telegram, Signal, Messages, Mail, Outlook, Discord, Notes, Photos and password managers. Claude only sees "WhatsApp: private". The same goes for web chats and mail (WhatsApp Web, Gmail, Outlook…), banking and payment sites, and account pages. Browser tabs and window titles of private sites are hidden too (a Gmail subject or a chat name never reaches Claude). Fields for passwords, PINs, OTPs, CVVs, card or account numbers, IFSC and similar are hidden by their type and label. Screenshots leave out private and protected windows and black out secret fields; if that fails, no screenshot is sent. As a backstop, text is scanned for card numbers, one-time codes (only next to words like "OTP" or "code"), PAN, IFSC, UPI IDs, Aadhaar-style numbers, account numbers, API keys, tokens, private keys and `SECRET=` lines. `glider private add "<app or site>"` / `remove` adjusts the list; `glider logs` shows what Glider did recently, with timings and any failed steps (kept in memory only, never on disk); `glider privacy` (and `glider hotkey-test` shows your ⌘ taps live if the hotkey seems dead) shows exactly what Claude would see in the app in front.
- **Nothing lingers:** the pointer fades after each action, and the helper quits itself 20s after the last session ends.
- **Limits of the shield:** text inside images or videos can slip past, anything you say out loud goes to Claude, and an app or site that isn't on the list is readable until you add it.
- **What leaves your Mac:** the screen text or screenshots Claude asks for go to Anthropic as part of the conversation, under your Claude account's terms. Whether conversations can be used for training is set by your Claude account's privacy settings, not by Glider. Voice audio goes to Apple for transcription when on-device recognition isn't available (for example when Dictation is off); with local Whisper the text Claude gets is made on your Mac, and with `--private-voice` your voice never leaves it.

## Limits (v0.1)

- macOS 14+ only. Screenshots cover the main display only.
- It's not as fast as a model that watches live video: each step is a normal Claude turn (simple requests take about 4s with `--model haiku`).
- Speech recognition is Apple's unless you install local Whisper. Hindi works best with on-device recognition. `--lang en,hi` listens for both at once, but it is experimental and less accurate than a single language.
- Dev builds are signed by bundle ID so permissions survive rebuilds. That's convenient, but any app signed with the same ID would inherit them, so **publish only builds signed with a Developer ID** (`GLIDER_SIGN_ID="Developer ID Application: …" npm run build`) and notarized.

## Names it mishears

Speech recognizers turn names into sound-alikes ("Mr Huzdavas" for Mr Who's The Boss). Glider asks Claude to read what it heard as sounds and use the real name. When you correct it ("no, I meant …") it learns the name; you can also add names yourself:

```bash
glider words add "Mr Who's The Boss"
```

Words live in `~/.glider/words.json` (only you can read it); `glider words clear` deletes them.

## Hinglish

`glider --stt hinglish` uses [Oriserve's Whisper-Hindi2Hinglish-Apex](https://huggingface.co/Oriserve/Whisper-Hindi2Hinglish-Apex) (Apache-2.0), which writes Hindi and mixed speech in Roman letters ("YouTube par lofi gaane search karo"). It runs on your Mac, ~0.6 s per sentence.

Install it once (~1.6 GB download, 574 MB kept):

```bash
mkdir -p /tmp/apex && cd /tmp/apex
for f in config.json vocab.json added_tokens.json model.safetensors; do curl -fLO "https://huggingface.co/Oriserve/Whisper-Hindi2Hinglish-Apex/resolve/main/$f"; done
curl -fLO https://raw.githubusercontent.com/openai/whisper/main/whisper/assets/mel_filters.npz
python3 -I <glider>/scripts/convert-hf-whisper.py . mel_filters.npz apex-f16.bin   # needs numpy
"$(brew --prefix whisper-cpp)/bin/whisper-quantize" apex-f16.bin ~/.glider/models/ggml-hinglish-apex-q5_0.bin q5_0
```

## Only in Glider (because it runs on Claude Code)

- **"Fix this."** Look at an error in your browser or terminal and say "fix this". Glider reads it and hands it to a
  background Claude Code session in your project; when the edit is done it reloads and checks. Register the folders
  it may edit first: `glider projects add ~/code/myapp`. Coding tasks can read and edit files there and nothing else;
  allow more with e.g. `glider projects allow "Bash(npm test:*)"`.
- **"Tell me when the build finishes."** A standing order (see above): Glider watches that window on your Mac (no
  model calls, nothing saved) and tells you, or does the next step, when it happens.
- **Routines.** Do something once, then say "remember this as standup". Saying "standup" replays it in a fraction of
  a second with no model. `glider routines` lists them.
- **It remembers what you ask it to.** Say "always in a new window" or "remember …" and it keeps that
  preference. `glider note` shows what it learned; `glider note remove <n>` forgets one.

## More background helpers

Say it, keep working; the answer shows up on a small card when it's ready (full text in `glider logs`):

- **Ask your repo**: "where is login handled in myapp?", "what does this function do?" (reads code, changes nothing)
- **Review**: "review this PR" (number or URL on screen) or "review my changes": the 3 things that matter, nothing posted
- **Your connectors**: "anything new on my Linear?", "draft a reply to that Slack thread" uses the connectors you set
  up in Claude Code, only what your Claude Code settings already allow, and never sends anything

## Quiet by default, and a fallback model

- Replies show on screen; Glider doesn't talk unless you `glider speak on`. When it genuinely needs an answer, the
  question appears on a small card in an empty part of the screen, with the answers as buttons.
- If your Claude usage runs out, Glider can switch to another model and try Claude again after 30 minutes:
  `glider fallback ollama <model>` (free, local) or `glider fallback openrouter <model>:free` (key in your Keychain).
  Run `glider fallback` for setup steps.

## Videos and music

While Glider is awake and something is audibly playing, it smoothly lowers the volume so it doesn't mistake the video for you, and brings it back when it goes to sleep. If you change the volume yourself in the meantime, Glider leaves it alone. Turn this off with `glider duck off`.

It also keeps the last few seconds of what your Mac plays (in memory only, never Glider's own sound) and, when you say something while media is playing, compares your words with it using local Whisper. Speech that matches the video is dropped instead of being taken as a request. This needs Screen Recording and `glider whisper-setup`.


## Vibe coding with the Claude app

Say "tell Claude add a dark mode to the settings page". Glider brings the Claude app forward and types your words, exactly as heard, into its message box. Check or edit them, then say "send" (or press Return). Glider never writes its own text into Claude and never sends without your "send".


## Requirements

- macOS 14 or later (macOS 26 recommended), Apple silicon or Intel
- Node 18+, Xcode Command Line Tools (to build the small native helper)
- [Claude Code](https://claude.com/claude-code) installed and signed in (`claude`)
- Permissions: Accessibility, Microphone, Speech Recognition, Screen Recording (`glider setup` walks you through them)

## Building from source

```bash
git clone <this repo> && cd glider
npm install          # builds native/ into ~/Applications/Glider.app
node bin/glider.js setup
node bin/glider.js
```

The native helper (`native/*.swift`) owns everything macOS-specific: speech, the notch island, the overlay, accessibility, input and audio. The Node side (`bin/`, `src/`) runs the Claude Code session and the MCP tools. Notes on design decisions and what's next are in [`docs/`](docs/).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security or privacy problems privately, as described in [SECURITY.md](SECURITY.md).

## Credits

Inspired by OpenAI's Skydive and by [Freefall](https://github.com/walidboulanouar/freefall), an open-source voice computer-use agent.

## License

[MIT](LICENSE)
