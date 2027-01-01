import type { AgentReportInput, AgentReportResult, EngineInterface, Register, ToolCallInput, ToolCallResult, TurnStartInput } from 'claude-code'

const MAX_COMMAND = 120
// $.session.redact rejects a longer text.
const MAX_MASKED = 100_000
const HIDDEN = '(hidden: could not be masked)'
const SHOWN_COMMANDS = 12
const SHOWN_FILES = 15
const SHOWN_GIT = 10
const SHOWN_TESTS = 5
// The tools that edit a file, and the input field that names it.
const EDITS = new Map([
  ['Edit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
])

// 'okTests' and 'okOther': no error, but the output reports failed tests or another failure, as in `npm test | tail`.
// 'background': still running when the call returned. 'answered': a mod gave the result or the refusal, maybe without running the call.
type Outcome = 'ok' | 'okTests' | 'okOther' | 'failed' | 'background' | 'withheld' | 'refused' | 'answered'
const LABELS: Record<Outcome, string> = {
  ok: 'ok',
  okTests: 'ok, but its output reports failed tests',
  okOther: 'ok, but its output reports a failure',
  failed: 'failed',
  background: 'started in the background',
  withheld: 'ran (result withheld)',
  refused: 'refused',
  answered: 'answered by another mod',
}

// A command found in a shell command, the directory an earlier `cd` of the same call went to, and whether its output went into another program.
export type Found = { text: string; cd?: string; isPiped?: boolean }
type Listed = { text: string; more: number; outcome: Outcome; isBeforeEdit: boolean }

// What Claude Code saw one agent's tools do since the agent's last report.
export type Run = {
  // Each command, unmasked, how many lines follow its first one, and whether the agent edited a file after it ended.
  commands: Listed[]
  // Unmasked: each git command of those calls that can change something, and the last run of each test or check, with its call.
  git: Found[]
  tests: Map<string, Found & { call: Listed }>
  edited: Set<string>
  // Files that had uncommitted changes before a call with git reset --hard and none after it.
  lost: Set<string>
  // Every call but a Bash call, edits included.
  calls: Map<string, number>
  // Among those, how many ended in each way; the commands carry their own outcomes.
  outcomes: Map<Outcome, number>
  // False when the mod was loaded, or its record cleared, while the agent ran: earlier calls are missing.
  isWhole: boolean
}

// A plugin test loads the hooks apart from the test file, so the tests hold their own ledger instead of sharing a module's.
export const newLedger = () => ({
  runs: new Map<string, Run>(),
  // An agent that reported again covers only the calls since its first report; its receipt says so.
  reported: new Set<string>(),
  // Calls that ran, by their id, until tool.call takes them.
  ran: new Map<string, { e: ToolCallInput; r: ToolCallResult }>(),
})
export type Ledger = ReturnType<typeof newLedger>

// The receipt is made of lines, so a text the agent chose must not start one.
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')

const cut = (line: string) => {
  // Cut by code point: a cut inside a surrogate pair would send the parent a broken character.
  const chars = [...line]
  return chars.length > MAX_COMMAND ? `${chars.slice(0, MAX_COMMAND - 1).join('')}…` : line
}

// The parts of the patterns that find the programs of a shell command.
const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'[^']*'`
const WORD = String.raw`(?:${QUOTED}|\$\([^()]*\)|[^\s"';&|()\x60])+`
// A program can stand after a separator, and after shell words, wrappers, their flags and assignments. The `)` of a `$(…)` and the `{` of `${…}` separate nothing.
const START = String.raw`(?:[;&|\n\x60]|(?<!=)\(|\)(?<!\([^()\n]*\))|\{(?=\s)|^)[ \t]*(?:(?:do|then|else|elif|if|while|until|!|time|sudo|env|nohup|nice|command(?![ \t]+-[vV])|exec|xargs|timeout|-[^\s;&|]*|\d+[smhd]?|\w+=(?:${QUOTED}|\$\([^()]*\)|[^\s"';&|()\x60])*)[ \t]+)*`
const COMMAND = String.raw`(?:${QUOTED}|\$\([^()]*\)|\\.|[<>]&|&>|(?<!\s)#|[^;&|\n()\x60"'\\#])*`
// Quoted texts, escapes and comments come first, so that nothing inside them is found. A command is only looked at, so that those inside it are found too.
const SCAN = new RegExp(String.raw`${QUOTED}|\\.|(?<!\S)#.*|${START}(?:cd[ \t]+(?<cd>${WORD})|(?=(?<command>${COMMAND})(?<pipe>\|(?!\|))?))`, 'g')
// git and its own options, up to the subcommand. The value of an option starts with no dash: two readings of "-c -c -c" would grow without bound, and the engine then finds nothing.
const GIT_OPTIONS = String.raw`^git(?:[ \t]+-(?:(?:[Cc]|-git-dir|-work-tree)[ \t]+(?!-))?${WORD})*[ \t]+`
const GIT = new RegExp(String.raw`${GIT_OPTIONS}(?:stash(?![ \t]+(?:list|show)\b)|reset|restore|checkout|switch|clean|rebase|merge|pull|cherry-pick|revert|am|commit|push|filter-branch|filter-repo|update-ref|worktree[ \t]+remove|tag(?=.*[ \t](?:-d|--delete)\b)|branch(?=.*[ \t](?:-[a-zA-Z]*[dDmMf]|--(?:delete|move|force)\b)))(?![\w-])`)
const HARD_RESET = new RegExp(String.raw`${GIT_OPTIONS}reset(?=.*[ \t]--hard(?![\w-]))`)
// A test or a check goes by the names in its words. Programs that only read, print, move or handle packages are none.
const TEST_NAME = /(?<![a-z\d])(?:tests?|pytest|unittest|jest|vitest|mocha|ava|jasmine|karma|cypress|playwright|rspec|phpunit|pest|ctest|nextest|gotestsum|tox|nox|bats|e2e|checks?|verify|validate|specs?)(?![a-z\d])/i
const NO_TEST = /^(?:\w+=|\[|\{\s|(?:cat|ls|grep|egrep|fgrep|rg|sed|awk|head|tail|less|wc|find|jq|git|echo|printf|tee|export|cd|cp|mv|rm|mkdir|touch|chmod|diff|stat|test|which|type|command|pgrep|pkill|for|case)(?![^\s<>]))/
const INSTALL = /^(?:(?:python[\d.]* -m |uv )?(?:npm|pnpm|yarn|bun|pip3?|poetry|uv|cargo|gem|bundle|composer|brew|apt|apt-get|apk) +(?:-\S+ +)*(?:install|i|ci|add|uninstall|remove|rm|ls|list|view|info|why|show)|(?:npx |pnpm exec |yarn )?(?:playwright|cypress) +install)(?![\w:-])/
// Quoted texts, substitutions and the targets of redirections are no words of a command.
const NO_WORDS = new RegExp(String.raw`${QUOTED}|\$\([^()]*\)|[<>]+&?[ \t]*[^\s<>]*`, 'g')
// The body of a heredoc is data.
const HEREDOC = /((?<!<)<<(?!<)-?[ \t]*["']?([A-Za-z_]\w*).*)\n(?:[\s\S]*?\n)??\t*\2(?![^\n)])/g

const isTest = (command: string) =>
  !NO_TEST.test(command) && !INSTALL.test(command) && command.replace(NO_WORDS, ' ').split(/\s+/).some(word => (word === '--test' || !word.startsWith('-')) && TEST_NAME.test(word))

// The commands of one shell command that the receipt names: git that can change branches, history or uncommitted work, and tests and checks.
export function findCommands(command: string) {
  const git: Found[] = []
  const tests: Found[] = []
  let cd: string | undefined
  for (const { groups } of command.replace(/\\\n/g, ' ').replace(HEREDOC, '$1').matchAll(SCAN)) {
    cd = groups?.cd ?? cd
    const text = groups?.command?.trim().slice(0, MAX_MASKED)
    if (!text) continue
    if (GIT.test(text)) git.push({ text, cd })
    else if (isTest(text)) tests.push({ text, cd, isPiped: groups?.pipe !== undefined })
  }
  return { git, tests }
}

const open = (ledger: Ledger, agentId: string, isWhole: boolean) => {
  let run = ledger.runs.get(agentId)
  if (!run) ledger.runs.set(agentId, (run = { commands: [], git: [], tests: new Map(), edited: new Set(), lost: new Set(), calls: new Map(), outcomes: new Map(), isWhole }))
  return run
}

// The tracked files with uncommitted changes where the call starts, which for an agent with a worktree of its own is that worktree.
// Nothing when git cannot tell.
async function changedFiles($: EngineInterface) {
  try {
    // The agent's call waits for this look, and it must take no index lock from a git command that runs at the same time.
    const { exitCode, stdout } = await $.process.run(['git', '--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=no'], { timeoutMs: 10_000 })
    if (exitCode !== 0) return undefined
    const entries = stdout.split('\0')
    const paths: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) continue
      paths.push(entry.slice(3))
      // A rename or a copy is followed by the path it came from.
      if (/[RC]/.test(entry.slice(0, 2))) i++
    }
    return paths
  } catch {
    return undefined
  }
}

// An agent's run begins, so its record misses nothing.
export function start(ledger: Ledger, e: TurnStartInput) {
  if (e.agentId) open(ledger, e.agentId, true)
}

// `ran` is what tool.run gave, `r` what tool.call gave after it.
function outcomeOf(ran: ToolCallResult | undefined, r: ToolCallResult): Outcome {
  // A call that did not reach tool.run was refused, or a mod above this one answered it there.
  if (!ran) return r.deny !== undefined || r.isError ? 'refused' : 'answered'
  // Only a result of Claude Code's own carries a ref.
  if (ran.ref === undefined) return 'answered'
  if (ran.isError) return 'failed'
  if (r.deny !== undefined || r.isError) return 'withheld'
  const result = ran.result as { backgroundTaskId?: string; hiddenRunFailure?: string } | undefined
  if (result?.backgroundTaskId !== undefined) return 'background'
  // Claude Code reads this from the printed text. The types mark it as internal: without it the command is 'ok', as before.
  if (!result?.hiddenRunFailure) return 'ok'
  return result.hiddenRunFailure === 'tests' ? 'okTests' : 'okOther'
}

// tool.run fires only for a call that was allowed, with the input that runs: a settings hook may have rewritten the one the agent sent.
// The main thread has no agentId, so its calls are never noted.
export function noteRun(ledger: Ledger, e: ToolCallInput, r: ToolCallResult) {
  if (e.agentId && e.tool_use_id) ledger.ran.set(e.tool_use_id, { e, r })
}

export function record(ledger: Ledger, asked: ToolCallInput, r: ToolCallResult) {
  if (!asked.agentId) return
  const run = open(ledger, asked.agentId, ledger.reported.has(asked.agentId))
  const id = asked.tool_use_id ?? ''
  const ran = ledger.ran.get(id)
  ledger.ran.delete(id)
  const e = ran?.e ?? asked
  const outcome = outcomeOf(ran?.r, r)

  if (e.tool === 'Bash') {
    // A call with bad input is recorded too, so the command can be missing.
    const lines = typeof e.command === 'string' ? e.command.trim().split('\n').map(oneLine) : []
    const call = { text: lines.join('\n').slice(0, MAX_MASKED), more: Math.max(0, lines.length - 1), outcome, isBeforeEdit: false }
    if (outcome !== 'refused' && typeof e.command === 'string') {
      const { git, tests } = findCommands(e.command)
      run.git.push(...git)
      for (const test of tests) {
        // Deleted first, so that a test that ran again stands at the place of its last run.
        const key = JSON.stringify([test.text, test.cd])
        run.tests.delete(key)
        run.tests.set(key, { ...test, call })
      }
    }
    return void run.commands.push(call)
  }
  const tool = oneLine(e.tool)
  run.calls.set(tool, (run.calls.get(tool) ?? 0) + 1)
  run.outcomes.set(outcome, (run.outcomes.get(outcome) ?? 0) + 1)
  const field = EDITS.get(e.tool)
  const path = field && (e as unknown as Record<string, unknown>)[field]
  if ((outcome === 'ok' || outcome === 'withheld') && typeof path === 'string') {
    run.edited.add(oneLine(path))
    // Tests that passed before this edit say nothing about the files as they are now, so the receipt must not show them as plainly ok.
    for (const c of run.commands) c.isBeforeEdit = true
  }
}

const shownCommands = (run: Run) => run.commands.slice(-SHOWN_COMMANDS)
const shownFiles = (run: Run) => [...run.edited].slice(0, SHOWN_FILES)
const shownGit = (run: Run) => run.git.slice(-SHOWN_GIT)
const shownLost = (run: Run) => [...run.lost].slice(0, SHOWN_FILES)
const shownTests = (run: Run) => [...run.tests.values()].slice(-SHOWN_TESTS)
const markOf = (call: Listed) => `${LABELS[call.outcome]}${call.isBeforeEdit ? ', before the last edit' : ''}`

// `masked` gives the masked form of each text that the agent chose. One that is not in it stays hidden.
export function receipt(run: Run | undefined, { isRepeat, masked }: { isRepeat: boolean; masked: Map<string, string> }) {
  if (!run && !isRepeat) return 'agent-receipt: no record of this agent. The mod did not see it start, so it may have made tool calls.'
  if (!run || (!run.commands.length && !run.calls.size)) return `agent-receipt: Claude Code recorded no tool calls for this agent ${isRepeat ? 'since its last report' : 'in this run'}.`
  const scope = !run.isWhole ? ' (the mod did not see it start, so earlier calls may be missing)' : isRepeat ? ' (since its last report)' : ''
  const lines = [`agent-receipt: recorded by Claude Code while this agent's tools ran${scope}; the agent did not write this part.`]
  const show = (text: string) => masked.get(text) ?? HIDDEN

  // These two rows name commands from any line of any call, also of a call that the list below no longer shows.
  const line = (text: string) => cut(oneLine(show(text)))
  const at = ({ text, cd, isPiped }: Found) => `${line(text)}${isPiped ? ' | …' : ''}${cd ? ` (after cd ${line(cd)})` : ''}`
  const row = (label: string, total: number, shown: string[]) => {
    if (total) lines.push(`${label}: ${[...(total > shown.length ? [`and ${total - shown.length} earlier`] : []), ...shown].join('; ')}`)
  }
  row('Git commands in this run that can change branches, history or uncommitted work', run.git.length, shownGit(run).map(at))
  if (run.lost.size) {
    const more = run.lost.size - SHOWN_FILES
    lines.push(`Files with uncommitted changes before a call with git reset --hard and none after it: ${shownLost(run).map(path => oneLine(show(path))).join(', ')}${more > 0 ? `, and ${more} more` : ''}`)
  }
  row('Tests and checks in this run, each with the outcome of its whole call', run.tests.size, shownTests(run).map(t => `${at(t)} (${markOf(t.call)})`))

  if (run.commands.length) {
    const count = (outcome: Outcome) => run.commands.filter(c => c.outcome === outcome).length
    const [failed, background, withheld, refused, answered] = [count('failed'), count('background'), count('withheld'), count('refused'), count('answered')]
    const doubtful = count('okTests') + count('okOther')
    const ran = count('ok') + doubtful + failed
    const counts = [
      ran && `${ran} run, ${failed} failed`,
      doubtful && `${doubtful} ok but with a failure in the output`,
      background && `${background} started in the background (outcome not recorded)`,
      withheld && `${withheld} ran with the result withheld`,
      refused && `${refused} refused (did not run)`,
      answered && `${answered} answered by another mod (may not have run)`,
    ].filter(Boolean)
    lines.push(`Commands: ${counts.join(', ')}`)
    const shown = shownCommands(run)
    if (shown.length < run.commands.length) lines.push(`- and ${run.commands.length - shown.length} earlier`)
    for (const c of shown) {
      const text = cut((show(c.text).split('\n')[0] ?? '').trimEnd()) || '(no command)'
      lines.push(`- ${markOf(c)}: ${text}${c.more ? ` (+${c.more} line${c.more === 1 ? '' : 's'})` : ''}`)
    }
  }

  if (run.edited.size) {
    const more = run.edited.size - SHOWN_FILES
    lines.push(`Edited: ${shownFiles(run).map(show).join(', ')}${more > 0 ? `, and ${more} more` : ''}`)
  }

  if (run.calls.size) {
    const byCount = [...run.calls].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    lines.push(`Other calls: ${byCount.map(([tool, n]) => `${show(tool)} ${n}`).join(', ')}`)
  }
  // A mod's own tool is answered by that mod, so 'answered' is no news here.
  const bad = (['failed', 'withheld', 'refused'] as const).flatMap(o => (run.outcomes.has(o) ? [`${LABELS[o]}: ${run.outcomes.get(o)}`] : []))
  if (bad.length) lines.push(`Other calls ${bad.join(', ')}`)
  // Their receipts went to this agent alone. A skill can run as an agent too, and its call does not say which it was.
  if (run.calls.has('Agent') || run.calls.has('Skill')) lines.push('The calls of any agent that it started are not in this receipt.')

  return lines.join('\n')
}

// A report another hook consumes gets no receipt and keeps its record for the agent's next report.
export async function report(ledger: Ledger, $: EngineInterface, e: AgentReportInput, next: (e: AgentReportInput) => Promise<AgentReportResult>): Promise<AgentReportResult> {
  const r = await next(e)
  if (r.consumed !== undefined) return r

  const run = ledger.runs.get(e.agentId)
  const isRepeat = ledger.reported.has(e.agentId)
  ledger.runs.delete(e.agentId)
  ledger.reported.add(e.agentId)

  // Half of a credential no longer looks like one, so each text is masked before it is cut.
  // Each is masked on its own: a rule that spans lines would take the rows between two texts with it.
  const masked = new Map<string, string>()
  const found = run ? [...shownGit(run), ...shownTests(run)].flatMap(f => (f.cd ? [f.text, f.cd] : [f.text])) : []
  const texts = run ? [...shownCommands(run).map(c => c.text), ...found, ...shownFiles(run), ...shownLost(run), ...run.calls.keys()] : []
  await Promise.allSettled(texts.map(async text => masked.set(text, await $.session.redact(text))))
  const text = receipt(run, { isRepeat, masked })
  return { ...r, text: r.text ? `${r.text}\n\n${text}` : text }
}

export const register: Register = on => {
  const ledger = newLedger()

  on('turn.start', async ($, e, next) => {
    start(ledger, e)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    record(ledger, e, r)
    return r
  })

  on('tool.run', async ($, e, next) => {
    const isWatched = e.agentId !== undefined && e.tool === 'Bash' && typeof e.command === 'string' && findCommands(e.command).git.some(({ text }) => HARD_RESET.test(text))
    const before = isWatched ? await changedFiles($) : undefined
    const r = await next(e)
    noteRun(ledger, e, r)
    const after = before && (await changedFiles($))
    if (e.agentId && before && after) {
      const run = open(ledger, e.agentId, ledger.reported.has(e.agentId))
      for (const path of before) if (!after.includes(path)) run.lost.add(path)
    }
    return r
  })

  on('agent.report', ($, e, next) => report(ledger, $, e, next))

  // `ran` stays: a call can be between its tool.run and its tool.call, and without the entry it would read as refused.
  on('session.end', async ($, e, next) => (ledger.runs.clear(), ledger.reported.clear(), next(e)))
}
