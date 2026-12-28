import type { AgentReportInput, AgentReportResult, EngineInterface, Register, ToolCallInput, ToolCallResult, TurnStartInput } from 'claude-code'

const MAX_COMMAND = 120
// $.session.redact rejects a longer text.
const MAX_MASKED = 100_000
const HIDDEN = '(hidden: could not be masked)'
const SHOWN_COMMANDS = 12
const SHOWN_FILES = 15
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

// What Claude Code saw one agent's tools do since the agent's last report.
export type Run = {
  // Each command, unmasked, how many lines follow its first one, and whether the agent edited a file after it ended.
  commands: { text: string; more: number; outcome: Outcome; isBeforeEdit: boolean }[]
  edited: Set<string>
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

const open = (ledger: Ledger, agentId: string, isWhole: boolean) => {
  let run = ledger.runs.get(agentId)
  if (!run) ledger.runs.set(agentId, (run = { commands: [], edited: new Set(), calls: new Map(), outcomes: new Map(), isWhole }))
  return run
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
    return void run.commands.push({ text: lines.join('\n').slice(0, MAX_MASKED), more: Math.max(0, lines.length - 1), outcome, isBeforeEdit: false })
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

// `masked` gives the masked form of each text that the agent chose. One that is not in it stays hidden.
export function receipt(run: Run | undefined, { isRepeat, masked }: { isRepeat: boolean; masked: Map<string, string> }) {
  if (!run && !isRepeat) return 'agent-receipt: no record of this agent. The mod did not see it start, so it may have made tool calls.'
  if (!run || (!run.commands.length && !run.calls.size)) return `agent-receipt: Claude Code recorded no tool calls for this agent ${isRepeat ? 'since its last report' : 'in this run'}.`
  const scope = !run.isWhole ? ' (the mod did not see it start, so earlier calls may be missing)' : isRepeat ? ' (since its last report)' : ''
  const lines = [`agent-receipt: recorded by Claude Code while this agent's tools ran${scope}; the agent did not write this part.`]
  const show = (text: string) => masked.get(text) ?? HIDDEN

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
      const mark = `${LABELS[c.outcome]}${c.isBeforeEdit ? ', before the last edit' : ''}`
      lines.push(`- ${mark}: ${text}${c.more ? ` (+${c.more} line${c.more === 1 ? '' : 's'})` : ''}`)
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
  const texts = run ? [...shownCommands(run).map(c => c.text), ...shownFiles(run), ...run.calls.keys()] : []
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
    const r = await next(e)
    noteRun(ledger, e, r)
    return r
  })

  on('agent.report', ($, e, next) => report(ledger, $, e, next))

  // `ran` stays: a call can be between its tool.run and its tool.call, and without the entry it would read as refused.
  on('session.end', async ($, e, next) => (ledger.runs.clear(), ledger.reported.clear(), next(e)))
}
