import type { AgentReportInput, AgentReportResult, EngineInterface, Register, ToolCallInput, ToolCallResult } from 'claude-code'

const MAX_COMMAND = 120
const SHOWN_COMMANDS = 12
const SHOWN_FILES = 15
// The tools that edit a file, and the input field that names it.
const EDITS = new Map([
  ['Edit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
])

type Outcome = 'ok' | 'failed' | 'denied'

// What Claude Code saw one agent's tools do since the agent's last report.
export type Run = {
  commands: { text: string; outcome: Outcome }[]
  edited: Set<string>
  // Every call but a Bash call, edits included.
  calls: Map<string, number>
  // Failed and refused calls among those; the commands carry their own outcomes.
  failed: number
  denied: number
}

// A plugin test loads the hooks apart from the test file, so the tests hold their own ledger instead of sharing a module's.
export const newLedger = () => ({
  runs: new Map<string, Run>(),
  // An agent that reported again covers only the calls since its first report; its receipt says so.
  reported: new Set<string>(),
})
export type Ledger = ReturnType<typeof newLedger>

export const firstLine = (command: string) => {
  const line = (command.trim().split('\n')[0] ?? '').trimEnd()
  // Cut by code point: a cut inside a surrogate pair would send the parent a broken character.
  const chars = [...line]
  return chars.length > MAX_COMMAND ? `${chars.slice(0, MAX_COMMAND - 1).join('')}…` : line
}

// The main thread has no agentId, so its calls are never noted.
export function record(ledger: Ledger, e: ToolCallInput, r: ToolCallResult) {
  if (!e.agentId) return
  let run = ledger.runs.get(e.agentId)
  if (!run) ledger.runs.set(e.agentId, (run = { commands: [], edited: new Set(), calls: new Map(), failed: 0, denied: 0 }))
  const outcome: Outcome = r.deny !== undefined ? 'denied' : r.isError ? 'failed' : 'ok'

  if (e.tool === 'Bash') return void run.commands.push({ text: firstLine(e.command), outcome })
  run.calls.set(e.tool, (run.calls.get(e.tool) ?? 0) + 1)
  if (outcome === 'failed') run.failed++
  if (outcome === 'denied') run.denied++
  const field = EDITS.get(e.tool)
  const path = field && (e as unknown as Record<string, unknown>)[field]
  if (outcome === 'ok' && typeof path === 'string') run.edited.add(path)
}

export function receipt(run: Run | undefined, { isRepeat, hideCommands }: { isRepeat: boolean; hideCommands: boolean }) {
  if (!run || (!run.commands.length && !run.calls.size)) return `agent-receipt: Claude Code recorded no tool calls for this agent${isRepeat ? ' since its last report' : ''}.`
  const lines = [`agent-receipt: recorded by Claude Code while this agent's tools ran${isRepeat ? ' (since its last report)' : ''}; the agent did not write this part.`]

  if (run.commands.length) {
    const count = (outcome: Outcome) => run.commands.filter(c => c.outcome === outcome).length
    const denied = count('denied')
    lines.push(`Commands: ${run.commands.length - denied} run, ${count('failed')} failed${denied ? `, ${denied} denied` : ''}`)
    if (hideCommands) lines.push('Command texts are hidden: they could not be masked.')
    const shown = run.commands.slice(-SHOWN_COMMANDS)
    if (shown.length < run.commands.length) lines.push(`- and ${run.commands.length - shown.length} earlier`)
    for (const c of shown) lines.push(`- ${c.outcome}: ${hideCommands ? '(command hidden)' : c.text}`)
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
  const bad = [run.failed && `failed: ${run.failed}`, run.denied && `denied: ${run.denied}`].filter(Boolean)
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

  // A command can hold a credential; the receipt is masked as a whole, and without the commands if that fails.
  const masked = (hideCommands: boolean) => $.session.redact(receipt(run, { isRepeat, hideCommands }))
  const text = await masked(false).catch(() => masked(true)).catch(() => undefined)
  if (text === undefined) return r
  return { ...r, text: r.text ? `${r.text}\n\n${text}` : text }
}

export const register: Register = on => {
  const ledger = newLedger()

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    record(ledger, e, r)
    return r
  })

  on('agent.report', ($, e, next) => report(ledger, $, e, next))

  on('session.end', async ($, e, next) => (ledger.runs.clear(), ledger.reported.clear(), next(e)))
}
