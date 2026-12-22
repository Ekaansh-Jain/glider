# Glider improvement plan

22 December 2026. What was wrong with each feature, what is fixed on the branch `fix/confusion`, and what to do next, in order.

"Seen" means I ran it and watched it fail. "Read" means I found it in the code and have not reproduced it.

## Fixed on this branch

| Feature | What went wrong | Now |
|---|---|---|
| Doing tasks | Said "done" after a click that did nothing (seen) | Every step reports what it hit and whether anything changed. Claude names what should be on screen if it worked, and Glider checks before saying done |
| Reading the screen | Listed browser buttons first and cut the page off without saying so (seen) | Page first, in reading order, and "+N more" when something is left out |
| Element and window numbers | Meant something else after the next read (read) | Never reused. An old number is refused with the reason |
| Window choice | Steps could start in the wrong window (seen) | The window is decided before the first step |
| Half sentences | Acted on "add the first one" before "no, the second one" (read) | Starts thinking on a pause, touches nothing until the sentence is final |
| Talking while it works | Claude mistook your words for text on the page (seen) | Your words arrive as your words |
| Instant commands | "Scroll down to the comments and tell me…" only scrolled. "Google Docs" searched for "docs" (seen) | Only runs when it understands the whole sentence |
| Answers to questions | A one-word answer ("Sam") was dropped as noise (seen) | Goes to Claude |
| Claude's instructions | 2,900 words that contradicted each other | About 600 words, plus a short extra only when the request needs it |
| Sending, deleting, buying | Asked first only if Claude remembered to | Glider asks by itself for buttons like Send, Delete and Pay |
| Standing orders | "Below 40,000" was "already true" at 45,000. "When Slack appears" fired when Slack was opened (seen) | Reads the right number and ignores window headers and other tabs |
| Standing orders on a covered window | Chrome freezes its text when fully covered, so the order never fired (seen) | Tells you to leave a corner showing |
| Privacy | `last-session.log` kept what you said on disk, while the README said nothing was stored | Words are replaced by their length |
| Volume | "Volume up" while music was lowered could leave the Mac quieter (read) | Raises the volume you get back |
| Waking | The mic opened about half a second or more after the double-tap (read) | The mic opens first |
| End of sentence | "Open this" and "…please" waited an extra 0.8 s (read) | No extra wait |
| Routines | A failed step replayed the whole request (read) | Claude finishes from the step that failed |
| Backup model | Repeated steps already done (read) | Told to look first and do only what is missing |

## Fixed after the first real use (22 December)

Found in the log of a real session, and each one now has a test.

| What happened | Cause | Now |
|---|---|---|
| "Close it" and "Close the chrome" were ignored for 40 seconds | A list of steps ran to its end before Claude heard anything new | Corrections stop it at the next step, anything else after a moment, and long waits end when you speak |
| "Go to the next Short when this one completes" never worked | Glider had no way to do it, so Claude guessed with waits | Watches the video's own progress bar and moves on when it ends, without calling Claude |
| Every plain answer took 1.5 s too long | Glider waited for steps that were never coming | No wait |
| "I'm adding the third row" was the last thing it did | A promise counted as a finished task | Has to finish first |
| A dead "Add to Cart" button still gave "done" about half the time | "Cart" was on the page already, and counted as proof | Only words that are new count when a click changed nothing |
| "X is on screen" was always true | The check found an x inside other words | Short answers must stand by themselves |
| "I can't quit Chrome", window left open | "Close" was read as "quit" | Closes the window. Quitting apps is still blocked |
| "Shift to the Claude window" went to Claude | Not known as a quick command | Instant |
| Glider could stop answering for good | Its setup files in the temp folder were gone, and it restarted Claude in a loop | Writes them again, and quitting one Glider leaves others alone |
| Later lines of multi-line text could reach the log on disk | Only the first line was hidden | Every line is hidden |

## Next

### 1. Check it on your real Mac (first)
The task results come from a simulated Mac running the real Glider code and real Claude. The new screen reader was checked on real Chrome. Real clicks, the microphone, waking and volume were not.

**Done when:** 20 everyday requests by voice, at least 18 right, no false "done".

### 2. Standing orders disappear if Glider restarts (read)
They live only in memory, so a crash ends them silently.

**Fix:** keep only your own sentence on disk, never screen content, and set them up again. This changes "nothing is stored", so it needs your yes. Without it, at least say which orders were lost.

### 3. Slow while music or video plays (read)
The "was that you or the video?" check starts after you finish and can take up to 2.5 s.

**Fix:** run it while you are still speaking.
**Done when:** it adds under 0.3 s.

### 4. Coding tasks (read)
- No time limit.
- Edits your files directly, even if you are working in them.
- "Finished" is the worker's own word.

**Fix:** work in a separate git copy, stop after 10 minutes, run your tests if you allowed them, and show which files changed with Keep / Throw away.

### 5. Background mode on covered windows (seen for reading, read for the rest)
Same freeze as above: Glider can't tell whether a background click in a covered Chrome window worked.

**Fix:** keep a strip of the window visible, or bring it forward for a moment to check.

### 6. Hindi and Hinglish (read)
The extra instructions and most instant commands are matched on English words.

**Fix:** add Hindi wording and 15 Hindi tasks to the test set.

### 7. Memory (read)
- Notes only pile up, so two can contradict each other.
- A newly learned name reaches the speech recognizer only after the next wake.

**Fix:** a new note replaces the old one on the same subject, and names apply at once.

### 8. Smaller things (read)
- Guide mode can't use standing orders or coding tasks.
- Routines are saved without being tried. Replay once when saving.
- Long answers are cut at 600 characters.
- Screenshots cover only the main display.
- Tab groups depend on Chrome's menu wording.
- Older scripts in `test/` still send options that no longer exist.

## The standout feature: live paste

Copy something in any app, say **"paste this live"** in another, and it stays up to date by itself.

- A price on a website, live in your budget sheet.
- A total in Numbers, live in your Keynote slide.
- "Paste this live in rupees": Claude writes the conversion once, then your Mac keeps it updated without calling Claude.

**Why it could be big.** Everyone already understands copy and paste, and it shows in ten seconds. Apple tried it in 1991 as Publish and Subscribe, and few apps ever supported it. Glider reads and writes apps through Accessibility, so apps don't have to support anything. I searched and found nothing that does this today, which is not proof that nobody has.

**What isn't proven.** My prototype could find the value in one window and the field in another, but the link itself has not worked yet: the browser was hidden behind a full-screen app, so its text was frozen.

**Known limits.**
- A browser source needs a corner of its window showing.
- Setting text directly did nothing in a rich text box, so those need a brief switch to that app.
- Google Docs and Sheets need testing.

**First step.** Half a page of code: one number from Chrome into a Numbers cell. If a change arrives within 2 seconds, 20 times out of 20, build the rest. If not, drop the idea.
