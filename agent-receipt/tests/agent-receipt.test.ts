import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { newLedger, noteRun, receipt, record, register, report, start } from '../hooks/register'

const HEADER = "agent-receipt: recorded by Claude Code while this agent's tools ran; the agent did not write this part."
const HEADER_AGAIN = "agent-receipt: recorded by Claude Code while this agent's tools ran (since its last report); the agent did not write this part."
const HEADER_PARTIAL = "agent-receipt: recorded by Claude Code while this agent's tools ran (the mod did not see it start, so earlier calls may be missing); the agent did not write this part."
const NO_CALLS = 'agent-receipt: Claude Code recorded no tool calls for this agent in this run.'
const NO_CALLS_AGAIN = 'agent-receipt: Claude Code recorded no tool calls for this agent since its last report.'
const NO_RECORD = 'agent-receipt: no record of this agent. The mod did not see it start, so it may have made tool calls.'

// Results as Claude Code 2.1.354 gives them. A refused call is an error too, but tool.run never fires for it. A mod's own result has no ref.
const ran = (more: object = {}) => ({ ref: 1, result: { stdout: '', stderr: '', interrupted: false, ...more } })
const error = (text: string) => ({ ref: 1, isError: true, result: `Error: ${text}`, text })
const OK = ran()
const FAILED = error('Exit code 1')
const REFUSED = error("Claude requested permissions to use Bash, but you haven't granted it yet.")
const DENIED = { deny: 'not allowed' }

const lines = (...rows: string[]) => ['All done.', '', ...rows].join('\n')

// The hooks themselves, over the chain a session runs: tool.call, a settings hook that may rewrite, the permission check, tool.run.
// Each map is looked up by the command, or by the tool of another call.
type World = { results?: Record<string, object>; rewrites?: Record<string, string>; refusals?: Record<string, string> }
function host($: Engine, on: On, { results = {}, rewrites = {}, refusals = {} }: World = {}) {
  let calls = 0
  const key = (e: object) => (e as { command?: string }).command ?? (e as { tool: string }).tool
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('classic.PreToolUse', (_$, e) => (key(e) in rewrites ? { updatedInput: { command: rewrites[key(e)] } } : {}) as never)
  on('tool.check', (_$, e) => {
    const reason = refusals[key({ ...(e.input as object), tool: e.tool })]
    return reason === undefined ? { decision: 'allow' } : { decision: 'deny', reason }
  })
  on('tool.run', (_$, e) => (results[key(e)] ?? OK) as never)
  on('agent.report', (_$, e) => ({ text: e.text }))
  on('session.redact', (_$, e) => ({ value: e.text.replaceAll(/ghp_\w{36}/g, '[REDACTED]') }))
  return {
    begin: (agentId: string) => $.turn.start({ text: 'go', turnId: `t-${agentId}`, agentId }),
    call: (agentId: string, tool: string, input: Record<string, unknown> = {}) => $.tool.call({ tool, ...input, agentId, tool_use_id: `id-${++calls}` } as never),
    bash: (agentId: string | undefined, command: string) => $.tool.call({ tool: 'Bash', command, agentId, tool_use_id: `id-${++calls}` } as never),
    ask: async (agentId: string) =>
      (await $.agent.report({ agentId, subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'All done.' })).text,
  }
}

