<p align="center">
  <img src="docs/banner.png" alt="claude-code-mods: mods that draw inside Claude Code">
</p>

<p align="center">
  Mods for <a href="https://claude.com/claude-code">Claude Code</a> that add panes, live lines and guards to the terminal you already work in.<br>
  Install one, or all of them.
</p>

<p align="center">
  <a href="https://github.com/arasovic/claude-code-mods/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/arasovic/claude-code-mods/ci.yml?branch=main&label=CI&style=flat-square" alt="CI status"></a>
  <img src="https://img.shields.io/badge/dynamic/yaml?url=https%3A%2F%2Fraw.githubusercontent.com%2Farasovic%2Fclaude-code-mods%2Fmain%2F.github%2Fworkflows%2Fci.yml&query=%24.env.CLAUDE_CODE_VERSION&label=tested%20on%20Claude%20Code&color=a8a6ff&style=flat-square" alt="Claude Code version CI tests on">
  <img src="https://img.shields.io/badge/license-MIT-3a3a46?style=flat-square" alt="MIT license">
</p>

<p align="center">
  <a href="#panes-beside-the-chat">Panes beside the chat</a>&emsp;
  <a href="#lines-in-the-chat">Lines in the chat</a>&emsp;
  <a href="#guards-that-work-out-of-sight">Guards</a>&emsp;
  <a href="#install">Install</a>
