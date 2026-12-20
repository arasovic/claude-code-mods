# quiet-ui

Hides the toasts and tips that Claude Code shows to sell or suggest things.

## What it hides

Claude Code shows some toasts of its own that no setting turns off. quiet-ui hears about each one before it shows and says no. It also filters the spinner's tips by where they come from.

- **Upsell toasts.** They suggest a feature or a model to try.
- **Hint toasts.** They name a key or a command, or say that your issue closed.
- **Spinner tips from other sources.** Tips that a marketplace adds, or that Anthropic serves to your build, are dropped. The tips built into Claude Code and the ones you set in `spinnerTipsOverride` stay.

Warnings, results, pinned notices and the toasts of other mods always show. quiet-ui adds no toast, status, pane or command.

## Options

All three options are in `/config`.

| Option | Default | Effect |
| --- | --- | --- |
| `upsells` | on | Declines upsell toasts. |
| `hints` | on | Declines hint toasts, including the closed-issue notice. |
| `tips` | `own` | `own` drops tips from marketplaces and tips Anthropic serves. `all` leaves tips alone. |

Or in `~/.claude/settings.json`:

```json
"pluginConfigs": {
  "quiet-ui@claude-code-mods": {
    "options": { "upsells": true, "hints": false, "tips": "own" }
  }
}
```

Terminal only: the desktop app does not raise these events.

## Already a setting

Two things have a Claude Code setting, so quiet-ui leaves them alone:

- `spinnerTipsEnabled: false` hides every tip.
- `promptSuggestionEnabled: false` stops prompt suggestions, the guess at your next prompt in the empty box.

## Limits

- A toast that is already on screen when the mod loads stays until it times out.
- Some notices do not go through the hook that Claude Code gives mods, so they still show. One is the note that appears when you type `ultrareview` in the prompt.

## Install

```sh
claude plugin marketplace add arasovic/claude-code-mods
claude plugin install quiet-ui@claude-code-mods
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
../typecheck.sh quiet-ui
```
