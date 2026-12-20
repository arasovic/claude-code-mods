# agent-receipt

Shows Claude what a subagent did, next to what it says it did.

## What it does

When a subagent reports back, agent-receipt adds a receipt under its report. Claude Code records the receipt while the agent's tools run. The agent does not write it. Claude reads the receipt with the report, so it can check a claim such as "tests pass" against the commands that ran. The mod never reads the report text.

```text
agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part.
Commands: 4 run, 1 failed
- ok: git status
- ok: npm run build
- failed: npm test
- ok: git diff --stat
Edited: /app/src/parser.ts, /app/tests/parser.test.ts
Other calls: Read 12, Grep 4, Edit 3, Write 1
```

The receipt is part of the report, so you see it too, wherever the Agent result shows.

- Each Bash command shows its first line, cut at 120 characters, marked `ok`, `failed` (the tool reported an error) or `denied` (refused before it ran). The last 12 show; "and N earlier" counts the rest.
- `Edited` lists the files that a successful Edit, Write or NotebookEdit changed: the first 15, then "and N more".
- `Other calls` counts each other tool the agent used, the most used first. A second line counts how many of those failed or were denied.
- The receipt covers the calls since the agent's last report. When the same agent reports again, for example after you resume it, the header says "since its last report".
- An agent that made no calls gets one line that says so, for every end: finished, failed or stopped.
- Credentials are masked by the rules Claude Code uses for its own logs. If the receipt cannot be masked, the command texts are left out and the counts and outcomes stay. If that fails too, the report goes out without a receipt.

## Limits

- `ok` means Claude Code saw no error from the call. It does not say what the command printed or whether it did what the report claims.
- Only subagents are recorded. Calls on the main thread are not.
- Only the first line of a command shows. A script that runs other programs counts as one command.
- Commands show in the order they finished. Commands the agent ran at the same time can finish in another order than they started.
- A call that another mod refuses may be missing, depending on which mod runs first.
- A report that another mod takes gets no receipt. Its calls go into the agent's next receipt.
- The record lives in memory. `/clear` drops it.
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
