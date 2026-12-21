import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { newLedger, receipt, record, report, start } from '../hooks/register'

const HEADER = "agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part."
const HEADER_AGAIN = "agent-receipt: recorded by Claude Code while this agent's tools ran (since its last report); the agent did not write this part."
const HEADER_PARTIAL = "agent-receipt: recorded by Claude Code while this agent's tools ran (the mod did not see it start, so earlier calls may be missing); the agent did not write this part."
const NO_CALLS = 'agent-receipt: Claude Code recorded no tool calls for this agent in this run.'
const NO_CALLS_AGAIN = 'agent-receipt: Claude Code recorded no tool calls for this agent since its last report.'
const NO_RECORD = 'agent-receipt: no record of this agent. The mod did not see it start, so it may have made tool calls.'

// Results as Claude Code 2.1.354 gives them. A refused permission is an error, the same as a command that failed.
const ran = (more: object = {}) => ({ result: { stdout: '', stderr: '', interrupted: false, ...more } })
const error = (text: string) => ({ isError: true, result: `Error: ${text}`, text })
const OK = ran()
const FAILED = error('Exit code 1')
const REFUSED = error("Claude requested permissions to use Bash, but you haven't granted it yet.")
const DENIED = { deny: 'not allowed' }

const lines = (...rows: string[]) => ['All done.', '', ...rows].join('\n')

// The hooks themselves, with answers beneath them that stand for Claude Code. A command's result is looked up by its text.
function host($: Engine, on: On, results: Record<string, object> = {}) {
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('tool.call', (_$, e) => (results[e.tool === 'Bash' ? e.command : e.tool] ?? OK) as never)
  on('agent.report', (_$, e) => ({ text: e.text }))
  on('session.redact', (_$, e) => ({ value: e.text.replaceAll(/ghp_\w{36}/g, '[REDACTED]') }))
  return {
    begin: (agentId: string) => $.turn.start({ text: 'go', turnId: `t-${agentId}`, agentId }),
    call: (agentId: string, tool: string, input: Record<string, unknown> = {}) => $.tool.call({ tool, ...input, agentId } as never),
    bash: (agentId: string, command: string) => $.tool.call({ tool: 'Bash', command, agentId } as never),
    ask: async (agentId: string) =>
      (await $.agent.report({ agentId, subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'All done.' })).text,
  }
}

// The tests of the receipt's text hold a ledger of their own and drive record and report as the hooks do, with a fake next and a fake redact.
function setup() {
  const ledger = newLedger()
  const begin = (agentId: string | undefined) => start(ledger, { text: 'go', turnId: 't', agentId })
  const call = (agentId: string | undefined, tool: string, input: Record<string, unknown>, r: object = OK) => {
    begin(agentId)
    record(ledger, { tool, ...input, agentId } as never, r as never)
  }
  const bash = (agentId: string | undefined, command: string, r?: object) => call(agentId, 'Bash', { command }, r)
  const edit = (agentId: string | undefined, path: string, r?: object) => call(agentId, 'Edit', { file_path: path }, r)

  const engine = (redact: (text: string) => Promise<string> = async text => text) => ({ session: { redact } }) as never
  const core = async (e: { text: string }) => ({ text: e.text, review: 'cleared' as const })
  const ask = (agentId: string, redact?: (text: string) => Promise<string>, next: Parameters<typeof report>[3] = core) =>
    report(ledger, engine(redact), { agentId, subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'All done.' } as never, next)

  return { ledger, begin, call, bash, edit, ask }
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
  edit('a1', '/src/c.ts', REFUSED)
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
      'Other calls failed or refused: 1, denied: 1',
    ),
  )
  expect(r.review).toBe('cleared')
})

test('two agents keep their own receipts, and the main thread has none', async () => {
  const { ledger, begin, call, bash, edit, ask } = setup()

  bash('a1', 'git status')
  edit('a1', '/src/a.ts')
  bash('a2', 'ls')
  call('a2', 'Grep', { pattern: 'x' })
  bash(undefined, 'git push')
  edit(undefined, '/src/main.ts')
  begin('a3')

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
    lines(HEADER, 'Commands: 3 run, 0 failed', `- ok: ${('echo ' + 'x'.repeat(200)).slice(0, 119)}… (+1 line)`, `- ok: ${'x'.repeat(118)}😀…`, `- ok: ${'x'.repeat(120)}`),
  )
})

test('an agent that made no calls gets one line', async () => {
  const { begin, ask } = setup()
  expect(receipt(undefined, { isRepeat: true, texts: [] })).toBe(NO_CALLS_AGAIN)
  begin('a1')
  expect((await ask('a1')).text).toBe(lines(NO_CALLS))
})

