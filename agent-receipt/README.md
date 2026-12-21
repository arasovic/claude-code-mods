# agent-receipt

Shows Claude what a subagent did, next to what it says it did.

## What it does

When a subagent reports back, agent-receipt adds a receipt under its report. Claude Code records the receipt while the agent's tools run. The agent does not write it. Claude reads the receipt with the report, so it can check a claim such as "tests pass" against the commands that ran. The mod never reads the report text.

```text
agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part.
Commands: 4 run, 1 failed, 1 started in the background (outcome not recorded)
- ok: git status
- ok: npm run build
- failed: npm test
- started in the background: npm run e2e
- ok: # Show what changed (+1 line)
Edited: /app/src/parser.ts, /app/tests/parser.test.ts
Other calls: Read 12, Grep 4, Edit 3, Write 1
```

The receipt is part of the report, so you see it too, wherever the Agent result shows.

- Each Bash command shows its first line, cut at 120 characters. "(+N lines)" says how many lines follow it. The last 12 commands show, and "and N earlier" counts the rest.
- Each command has one of these marks:
  - `ok`: it ended with no error.
  - `failed`: it ran and ended with an error exit code. A command that was stopped or timed out counts here too.
  - `started in the background`: it still ran when the call returned. Its outcome is not recorded.
  - `failed or refused`: the call ended in an error with no exit code. Most often the permission check refused it. The receipt does not count it as run.
  - `denied`: a mod refused it.
- `Edited` lists the files that a successful Edit, Write or NotebookEdit changed: the first 15, then "and N more".
- `Other calls` counts each other tool the agent called, the most used first. A second line counts how many of those failed or were refused, and how many a mod denied.
- The receipt covers the calls since the agent's last report. When the same agent reports again, for example after you resume it, the header says "since its last report".
- An agent that made no calls gets one line that says so, for every end: finished, failed or stopped.
- An agent that was already running when the mod was loaded gets a receipt that says earlier calls may be missing.
- Credentials are masked by the rules Claude Code uses for its own logs, before a command is cut. If the receipt cannot be masked, the command texts are left out and the counts and outcomes stay. If that fails too, the report goes out without a receipt.

## Limits

- `ok` means Claude Code saw no error from the call. It does not say what the command printed or whether it did what the report claims.
- Only subagents are recorded. Calls on the main thread are not.
- Only the first line of a command shows. A script that runs other programs counts as one command.
- Commands show in the order they finished. Commands the agent ran at the same time can finish in another order than they started.
- A call that another mod refuses may be missing, depending on which mod runs first.
- A report that another mod takes gets no receipt. Its calls go into the agent's next receipt.
- The record lives in memory. `/clear` and a reload of the mod drop it. An agent that you resume after that gets a receipt for its new run only.
- There is no toast, status or option.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install agent-receipt@claude-code-mods
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh agent-receipt
```