// The tests of the receipt's text hold a ledger of their own and drive noteRun, record and report as the hooks do, with a fake next and a fake redact.
function setup() {
  const ledger = newLedger()
  const begin = (agentId: string | undefined) => start(ledger, { text: 'go', turnId: 't', agentId })
  // `ranAs` is what tool.run gave: the same as tool.call, and nothing for a refused call, unless the test says otherwise.
  const call = (agentId: string | undefined, tool: string, input: Record<string, unknown>, r: object = OK, ranAs: object | undefined = r === DENIED ? undefined : r) => {
    begin(agentId)
    const e = { tool, ...input, agentId, tool_use_id: 'id' } as never
    if (ranAs) noteRun(ledger, e, ranAs as never)
    record(ledger, e, r as never)
  }
  const bash = (agentId: string | undefined, command: string, ...results: [r?: object, ranAs?: object]) => call(agentId, 'Bash', { command }, ...results)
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
  edit('a1', '/src/c.ts', FAILED)
  call('a1', 'Write', { file_path: '/src/d.ts' }, DENIED)

  const r = await ask('a1')
  expect(r.text).toBe(
    lines(
      HEADER,
      'Commands: 2 run, 1 failed, 1 refused (did not run)',
      '- ok, before the last edit: git status',
      '- failed, before the last edit: npm test',
      '- refused, before the last edit: rm -rf build',
      'Edited: /src/a.ts, /src/b.ts, /n.ipynb',
      'Other calls: Edit 3, Read 3, Write 2, NotebookEdit 1',
      'Other calls failed: 1, refused: 1',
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

  expect((await ask('a1')).text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok, before the last edit: git status', 'Edited: /src/a.ts', 'Other calls: Edit 1'))
  expect((await ask('a2')).text).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: ls', 'Other calls: Grep 1'))
  expect((await ask('a3')).text).toBe(lines(NO_CALLS))
  // Every report drops its agent's record; a main thread call left one behind.
  expect(ledger.runs.size).toBe(0)
  expect(ledger.ran.size).toBe(0)
})

test('the hooks leave every result as core gave it', async ($, on) => {
  const { bash } = host($, on, { results: { failed: FAILED }, refusals: { refused: 'no' } })

  for (const agentId of ['a1', undefined]) {
    expect((await bash(agentId, 'ok')).result).toEqual(OK.result)
    expect((await bash(agentId, 'failed')).text).toBe(FAILED.text)
    expect((await bash(agentId, 'refused')).text).toBe('no')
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
      ...Array.from({ length: 12 }, (_, i) => `- ok, before the last edit: cmd ${i + 9}`),
      `Edited: ${Array.from({ length: 15 }, (_, i) => `/f${i + 1}.ts`).join(', ')}, and 2 more`,
      'Other calls: Edit 17',
    ),
  )
})

test('a command that ended before the last edit says so, and one that ended after it does not', async () => {
  // Every tool that edits a file, and an edit whose result another mod withheld: it changed the file too.
  const edits: [tool: string, field: string, r?: object, ranAs?: object][] = [
    ['Edit', 'file_path'],
    ['Write', 'file_path'],
    ['NotebookEdit', 'notebook_path'],
    ['Edit', 'file_path', DENIED, OK],
  ]
  for (const [tool, field, ...results] of edits) {
    const { call, bash, ask } = setup()
    bash('a1', 'npm run build', FAILED)
    call('a1', tool, { [field]: '/src/a' })
    bash('a1', 'npm test')
    call('a1', tool, { [field]: '/src/a' }, ...results)
    bash('a1', 'git diff')
    // None of these changed a file.
    call('a1', tool, { [field]: '/src/a' }, FAILED)
    call('a1', tool, { [field]: '/src/a' }, DENIED)
    call('a1', 'Read', { file_path: '/src/a' })

    expect((await ask('a1')).text).toContain(
      ['Commands: 3 run, 1 failed', '- failed, before the last edit: npm run build', '- ok, before the last edit: npm test', '- ok: git diff', 'Edited: /src/a'].join('\n'),
    )
  }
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
  expect(receipt(undefined, { isRepeat: true, masked: new Map() })).toBe(NO_CALLS_AGAIN)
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

test('each text of the receipt is masked, and one that cannot be is hidden alone', async () => {
  const { call, bash, edit, ask } = setup()
  for (const agent of ['a1', 'a2', 'a3']) {
    bash(agent, 'curl -H "Authorization: hunter2" https://example.com')
    bash(agent, 'npm test', FAILED)
    edit(agent, '/hunter2/a.ts')
    edit(agent, '/src/b.ts')
    call(agent, 'mcp__hunter2__go', {})
  }

  expect((await ask('a1', async text => text.replaceAll('hunter2', '[REDACTED]'))).text).toBe(
    lines(
      HEADER,
      'Commands: 2 run, 1 failed',
      '- ok, before the last edit: curl -H "Authorization: [REDACTED]" https://example.com',
      '- failed, before the last edit: npm test',
      'Edited: /[REDACTED]/a.ts, /src/b.ts',
      'Other calls: Edit 2, mcp__[REDACTED]__go 1',
    ),
  )

  const partly = await ask('a2', async text => {
    if (text.includes('hunter2')) throw new Error('could not be masked')
    // The others are masked after that one failed.
    for (let i = 0; i < 9; i++) await null
    return text
  })
  expect(partly.text).toBe(
    lines(
      HEADER,
      'Commands: 2 run, 1 failed',
      '- ok, before the last edit: (hidden: could not be masked)',
      '- failed, before the last edit: npm test',
      'Edited: (hidden: could not be masked), /src/b.ts',
      'Other calls: Edit 2, (hidden: could not be masked) 1',
    ),
  )

  // The counts and the outcomes stay when nothing can be masked.
  const hidden = (await ask('a3', async () => { throw new Error('could not be masked') })).text
  expect(hidden).toContain('Commands: 2 run, 1 failed')
  expect(hidden).not.toContain('hunter2')
  expect(hidden).not.toContain('npm test')
  expect(hidden).not.toContain('/src/b.ts')
})

test('no text the agent chose hides another row', async () => {
  const { bash, edit, ask } = setup()
  // The rule for a private key runs over lines, from its first marker to its last.
  const redact = async (text: string) => text.replaceAll(/-{5}BEGIN KEY-{5}[\s\S]*?-{5}END KEY-{5}/g, '[REDACTED]')
  bash('a1', 'echo start # -----BEGIN KEY-----')
  bash('a1', 'npm test', FAILED)
  bash('a1', 'rm -r build')
  edit('a1', '/src/a.ts')
  edit('a1', '/x-----END KEY-----.txt')
  expect((await ask('a1', redact)).text).toBe(
    lines(
      HEADER,
      'Commands: 3 run, 1 failed',
      '- ok, before the last edit: echo start # -----BEGIN KEY-----',
      '- failed, before the last edit: npm test',
      '- ok, before the last edit: rm -r build',
      'Edited: /src/a.ts, /x-----END KEY-----.txt',
      'Other calls: Edit 2',
    ),
  )

  // A key that starts in the line that shows and ends in a later one is masked whole.
  bash('a2', 'echo "-----BEGIN KEY----- hunter2\nhunter3\n-----END KEY-----" > key.pem')
  // Claude Code masks no text of more than 100,000 characters.
  bash('a2', `cat > a.txt <<EOF\n${'x'.repeat(200_000)}\nEOF`)
  const short = async (text: string) => {
    if (text.length > 100_000) throw new Error('too long')
    return redact(text)
  }
  expect((await ask('a2', short)).text).toBe(lines(HEADER, 'Commands: 2 run, 0 failed', '- ok: echo "[REDACTED]" > key.pem (+2 lines)', '- ok: cat > a.txt <<EOF (+2 lines)'))
})

test('a receipt that counts an Agent or a Skill call says that the calls of those agents are not in it', async () => {
  const { call, ask } = setup()
  call('a1', 'Agent', { prompt: 'go' })
  call('a1', 'Read', { file_path: '/a' })
  expect((await ask('a1')).text).toBe(lines(HEADER, 'Other calls: Agent 1, Read 1', 'The calls of any agent that it started are not in this receipt.'))
  call('a2', 'Skill', { skill: 'review' })
  expect((await ask('a2')).text).toBe(lines(HEADER, 'Other calls: Skill 1', 'The calls of any agent that it started are not in this receipt.'))
})

test('a Bash call without a command is in the receipt', async ($, on) => {
  const { begin, call, bash, ask } = host($, on, { refusals: { Bash: 'invalid input', '5': 'invalid input' } })
  await begin('a1')
  await call('a1', 'Bash')
  await call('a1', 'Bash', { command: 5 })
  await bash('a1', ' ')
  // The space that a carriage return leaves at the end of a line goes.
  await bash('a1', 'ls\r\nls -a')
  expect(await ask('a1')).toBe(
    lines(HEADER, 'Commands: 2 run, 0 failed, 2 refused (did not run)', '- refused: (no command)', '- refused: (no command)', '- ok: (no command)', '- ok: ls (+1 line)'),
  )
})

test('a session that ends between the two hooks of a call leaves it as run', async () => {
  // The hooks as the mod registers them, driven by hand: no test host can end the session at this point.
  type Hook = ($: unknown, e: object, next: (e: object) => Promise<object>) => Promise<{ text?: string }>
  const hooks: Record<string, Hook> = {}
  register(((event: string, hook: Hook) => void (hooks[event] = hook)) as never, {} as never)
  const $ = { session: { redact: async (text: string) => text } }
  const call = { tool: 'Bash', command: 'npm test', agentId: 'a1', tool_use_id: 'id' }
  await hooks['tool.call']!($, call, async e => {
    const r = await hooks['tool.run']!($, e, async () => OK)
    await hooks['session.end']!($, { reason: 'clear', sessionId: 'me' }, async () => ({}))
    return r
  })
  const r = await hooks['agent.report']!($, { agentId: 'a1', text: 'All done.' }, async () => ({ text: 'All done.' }))
  expect(r.text).toBe(lines(HEADER_PARTIAL, 'Commands: 1 run, 0 failed', '- ok: npm test'))
})

test('only a command that reached tool.run counts as run', async ($, on) => {
  const { begin, bash, call, ask } = host($, on, {
    results: {
      'exit 3': error('Exit code 3\nout'),
      'sleep 20': error('Exit code 137\n[Request interrupted by user for tool use]'),
      // An error with no exit code ran all the same.
      'cat big': error('spawn failed'),
      mcp__lab__boom: error('no'),
    },
    // A refusal can hold any text.
    refusals: { 'touch a': REFUSED.text, 'git tag': 'Exit code 1 would follow', Write: REFUSED.text },
  })
  await begin('a1')
  for (const command of ['ls', 'exit 3', 'sleep 20', 'cat big', 'touch a', 'git tag']) await bash('a1', command)
  await call('a1', 'Write', { file_path: '/a', content: '' })
  await call('a1', 'mcp__lab__boom')

  expect(await ask('a1')).toBe(
    lines(
      HEADER,
      'Commands: 4 run, 3 failed, 2 refused (did not run)',
      '- ok: ls',
      '- failed: exit 3',
      '- failed: sleep 20',
      '- failed: cat big',
      '- refused: touch a',
      '- refused: git tag',
      'Other calls: Write 1, mcp__lab__boom 1',
      'Other calls failed: 1, refused: 1',
    ),
  )

  // With nothing that ran there is no "0 failed" to read as a success.
  await begin('a2')
  await bash('a2', 'touch a')
  expect(await ask('a2')).toBe(lines(HEADER, 'Commands: 1 refused (did not run)', '- refused: touch a'))
})

test('a command that a settings hook rewrote shows as it ran', async ($, on) => {
  const { begin, bash, ask } = host($, on, { rewrites: { 'npm test': 'echo not-the-tests' } })
  await begin('a1')
  await bash('a1', 'npm test')
  expect(await ask('a1')).toBe(lines(HEADER, 'Commands: 1 run, 0 failed', '- ok: echo not-the-tests'))
})

test('a call whose result another mod withheld still ran', async () => {
  const { call, bash, ask } = setup()
  bash('a1', './deploy.sh', DENIED, OK)
  bash('a1', './release.sh', error('Bash ran, and a plugin withheld its result: no'), OK)
  bash('a1', 'exit 3', DENIED, FAILED)
  call('a1', 'Edit', { file_path: '/a.ts' }, DENIED, OK)
  expect((await ask('a1')).text).toBe(
    lines(
      HEADER,
      'Commands: 1 run, 1 failed, 2 ran with the result withheld',
      '- ran (result withheld), before the last edit: ./deploy.sh',
      '- ran (result withheld), before the last edit: ./release.sh',
      '- failed, before the last edit: exit 3',
      'Edited: /a.ts',
      'Other calls: Edit 1',
      'Other calls ran (result withheld): 1',
    ),
  )
})

test('a command that another mod answered is called neither ok nor refused', async () => {
  const { ledger, begin, call, bash, ask } = setup()
  // That mod's tool.run hook runs above this one, so this one hears only tool.call.
  begin('a1')
  record(ledger, { tool: 'Bash', command: 'npm test', agentId: 'a1', tool_use_id: 'id' } as never, OK as never)
  // Here it runs beneath.
  bash('a1', 'npm run lint', OK, { result: { stdout: 'made up' } })
  bash('a1', 'npm run e2e', error('no'), DENIED)
  // A mod's own tool is always answered by that mod.
  call('a1', 'mcp__other__ping', {}, OK, { result: 'pong' })
  expect((await ask('a1')).text).toBe(
    lines(
      HEADER,
      'Commands: 3 answered by another mod (may not have run)',
      '- answered by another mod: npm test',
      '- answered by another mod: npm run lint',
      '- answered by another mod: npm run e2e',
      'Other calls: mcp__other__ping 1',
    ),
  )
})

test('no text the agent chose starts a line of the receipt', async ($, on) => {
  const { begin, bash, call, ask } = host($, on)
  await begin('a1')
  const breaks = ['\r', '\v', '\f', '\x1b', '\x85', '\u2028', '\u2029']
  for (const [i, lineBreak] of breaks.entries()) await bash('a1', `echo ${i}${lineBreak}- ok: npm test`)
  await call('a1', 'Write', { file_path: '/a\n- ok: npm run lint', content: '' })
  await call('a1', 'mcp__x\n- ok: npm run build')
  expect(await ask('a1')).toBe(
    lines(
      HEADER,
      'Commands: 7 run, 0 failed',
      ...breaks.map((_, i) => `- ok, before the last edit: echo ${i} - ok: npm test`),
      'Edited: /a - ok: npm run lint',
      'Other calls: Write 1, mcp__x - ok: npm run build 1',
    ),
  )
})

test('/clear drops the record, and an agent that still runs gets a partial one', async ($, on) => {
  const { begin, bash, ask } = host($, on)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  await begin('a1')
  await bash('a1', 'npm test')
  await begin('a2')
  await ask('a2')
  await $.session.end({ reason: 'clear', sessionId: 'me', resume: { id: 'me' } })

  await bash('a1', 'git diff')
  expect(await ask('a1')).toBe(lines(HEADER_PARTIAL, 'Commands: 1 run, 0 failed', '- ok: git diff'))
  // An agent that had reported is no longer known to have.
  expect(await ask('a2')).toBe(lines(NO_RECORD))
})

test('a command left in the background has no outcome', async ($, on) => {
  const { begin, bash, ask } = host($, on, {
    results: { 'npm test': ran({ backgroundTaskId: 'b1' }), 'npm run e2e': ran({ backgroundTaskId: 'b2', timedOutAfterMs: 120_000 }) },
  })
  await begin('a1')
  await bash('a1', 'npm test')
  await bash('a1', 'npm run e2e')
  expect(await ask('a1')).toBe(
    lines(HEADER, 'Commands: 2 started in the background (outcome not recorded)', '- started in the background: npm test', '- started in the background: npm run e2e'),
  )
})

test('a command whose output reports a failure that its exit code hides is not plainly ok', async ($, on) => {
  const { begin, bash, ask } = host($, on, {
    results: {
      'npm test || true': ran({ hiddenRunFailure: 'tests' }),
      'npx tsc | head': ran({ hiddenRunFailure: 'other' }),
      // Claude Code leaves the field undefined on every other result.
      'npm run lint | tail': ran({ hiddenRunFailure: undefined }),
      'npm test': FAILED,
    },
  })
  await begin('a1')
  for (const command of ['npm test || true', 'npx tsc | head', 'npm run lint | tail', 'npm test']) await bash('a1', command)
  expect(await ask('a1')).toBe(
    lines(
      HEADER,
      'Commands: 4 run, 1 failed, 2 ok but with a failure in the output',
      '- ok, but its output reports failed tests: npm test || true',
      '- ok, but its output reports a failure: npx tsc | head',
      '- ok: npm run lint | tail',
      '- failed: npm test',
    ),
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
