import type { AgentReportInput, AgentReportResult, EngineInterface, Register, ToolCallInput, ToolCallResult, TurnStartInput } from 'claude-code'

const MAX_COMMAND = 120
const SHOWN_COMMANDS = 12
const SHOWN_FILES = 15
// The tools that edit a file, and the input field that names it.
const EDITS = new Map([
  ['Edit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
])

// 'background': still running when the call returned. 'unclear': an error that does not say whether the call ran.
type Outcome = 'ok' | 'failed' | 'background' | 'unclear' | 'denied'
const LABELS: Record<Outcome, string> = { ok: 'ok', failed: 'failed', background: 'started in the background', unclear: 'failed or refused', denied: 'denied' }

// What Claude Code saw one agent's tools do since the agent's last report.
export type Run = {
  // The first line of each command, uncut, and how many lines follow it.
  commands: { text: string; more: number; outcome: Outcome }[]
  edited: Set<string>
  // Every call but a Bash call, edits included.
  calls: Map<string, number>
  // Among those, the calls that ended in an error and the denied ones; the commands carry their own outcomes.
  unclear: number
  denied: number
  // False when the mod was loaded, or its record cleared, while the agent ran: earlier calls are missing.
  isWhole: boolean
}

// A plugin test loads the hooks apart from the test file, so the tests hold their own ledger instead of sharing a module's.
export const newLedger = () => ({
  runs: new Map<string, Run>(),
  // An agent that reported again covers only the calls since its first report; its receipt says so.
  reported: new Set<string>(),
})
export type Ledger = ReturnType<typeof newLedger>

const cut = (line: string) => {
  // Cut by code point: a cut inside a surrogate pair would send the parent a broken character.
  const chars = [...line]
  return chars.length > MAX_COMMAND ? `${chars.slice(0, MAX_COMMAND - 1).join('')}…` : line
}

const open = (ledger: Ledger, agentId: string, isWhole: boolean) => {
  let run = ledger.runs.get(agentId)
  if (!run) ledger.runs.set(agentId, (run = { commands: [], edited: new Set(), calls: new Map(), unclear: 0, denied: 0, isWhole }))
  return run
}

// An agent's run begins, so its record misses nothing.
export function start(ledger: Ledger, e: TurnStartInput) {
  if (e.agentId) open(ledger, e.agentId, true)
}

function outcomeOf(e: ToolCallInput, r: ToolCallResult): Outcome {
  if (r.deny !== undefined) return 'denied'
  // A refused permission is an error too. Only a command that ran has an exit code, also when it was stopped or timed out.
  if (r.isError) return e.tool === 'Bash' && /^Exit code \d/.test(r.text ?? '') ? 'failed' : 'unclear'
  if (e.tool === 'Bash' && (r.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId !== undefined) return 'background'
  return 'ok'
}

// The main thread has no agentId, so its calls are never noted.
export function record(ledger: Ledger, e: ToolCallInput, r: ToolCallResult) {
  if (!e.agentId) return
  const run = open(ledger, e.agentId, ledger.reported.has(e.agentId))
  const outcome = outcomeOf(e, r)

  if (e.tool === 'Bash') {
    const lines = e.command.trim().split('\n')
    return void run.commands.push({ text: (lines[0] ?? '').trimEnd(), more: lines.length - 1, outcome })
  }
  run.calls.set(e.tool, (run.calls.get(e.tool) ?? 0) + 1)
  if (outcome === 'unclear') run.unclear++
  if (outcome === 'denied') run.denied++
  const field = EDITS.get(e.tool)
  const path = field && (e as unknown as Record<string, unknown>)[field]
  if (outcome === 'ok' && typeof path === 'string') run.edited.add(path)
}

// `texts` are the last SHOWN_COMMANDS commands, masked and cut; undefined when they could not be masked.
export function receipt(run: Run | undefined, { isRepeat, texts }: { isRepeat: boolean; texts: string[] | undefined }) {
  if (!run && !isRepeat) return 'agent-receipt: no record of this agent. The mod did not see it start, so it may have made tool calls.'
  if (!run || (!run.commands.length && !run.calls.size)) return `agent-receipt: Claude Code recorded no tool calls for this agent ${isRepeat ? 'since its last report' : 'in this run'}.`
  const scope = !run.isWhole ? ' (the mod did not see it start, so earlier calls may be missing)' : isRepeat ? ' (since its last report)' : ''
  const lines = [`agent-receipt: recorded by Claude Code while this agent's tools ran${scope}; the agent did not write this part.`]

  if (run.commands.length) {
    const count = (outcome: Outcome) => run.commands.filter(c => c.outcome === outcome).length
    const [failed, background, unclear, denied] = [count('failed'), count('background'), count('unclear'), count('denied')]
    const ran = count('ok') + failed
    const counts = [
      ran && `${ran} run, ${failed} failed`,
      background && `${background} started in the background (outcome not recorded)`,
      unclear && `${unclear} failed or refused (not known which)`,
      denied && `${denied} denied`,
    ].filter(Boolean)
    lines.push(`Commands: ${counts.join(', ')}`)
    if (!texts) lines.push('Command texts are hidden: they could not be masked.')
    const shown = run.commands.slice(-SHOWN_COMMANDS)
    if (shown.length < run.commands.length) lines.push(`- and ${run.commands.length - shown.length} earlier`)
    for (const [i, c] of shown.entries()) lines.push(`- ${LABELS[c.outcome]}: ${texts?.[i] ?? '(command hidden)'}${c.more ? ` (+${c.more} line${c.more === 1 ? '' : 's'})` : ''}`)
  }

  if (run.edited.size) {
    const files = [...run.edited]
    const more = files.length - SHOWN_FILES
    lines.push(`Edited: ${files.slice(0, SHOWN_FILES).join(', ')}${more > 0 ? `, and ${more} more` : ''}`)
  }

  if (run.calls.size) {
    const byCount = [...run.calls].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    lines.push(`Other calls: ${byCount.map(([tool, n]) => `${tool} ${n}`).join(', ')}`)
  }
  const bad = [run.unclear && `failed or refused: ${run.unclear}`, run.denied && `denied: ${run.denied}`].filter(Boolean)
  if (bad.length) lines.push(`Other calls ${bad.join(', ')}`)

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

  // A command can hold a credential, and half of one no longer looks like one: each is masked before it is cut.
  // The receipt is then masked as a whole, and without the commands if any of that fails.
  const shown = run?.commands.slice(-SHOWN_COMMANDS) ?? []
  const texts = await Promise.all(shown.map(async c => cut(await $.session.redact(c.text)))).catch(() => undefined)
  const masked = (texts: string[] | undefined) => $.session.redact(receipt(run, { isRepeat, texts }))
  const text = await masked(texts).catch(() => masked(undefined)).catch(() => undefined)
  if (text === undefined) return r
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

  on('agent.report', ($, e, next) => report(ledger, $, e, next))

  on('session.end', async ($, e, next) => (ledger.runs.clear(), ledger.reported.clear(), next(e)))
}
