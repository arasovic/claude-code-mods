# agent-receipt

Shows Claude what a subagent did, next to what it says it did.

## What it does

When a subagent reports back, agent-receipt adds a receipt under its report. Claude Code records the receipt while the agent's tools run. The agent does not write it. Claude reads the receipt with the report, so it can check a claim such as "tests pass" against the commands that ran. The mod never reads the report text.

```text
agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part.
Git commands in this run that can change branches, history or uncommitted work: git reset --hard; git stash -q; git stash pop -q
Files with uncommitted changes before a call with git reset --hard and none after it: src/config.ts
Tests and checks in this run, each with the outcome of its whole call: npm test (failed, before the last edit); npm run e2e (started in the background)
Commands: 5 run, 1 failed, 1 started in the background (outcome not recorded)
- ok, before the last edit: git reset --hard
- ok, before the last edit: git status
- ok, before the last edit: npm run build
- failed, before the last edit: npm test
- started in the background: npm run e2e
- ok: # Compare with the last commit (+3 lines)
Edited: /app/src/parser.ts, /app/tests/parser.test.ts
Other calls: Read 12, Grep 4, Edit 3, Write 1
```

The receipt is part of the report, so you see it too, wherever the Agent result shows.

The list of commands shows only the first line of the last 12, cut at 120 characters. A git command or a test run can be out of sight there, so two lines above the list name them, from any line of any Bash call since the agent's last report. Refused calls are left out. A line shows only when there is something to name.

- The first line names the git commands that can change branches, history or uncommitted work.
  - The commands are `stash` (not `list` or `show`), `reset`, `restore`, `checkout`, `switch`, `clean`, `rebase`, `merge`, `pull`, `cherry-pick`, `revert`, `am`, `commit`, `push`, `filter-branch`, `filter-repo`, `update-ref`, `worktree remove`, `branch` with `-d`, `-D`, `-m`, `-M`, `-f`, `--delete`, `--move` or `--force`, and `tag` with `-d` or `--delete`.
  - The commands keep their order, and repeats stay. The last 10 show, after "and N earlier" for the rest.
  - Each shows from `git` on, as one line, cut at 120 characters. `(after cd ../other)` follows when a `cd` stands earlier in the same call, so the command may have run in another directory.
  - They have no mark. The outcome of a whole call is not the outcome of one git command in it.
- The second line names tests and checks.
  - A command counts when one of its words has one of these names, set off by anything but a letter or a digit: `test`, `tests`, `pytest`, `unittest`, `jest`, `vitest`, `mocha`, `ava`, `jasmine`, `karma`, `cypress`, `playwright`, `rspec`, `phpunit`, `pest`, `ctest`, `nextest`, `gotestsum`, `tox`, `nox`, `bats`, `e2e`, `check`, `checks`, `verify`, `validate`, `spec` or `specs`. So `npm run test:unit`, `npx tsx src/a.test.ts` and `gh pr checks` count.
  - Options and quoted texts are no such words, so `prettier --check .` does not count. `node --test` does.
  - A program that only reads, prints or moves files, such as `cat`, `grep`, `git` or `mv`, does not count, and neither does a package manager that installs or lists packages.
  - Each has the mark of its call, as in the list below, in parentheses. The mark belongs to the whole call. In `npm test && npm run lint`, a failed lint marks `npm test` as failed.
  - `| …` follows a test whose output went into another program, as in `npm test | tail`. An `ok` is then the outcome of that program, and the tests can still have failed.
  - A command that ran more than once shows once, at the place and with the mark of its last run. The last 5 show, after "and N earlier" for the rest. `(after cd …)` is added as in the git line.

Another line can stand right under the git line. It starts with "Files with uncommitted changes before a call with git reset --hard and none after it" and names files, because the command alone does not say what a hard reset threw away.

- For each Bash call of a subagent with `git reset --hard` in it, the mod runs `git status` before and after the call. It runs no other command. The agent's call waits for both, and each has 10 seconds. Neither takes a lock on the index.
- `git status` runs in the folder where the agent's commands start. That is the session folder, or the agent's own worktree when it has one.
- A file shows when the first run of `git status` lists it with uncommitted changes and the second does not. Staged changes and staged new files count. A renamed file shows by its new name.
- The whole call is compared. In `git commit -am wip && git reset --hard HEAD~1`, the committed file shows too.
- Each path starts at the top folder of the repository. The first 15 show, then "and N more". A file that several calls took shows once.
- There is no line when no file changed that way. There is also none when git cannot tell, for example outside a repository, without git or after a timeout. The call and the rest of the receipt stay as they are.

Below these lines:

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
- Credentials are masked by the rules Claude Code uses for its own logs. Each command, directory, path and tool name is masked on its own, before it is cut. One that cannot be masked shows as `(hidden: could not be masked)`. The counts and the marks stay.

## Limits

- The two lines say what stands in a call that was not refused. A command that the call skipped, such as one after a failed command in a chain, shows too, and so does one in a call that another mod answered. The git line does not say what a command changed: `git push --dry-run` and `git clean -n` show too.
- The two lines read the text of each Bash command. They miss what a script, an alias or another program runs, such as `find -exec` or `ssh`. They miss commands in quotes, such as `bash -c "npm test"` or `"$(git stash create)"`, and in a heredoc. They also miss a command after a word the mod does not know, such as `eval` or `sudo -u name`, and git written as `/usr/bin/git`.
- The line of tests goes by names. It misses `npm t`, a test script with another name, such as `./ci.sh`, and a program written in quotes, such as `"$VENV/bin/pytest"`. A command with such a name that tests nothing can show, such as `curl localhost/test` or `docker build -t app-test .`. A receipt without this line does not mean that no test ran.
- `ok` means Claude Code saw no error from the call. It does not say whether the command did what the report claims.
- A hidden failure gets its mark only when the printed text shows it. When `| head` or `| tail` cuts the test summary off, or the output goes to a file, the command stays `ok`. The mark also needs a field that Claude Code keeps for its own use. If an update removes the field, these commands show as `ok` again.
- `before the last edit` looks only at Edit, Write and NotebookEdit. A command that changes files, such as `sed -i` or a formatter, does not count as an edit.
- The line of lost files has limits of its own.
  - It covers only `git reset --hard`. `git checkout`, `git restore`, `git switch -f`, `git clean` and other commands that throw work away get no such line.
  - It reads the command text as the git line does, so it misses the same resets, such as one in a script or in `bash -c "git reset --hard"`.
  - It looks only at the working tree that the agent's commands start in. A reset in another repository or worktree, reached with `cd` or `git -C`, has no line.
  - It does not list untracked files. A hard reset leaves them, except those in the way of a file of the commit it goes to. Those are overwritten, and no line names them.
  - A call that runs in the background, or moves there when it times out, returns before it ends. A reset that happens after that has no line.
  - A file that another program or agent commits or restores while the call runs shows too.
  - A file that the same call committed or stashed before the reset shows too, although its changes can be brought back.
  - A file that the same call changes again after the reset does not show, although its earlier changes are gone.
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