test('a second report covers only the calls since the first', async () => {
  const { begin, bash, ask } = setup()
  bash('a1', 'git status')
  expect((await ask('a1')).text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: git status'))

  bash('a1', 'git diff')
  expect((await ask('a1')).text).toBe(lines(HEADER_AGAIN, 'Commands: 1 run, 0 failed', '- ok: git diff'))
  expect((await ask('a1')).text).toBe(lines(NO_CALLS_AGAIN))
  // Another agent's first report is not a repeat.
  begin('a2')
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

  const attempts: string[] = []
  const hidden = await ask('a2', async text => {
    attempts.push(text)
    if (text.includes('curl')) throw new Error('could not be masked')
    return text
  })
  // The receipt itself is masked once, without the commands.
  expect(attempts.filter(text => text.includes('agent-receipt'))).toHaveLength(1)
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

test('only a command that proves it ran counts as run', async ($, on) => {
  const { begin, bash, call, ask } = host($, on, {
    'exit 3': error('Exit code 3\nout'),
    'sleep 9': error('Exit code 143\nCommand timed out after 1s'),
    'sleep 20': error('Exit code 137\n[Request interrupted by user for tool use]'),
    'touch a': REFUSED,
    'chmod 600 a': error('Permission to use Bash with command chmod 600 a has been denied.'),
    'git push': DENIED,
    Write: REFUSED,
  })
  await begin('a1')
  for (const command of ['ls', 'exit 3', 'sleep 9', 'sleep 20', 'touch a', 'chmod 600 a', 'git push']) await bash('a1', command)
  await call('a1', 'Write', { file_path: '/a', content: '' })

  expect(await ask('a1')).toBe(
    lines(
      HEADER,
      'Commands: 4 run, 3 failed, 2 failed or refused (not known which), 1 denied',
      '- ok: ls',
      '- failed: exit 3',
      '- failed: sleep 9',
      '- failed: sleep 20',
      '- failed or refused: touch a',
      '- failed or refused: chmod 600 a',
      '- denied: git push',
      'Other calls: Write 1',
      'Other calls failed or refused: 1',
    ),
  )

  // With nothing that ran there is no "0 failed" to read as a success.
  await begin('a2')
  await bash('a2', 'touch a')
  expect(await ask('a2')).toBe(lines(HEADER, 'Commands: 1 failed or refused (not known which)', '- failed or refused: touch a'))
})

test('a command left in the background has no outcome', async ($, on) => {
  const { begin, bash, ask } = host($, on, { 'npm test': ran({ backgroundTaskId: 'b1' }), 'npm run e2e': ran({ backgroundTaskId: 'b2', timedOutAfterMs: 120_000 }) })
  await begin('a1')
  await bash('a1', 'npm test')
  await bash('a1', 'npm run e2e')
  expect(await ask('a1')).toBe(
    lines(HEADER, 'Commands: 2 started in the background (outcome not recorded)', '- started in the background: npm test', '- started in the background: npm run e2e'),
  )
})

test('a key that the cut falls into is masked first', async ($, on) => {
  const key = 'ghp_MadeUpKeyForTests0123456789abcdefghi'
  const { begin, bash, ask } = host($, on)
  await begin('a1')
  await bash('a1', `echo ${'x'.repeat(76)} ${key} > /dev/null`)
  const text = await ask('a1')
  expect(text).not.toContain('ghp_')
  expect(text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', `- ok: echo ${'x'.repeat(76)} [REDACTED] > /dev/null`))
})

test('a command of several lines says how many are not shown', async ($, on) => {
  const { begin, bash, ask } = host($, on)
  await begin('a1')
  await bash('a1', '# Run the tests\nnpm run deploy\n')
  await bash('a1', `cat > a.txt <<'EOF'\n${'line\n'.repeat(400)}EOF`)
  expect(await ask('a1')).toBe(lines(HEADER, 'Commands: 2 run, 0 failed', '- ok: # Run the tests (+1 line)', "- ok: cat > a.txt <<'EOF' (+401 lines)"))
})

test('an agent the mod did not see start gets no claim about earlier calls', async ($, on) => {
  const { begin, bash, ask } = host($, on)
  // The mod was loaded again while both agents ran, so it heard no start of theirs.
  expect(await ask('a1')).toBe(lines(NO_RECORD))
  await bash('a2', 'npm test')
  expect(await ask('a2')).toBe(lines(HEADER_PARTIAL, 'Commands: 1 run, 0 failed', '- ok: npm test'))

  await begin('a3')
  expect(await ask('a3')).toBe(lines(NO_CALLS))
  // After its first report every call of an agent is on record.
  await bash('a2', 'git diff')
  expect(await ask('a2')).toBe(lines(HEADER_AGAIN, 'Commands: 1 run, 0 failed', '- ok: git diff'))
})
