# turn-footer

Adds a turn summary and names the running tool in the spinner. The terminal shows the summary under each answer. The desktop app shows it beside the message box.

<img src="../docs/turn-footer.png" alt="A turn summary line under the Worked for line" width="420">

## What it shows

- **Under each answer in the terminal**, below Claude Code's own "Worked for …" line: tool calls and failures, subagents, model requests, input and output tokens, and the cache hit rate. A low cache rate turns yellow under 50% and red under 20%.
- **Beside the message box in the desktop app** (Code tab): the same parts in a small cell, 26 columns wide and 3 rows high at most. While Claude works, it shows the running turn. After that, it shows the last finished turn.
- **In the spinner**, while a tool runs: its name and how long it has been running.

Subagent work counts toward the turn that the agent starts in. What a background agent does after that turn ends is not counted. Neither is the work of an agent that it starts then. A forked skill that you type runs outside a turn. While it runs, the cell counts its work alone.

When a background agent reports back, Claude answers in a new turn. The summary under that answer counts the new turn alone. The time on the line above it can be longer: once the last agent has reported, Claude Code counts from the message that started the agents.

The desktop app does not draw the "Worked for …" line, so the terminal keeps the line and the desktop gets the cell. The cell is narrower when the window leaves less room. Then it drops parts, the least useful first: subagents, requests, tool calls, tokens. Failures and the cache hit rate stay the longest. The cell is hidden when no part fits, and before the first turn has any numbers.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install turn-footer@claude-code-mods
```

Restart Claude Code. The summary shows from the next answer on.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh turn-footer
```
