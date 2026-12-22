# clash-alert

Tells Claude, and you, when Claude edits a file that another session edited in the last hour.

## What it does

Several Claude Code sessions can work on one repo at once, and none of them knows what the others changed. clash-alert notes each file a session edits. When a session edits a file that another session on this machine edited in the last 60 minutes, Claude gets a note with the result of the edit, and a toast tells you.

The note, which only Claude reads:

```text
clash-alert: another Claude Code session edited /app/src/cart.ts 5 min ago (its first prompt: "Fix the login bug"). Your edit went through. Read the file again, and if your edit removed any of that session's changes, put them back unless the user asks otherwise.
```

The toast:

```text
cart.ts was also edited 5 min ago in another session: Fix the login bug
```

- It covers Edit, Write and NotebookEdit, on the main thread and in subagents.
- The note and the toast go out once for each edit of the other session. Your later edits of the file send nothing, until that session edits it again. When several sessions edited the file, one note names them all, and each gets a toast.
- The note goes out even when your edit fails or the permission check refuses it. A failed edit often means the file changed since Claude read it, so this note asks Claude to read the file again before it edits. The next try gets the note again, until an edit goes through. The toast shows once.
- A call that another mod refused may get no note. The next try gets it.
- Only successful edits are recorded. A failed or refused edit changed nothing.
- A session is named by the first line of the first prompt you typed in it, cut to 40 characters, with credentials masked. Pasted blocks, reminders and the notes an IDE adds are left out. So is a tag that stands alone on its line, or that the same line closes again at its end. Any other tag is part of the name. Only the first 100,000 characters of a prompt are read for the name. Slash commands, `!` shell commands and prompts that tools, hooks or other sessions send do not count. Without a name, the note and the toast give the session's folder.

## What it stores

Each session writes one key, `session:<session id>`, in the mod's own store: a JSON file of this plugin's under your Claude Code configuration directory, which all your sessions share. The value holds the session's name, its folder, the time of its last edit, and the path and time of each file it edited in the last 60 minutes. Of your prompts it keeps only that name. It holds no file contents.

A session writes only its own key and deletes it when it ends: on exit, on `/clear` and when you resume another session. Turning the mod off or reloading it does not end the session, so the key stays, and a reloaded mod reads it back: the name and the recent edits carry on. Any session deletes a key that has not changed for 24 hours.

## Limits

- Sessions on the same machine and under the same user only. The store is a local file.
- Files match by path. One file reached through two paths, such as the same repo in two worktrees, counts as two files.
- Only Edit, Write and NotebookEdit are seen. A `sed`, a formatter or `git checkout` that Claude runs in Bash is not.
- A relative path is ignored.
- A session that ended took its key with it. An edit that it made is not reported, even within the hour.
- A session that crashed keeps its key for up to 24 hours. Its edits warn for the first hour only.
- The name is the first prompt, not a title. "continue" says little about a session.
- Masking knows common key and token formats only. A plain password in a sentence, such as "my password is …", stays in the name when it falls in the first 40 characters. The name is then in the store, and other sessions show it.
- When the store is busy and its lock times out, the mod skips quietly: that edit gets no warning, or is not recorded.
- There is no option, status or command.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install clash-alert@claude-code-mods
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh clash-alert
```
