# session-meter

A docked pane that shows what is happening in a Claude Code session while you work.

![The session-meter pane with context, limits, tools and requests](../docs/session-meter.png)

## What it shows

- **Context**: what fills the context window by category, where auto-compact kicks in, the context size over turns, and the three heaviest items (memory files, MCP servers, the skills listing, slash commands, agents).
- **Limits**: the 5-hour and 7-day usage windows, time to reset, and whether the current pace lasts until the reset.
- **Tools**: recent tool calls with their target and duration; running calls stay on top, subagent calls are marked `↳`.
- **Requests**: each model request with its loop (main or subagent type), input and output tokens, cache hit rate and duration. A low cache rate turns yellow or red.

## The note to the model

It also sends the model one hidden note when a threshold is crossed, and again only after the figure drops 10 points below it, or to half of it when the threshold is under 20:

| Threshold | What the model is told |
| --- | --- |
| 5h window at 80% | Mention it in one line and keep going |
| 7d window at 80% and 90% | Warn clearly and ask before starting a large task |
| Context at `contextAt` (60%) | When new work starts, suggest `/compact`, a fresh session, or a short handoff, whichever fits |

When a usage window crosses its threshold, you also see a short toast, such as `7-day usage at 90%, resets in 9h12m`. It comes with the note, so you hear of the limit even when the model does not mention it.

A usage note is not repeated in the conversation that starts after a clear the mod ran itself. Your own `/clear` starts over, so the note and its toast can come once more.

The note goes in as prompt context, not as a system prompt change, so the prompt cache is not invalidated. The pane lists the last five notes it sent.

The context note can also arrive inside a long turn. After each tool call from the main conversation, the mod checks whether the context has passed `contextAt` and the note has not gone out yet. If so, the note goes with that tool's result, once. If the context is still past `contextAt` at your next message, that message carries the note once more, and no later one does. After a compaction neither repeats. A long turn can no longer run on to Claude Code's own auto-compact before the model hears about it. The figure is measured at the call, so the note can come one tool call after the one that filled the window. Subagent calls get no note.

## Letting the model reset the context

By default the model only suggests a reset and you decide. These options in `/config` change that:

| Option | Values | What it does |
| --- | --- | --- |
| `contextAction` | `suggest` (default) | The model suggests `/compact` or a fresh session. |
| | `compact` | The model gets a `context_reset` tool. At a natural break it calls the tool. When the turn ends, the mod compacts the conversation and sends the model its next step, so the work goes on, up to 5 times in a row (see below). A message you send before the compaction goes first: the terminal then compacts at the end of that message's turn. The step message then says that you may have written since, so the model checks whether the step still applies. A message that runs between the compaction and the step message carries the step instead, and the mod drops its own step message. When the next step is yours, such as a decision, the model sets `wait` and the mod compacts, then waits for you. With `wait`, the model's `next` holds what it wants to remember: the mod sends no message of its own and adds it, hidden, to the next message you send. What several resets left goes together, the last three at most. The model writes its whole reply, question included, before it calls the tool, so you answer from what it wrote. When the compaction waits for you, the tool refuses the call until the turn has shown you some text: a model can write its reply only in its thinking, which is hidden or summarized. The refused compaction is kept: the model ends its turn with its reply as text, and the compaction runs after it. If the turn's last message has no text, or you stop it, nothing runs. |
| | `compact-or-clear` | As `compact`. The model can also choose a clear when the next work does not build on the conversation. A clear needs a handoff of at least 200 characters. The mod saves the handoff to `~/.claude/handoffs/`, runs `/clear`, then sends the handoff as the first message of the new session. A clear puts the shell back in the project folder, so that message names the folder, and also the one the old conversation last worked in when that was another. A message you send that runs right after the clear carries the handoff instead, and the mod drops its own handoff message. The handoff message quotes what you wrote in the turn that wrote the handoff, and until the clear ran, since the handoff may not know of it. A message you took back from the queue is not quoted. |
| `contextAt` | 10 to 95, default 60 | The context percentage that sends the note. |
| `commitNudge` | off (default) or on | With `compact` or `compact-or-clear`: each time Claude commits while the context is at or above `contextAt`, the mod reminds the model that the commit is a good moment to call `context_reset`. The note tells it to finish any review the commit still needs first, so it reads the same whether or not a review mod such as review-ping is installed. A commit counts when git prints its summary line, or when git's own log of HEAD shows that the command made one, so `git commit -q` counts, also when the rest of the command fails, such as a refused push. A branch switch does not. HEAD is read where the command commits: in each folder its `cd` or `git -C` names, and in the session's folder. A quiet commit is missed in a folder that only a shell variable names, when the command goes back to the commit it started from or moves HEAD more than 50 times, when git keeps no log of HEAD, and in a folder that `--git-dir` or `GIT_DIR` names. A commit in a command that runs in the background is missed too. Only a `git commit` command reads HEAD. Commits made by a subagent and a plain headless run get no reminder. A call that makes a commit and is the first to cross `contextAt` carries the reminder, not the context note. |

