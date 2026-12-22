# cache-timer

Counts down to when the prompt cache expires, so you can send your next message while it is still warm. After a cache miss, it says why.

![cache-timer's band above the prompt](../docs/cache-timer.png)

## Why it matters

Claude Code caches the start of the conversation. The next message reads that part from the cache, which costs a fraction of normal input. If you wait too long, the cache expires and the next message writes the whole conversation to the cache again, at a higher rate than normal input. In a long session that is a large one-time charge.

How long the cache lives depends on how you use Claude Code:

| You use | Cache lives | What an expired cache costs you |
| --- | --- | --- |
| An API key, Bedrock, Vertex or Foundry | 5 minutes | Money: the whole context billed at the cache-write rate |
| A Claude subscription, within its limits | 1 hour | No money; the re-write likely counts toward your 5-hour and 7-day windows |
| A Claude subscription past its limits (extra usage) | 5 minutes | Money, as with an API key |

The mod does not work out the lifetime. It reads the expiry from Claude Code, so the timer follows the lifetime Claude Code uses.

So the timer helps most on 5 minutes, where a coffee break is enough to lose the cache. On a subscription it matters after long breaks, and for big contexts that eat into your limits.

## What it shows

A line just above the prompt, counting down to the expiry Claude Code reports for the main conversation. It sits apart from the status lines under the prompt, so its tick every second does not shuffle them:

- `● cache 54:12`, green dot: the cache is warm.
- `● cache 0:48 · send soon`, yellow dot: a fifth of its lifetime or less is left.
- `● cache cold · next message re-writes 182k tokens`, red dot: it has expired; the number is how much the next message caches again. When Claude Code gives no number, the line reads `● cache cold`.

The dot takes its color from your theme.

Each model has its own cache. After you switch the model, the line reads `cold`, since the next message cannot read the old model's cache. Switch back before you send a message, and the count goes on.

Two more things change the model. The settings `opusplan` and `haiku` run another model in plan mode, so with them the line reads `cold` after you turn plan mode on or off. After a reply of more than 200,000 tokens, `opusplan` keeps its normal model in plan mode, and the line follows that. A skill can name its own model for one turn, so the line reads `cold` after it.

When a request misses the cache, the line also says why. It stays until you send your next prompt; a later miss replaces it:

- `● cache 4:59 · missed: expired (5 min)`

Claude Code names the likely cause: `system prompt changed`, `tools changed`, `model changed`, `conversation rewritten`, `expired (1 h)` and so on. Several causes are joined with commas. When Claude Code cannot tell the cause, the line adds nothing. A request counts as a miss when it wrote more tokens to the cache than it read, and either it read none or Claude Code names other causes than before it. So a miss that still read the start of the prompt from the cache, such as after a system prompt change, shows too.

Subagent requests do not count; they do not keep the main conversation's cache alive. The line clears after `/clear` and after the main conversation is compacted, since the next message writes a new cache either way. It stays empty until the next reply of the main conversation. This covers `/compact`, the automatic compaction when the context fills, and the one Claude Code runs while the session is idle. A subagent's compaction, a skipped one, a summary prepared ahead of time, or a `/compact` that was empty, cancelled or failed leaves it running.

## Stop the skipped-hook notice

When Security default runs first (see Limits), Claude Code says once a session that cache-timer's `session.compact` hook was skipped. To stop that notice, turn on **Skip the compaction hook** in `/config` (the `skipCompactHook` option). The mod then stops hooking the compaction itself: only `/compact` clears the line at once, as described under Limits.

On other setups, leave it off. With it on, a compaction while the session is idle, or one a plugin starts, can leave the old count until your next message. After an automatic compaction in a reply, the next request restarts the count anyway.

## Limits

- The mod needs Claude Code 2.1.333 or later. Older builds do not report the cache, so the line stays empty.
- The line knows only the cache of the last request. When a message went to another model and you switch back, the line reads `cold` until your next message, while the first model's cache may still be warm.
- In plan mode with `opusplan` or `haiku`, the mod knows the next model only by its family. A custom model ID without `opus` or `sonnet` in it reads `cold` there, and another version of the same family counts as the same model.
- Some accounts have a server-side feature that renews the cache while you are away. When it is on, the cache lives longer than the timer shows. A mod cannot see whether it is on.
- The missed cause is Claude Code's best guess. The first request after a start, `/clear` or a compaction writes a new cache, so it shows no cause.
- Two misses in a row with the same causes show only the first, when the second still read some of the cache.
- After `claude --resume` the line stays empty until the first reply.
- Claude Code's built-in "Security default" plugin runs before the mod on Team and Enterprise plans and on a machine with managed settings. Then only `/compact` clears the line at once. After an automatic compaction the next request restarts the count anyway. A compaction while the session is idle, or one a plugin runs in the terminal, can leave the old count until your next message.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install cache-timer@claude-code-mods
```

Restart Claude Code. The timer appears above the prompt after the first reply.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh cache-timer
```
