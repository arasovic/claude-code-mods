import { expect, test } from 'claude-code/testing'

import { newLedger, receipt, record, report } from '../hooks/register'

const HEADER = "agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part."
const HEADER_AGAIN = "agent-receipt: recorded by Claude Code while this agent's tools ran (since its last report); the agent did not write this part."
const NO_CALLS = 'agent-receipt: Claude Code recorded no tool calls for this agent.'
const NO_CALLS_AGAIN = 'agent-receipt: Claude Code recorded no tool calls for this agent since its last report.'

const OK = { result: { stdout: 'ok', stderr: '', interrupted: false } }
const FAILED = { isError: true, result: 'failed', text: 'failed' }
const DENIED = { deny: 'not allowed' }

const lines = (...rows: string[]) => ['All done.', '', ...rows].join('\n')

// A plugin test cannot raise agent.report through core, and the hooks run apart from this file, so the tests
// hold a ledger of their own and drive record and report as the hooks do, with a fake next and a fake redact.
function setup() {
  const ledger = newLedger()
  const call = (agentId: string | undefined, tool: string, input: Record<string, unknown>, r: object = OK) => record(ledger, { tool, ...input, agentId } as never, r as never)
  const bash = (agentId: string | undefined, command: string, r?: object) => call(agentId, 'Bash', { command }, r)
  const edit = (agentId: string | undefined, path: string, r?: object) => call(agentId, 'Edit', { file_path: path }, r)

  const engine = (redact: (text: string) => Promise<string> = async text => text) => ({ session: { redact } }) as never
  const core = async (e: { text: string }) => ({ text: e.text, review: 'cleared' as const })
  const ask = (agentId: string, redact?: (text: string) => Promise<string>, next: Parameters<typeof report>[3] = core) =>
    report(ledger, engine(redact), { agentId, subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'All done.' } as never, next)

  return { ledger, call, bash, edit, ask }
}

test('the receipt lists commands with their outcomes, files edited and other calls', async () => {
  const { call, bash, edit, ask } = setup()

  bash('a1', 'git status')
  bash('a1', 'npm test', FAILED)
  bash('a1', 'rm -rf build', DENIED)
  edit('a1', '/src/a.ts')
  edit('a1', '/src/a.ts')
  call('a1', 'Write', { file_path: '/src/b.ts' })
  call('a1', 'NotebookEdit', { notebook_path: '/n.ipynb' })
  for (let i = 0; i < 3; i++) call('a1', 'Read', { file_path: '/src/a.ts' })
  // A failed or refused edit changed no file.
  edit('a1', '/src/c.ts', FAILED)
  call('a1', 'Write', { file_path: '/src/d.ts' }, DENIED)

  const r = await ask('a1')
  expect(r.text).toBe(
    lines(
      HEADER,
      'Commands: 2 run, 1 failed, 1 denied',
      '- ok: git status',
      '- failed: npm test',
      '- denied: rm -rf build',
      'Edited: /src/a.ts, /src/b.ts, /n.ipynb',
      'Other calls: Edit 3, Read 3, Write 2, NotebookEdit 1',
      'Other calls failed: 1, denied: 1',
    ),
  )
  expect(r.review).toBe('cleared')
})