The work does not go on alone for ever. After 5 automatic continues in a row with no message from you, the next reset still compacts, but it waits for you. The tool result asks the model to tell you so in one line. The step goes hidden with your next message, and a toast says the mod is waiting. A clear is refused instead, so you find the conversation on screen, and the model can clear once you have written. A step that waits for you goes only with a message of yours: a background task that reports or another session that writes starts a turn without it. Each message that continues the work counts as one: the mod's own, or one from a background task or another session that runs ahead of it and takes its step along. A message you send resets the count to 0: one from the terminal, the desktop app, Remote Control or a Slack ping. Messages from plugins, other sessions or background tasks do not reset it, and neither do slash commands. The count survives the mod's own clear. The limit is fixed at 5 and has no setting.

The tool refuses a call below `contextAt` and a call from a subagent. A plain headless run (`claude -p`) gets no tool and only the suggestion, since it ends with the turn. The desktop app also runs Claude Code headless, but it stays open: there the mod compacts by queueing a bare `/compact` once the turn ends. The step goes only in the message that follows, so you see it, and the model reads it, once. When you interrupt the turn, no reset runs. Whenever a reset the model asked for does not run, because you stopped the turn, a hook refused it or the API failed, your next message tells the model so, hidden, with the step it had left, unless a compaction has run since. The old conversation stays available with `/resume`.

When something else has compacted the conversation before the turn ends, such as Claude Code's own auto-compact, the mod does not compact it again and only sends the step. A `/clear` you type yourself ends the reset: nothing of it goes into the new conversation. When you press Esc in the terminal before the first word of an answer and Claude Code hands you your message back, a note or a step that went with it goes with your next one.

How this differs from Claude Code's own auto-compact:

| | Built-in auto-compact | `contextAction` |
| --- | --- | --- |
| Who decides | A fixed threshold near the window limit | The model, at a natural break after `contextAt` |
| When it runs | Whenever the threshold is crossed, even mid-task | When the turn that called the tool ends |
| What carries over | The engine's summary | The summary, steered by the model's `next` step, which is also sent as the next prompt; with `wait`, the mod waits for you and adds `next` to your next message |
| A fresh start | No | With `compact-or-clear`, a `/clear` that needs a written handoff |

Auto-compact stays on. The mod only resets earlier, at a moment the model chooses.

### Idle compaction

Claude Code can also compact a long conversation on its own while the session is idle, before the one-hour prompt cache expires. The transcript then shows "Compacted while idle, before the prompt cache expired". Anthropic turns this on from its side; no setting turns it on.

Idle compaction does not know about `contextAction`, and the two can overlap:

- It does not wait for `contextAt` or for a natural break. It can compact between two steps of a task you paused, and it sends no next step.
- After the mod compacts, a conversation that is still long can be compacted again while you are away, so more detail is lost.
- If an idle compaction leaves the context below `contextAt`, `context_reset` refuses until the context fills again.

To leave resets to the model and to the built-in auto-compact, turn idle compaction off in `~/.claude/settings.json`:

```json
{ "idleCompaction": false }
```

Setting it to `true` does not turn it on. Checked in Claude Code 2.1.300.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install session-meter@claude-code-mods
```

Restart Claude Code. The pane opens on its own in a terminal 144 columns or wider; otherwise type `/ctx`. In the desktop app it does not open on its own, since the app shows context in its own sidebar; `/ctx` opens it there too. It docks beside the transcript in fullscreen mode, from 110 columns.

To keep the screen clear, turn off **Open the pane at start** in `/config` (the `autoOpen` option). `/ctx` still opens the pane, and the notes to the model still go out.

## Notes

- Context percentages come from the same breakdown as `/context`, so they follow `CLAUDE_CODE_AUTO_COMPACT_WINDOW` if you set it.
- `commitNudge` counts a commit by git's summary line or HEAD's own log, so a commit that another program makes in the same repository while Claude's command runs counts as that command's commit.
- Usage limits show after the first model reply of a session; pace needs about 10 minutes of history in the current window.
- Everything stays local. The pane reads Claude Code's own session data and makes no network calls.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh session-meter
```
