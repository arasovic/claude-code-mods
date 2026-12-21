# review-ping

Reminds Claude to review a big commit before it calls the work done.

## What it does

When Claude commits 30 or more changed lines and no review ran since the commit before it, review-ping adds a note to the commit's result. Only the model reads it. It tells the model to review the commit: with a code review skill or reviewer agent if one is installed, such as `code-review`, or else by reading the change with git itself. A toast tells you the note went out.

```text
review-ping: commit 1a2b3c4 changed 35 lines with no review; Claude was asked to review it
```

- The mod reads `HEAD` before and after a `git commit` command. When it moved, git's own log of `HEAD` tells which moves were commits, and the mod counts the lines each one changed: insertions plus deletions. So a commit made with `-q` counts too, two commits in one command count together, and an amend counts only what it changed. A branch switch and a merge count nothing.
- `HEAD` is read where the command commits: in each folder a `cd` or `git -C` names, and in the session's folder. When that gives no answer, the count comes from the summary git prints under `git commit`.
- A commit counts even when the rest of the command fails, such as a refused push.
- A review is a skill or an agent type whose name holds "review", run by Claude, or a slash command such as `/code-review` that you type.
- A review covers the next commit. Each commit clears it, so the commit after that needs a review of its own. An amend of the message alone changes nothing.
- A review between a note and the next commit is the review of the noted commit. It does not cover the commit after it.
- `/clear` forgets a review.

## Limits

- Every file counts, docs and lock files too.
- A binary file counts as 0 lines.
- A review counts for the next commit even when more edits came after it.
- A reviewer agent counts when Claude starts it, not when it finishes.
- Commits a subagent makes get no note. The main thread reviews its work.
- Only commits Claude makes with its Bash tool are seen, not commits you make in your own terminal.
- Small commits never add up: three commits of 20 lines get no note.
- A quiet commit is missed in a folder that only a shell variable, `--git-dir` or `GIT_DIR` names, and in the second of two subshells that each `cd` to a relative path. An amend there counts as a whole commit.
- A commit is missed when its command runs in the background (`run_in_background`).
- A quiet commit is missed when the command then goes back to the commit it started from, when it moves `HEAD` more than 50 times, or when git keeps no log of `HEAD` (`core.logAllRefUpdates` is off).
- A commit that another program makes in the same repository while the command runs counts as that command's commit.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install review-ping@claude-code-mods
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh review-ping
```
