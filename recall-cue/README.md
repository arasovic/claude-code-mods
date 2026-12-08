# recall-cue

Reminds Claude of a saved note when your prompt is about it.

## What it does

Before each prompt you send, recall-cue matches its words against your saved notes. When a note fits, it adds a short note to the prompt that only the model reads: the note's path and what it is about. The model reads the note when it fits and skips it when it does not, and is told that a note may be out of date and that your prompt wins when the two disagree.

```text
recall-cue: an automatic note the user does not see. These saved notes may fit this prompt. ...
- ~/.claude/projects/my-app/memory/release-flow.md: Bump the version, then tag
```

- It reads Claude Code's auto-memory folder for the project, and any folders you add with `extraFolders`.
- A note is known by its file name, its frontmatter `name` and `description`, and its line in an index such as `MEMORY.md` or `INDEX.md`: a list item that opens with a link to it.
- A prompt must share at least two words with a note. A word that matches many notes counts for less.
- Accents fold away and a shared stem counts, so "şarkı" matches "sarki" and "compaction" matches "compact".
- Pasted text, code blocks, quoted lines (`>`) and HTML comments are left out of the match.
- At most two notes go out per prompt, and each note once per session; a note whose description changed can come again. `/clear` starts over.

## Extra folders

Add folders of Markdown notes in `/config` (the `extraFolders` option), comma-separated, or in `~/.claude/settings.json`:

```json
"pluginConfigs": {
  "recall-cue@claude-code-mods": {
    "options": { "extraFolders": "~/notes, ~/work/docs" }
  }
}
```

The option is empty by default, so only auto-memory is read. Folders are read with their subfolders. A folder whose name starts with a dot, such as `.obsidian`, is skipped, and a linked folder is not entered.

## Limits

- It matches words, not meaning. A prompt that says the same thing in other words gets no hint. A prompt that shares two rare words with an unrelated note can get a wrong one; the model is told to skip it.
- Prompts you type get a hint, in the terminal, over Remote Control, in the desktop app and in `claude -p`, and so can a message the desktop app sends as a prompt, such as a session brief or a `!` shell command, which is matched without its output. Slash commands, hidden prompts and other plugins' prompts get none.
- It makes no model calls. Each prompt lists the folders again, and reads again only the files that changed. It reads at most 2,000 files.
- When auto-memory is off, it stops looking for the memory folder after three prompts.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install recall-cue@claude-code-mods
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh recall-cue
```