test('two agents keep their own receipts, and the main thread has none', async () => {
  const { ledger, call, bash, edit, ask } = setup()

  bash('a1', 'git status')
  edit('a1', '/src/a.ts')
  bash('a2', 'ls')
  call('a2', 'Grep', { pattern: 'x' })
  bash(undefined, 'git push')
  edit(undefined, '/src/main.ts')

  expect((await ask('a1')).text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: git status', 'Edited: /src/a.ts', 'Other calls: Edit 1'))
  expect((await ask('a2')).text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: ls', 'Other calls: Grep 1'))
  expect((await ask('a3')).text).toBe(lines(NO_CALLS))
  // Every report drops its agent's record; a main thread call left one behind.
  expect(ledger.runs.size).toBe(0)
})

test('the hook leaves every result as core gave it', async ($, on) => {
  const answers: Record<string, object> = { ok: OK, failed: FAILED, denied: DENIED }
  on('tool.call', (_$, e) => answers[e.tool === 'Bash' ? e.command : 'ok'] as never)
  const call = (command: string, agentId?: string) => $.tool.call({ tool: 'Bash', command, agentId } as never)

  for (const agentId of ['a1', undefined]) {
    expect((await call('ok', agentId)).result).toEqual(OK.result)
    expect((await call('failed', agentId)).isError).toBe(true)
    expect((await call('denied', agentId)).deny).toBe('not allowed')
  }
})

test('a consumed report passes untouched, and the review and the warning stay', async () => {
  const { bash, ask } = setup()
  bash('a1', 'git status')

  const consumed = { consumed: 'another mod took it' }
  expect(await ask('a1', undefined, async () => consumed)).toBe(consumed)

  // The consumed report took no receipt, so its calls ride on the next report.
  const r = await ask('a1', undefined, async e => ({ text: e.text, review: 'flagged' as const, warning: 'Check the claim.' }))
  expect(r.review).toBe('flagged')
  expect(r.warning).toBe('Check the claim.')
  expect(r.text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: git status'))
})

test('twelve commands and fifteen files show, and the rest are counted', async () => {
  const { bash, edit, ask } = setup()
  for (let i = 1; i <= 20; i++) bash('a1', `cmd ${i}`)
  for (let i = 1; i <= 17; i++) edit('a1', `/f${i}.ts`)

  expect((await ask('a1')).text).toBe(
    lines(
      HEADER,
      'Commands: 20 run, 0 failed',
      '- and 8 earlier',
      ...Array.from({ length: 12 }, (_, i) => `- ok: cmd ${i + 9}`),
      `Edited: ${Array.from({ length: 15 }, (_, i) => `/f${i + 1}.ts`).join(', ')}, and 2 more`,
      'Other calls: Edit 17',
    ),
  )
})

test('a command shows its first line, cut at 120 characters without splitting a character', async () => {
  const { bash, ask } = setup()
  bash('a1', `  echo ${'x'.repeat(200)}\nsecond line`)
  bash('a1', 'x'.repeat(118) + '😀😀😀')
  bash('a1', 'x'.repeat(120))

  expect((await ask('a1')).text).toBe(
    lines(HEADER, 'Commands: 3 run, 0 failed', `- ok: ${('echo ' + 'x'.repeat(200)).slice(0, 119)}…`, `- ok: ${'x'.repeat(118)}😀…`, `- ok: ${'x'.repeat(120)}`),
  )
})

test('an agent that made no calls gets one line', async () => {
  const { ask } = setup()
  expect(receipt(undefined, { isRepeat: false, hideCommands: false })).toBe(NO_CALLS)
  expect(receipt(undefined, { isRepeat: true, hideCommands: false })).toBe(NO_CALLS_AGAIN)
  expect((await ask('a1')).text).toBe(lines(NO_CALLS))
})

test('a second report covers only the calls since the first', async () => {
  const { bash, ask } = setup()
  bash('a1', 'git status')
  expect((await ask('a1')).text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: git status'))

  bash('a1', 'git diff')
  expect((await ask('a1')).text).toBe(lines(HEADER_AGAIN, 'Commands: 1 run, 0 failed', '- ok: git diff'))
  expect((await ask('a1')).text).toBe(lines(NO_CALLS_AGAIN))
  // Another agent's first report is not a repeat.
  expect((await ask('a2')).text).toBe(lines(NO_CALLS))
})

test('the receipt is masked, and without the commands when it cannot be', async () => {
  const { bash, edit, ask } = setup()
  for (const agent of ['a1', 'a2', 'a3']) {
    bash(agent, 'curl -H "Authorization: hunter2" https://example.com')
    bash(agent, 'npm test', FAILED)
    edit(agent, '/src/a.ts')
  }

  const masked = await ask('a1', async text => text.replaceAll('hunter2', '[REDACTED]'))
  expect(masked.text).toContain('- ok: curl -H "Authorization: [REDACTED]" https://example.com')
  expect(masked.text).not.toContain('hunter2')

  // The first attempt carries the commands and the second does not.
  const attempts: string[] = []
  const hidden = await ask('a2', async text => {
    attempts.push(text)
    if (text.includes('curl')) throw new Error('could not be masked')
    return text
  })
  expect(attempts).toHaveLength(2)
  expect(hidden.text).toBe(
    lines(
      HEADER,
      'Commands: 2 run, 1 failed',
      'Command texts are hidden: they could not be masked.',
      '- ok: (command hidden)',
      '- failed: (command hidden)',
      'Edited: /src/a.ts',
      'Other calls: Edit 1',
    ),
  )

  // A receipt that cannot be masked at all is left off; the report goes on as it was.
  expect((await ask('a3', async () => { throw new Error('could not be masked') })).text).toBe('All done.')
})
