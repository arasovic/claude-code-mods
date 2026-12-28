# agent-receipt

Shows Claude what a subagent did, next to what it says it did.

## What it does

When a subagent reports back, agent-receipt adds a receipt under its report. Claude Code records the receipt while the agent's tools run. The agent does not write it. Claude reads the receipt with the report, so it can check a claim such as "tests pass" against the commands that ran. The mod never reads the report text.

```text
agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part.
Commands: 4 run, 1 failed, 1 started in the background (outcome not recorded)
- ok, before the last edit: git status
- ok, before the last edit: npm run build
- failed: npm test
- started in the background: npm run e2e
- ok: # Show what changed (+1 line)
Edited: /app/src/parser.ts, /app/tests/parser.test.ts
Other calls: Read 12, Grep 4, Edit 3, Write 1
```

The receipt is part of the report, so you see it too, wherever the Agent result shows.

- Each Bash command shows its first line, cut at 120 characters. "(+N lines)" says how many lines follow it. The last 12 commands show, and "and N earlier" counts the rest.
- A command shows as it ran. When a settings hook rewrites it, the receipt shows the rewritten command.
- Each command has one of these marks:
  - `ok`: it ended with no error.
  - `ok, but its output reports failed tests`, or `reports a failure` for a build, a type check or a linter: the command ended with no error, but Claude Code read a failure in what it printed. This happens when the exit code is another program's, as in `npm test || true` or `npm test | tail`.
  - `failed`: it ran and ended with an error. A command that was stopped counts here too.
  - `started in the background`: it still ran when the call returned. Its outcome is not recorded. A command that runs past its timeout moves to the background and gets this mark. With background tasks turned off, it is stopped and counts as failed.
  - `ran (result withheld)`: it ran, and then another mod kept its result from the agent.
  - `refused`: it did not run. The permission check, a settings hook or another mod refused it.
  - `answered by another mod`: another mod gave the answer or the refusal in place of the command. It may not have run.
- `before the last edit` follows the mark of each command that ended before the agent's last edit. Tests with these words did not run on the final files.
- `Edited` lists the files that a successful Edit, Write or NotebookEdit changed: the first 15, then "and N more".
- `Other calls` counts each other tool the agent called, the most used first. A second line counts how many of those failed, were refused, or ran with the result withheld. An edit that Claude Code turned down before it ran, such as one whose old text is not in the file, counts as refused.
- A line break or control character in a command, a path or a tool name shows as a space, so none of them can add a line to the receipt.
- The receipt covers the calls since the agent's last report. When the same agent reports again, for example after you resume it, the header says "since its last report".
- An agent that made no calls gets one line that says so, for every end: finished, failed or stopped.
- An agent that was already running when the mod was loaded gets a receipt that says earlier calls may be missing.
- Credentials are masked by the rules Claude Code uses for its own logs. Each command, path and tool name is masked on its own, before it is cut. One that cannot be masked shows as `(hidden: could not be masked)`. The counts and the marks stay.

## Limits

- `ok` means Claude Code saw no error from the call. It does not say whether the command did what the report claims.
- A hidden failure gets its mark only when the printed text shows it. When `| head` or `| tail` cuts the test summary off, or the output goes to a file, the command stays `ok`. The mark also needs a field that Claude Code keeps for its own use. If an update removes the field, these commands show as `ok` again.
- `before the last edit` looks only at Edit, Write and NotebookEdit. A command that changes files, such as `sed -i` or a formatter, does not count as an edit.
- Only subagents are recorded. Calls on the main thread are not.
- When a subagent starts an agent of its own, that agent's receipt goes to the subagent alone. Its calls are not in the receipt you see. A line at the end says so when the receipt counts an `Agent` or a `Skill` call.
- Only the first line of a command shows, and `(no command)` when the call had none. A script that runs other programs counts as one command.
- Commands show in the order they finished. Commands the agent ran at the same time can finish in another order than they started.
- A call that another mod refuses or answers may be missing, depending on which mod runs first.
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
