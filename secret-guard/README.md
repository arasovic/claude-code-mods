# secret-guard

Keeps secrets out of the conversation. API keys and private keys are hidden before Claude reads them, credential files cannot be opened, and commands that print secrets do not run.

![secret-guard's status light](../docs/secret-guard.png)

## What it does

- **Hides secrets in what tools return.** Known key formats become `[secret-guard: <rule>]` before Claude reads the result, and the session transcript on disk keeps the hidden form too. Formats: AWS, GitHub, GitLab, Slack, Stripe, Google, Anthropic, OpenAI, OpenRouter, Groq, xAI, Hugging Face, npm, Shopify, SendGrid and HashiCorp Vault keys, private key blocks, age secret keys, JWTs, and secret-named values such as `DB_PASSWORD=…`, `REDISCLI_AUTH=…`, `"client_secret": "…"`, a YAML `api_key: …`, an ini or `.npmrc` line such as `aws_secret_access_key = …`, a passphrase, or an `X-API-Key: …` header, a string field named like a secret in a structured result, the password in a connection URL such as `redis://:…@host` or in a connection string (`Server=db;Password=…;`), an `Authorization: Bearer …` or `Basic …` value, a URL credential such as `?access_token=…` or `X-Amz-Signature=…`, and the authorization and cookie values in a HAR file. A file path with an extension, such as `GOOGLE_APPLICATION_CREDENTIALS=/home/me/sa.json`, stays, and so does fetch's `credentials: "same-origin"`. A name that ends in `_FILE`, `_PATH` or `_NAME` says where a secret is, so its value stays too. A value under a name such as `SLACK_TOKEN_URL` is hidden, because a webhook URL is itself a secret.
- **Hides secrets you paste.** A key in your own message reaches Claude and the transcript in the same hidden form.
- **Blocks credential files.** Reading, editing, searching (`Grep` with the file as its path) or sending (`SendUserFile`, `SendFile`, an `Artifact` page and the files beside it, a `DesignSync` upload) `.env` files, `.dev.vars`, `.envrc`, SSH and GPG private keys, `~/.aws/credentials`, gcloud, Azure, kube and Docker logins, `~/.config/gh/hosts.yml`, `.npmrc`, `.pypirc`, `.netrc`, shell history (zsh session files too) and REPL history such as `.rediscli_history`, coding agents' `auth.json` logins under a dot folder (`~/.codex`, `~/.pi/agent`), wrangler's `default.toml`, GitHub Copilot's `apps.json` and `hosts.json`, Terraform state, Chrome, Chromium, Brave, Edge and Firefox cookie and password stores (macOS, Linux and Windows profiles, quoted paths with spaces included), KeePass files, the `pass` store, 1Password and Bitwarden data on Linux, macOS and Windows (a whole vault folder too, and `$APPDATA` or `%APPDATA%` paths), a process's `environ`, and the macOS keychain. A link to one of these files is followed and blocked too. A file you add with `@` is not attached either, and a toast says so. Templates (`.env.example`, `.env.sample`, `.env.template`, `.env.defaults`, `.env.dist`) and public keys (`*.pub`) stay readable.
- **Blocks commands that print secrets.** `printenv`, `env` with no command (`env -0`, `env FOO=bar`), bare `export`, `declare` and `typeset` (and their `-p`), `security find-generic-password`, `gh auth token`, `aws configure get`, `gcloud auth print-access-token`, `gcloud secrets versions access`, `az keyvault secret show`, `kubectl get secret`, `git credential fill`, Bitwarden, 1Password and `pass` reads (`bw get`, `bw list items`, `bw export`, `bw unlock`, `op read`, `op inject`, `op signin`, `op item get --reveal`, `pass show`), decryption (`sops -d`, `age -d`, `gpg -d`, `gpg --export-secret-keys`, `ansible-vault view`), `echo $SOME_TOKEN`, `echo $DB_PASS`, `<<< $SOME_TOKEN`, a script that prints one such variable (`node -p process.env.GITHUB_TOKEN`), and any shell command that names a credential file, such as `cat .dev.vars | curl …`, or reaches one through a glob, a brace or a link (`cat ~/.aw?/credentials`, `cat .{env,bak}`, or `cat notes` where `notes` links to `.env`). A `NAME=value` or `env` before the command, a full path such as `/usr/bin/printenv`, or an option before the subcommand (`kubectl -n prod get secret`) does not hide it. The same rules hold for every tool that runs a shell command: `Bash`, `Monitor` and `PowerShell`.
- **Blocks sending a secret out.** A command, web request or MCP call whose arguments carry a key is refused.
- **Checks an env file without showing it.** Claude can call the `env_check` tool to ask whether `.env` or another env file sets a variable. The answer is `set`, `empty` or `missing`. It also says when the template, such as `.env.example`, does not list the name. The tool reads the file, but Claude never sees a value or its length. When the mod blocks a read or a command, the refusal names the tool.
- **Shows a status light.** 🟢 nothing seen, 🟡 something was hidden, 🔴 something was blocked. `env scrub off` means Claude Code still passes your environment variables to the commands it runs (see below).
- **Shows what it caught with `/secret-guard`.** The view gives the totals, the blocks and hides grouped by tool and kind (`Bash · secret command: 2`, `Read · aws-key: 1`), and the last 10 events with their local time. It never shows a command, a path or a value, because those can hold the secret. The counts start over when the mod reloads. The answer is for you alone: Claude does not read it.
- **Takes your project's own rules.** A project lists extra credential files and secret formats in `.claude/secret-guard.json`. They only add to the built-in rules (see below).

## Add project rules

Put a file named `.claude/secret-guard.json` in the project folder. Commit it, and everyone who clones the project gets the same rules. In a session started in a subfolder, the mod looks upward from there to the folder that holds `.git` and uses the first file it finds. Outside a git repository it looks only in the session's own folder.

```json
{
  "files": ["deploy/*.pem", "*.vault"],
  "patterns": { "acme-token": { "prefix": "acme_", "chars": "alnum", "length": 32 } }
}
```

- `files` lists credential files by glob. The mod treats a match like a `.env` file: Claude cannot read, edit or write it, a command that names it does not run, a link to it is followed and blocked, and `@` does not attach it.
- `patterns` maps a name to a secret format: a fixed start and a run of characters. A match is hidden as `[secret-guard: acme-token]` everywhere the built-in formats are hidden: tool results, your messages, and the rows in the transcript. A call that would send a match is refused, and so is a call that would write the tag back into a file. A project pattern also hides a value that holds "example", which a built-in format leaves. When a pattern and a built-in rule find the same value, both parts are hidden as one tag.

A pattern has three fields:

- `prefix` is the text every token starts with, 3 to 40 characters, matched exactly (the case counts) and with no special meaning for any character in it. It cannot hold a line break.
- `chars` is the set the rest of the token is made of: `alnum` (A-Z, a-z, 0-9), `hex` (0-9, a-f, A-F), `base64` (A-Z, a-z, 0-9, `+`, `/`, `=`), `base64url` (A-Z, a-z, 0-9, `_`, `-`) or `word` (A-Z, a-z, 0-9, `_`).
- `length` is how many of those characters follow the prefix: a number from 8 to 200, or `[min, max]` in the same range. The mod hides as many as it finds, up to the largest length. In a longer token the part past the largest length stays visible, so give the full length.

How a glob matches a path (the case is ignored):

- A glob with no `/` matches a file name in any folder. `*.vault` matches `a.vault` and `x/y/a.vault`.
- A glob with a `/` matches that path at the end of a path, from a folder boundary. `deploy/*.pem` matches `deploy/a.pem`, `./deploy/a.pem` and `/home/me/app/deploy/a.pem`. It does not match `mydeploy/a.pem` or `deploy/sub/a.pem`.
- A glob that starts with `/` matches from the project's root, the folder that holds `.claude`, and from the root of the file system. `/certs/*.pem` matches `certs/a.pem` in the project and `/certs/a.pem`.
- A glob that starts with `~/` matches from your home folder.
- `*` and `?` stay within one folder name. A folder name that is `**` spans any number of folders: `conf/**/*.pem` matches `conf/a.pem` and `conf/x/y/a.pem`. Inside a longer name, `**` acts like `*`. A trailing `/` means everything below the folder.
- Braces, brackets and `..` are not supported. A glob with one of them is skipped and named with the reason. Write `*.pem` and `*.crt` as two globs.

The file can only add. It cannot turn off or narrow a built-in rule, whatever it holds. The mod reads two keys, `files` and `patterns`. Any other key is ignored and reported. A pattern name has 1 to 40 characters from `a-z`, `0-9` and `-`, starts with a letter or a digit, and cannot be the name of a built-in rule.

The rules can slow the guard down only up to a limit. The glob matching for one call is bounded. A call that needs more is refused with the reason. With 50 globs written to be slow and a folder of 1500 long names, the refusal came after 0.8 to 1.1 seconds in Claude Code 2.1.354 on an Apple silicon Mac. 50 ordinary globs on a folder of 1000 files need about a third of the bound. A pattern is a fixed start followed by one bounded run of characters, with no free regular expression. Its search has no such bound: 20 patterns written to be slow took about 1.1 seconds on 1 MB of text.

Limits:

- The file is at most 64 KB, with at most 50 globs and 20 patterns. A glob has at most 200 characters.
- A bad entry (a wrong type, a glob of only wildcards, a pattern with a missing or wrong field, a pattern written as a regular expression, a taken name) is skipped alone. An unknown key inside a pattern is ignored and reported. Bad JSON, a file over 64 KB or a file that cannot be read skips the whole file. The built-in rules stay on in every case.
- One toast at the start of the session names the file and what was skipped. It gives the key name or the position, never the text of an entry. The `/secret-guard` view shows a line with the number of rules loaded, then the skipped entries.
- A check waits for the file for at most 3 seconds. After that the built-in rules hold alone, and the project's rules take effect when the file has been read.
- The mod reads the file when the session starts, and again when the mod itself reloads, for example after an update. An edit to the file applies in the next session: `/reload-plugins` reloads only the mods that changed, and in the terminal `/clear` keeps the rules read at the start.

## Turn on env scrubbing too

Set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` in the `env` block of `~/.claude/settings.json`. Claude Code then removes its own credentials from the environment of the commands it runs, so there is nothing for a command to print. The mod cannot set this for you; the status light shows when it is off.

## Stop the skipped-hook notice

When Claude Code's "Security default" plugin runs first (see Limits), Claude Code says once a session that secret-guard's `session.append` hook was skipped. To stop that notice, turn on **Skip rows Security default sends past** in `/config` (the `skipBypassedRows` option). The mod then stops checking the rows Security default sends past it.

Turn it on only on a Team or Enterprise plan or with managed settings. On any other setup, secrets in files added with `@`, conversation summaries, hook notes, skill text and other attachments then stop being hidden. On every setup, messages that other tools add go unhidden too. If a plugin your organization manages adds notes to the conversation, the notice can come back.

## Limits

- On some setups, Claude Code's built-in "Security default" plugin runs before the mod and sends some rows past it. Secrets in these rows reach Claude and the transcript unhidden:
  - files you add with `@`, and files Claude Code adds again after a summary
  - lines from a file that changed outside Claude
  - notes that other hooks add
  - conversation summaries
  - skill text
  - other attachments, such as an IDE selection

  This happens on Team and Enterprise plans and on a machine with managed settings. Your prompts, pasted text, Claude's replies and tool results are still hidden, and the blocks still hold.
- The mod looks up the globs, braces and links of a shell command in the file system. This check has limits:
  - It expands globs and follows links only in words with no quote or backslash. A quoted or escaped glob, or a quoted link, is not looked up. A credential file name in it is still blocked.
  - A quoted name with a space (`cat "deploy/my key.pem"`), or a quoted name after a `cd`, is blocked only when that file exists, because quoted text can also be a sentence.
  - A credential file name that Claude searches for is blocked too, because the mod does not know which word of a command is the search pattern. With a project glob `*.pem`, `grep "prod.pem" README.md` does not run.
  - It does not look into heredoc bodies, `bash -c "…"` text, or what `echo` and `printf` print.
  - A relative path is looked up in the shell's current folder, so a `cd` in an earlier command counts. A plain `cd <folder>` earlier in the same command counts too, but a `cd` there with a quote or a `$` sends the check to the wrong folder.
  - `**` matches one folder level, like `*`. As in the shell, `*` skips a dotfile, so `cat *` does not check `.env`, but `cat .*` does. When the command may turn on dotglob (`shopt`, `set`, `setopt`, `eval`, `source`, `GLOBIGNORE`, or zsh's `*(D)`), `*` matches a dotfile too. The check assumes your shell profile does not turn dotglob on.
  - A path with `$` or a backtick, other than a leading `$HOME`, is not looked up.
  - A command that needs more than 1024 file system calls is refused. Split it, or name the files instead of a pattern.
- A script Claude writes and runs (`python -c …`, `node -e …`) can open any file. The mod cannot see what it opens; it hides known key formats in the output, nothing more.
- The mod does not read quoted text as commands. So `grep -E "(export )?" file` runs.
- A backslash in quotes is part of a search pattern, so `grep -rn '\.env' .` runs. Outside quotes it escapes the next character, so `cat \.env` is still blocked. A backslash separates directories only in a Windows path (`C:\…`, `\\server\…`).
- Punctuation right after a file name is not part of it, so `git commit -m "copy .env.example, then edit"` runs. After `.` or `/` it stays, so `grep -r token ~/.ssh/.` is still blocked.
- The mod treats a heredoc as data when `cat` or `tee` writes it out with a quoted delimiter, as in `cat > notes.py <<'EOF'`. It does not check that body. This holds only when the opener line has nothing but `&&` steps before it, and no `{`, `(` or `$(` is still open.
- The mod checks every other heredoc body. `python3 - <<'EOF'` runs its body as code. A `<<EOF` body runs any `$(…)` in it. So a credential file name (`.env`) in such a body is blocked.
- The mod does not read quotes in a heredoc body that runs. So a quoted `env` or `export` there is blocked, as in `grep -E "(export )?" f` in a `bash <<'EOF'` body, or `print('env')` in a `python3 <<'EOF'` body.
- The mod splits commands with a simple reader, not a full shell parser. A command built to fool it gets through. Examples:
  - a heredoc end line with extra spaces, or with a `\` on the line before it
  - a delimiter such as `<<$END` or `<<A-B!`
  - a `<<` inside a quote or a comment
  - nested escaped backticks, or `$(( '$(…)' ))`
  - a function that redefines `cat` or `tee`
  - a quoted bracket before an open `{` or `(`, as in `{ echo ")" && cat <<'EOF' … } | bash`, because the mod counts brackets without reading quotes

  The mod still hides known key formats in the output.
- Secrets in a format it does not know pass through. Examples:
  - WireGuard's `PrivateKey = …`, Azure DevOps tokens, and PHP's `define('DB_PASSWORD', '…')`
  - a `Cookie:` header outside a HAR file
  - a Kubernetes Secret `data:` value whose key is not named like a secret (`tls.key`, `.dockerconfigjson`)
  - a password shorter than 8 characters. For any other secret-named value the limit is 12. It is 8 when the value is unquoted, ends its line and holds a digit, and the name ends in `token`, `secret`, `api_key`, `access_key`, `private_key` or `secret_key`. So `REDISCLI_AUTH=k7Qm2xW9` stays visible
  - an unquoted value with no digit, or with a comment after it, in a YAML line or under a lower-case name (`password: hunterhunter`, `db_password = hunterhunter`)
  - a value with a `${…}` or `$(…)` near its start (`API_TOKEN=${PREFIX}abc123…`)
  - a value in quotes escaped by a backslash (`{\"password\":\"…\"}`), `terraform output -json`, and `docker inspect` printed on one line
  - a connection string password without a digit, or one that starts with `/`, `~`, `.` or `[`, which reads as a path or a pattern
  - a piece of a private key that holds neither its BEGIN nor its END line. A piece with only the END line also stays visible when it is a single short line, above a blank line, on one line with `\n` between the parts, in quotes with a `+` after them, or behind a prefix such as `12-`, `tls.pem-`, `-12<tab>`, a log's time or a container's name
  - a value that reads as a constant in code: a dotted name or a call after a spaced `=` (`API_TOKEN = settings.token`)
  - a YAML map value whose name does not end like a secret's (`DB_PASS: …`, `REDISCLI_AUTH: …`, `SECRET_KEY_BASE: …`)
  - a JSON `"name": "DB_PASSWORD", "value": "…"` pair, and a Kubernetes `value:` that is not on the line after its `name:`
  - a Bearer or Basic credential with no `Authorization` header name before it, or shorter than 20 characters
- A URL credential (`?token=`, `?api_key=`, `X-Amz-Signature=`, `sig=`) is hidden in your messages too. So a signed download link you paste reaches Claude without its signature, and Claude cannot open it. Download the file yourself and give Claude its path.
- `echo $NAME` is refused when the name holds a word such as `TOKEN`, `SECRET`, `PASSWORD` or `API_KEY`, or is one of `DB_PASS`, `DATABASE_PASS`, `SMTP_PASS`, `MAIL_PASS`, `ADMIN_PASS`, `MYSQL_PWD` and `REDISCLI_AUTH`. Another name, such as `$FTP_PASS`, runs.
- A command that sends a variable, such as `curl "https://api.test/?t=$TOKEN"`, runs. The mod sees only the name, not the value. Env scrubbing (above) is the defense here.
- Commands are read in shell (sh, bash, zsh) form only. PowerShell and cmd forms that print secrets, such as `echo $env:API_KEY`, `Get-ChildItem Env:` or `cmd /c set`, run. A credential file name in them is still blocked, but an unquoted relative path with backslashes, such as `.aws\credentials`, is not seen.
- `Grep` over a folder, like `grep -r`, can read a credential file in it. The mod hides known key formats and `NAME=value` and YAML lines in the result, also behind the file name and line number of `grep`, `rg` and `git grep`, the marks of a diff, and the line numbers of `cat -n` and `bat`. These lines stay visible:
  - a line behind another prefix, such as the one `git blame` writes, a coloured one, or a file name with a quote, a `{` or a `=` in it
  - behind a prefix, a value after a spaced `=` that reads as code: no digit in it, a number, a call, a URL, or words joined by `.`, `_`, `:` or `-` (`API_TOKEN = my-token-2024`)
- `DesignSync` reads a local file from a folder that an earlier call named. The mod sees only the path in the later call, so `credentials` from an `.aws` folder is not blocked.
- If a check itself fails, the call is refused. When the tool had already started, it may have run, and only its output is withheld.
- A connection URL password shorter than 8 characters, or with a raw `/` in it, is not hidden. A percent-encoded `/` (`%2F`) is fine. Dev passwords such as `postgres:postgres@` are hidden, so a shell command that holds one is refused.
- A name followed by `(` is read as a function call, not a file, so `grep "mock.env(" tests` runs. A zsh glob qualifier on a credential file (`cat .env(N)`) gets through the same way; known key formats in its output are still hidden. Code names such as `process.env`, `import.meta.env` and `c.env` are not files either, but a script that prints the whole environment (`console.log(process.env)`, `print(os.environ)`) is blocked. So is one that prints a secret-named variable in the same statement (`print(os.getenv("API_KEY"))`) in JavaScript, Python or Ruby; a test such as `!process.env.GITHUB_TOKEN` runs, and other languages are not read.
- `jq` reads its first argument as a filter, so `jq '.env.PATH' settings.json` runs. The files it reads are still checked, including `--rawfile` and `--slurpfile` values, redirects, and the filter file of `-f`. Other tools with a filter argument, such as `yq`, are not read this way. A filter that uses jq's `env` or `$ENV` prints the environment, so it is blocked, `jq -n 'env.HOME'` included.
- The quoted text of a git `-m` message and of a gh `--title`, `--body` or `--notes` is not read, so `git commit -m "ignore .env files"` runs. A message or body file (`-F`, `--body-file`) is still read, and so is quoted text with `$` or a backtick in it.
- Commands that touch a credential file without printing it still run: `ls`, `stat`, `test` / `[` (after `if`, `elif`, `while`, `until` or `!` too), `touch`, `chmod`, `chown`, `rm`, `ssh-keygen` (but not `-i`, which prints a private key), `ssh-add`, and `ssh`, `scp` or `sftp` with a key given by `-i` or `IdentityFile` before the host (in `GIT_SSH_COMMAND` too). In a command with a pipe, `$(…)` or a backtick they are read like any other, because the file name they print can reach a command that opens it (`ls .env | xargs cat`). `cp` and `mv` run when the credential file is the target (`cp .env.example .env`), not when it is the source, so a file cannot be copied to a new name and read there. After `then`, `do` or `else`, and in `[[ … ]]`, all of these are refused. `[ -f .env ] || cp .env.example .env` runs.
- `env_check` has these limits:
  - `set` means only that the line has a value. A placeholder copied from the template, such as `API_KEY=your-key-here`, is `set` too. The answer says this whenever a name is `set`. If a service fails, check the value yourself.
  - It does not compare values with the template. Otherwise Claude could guess a value by changing the template.
  - `X=""` and `X='  '` are `empty`. A line without `=` is not read.
  - As in a shell, a `#` starts a comment only after a space: `X= # note` is `empty`, `X=#abc` is `set`. Node's dotenv reads `X=#abc` as empty.
  - When Claude gives no names, the tool lists the names in the file and in the template. It lists only names in capitals, such as `API_KEY`.
  - It reads only the env files that secret-guard blocks: `.env`, `.env.*`, `*.env`, `.dev.vars`, `.envrc` and `.flaskenv`. A template is one of these names with `.example`, `.sample`, `.template`, `.defaults` or `.dist` added. It is given as the template, not as the file.
  - The answer shows a path as Claude typed it, so `~/app/.env` does not show your home folder.
  - It follows a link only to one of these files. When it cannot tell where a link leads, it does not read the file.
- The screen can show a row for a moment before it is rewritten. Claude and the transcript only read the hidden form.
- A value hidden in source code, such as a test token, is hidden from Claude as well. Claude can still edit the other lines of that file. A file write, shell command or MCP call that would put a `[secret-guard: <rule>]` tag back is refused, so the real value is never overwritten; Claude will ask you to change that line. An edit with the tag only in the text to replace is refused with the advice to pick other lines, because the file holds the real value there. Any text of the form `[secret-guard: some-name]` counts as a tag, so a file that quotes one, such as a document about this mod, cannot be written by Claude. `[secret-guard: <rule>]` can.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install secret-guard@claude-code-mods
```

Restart Claude Code. The status light appears under the prompt.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh secret-guard
```