</p>

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install session-meter@claude-code-mods
```

<br>

## Panes beside the chat

Panes dock on the right of the session. Open them with `/ctx`, `/changes`, `/timeline` and `/show-me`; from 144 columns, session-meter opens on its own and show-me opens in the terminal when an answer has a diagram.

<table>
  <tr>
    <td width="55%"><img src="docs/session-meter.png" alt="The session-meter pane with context, limits, tools and requests"></td>
    <td>
      <h3><a href="session-meter/README.md">session‑meter</a></h3>
      <p><b>See what fills your context and how fast your limits drain.</b></p>
      <p>Context by category, the 5-hour and 7-day windows with their pace, the last 30 tool calls and model requests, each request with its cache hit rate. When limits or context run high, the model gets one short note.</p>
    </td>
  </tr>
  <tr>
    <td>
      <h3><a href="change-ledger/README.md">change‑ledger</a></h3>
      <p><b>Every file this session touched, in one list.</b></p>
      <p>Lines added and removed, which agent edited each file, and how long ago. Below it, the git working tree, so edits made outside the session stand out.</p>
    </td>
    <td width="55%"><img src="docs/change-ledger.png" alt="The change-ledger pane listing edited files with line counts, above the git working tree"></td>
  </tr>
  <tr>
    <td width="55%"><img src="docs/turn-timeline.png" alt="The turn-timeline pane with a timeline, time breakdown and slowest steps"></td>
    <td>
      <h3><a href="turn-timeline/README.md">turn‑timeline</a></h3>
      <p><b>Where did this turn's time go?</b></p>
      <p>The current turn as a timeline: one lane for the main loop and one per subagent, the split between model, tools and idle, and the three slowest steps.</p>
    </td>
  </tr>
</table>

### [show‑me](show-me/README.md)

**Diagrams as pictures, not as code.** In the terminal, each mermaid diagram in an answer is drawn in a pane once the turn ends. The desktop app draws them in the answer itself. `/show-me <question>` asks for an answer in diagrams.

<img src="docs/show-me.png" alt="The show-me pane drawing a flowchart from an answer, with keys to step through, open and close">

<br>

## Lines in the chat

Small lines in the places you already look: above the prompt, under it, and under each answer.

### [image‑peek](image-peek/README.md)

**See the images you paste, not just `[Image #1]`.** Thumbnails above the prompt while you write, larger pictures under the message once it is sent.

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/image-peek-draft.png" alt="Thumbnails of two pasted images above the prompt"><br><sub>While you write</sub></td>
    <td width="50%" valign="top"><img src="docs/image-peek.png" alt="The same two images, larger, under the sent message"><br><sub>After you send</sub></td>
  </tr>
</table>

### [pin‑board](pin-board/README.md)

**Notes Claude keeps following.** `/pin use pnpm, never npm` pins a note in one row above the prompt, or as a counter under it. Claude gets it at once, and again after `/compact` and `/clear`. Add `--keep` to keep it for the folder across restarts.

<img src="docs/pin-board.png" alt="Two pins in one row above the prompt" width="542">

### [ci‑watch](ci-watch/README.md)

**CI results without leaving the terminal.** After Claude pushes, opens a PR or pushes a tag, each GitHub Actions run gets a progress bar above the prompt, then a green or red result. It can also flag scheduled workflows that failed while you were away.

<img src="docs/ci-watch.png" alt="A CI run with its progress bar, then the passed result" width="556">

### [cache‑timer](cache-timer/README.md)

**Send your next message while the cache is still warm.** A countdown to when the prompt cache expires. Once it has, the line shows how many tokens the next message writes to the cache again, and after a miss it names the likely cause.

<img src="docs/cache-timer.png" alt="cache-timer's band above the prompt">

### [turn‑footer](turn-footer/README.md)

**What each answer cost, in one line.** Tool calls, subagents, requests, tokens and cache hit rate under every answer (beside the message box in the desktop app), and the running tool with its clock in the spinner.

<img src="docs/turn-footer.png" alt="A turn summary line under the Worked for line" width="554">

### [search‑meter](search-meter/README.md)

**How many searches went to waste.** Green found on the first try, yellow found after misses, red found nothing.

<img src="docs/search-meter.png" alt="search-meter's status line" width="416">

<br>

## Guards that work out of sight

These draw little or nothing. They step in when something goes wrong, when a saved note fits, when a big commit had no review, when a subagent reports back, when another session edited the same file, or when Claude Code itself would nudge you.

<table>
  <tr>
    <td width="50%" valign="top">
      <h3><a href="secret-guard/README.md">secret‑guard</a></h3>
      <p><b>Keys never reach the model or the transcript.</b> API keys and private keys are hidden in tool output and in your own messages. Credential files cannot be opened, and commands that print secrets do not run. A status light shows what it caught.</p>
      <img src="docs/secret-guard.png" alt="secret-guard's status light">
    </td>
    <td width="50%" valign="top">
      <h3><a href="loop-guard/README.md">loop‑guard</a></h3>
      <p><b>No third try of the same failing call.</b> When a call fails twice with the same error, the model is told to stop, re-read the error and change approach. A toast tells you.</p>
      <img src="docs/loop-guard.png" alt="loop-guard's toast after a repeated failure">
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3><a href="guardrails/README.md">guardrails</a></h3>
      <p><b>Blocks the commands you never want run.</b> Pick rules in <code>/config</code>: Cloudflare <code>cf</code> writes, attribution lines in commits and PRs, <code>claude/</code> branch names. All start off. Claude gets the reason back and retries the right way.</p>
      <pre>guardrails: Branch names may not start with claude/;
use a purpose prefix such as fix/ or chore/.</pre>
    </td>
    <td width="50%" valign="top">
      <h3><a href="compact-keeper/README.md">compact‑keeper</a></h3>
      <p><b>Nothing is lost to <code>/compact</code>.</b> Each compaction's summary, session id, resume command and edited files are saved as one Markdown file.</p>
      <pre>~/.claude/handoffs/
  2026-10-03-0952-my-app-4f9c2a1e.md</pre>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3><a href="recall-cue/README.md">recall‑cue</a></h3>
      <p><b>Saved notes come back when they matter.</b> When your prompt shares words with an auto-memory note, or a note in a folder you add, the model is pointed at it.</p>
      <pre>- memory/release-flow.md: Bump the version, then tag</pre>
    </td>
    <td width="50%" valign="top">
      <h3><a href="review-ping/README.md">review‑ping</a></h3>
      <p><b>Big commits get a review.</b> When Claude commits 30 or more lines and no review ran since the last commit, it is asked to review the commit. A toast tells you.</p>
      <pre>review-ping: commit 1a2b3c4 changed 35 lines
with no review; Claude was asked to review it</pre>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3><a href="agent-receipt/README.md">agent‑receipt</a></h3>
      <p><b>A subagent's report comes with a receipt.</b> Claude Code adds what the agent's tools did: the commands it ran and which failed, and the files it edited. The model can check a claim like "tests pass" against it. Git commands that can change branches, history or uncommitted work get a line of their own, and so do tests and checks. After a <code>git reset --hard</code>, one more line names the files whose uncommitted changes are gone.</p>
      <pre>Commands: 2 run, 1 failed
- ok: npm run build
- failed: npm test
Edited: /app/src/parser.ts</pre>
    </td>
    <td width="50%" valign="top">
      <h3><a href="quiet-ui/README.md">quiet‑ui</a></h3>
      <p><b>Fewer nudges from Claude Code itself.</b> Upsell and hint toasts that no setting turns off are declined before they show, and spinner tips from marketplaces and Anthropic's server are dropped. Terminal only.</p>
      <pre>upsells: on    hints: on    tips: own</pre>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3><a href="clash-alert/README.md">clash‑alert</a></h3>
      <p><b>Two sessions, one file.</b> When Claude edits a file that another Claude Code session on this machine edited in the last hour, it is told to read the file again and keep those changes. A toast tells you.</p>
      <pre>cart.ts was also edited 5 min ago in another
session: Fix the login bug</pre>
    </td>
    <td width="50%"></td>
  </tr>
</table>

<br>

## Install

Add this repo as a plugin marketplace once, then install any mod from it:

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install <mod>@claude-code-mods
```

Or install all of them (needs `jq`):

```sh
curl -s https://raw.githubusercontent.com/arasovic/claude-code-mods/main/.claude-plugin/marketplace.json \
  | jq -r '.plugins[].name' \
  | while read -r mod; do claude plugin install "$mod@claude-code-mods"; done
```

Restart Claude Code after installing. Update later with `claude plugin marketplace update claude-code-mods` and `claude plugin update <mod>@claude-code-mods`.

Tested on the Claude Code version CI pins (`CLAUDE_CODE_VERSION` in `.github/workflows/ci.yml`). Mods are a recent Claude Code feature, so older versions will not load them. Pictures in show-me and image-peek need a terminal with the kitty graphics protocol, such as Ghostty or kitty. show-me also needs [`mmdc`](https://github.com/mermaid-js/mermaid-cli) on `PATH`, and ci-watch needs [`gh`](https://cli.github.com), logged in.

## License

[MIT](LICENSE) © [Mehmet Aras](https://arasmehmet.com)
