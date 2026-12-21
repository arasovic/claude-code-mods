import { expect, mock, test, type Engine } from 'claude-code/testing'
import type { On, PromptOrigin, RenderSurface } from 'claude-code'

import { braille, cells, checkReset, cross, duration, elapsed, fit, heaviest, levels, meter, note, nudge, pace, readOptions, target, tokens, toolName } from '../hooks/register'
import type { MeterResume } from '../types'

const at = (context: number | null, fiveHour?: number, sevenDay?: number) => ({
  context,
  limits: [
    ...(fiveHour === undefined ? [] : [{ kind: 'five_hour', percentUsed: fiveHour, resetsAt: '2026-10-02T10:00:00Z' }]),
    ...(sevenDay === undefined ? [] : [{ kind: 'seven_day', percentUsed: sevenDay, resetsAt: '2026-10-04T21:00:00Z' }]),
  ],
})

test('a level fires once, stays quiet, and re-arms only after a real drop', () => {
  const first = cross(at(30, 82, 40), [])
  expect(first.fresh.map(l => l.id)).toEqual(['five_hour:80'])
  expect(cross(at(30, 95, 40), first.fired).fresh).toEqual([])
  const afterReset = cross(at(30, 5, 40), first.fired)
  expect(afterReset.fired).toEqual([])
  expect(cross(at(30, 81, 40), afterReset.fired).fresh.map(l => l.id)).toEqual(['five_hour:80'])
  expect(cross(at(30, 75, 40), first.fired).fired).toEqual(['five_hour:80'])
  expect(cross(at(30, undefined, 40), first.fired).fired).toEqual(['five_hour:80'])
})

test('both 7-day levels crossing at once make one line; context gets the compact vs fresh-session rule', () => {
  const now = Date.parse('2026-10-02T08:30:00Z')
  const crossed = cross(at(64, 10, 92), [])
  expect(crossed.fresh.map(l => l.id)).toEqual(['seven_day:80', 'seven_day:90', 'context:60'])
  const text = note(at(64, 10, 92), crossed.fresh, now)
  expect(text.split('\n').length).toBe(3)
  expect(text).toContain('7-day usage window is at 92% (resets in 2d12h)')
  expect(text).toContain('context window is 64% full')
  expect(text).toContain('/compact')
  expect(duration(90 * 60_000)).toBe('1h30m')
  expect(duration(-5)).toBe('0m')
})

test('contextAt moves the context level, and contextAction turns the note into a call to context_reset', () => {
  const now = Date.parse('2026-10-02T08:30:00Z')
  expect(cross(at(64), [], levels(70)).fresh).toEqual([])
  const crossed = cross(at(72), [], levels(70))
  expect(crossed.fresh.map(l => l.id)).toEqual(['context:70'])
  const text = note(at(72), crossed.fresh, now, 'compact')
  expect(text).toContain('context window is 72% full')
  expect(text).toContain('call the context_reset tool yourself')
  expect(text).not.toContain('suggest /compact')
})

test('checkReset takes an optional next for a compact and needs a full handoff for a clear, and clear only when allowed', () => {
  const handoff = 'Goal: ship the parser. Done: tokenizer and tests. Decisions: no new dependency. Files: src/parse.ts, tests/parse.test.ts. Next: wire the parser into the CLI and run the full test suite before the commit.'
  expect(checkReset({ mode: 'compact', next: ' run the tests ' }, 'compact')).toEqual({ mode: 'compact', next: 'run the tests' })
  expect(checkReset({ mode: 'compact' }, 'compact')).toEqual({ mode: 'compact' })
  expect(checkReset({ mode: 'compact', next: '  ' }, 'compact')).toEqual({ mode: 'compact' })
  expect(checkReset({ mode: 'compact', next: 'the user picks A or B', wait: true }, 'compact')).toEqual({ mode: 'compact', next: 'the user picks A or B', wait: true })
  expect(checkReset({ mode: 'compact', wait: true }, 'compact')).toEqual({ mode: 'compact' })
  expect(checkReset({ mode: 'clear', handoff }, 'compact')).toBe('mode must be "compact".')
  expect(checkReset({ mode: 'clear', handoff: 'do the rest' }, 'compact-or-clear')).toContain('at least 200 characters')
  expect(checkReset({ mode: 'clear', handoff }, 'compact-or-clear')).toEqual({ mode: 'clear', handoff })
})

test('readOptions falls back to suggest and 60 for values outside the manifest', () => {
  expect(readOptions({ contextAction: 'compact-or-clear', contextAt: 75, commitNudge: true })).toEqual({ action: 'compact-or-clear', contextAt: 75, commitNudge: true })
  expect(readOptions({ contextAction: 'compat', contextAt: 'x', commitNudge: 'yes' })).toEqual({ action: 'suggest', contextAt: 60, commitNudge: false })
  expect(readOptions({ contextAt: 5 })).toEqual({ action: 'suggest', contextAt: 60, commitNudge: false })
  expect(readOptions({})).toEqual({ action: 'suggest', contextAt: 60, commitNudge: false })
})

test('cells, braille chart, meter and token format', () => {
  expect(cells(50, 100, 16)).toBe(8)
  expect(cells(5, 0, 16)).toBe(0)
  expect(braille([8, 4], 8, 4, 2)).toEqual(['⡇', '⣿'])
  expect(braille([0, 8], 8, 4, 2)).toEqual(['⢸', '⢸'])
  expect(braille([1, 2, 3, 4, 5, 6], 6, 2, 1)).toEqual(['⣴⣾'])
  expect(meter(50, 4).map(s => s.t).join('')).toBe('██··')
  expect(meter(100, 10).map(s => s.c)).toEqual(['success', 'warning', 'error'])
  expect(meter(5, 10).map(s => s.t).join('')).toBe('▌·········')
  expect(elapsed(1234)).toBe('1.2s')
  expect(elapsed(65_000)).toBe('1m5s')
  expect(tokens(12_345)).toBe('12.3k')
  expect(tokens(162_900)).toBe('163k')
  expect(tokens(800)).toBe('800')
})

test('pace projects a fill only with enough history in the current window', () => {
  const resetsAt = '2026-10-02T12:00:00Z'
  const t0 = Date.parse('2026-10-02T08:00:00Z')
  const s = (min: number, pct: number, r = resetsAt) => ({ kind: 'five_hour', at: t0 + min * 60_000, pct, resetsAt: r })
  expect(pace([s(0, 10), s(5, 20)], 'five_hour', t0 + 5 * 60_000).kind).toBe('measuring')
  const fast = pace([s(0, 10), s(30, 40)], 'five_hour', t0 + 30 * 60_000)
  expect(fast).toEqual({ kind: 'full', inMs: 60 * 60_000 })
  expect(pace([s(0, 10), s(60, 12)], 'five_hour', t0 + 60 * 60_000).kind).toBe('fine')
  expect(pace([s(0, 90, 'old'), s(30, 5)], 'five_hour', t0 + 30 * 60_000).kind).toBe('measuring')
})

test('tool targets, names and row fitting', () => {
  expect(target({ command: 'npm   test\n --watch' })).toBe('npm test --watch')
  expect(target({ file_path: '/a/b/register.tsx', old_string: 'x' })).toBe('register.tsx')
  expect(target({ todos: [] })).toBe('')
  expect(toolName('mcp__claude-in-chrome__navigate')).toBe('navigate')
  expect(fit([{ t: 'abcdef' }, { t: 'gh' }], 4)).toEqual([{ t: 'abc…' }])
  expect(fit([{ t: 'ab' }], 4)).toEqual([{ t: 'ab' }, { t: '  ' }])
})

test('heaviest groups MCP tools by server and keeps the top three', () => {
  const top = heaviest({
    memoryFiles: [{ path: '/Users/a/.claude/CLAUDE.md', type: 'User', tokens: 3000 }],
    mcpTools: [
      { name: 'a', serverName: 'chrome', tokens: 2500, isLoaded: true },
      { name: 'b', serverName: 'chrome', tokens: 2500, isLoaded: true },
      { name: 'c', serverName: 'docs', tokens: 9000, isLoaded: false },
    ],
    skills: { totalSkills: 1, includedSkills: 1, tokens: 9900, skillFrontmatter: [] },
    agents: [{ agentType: 'Plan', source: 'built-in', tokens: 200 }],
  })
  expect(top).toEqual([
    { name: 'Skills listing', tokens: 9900 },
    { name: 'chrome MCP', tokens: 5000 },
    { name: 'CLAUDE.md', tokens: 3000 },
  ])
})

// The plugin's $.state, kept in memory for the hook tests; a `held` given in stands for what the host kept across a reload.
// `stored` runs once a write is held, before the write returns.
const memoryState = (on: On, held = new Map<string, unknown>(), stored?: (key: string, value: unknown) => Promise<void> | undefined) => {
  let version = 0
  on('state.get', (_$, e) => ({ value: { value: held.get(e.key), version } }))
  on('state.set', async (_$, e) => {
    held.set(e.key, e.value)
    version += 1
    const at = version
    await stored?.(e.key, e.value)
    return { value: { isSet: true as const, version: at } }
  })
}

test('prompt.submit attaches the note only on the turn a level is crossed', async ($, on) => {
  mock.clock(on)
  memoryState(on)
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_$, e) => {
    seen.push(e.context)
    return { text: e.text, context: e.context }
  })
  let rateLimits = [{ kind: 'five_hour', percentUsed: 0 }]
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 20 }, rateLimits } }))
  const measure = (fiveHour: number) => {
    rateLimits = [{ kind: 'five_hour', percentUsed: fiveHour }]
    return $.session.measure({ context: { window: 200_000, percent: 20 }, rateLimits, changed: ['rateLimits'] })
  }
  const submit = () => $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  await measure(50)
  await submit()
  await measure(85)
  await submit()
  await submit()

  expect(seen[0]).toBeUndefined()
  expect(seen[1]?.[0]).toContain('5-hour usage window is at 85%')
  expect(seen[2]).toBeUndefined()
})

// Where a reset waits for `until`: a queued command in the queue, behind prompts queued before it; inside
// the compaction; after the compaction or clear, while its call is still pending; or once the call has
// resolved and the step is stored as ready, before the continue prompt.
type Hold = { at: 'queue' | 'compaction' | 'after' | 'resolved'; until: Promise<void> }

// The model's first step of a turn, then its context_reset call: the step shows the person `step.text`.
const callReset = async ($: Engine, input: Record<string, unknown>, index = 0) => {
  for await (const chunk of $.turn.step({ turnId: 't', index, model: 'opus', messageCount: 2 })) void chunk
  return $.tool.call({ tool: 'mcp__session-meter__context_reset', ...input })
}

// A session at 80% context whose engine calls the reset path makes are recorded. A queued /compact or
// /clear runs as the person's would. `running` settles once the reset waits at `hold`.
const resetSession = ($: Engine, on: On, hold?: Hold, held = new Map<string, unknown>()) => {
  mock.clock(on)
  const isReady = (key: string, value: unknown) => key === 'resume' && (value as MeterResume | null)?.ready === true && !(value as MeterResume).taken
  memoryState(on, held, (key, value) => (isReady(key, value) ? wait('resolved') : undefined))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.attach', (_$, e) => ({ clientId: e.clientId }))
  const surfaces: RenderSurface[] = []
  on('session.surfaces', () => ({ value: surfaces }))
  // As the host does, every plugin's $.state is emptied once the session.end hooks have run, a /clear's included.
  on('session.end', (_$, e) => (held.clear(), { sessionId: e.sessionId }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  const tools: string[] = []
  on('tool.register', (_$, e) => (tools.push(e.name), { value: { tool: e.name } }))
  const fill: { percent: number; week?: number } = { percent: 80 }
  const step = { text: 'Here is the table.' }
  on('turn.step', async function* (_$, e) {
    if (step.text) yield { kind: 'text' as const, index: 0, text: step.text }
    return { turnId: e.turnId, index: e.index, answer: step.text, toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('session.usage', () => {
    const rateLimits = fill.week === undefined ? [] : [{ kind: 'seven_day', percentUsed: fill.week, resetsAt: '2026-10-04T21:00:00Z' }]
    return { value: { startedAt: 0, context: { window: 200_000, percent: fill.percent }, rateLimits } }
  })
  let begin = () => {}
  const running = new Promise<void>(resolve => (begin = resolve))
  const wait = async (at: Hold['at']) => {
    if (hold?.at !== at) return
    begin()
    await hold.until
  }
  const compacts: unknown[] = []
  on('session.compact', async (_$, e) => {
    compacts.push(e.instructions)
    await wait('compaction')
    return { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }] }
  })
  const submits: { text: string; context?: readonly string[] }[] = []
  on('prompt.submit', (_$, e) => (submits.push({ text: e.text, context: e.context }), { text: e.text }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  const toasts: string[] = []
  on('ui.toast', (_$, e) => (toasts.push(e.text), { value: undefined }))
  const runs: string[] = []
  on('command.run', async (_$, e) => {
    runs.push(`/${e.command} ${e.args}`.trim())
    await wait('queue')
    if (e.command === 'compact') await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'go', toolUses: [] }], ...(e.args ? { instructions: e.args } : {}) })
    if (e.command === 'clear') await $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
    await wait('after')
    return { text: '' }
  })
  return { tools, compacts, submits, toasts, runs, running, fill, step, surfaces }
}

test('a compact with next submits it as the next prompt, and one without next or with wait waits for the user', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  // The REPL's direct compaction readies the step once it resolves.
  const resumes: unknown[] = []
  const held = new (class extends Map<string, unknown> {
    override set(key: string, value: unknown) {
      if (key === 'resume') resumes.push(value)
      return super.set(key, value)
    }
  })()
  const { tools, compacts, submits, toasts } = resetSession($, on, undefined, held)
  const reset = async (input: Record<string, unknown>) => {
    await callReset($, input)
    await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  }

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(tools).toEqual(['context_reset'])
  await reset({ mode: 'compact', next: 'run the tests' })
  expect(compacts).toEqual(['The work continues with: run the tests'])
  expect(submits.map(p => p.text)).toEqual(['session-meter compacted the conversation. Continue: run the tests'])
  expect(resumes).toContainEqual(expect.objectContaining({ ready: true }))

  await reset({ mode: 'compact' })
  expect(compacts).toEqual(['The work continues with: run the tests', undefined])
  expect(submits).toHaveLength(1)
  expect(toasts.at(-1)).toBe('session-meter: compacted; waiting for you')

  // With wait, next steers the summary as a note, not as a step to continue with.
  await reset({ mode: 'compact', next: 'the user picks A or B', wait: true })
  expect(compacts.at(-1)).toBe("Keep in mind for the user's next message: the user picks A or B")
  expect(submits).toHaveLength(1)
  expect(toasts.at(-1)).toBe('session-meter: compacted; waiting for you')
})

test('a compact that hands the turn back is refused until the turn has shown the person text, since thinking cannot carry a reply', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { compacts, step, toasts } = resetSession($, on)
  const end = () => $.turn.complete({ answer: '', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  step.text = ''
  const refused = await callReset($, { mode: 'compact' })
  expect(refused.isError).toBe(true)
  expect(String(refused.result)).toContain('Your reply is in a `thinking` block')
  expect(String(refused.result)).toContain('end your turn with your whole reply as a `text` block')
  await end()
  expect(compacts).toEqual([])
  expect(toasts.at(-1)).toBe('session-meter: compaction skipped: the turn ended without text')

  step.text = 'Here is the table.'
  expect((await callReset($, { mode: 'compact' })).isError).toBeUndefined()
  await end()
  expect(compacts).toEqual([undefined])

  // Text from an earlier step of the turn still counts.
  await callReset($, { mode: 'compact' })
  step.text = ''
  expect((await callReset($, { mode: 'compact' }, 1)).isError).toBeUndefined()
  await end()

  // The next turn starts unshown again.
  step.text = ' \n'
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  // A next step given with wait is only a note: the turn is still the person's.
  expect((await callReset($, { mode: 'compact', next: 'the user picks A or B', wait: true })).isError).toBe(true)
  // A compact with a next step goes on alone, so it needs no text.
  expect((await callReset($, { mode: 'compact', next: 'run the tests' })).isError).toBeUndefined()
})

test('a compact refused for want of text runs after the turn when its last message shows text, as models write text only without a tool call', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { compacts, step, toasts } = resetSession($, on)
  const end = (answer: string, reason: 'answer' | 'aborted' = 'answer') => $.turn.complete({ answer, durationMs: 1_000, isAborted: reason !== 'answer', reason, turnId: 't' })
  const lastStep = async () => {
    for await (const chunk of $.turn.step({ turnId: 't', index: 1, model: 'opus', messageCount: 2 })) void chunk
  }
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  step.text = ''
  expect((await callReset($, { mode: 'compact', next: 'the user picks A or B', wait: true })).isError).toBe(true)
  step.text = 'Here is the table. Pick A or B.'
  await lastStep()
  await end('Here is the table. Pick A or B.')
  expect(compacts).toEqual(["Keep in mind for the user's next message: the user picks A or B"])

  // The turn's answer decides, so a reload that forgets the text shown since the refusal still compacts.
  step.text = ''
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  await end('Here is the table.')
  expect(compacts).toHaveLength(2)

  // Text shown mid-turn does not count once the turn ends in thinking.
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  step.text = 'Checking one more file.'
  await lastStep()
  await end('')
  expect(compacts).toHaveLength(2)
  expect(toasts.at(-1)).toBe('session-meter: compaction skipped: the turn ended without text')

  // An interrupted turn still runs nothing.
  step.text = ''
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  step.text = 'Here is the table.'
  await lastStep()
  await end('Here is the table.', 'aborted')
  expect(compacts).toHaveLength(2)
})

test('in the desktop app a compact that waits sends no prompt, and its next goes only with the user\'s next message', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>()
  const { submits, runs, toasts } = resetSession($, on, undefined, held)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect((await callReset($, { mode: 'compact', next: 'Branch fix/x holds the change; the user picks A or B', wait: true })).isError).toBeUndefined()
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  expect(runs).toEqual(['/compact'])
  expect(submits).toEqual([])
  expect(toasts.at(-1)).toBe('session-meter: compacted; waiting for you')

  await $.prompt.submit({ text: 'A', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })
  expect(submits.map(p => p.text)).toEqual(['A', 'and now?'])
  const carried = submits[0]?.context?.join('\n') ?? ''
  expect(carried).toContain('Branch fix/x holds the change; the user picks A or B')
  expect(carried).not.toContain('go on with that step')
  expect(submits[1]?.context?.join('\n') ?? '').not.toContain('fix/x')
  expect(held.get('resume')).toBeNull()
})

test('the first prompt after a compaction is noted by a fresh measure, not the reading from before it', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { submits, fill } = resetSession($, on)

  // The model reaches the threshold mid-turn and resets before any prompt has noted it.
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact' })
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  // What the compaction left; no turn has ended since, so nothing has measured it yet.
  fill.percent = 30
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })

  expect(submits.map(p => p.text)).toEqual(['and now?'])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('context window is')
})

test('a headless session gets no context_reset tool and the suggest note', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { tools, submits } = resetSession($, on)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(tools).toEqual([])
  const text = submits[0]?.context?.join('\n') ?? ''
  expect(text).toContain('context window is 80% full')
  expect(text).toContain('suggest /compact')
  expect(text).not.toContain('context_reset')
})

// A reset session whose Bash prints `out.stdout`; `run` returns the context the call's result carries. Git answers
// from `git`: HEAD's hash (empty for a repository with no commit), no repository, or no git at all.
const commitSession = ($: Engine, on: On) => {
  const { fill, submits } = resetSession($, on)
  const out = { stdout: '[main 1a2b3c4] Add the parser\n 2 files changed, 31 insertions(+), 4 deletions(-)\n', isError: false }
  const git = { head: 'a'.repeat(40), isRepo: true, isDown: false, onBash: () => {} }
  const argvs: string[] = []
  on('session.repo', () => ({ value: git.isRepo ? { root: '/repo', remote: null, internal: false, name: null } : null }))
  on('process.run', (_$, e) => {
    argvs.push(e.argv.join(' '))
    if (git.isDown) throw new Error('git: not found')
    const none = git.head === ''
    return { value: { exitCode: none ? 1 : 0, stdout: none ? '' : git.head + '\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', (_$, e) => {
    if (e.tool === 'Bash') git.onBash()
    return { isError: out.isError || undefined, result: { stdout: out.stdout, stderr: '', interrupted: false } } as never
  })
  // agentId is not in every build's Bash input type, but it reaches the hook.
  const run = async (command = 'git commit -m "Add the parser"', agentId?: string) => (await $.tool.call({ tool: 'Bash', command, agentId } as never)).context
  // The first prompt takes the context note, so a call after it meets only what the test is about.
  const settle = () => $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  return { fill, submits, out, git, argvs, run, settle }
}

test('with commitNudge, every commit while the context is full reminds the model to compact', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { fill, out, run } = commitSession($, on)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(await run()).toEqual([nudge(80)])
  expect(await run()).toEqual([nudge(80)])

  // Not a commit, a subagent's commit, or a commit that did not happen.
  expect(await run('git log -1')).toBeUndefined()
  expect(await run('git commit -m "x"', 'a1')).toBeUndefined()
  out.stdout = 'nothing to commit, working tree clean\n'
  expect(await run()).toBeUndefined()

  // Below the threshold the tool would refuse, so there is nothing to remind.
  out.stdout = '[main 5d6e7f8] Fix a typo\n 1 file changed, 1 insertion(+), 1 deletion(-)\n'
  fill.percent = 30
  expect(await run()).toBeUndefined()
})

test('commitNudge sends nothing when it is off', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()
  expect(await run()).toBeUndefined()
})

test('commitNudge sends nothing in a plain headless run, which has no context_reset tool', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await settle()
  expect(await run()).toBeUndefined()
})

const QUIET = 'git add -A && git commit -q -m "test: quiet commit"'

test('a quiet commit (empty stdout) counts when HEAD moved, and a failed or no-op commit does not', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, git, argvs, run } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  out.stdout = ''

  git.onBash = () => (git.head = 'b'.repeat(40))
  expect(await run(QUIET)).toEqual([nudge(80)])
  expect(argvs).toEqual(['git rev-parse --verify -q HEAD', 'git rev-parse --verify -q HEAD'])

  // A commit with nothing to commit prints nothing under -q and leaves HEAD where it was.
  git.onBash = () => {}
  expect(await run(QUIET)).toBeUndefined()

  // The first commit of a repository: no HEAD before, one after.
  git.head = ''
  git.onBash = () => (git.head = 'c'.repeat(40))
  expect(await run(QUIET)).toEqual([nudge(80)])

  // A commit that fails reports an error, whatever HEAD does.
  git.onBash = () => (git.head = 'd'.repeat(40))
  out.isError = true
  expect(await run(QUIET)).toBeUndefined()
})

test('git is read only for a command that can commit, and the summary line still counts a commit made elsewhere', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, argvs, run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()

  expect(await run('git log -1')).toBeUndefined()
  expect(await run('git commit -q -m "x"', 'a1')).toBeUndefined()
  expect(argvs).toEqual([])

  // `cd other && git commit`: the session repository's HEAD never moves, the summary line still does the work.
  expect(await run('cd ../other && git commit -m "x"')).toEqual([nudge(80)])
  out.stdout = ''
  expect(await run('cd ../other && git commit -q -m "x"')).toBeUndefined()
})

test('with no repository or no git, a commit command leaves the result as it was', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, git, run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()
  out.stdout = ''
  git.onBash = () => (git.head = 'b'.repeat(40))

  git.isRepo = false
  expect(await run(QUIET)).toBeUndefined()
  git.isRepo = true
  git.isDown = true
  expect(await run(QUIET)).toBeUndefined()

  // The summary line needs no git.
  out.stdout = '[main 1a2b3c4] Add the parser\n'
  expect(await run()).toEqual([nudge(80)])
})

test('a threshold crossed inside a turn is noted once in the tool result and never to a subagent', { options: { contextAction: 'compact', contextAt: 60, autoOpen: false } }, async ($, on) => {
  const { fill } = commitSession($, on)
  fill.percent = 30
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const call = async (agentId?: string) => (await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts', agentId } as never)).context

  // Nothing has measured since the turn began, so only a measure of its own sees the fill grow.
  expect(await call()).toBeUndefined()
  fill.percent = 64
  expect(await call('a1')).toBeUndefined()
  const first = await call()
  expect(first).toHaveLength(1)
  expect(first?.[0]).toContain('context window is 64% full')
  expect(first?.[0]).toContain('Before you end this turn, call the context_reset tool yourself')
  expect(first?.[0]).not.toContain('natural break')
  expect(await call()).toBeUndefined()
})

test('a commit nudge and an in-turn note never share a tool result, and the nudge settles the turn\'s level', { options: { contextAction: 'compact', contextAt: 60, commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { fill, submits, out, git, run } = commitSession($, on)
  fill.percent = 30
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  out.stdout = ''
  git.onBash = () => (git.head = 'b'.repeat(40))
  fill.percent = 64

  expect(await run(QUIET)).toEqual([nudge(64)])
  // The turn's level fired with the nudge, so the next call carries no note. The nudge left the prompt's level alone,
  // so the next prompt still carries the note, once.
  git.onBash = () => {}
  expect(await run('ls')).toBeUndefined()
  await $.prompt.submit({ text: 'go on', wait: false, origin: { kind: 'composer' } })
  expect(submits[0]?.context?.join('\n') ?? '').toContain('context window is 64% full')
})

// A session at 30% whose first prompt has gone by; `call` runs a main-thread tool call and returns the context its result carries.
const crossingSession = async ($: Engine, on: On) => {
  const { fill, submits } = commitSession($, on)
  fill.percent = 30
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const prompt = async () => (await $.prompt.submit({ text: 'go on', wait: false, origin: { kind: 'composer' } }), submits.at(-1)?.context?.join('\n') ?? '')
  const call = async () => (await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts' } as never)).context
  await prompt()
  return { fill, prompt, call }
}

test('a model that ignores the in-turn note hears of it once more at the next prompt, and not a third time', { options: { contextAction: 'compact', contextAt: 60, autoOpen: false } }, async ($, on) => {
  const { fill, prompt, call } = await crossingSession($, on)

  fill.percent = 64
  expect(await call()).toHaveLength(1)
  expect(await prompt()).toContain('context window is 64% full')
  expect(await prompt()).not.toContain('context window is')
})

test('a model that compacted after the in-turn note hears nothing at the next prompt, and a later crossing is noted again', { options: { contextAction: 'compact', contextAt: 60, autoOpen: false } }, async ($, on) => {
  const { fill, prompt, call } = await crossingSession($, on)

  fill.percent = 64
  expect(await call()).toHaveLength(1)
  fill.percent = 25
  expect(await prompt()).not.toContain('context window is')

  fill.percent = 66
  expect((await call())?.[0]).toContain('context window is 66% full')
  expect(await prompt()).toContain('context window is 66% full')
  expect(await prompt()).not.toContain('context window is')
})

test('a prompt that carries the context note leaves no in-turn note behind it', { options: { contextAction: 'compact', contextAt: 60, autoOpen: false } }, async ($, on) => {
  const { fill, prompt, call } = await crossingSession($, on)

  fill.percent = 70
  expect(await prompt()).toContain('context window is 70% full')
  expect(await call()).toBeUndefined()
  expect(await prompt()).not.toContain('context window is')
  expect(await call()).toBeUndefined()
})

test('a headless session the desktop attaches to gets the tool and compacts through a queued /compact', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { tools, compacts, submits, runs } = resetSession($, on)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:2' })
  expect(tools).toEqual(['context_reset'])

  await callReset($, { mode: 'compact', next: 'run the tests' })
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  expect(compacts).toEqual([undefined])
  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual(['session-meter compacted the conversation. Continue: run the tests'])
})

test('a module reloaded in a session the desktop already attached to keeps the tool and the compact note', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  // An options change reloads the module: session.start runs again, while the desktop, attached before, raises no attach.
  const { tools, submits, surfaces } = resetSession($, on)
  surfaces.push('desktop')

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: false })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(tools).toEqual(['context_reset'])
  expect(submits[0]?.context?.join('\n') ?? '').toContain('call the context_reset tool yourself')
})

// The prompt the person sends while a reset runs, then the reset's end.
const sendDuringReset = async ($: Engine, running: Promise<void>, release: () => void, text: string) => {
  const turn = $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  // A reset that never reaches its hold sends the prompt after the turn, where the test's checks catch it.
  await Promise.race([running, turn])
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  release()
  await turn
}

const ALONE = 'session-meter compacted the conversation. Continue: run the tests'

test('a prompt whose hook runs before the compaction is done gets no step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'compaction', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')

  expect(submits.map(p => p.text)).toEqual(['both codes are 200', ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt queued ahead of the /compact runs before it without the step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running, runs } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'a note from a linked session')

  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual(['a note from a linked session', ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt dequeued after the compaction, while the /compact call is pending, gets no step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'after', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')

  expect(submits.map(p => p.text)).toEqual(['both codes are 200', ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt dequeued once the /compact call resolves carries the step; one sent after it does not', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running, runs } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })

  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual(['both codes are 200', 'and now?'])
  expect(submits[0]?.context?.join('\n')).toContain('Its next step was: run the tests')
  expect(submits[1]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('a slash command sent during the compaction leaves the step to the continue prompt', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'compaction', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  const turn = $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  await running
  await $.prompt.submit({ text: '/model', wait: false, origin: { kind: 'composer' }, command: { name: 'model', args: '' } })
  release()
  await turn

  expect(submits.map(p => p.text)).toEqual(['/model', ALONE])
})

const HANDOFF = 'Goal: ship the fix. '.repeat(12)

// A desktop session that can write a handoff file and run a queued /clear.
const startDesktop = async ($: Engine, on: On) => {
  on('session.id', () => ({ value: 'abcdef1234' }))
  on('session.cwd', () => ({ value: '/repo' }))
  mock.env(on, { HOME: '/home/me' })
  on('fs.write', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
}

// A desktop session the model clears: the handoff file is written, then the queued /clear runs.
const startClear = async ($: Engine, on: On) => {
  await startDesktop($, on)
  await callReset($, { mode: 'clear', handoff: HANDOFF })
}

test('in the desktop app a prompt dequeued once the /clear call resolves carries the handoff, though the clear emptied the state, and the handoff is not sent again', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const held = new Map<string, unknown>()
  const { submits, running, runs } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) }, held)

  await startClear($, on)
  await sendDuringReset($, running, release, 'a note from a linked session')

  expect(runs).toEqual(['/clear'])
  expect(submits.map(p => p.text)).toEqual(['a note from a linked session'])
  expect(submits[0]?.context?.join('\n')).toContain(HANDOFF.trim())
  expect(held.get('resume')).toBeNull()
})

test('in the desktop app a prompt queued ahead of the /clear runs before it without the handoff, and the handoff still follows', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) })

  await startClear($, on)
  await sendDuringReset($, running, release, 'a note from a linked session')

  expect(submits.map(p => p.text)).toHaveLength(2)
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain(HANDOFF.trim())
  expect(submits[1]?.text).toContain(HANDOFF.trim())
})

test('a module reloaded after the reset still carries the step on the next prompt and drops its own continue', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  // What the module wrote before the reload: the compaction ran and the continue prompt waits in the queue.
  const alone = 'session-meter compacted the conversation. Continue: run the tests'
  const armed: MeterResume = { alone, carried: 'session-meter compacted the conversation just before this message. Its next step was: run the tests', ready: true }
  const held = new Map<string, unknown>([['resume', armed]])
  const { submits } = resetSession($, on, undefined, held)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.prompt.submit({ text: 'both codes are 200', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: alone, wait: false, origin: { kind: 'plugin', name: 'session-meter' } })

  expect(submits.map(p => p.text)).toEqual(['both codes are 200'])
  expect(submits[0]?.context?.join('\n')).toContain('Its next step was: run the tests')
  expect(held.get('resume')).toBeNull()
})

// The model's reset call and the end of its turn, which runs it. `result` is what the tool told the model.
const endReset = async ($: Engine, input: Record<string, unknown>) => {
  const { result, isError } = await callReset($, input)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  return { result: String(result), isError }
}
const continuing = (step: number) => `session-meter compacted the conversation. Continue: step ${step}`
const WAITS = 'waits for the user because the work already continued on its own 5 times in a row'
const WAITING = 'waiting for you after 5 automatic continues in a row'
const GO_ON = { text: 'go on', wait: false, origin: { kind: 'composer' } } as const

test('the message after a clear names the session folder, whether it goes out on its own or with the person\'s next message', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>()
  const { submits } = resetSession($, on, undefined, held)
  await startDesktop($, on)

  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(submits[0]?.text).toContain('working directory /repo.')

  held.set('continues', 5)
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  await $.prompt.submit(GO_ON)
  expect(submits[1]?.context?.join('\n')).toContain('working directory /repo.')
})

test('a usage note goes out once across the mod\'s own clear, a higher level still goes out, and a full context is noted again', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits, fill } = resetSession($, on)
  fill.week = 85
  await startDesktop($, on)
  await $.prompt.submit(GO_ON)
  expect(submits[0]?.context?.join('\n')).toContain('7-day usage window is at 85%')

  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(submits[1]?.text).toContain(HANDOFF.trim())
  const afterClear = submits[1]?.context?.join('\n')
  expect(afterClear).not.toContain('7-day usage window')
  expect(afterClear).toContain('context window is 80% full')

  fill.week = 91
  await $.prompt.submit(GO_ON)
  expect(submits[2]?.context?.join('\n')).toContain('7-day usage window is at 91%')
})

test('five automatic continues in a row go out; the sixth reset compacts and waits, and its step goes with the person\'s next message', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { compacts, submits, toasts } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  for (const step of [1, 2, 3, 4, 5]) expect((await endReset($, { mode: 'compact', next: `step ${step}` })).result).not.toContain(WAITS)
  expect(submits.map(p => p.text)).toEqual([1, 2, 3, 4, 5].map(continuing))

  const sixth = await endReset($, { mode: 'compact', next: 'step 6' })
  expect(sixth.isError).toBeUndefined()
  expect(sixth.result).toContain(WAITS)
  expect(sixth.result).toContain('tell the user in one line')
  expect(compacts).toHaveLength(6)
  expect(compacts.at(-1)).toBe('The work continues with: step 6')
  expect(submits).toHaveLength(5)
  expect(toasts.at(-1)).toBe(`session-meter: compacted; ${WAITING}`)

  await $.prompt.submit(GO_ON)
  expect(submits.slice(5).map(p => p.text)).toEqual(['go on'])
  expect(submits[5]?.context?.join('\n')).toContain('Its next step was: step 6')
  // The message started the count again.
  await endReset($, { mode: 'compact', next: 'step 7' })
  expect(submits.slice(6).map(p => p.text)).toEqual([continuing(7)])
})

test('a message from the person in the middle of a run starts the count again, so five more continues go out', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { submits } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  for (const step of [1, 2, 3]) await endReset($, { mode: 'compact', next: `step ${step}` })
  await $.prompt.submit(GO_ON)
  for (const step of [4, 5, 6, 7, 8]) await endReset($, { mode: 'compact', next: `step ${step}` })
  expect(submits.filter(p => p.text.includes('Continue:'))).toHaveLength(8)

  await endReset($, { mode: 'compact', next: 'step 9' })
  expect(submits.filter(p => p.text.includes('Continue:'))).toHaveLength(8)
})

test('only a message a person sent starts the count again: not a plugin, another session, a background task, a command or a meta prompt', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>()
  const { submits } = resetSession($, on, undefined, held)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const continues = () => submits.filter(p => p.text.includes('Continue:')).length
  // How many continues the next reset sends once `prompt` has arrived with the count at the limit.
  const continuesAfter = async (prompt: { origin?: PromptOrigin; isMeta?: true; command?: { name: string; args: string } }) => {
    held.set('continues', 5)
    // The type makes `origin` required; a build that left it out must still not count as a person.
    await $.prompt.submit({ text: 'hello', wait: false, ...prompt } as Parameters<typeof $.prompt.submit>[0])
    const before = continues()
    await endReset($, { mode: 'compact', next: 'step' })
    return continues() - before
  }

  const people: PromptOrigin[] = [{ kind: 'composer' }, { kind: 'sdk' }, { kind: 'bridge' }, { kind: 'slack-ping' }]
  for (const origin of people) expect(await continuesAfter({ origin }), origin.kind).toBe(1)

  const others: PromptOrigin[] = [
    { kind: 'plugin', name: 'other-mod' },
    { kind: 'plugin', name: 'other-mod', asUser: true },
    { kind: 'peer' },
    { kind: 'peer-send-message' },
    { kind: 'task-notification' },
    { kind: 'scheduled-trigger' },
    { kind: 'channel', server: 'slack' },
    { kind: 'auto-continuation' },
    { kind: 'unclassified' },
  ]
  for (const origin of others) expect(await continuesAfter({ origin }), origin.kind).toBe(0)
  expect(await continuesAfter({ origin: { kind: 'composer' }, isMeta: true })).toBe(0)
  expect(await continuesAfter({ origin: { kind: 'composer' }, command: { name: 'model', args: '' } })).toBe(0)
  expect(await continuesAfter({})).toBe(0)
})

test('with compact-or-clear the count holds across the mod\'s own clear', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits, toasts, runs } = resetSession($, on)
  await startDesktop($, on)

  for (const step of [1, 2, 3, 4]) await endReset($, { mode: 'compact', next: `step ${step}` })
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(runs).toEqual(['/compact', '/compact', '/compact', '/compact', '/clear'])
  expect(submits).toHaveLength(5)
  expect(submits[4]?.text).toContain(HANDOFF.trim())

  // The clear's handoff was the fifth automatic continue.
  await endReset($, { mode: 'compact', next: 'step 6' })
  expect(submits).toHaveLength(5)
  expect(toasts.at(-1)).toBe(`session-meter: compacted; ${WAITING}`)
})

test('at the limit a clear still clears but sends no handoff message; the handoff goes with the next message, and the count holds across the clear', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>([['continues', 5]])
  const { submits, toasts, runs } = resetSession($, on, undefined, held)
  await startDesktop($, on)

  const cleared = await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(cleared.result).toContain(WAITS)
  expect(runs).toEqual(['/clear'])
  expect(submits).toEqual([])
  expect(toasts.at(-1)).toBe(`session-meter: cleared; ${WAITING}`)

  // A note from another session takes the handoff and leaves the count alone, so the next reset still waits.
  await $.prompt.submit({ text: 'a note from a linked session', wait: false, origin: { kind: 'peer' } })
  expect(submits.map(p => p.text)).toEqual(['a note from a linked session'])
  expect(submits[0]?.context?.join('\n')).toContain(HANDOFF.trim())
  await endReset($, { mode: 'compact', next: 'step 2' })
  expect(submits).toHaveLength(1)

  await $.prompt.submit(GO_ON)
  expect(submits[1]?.context?.join('\n')).toContain('Its next step was: step 2')
  await endReset($, { mode: 'compact', next: 'step 3' })
  expect(submits.at(-1)?.text).toBe(continuing(3))
})

test('at the limit a reset whose turn showed no text is refused with the same notice, and compacts and waits once the turn ends in text', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>([['continues', 5]])
  const { compacts, submits, step, toasts } = resetSession($, on, undefined, held)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  step.text = ''
  const refused = await callReset($, { mode: 'compact', next: 'step 6' })
  expect(refused.isError).toBe(true)
  expect(String(refused.result)).toContain(WAITS)
  await $.turn.complete({ answer: 'Here is the table.', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  expect(compacts).toEqual(['The work continues with: step 6'])
  expect(submits).toEqual([])
  expect(toasts.at(-1)).toBe(`session-meter: compacted; ${WAITING}`)
})

const PANE = { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } as const

test('off the terminal only names, targets and labels give way; numbers and titles stay whole', async ($, on) => {
  mock.clock(on, { now: Date.parse('2026-10-02T08:00:00Z') })
  const held: Record<string, unknown> = {
    breakdown: {
      percent: 42,
      tokens: 84_000,
      window: 200_000,
      threshold: 160_000,
      categories: [{ name: 'Messages and tool results of this session', tokens: 60_000, color: 'suggestion', kind: 'used' }],
      heaviest: [{ name: 'A memory file with a long name.md', tokens: 9_000 }],
    },
    reading: at(42, 30),
    tools: [{ id: 't1', name: 'Bash', target: 'npm run build -- --filter every-package-in-this-workspace --verbose', sub: false, at: 0, ms: 3_500, ok: true }],
    requests: [{ at: 0, agent: 'general-purpose', input: 50_000, cached: 40_000, output: 900, ms: 4_200, model: 'claude-a-model-name-long-enough-to-crowd-the-title' }],
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'desktop', component: 'Pane', props: PANE, requestId: 'ctx' })
  const texts = (await ui.findAll({ type: 'Text' })).map(r => r.text)
  const boxes = await ui.findAll({ type: 'Box' })
  const kept = boxes.filter(b => b.props.flexShrink === 0).map(b => b.text)
  const spacers = boxes.filter(b => b.props.flexGrow === 1 && !b.children.length)
  await ui.unmount()
  // A spacer never closes up, so a cut target keeps a gap before its time.
  expect(spacers.length).toBeGreaterThan(0)
  for (const b of spacers) expect(b.props.minWidth).toBe(1)
  // The long parts arrive whole for the surface to cut.
  for (const t of ['Messages and tool results of this session', 'npm run build -- --filter every-package-in-this-workspace --verbose', 'general-purpose', 'a-model-name-long-enough-to-crowd-the-title'])
    expect(texts).toContain(t)
  for (const t of ['Context', 'Limits', 'Tools', 'Requests', '84.0k', '42%', '60.0k', '160k', '9.0k', '30%', '✓', '3.5s']) expect(kept).toContain(t)
  // The pace line starts in the limit label's column, not after three spaces.
  expect(texts).toContain('measuring pace…')
  expect(texts.some(t => t.startsWith('   measuring'))).toBe(false)
})

test('the pane opens on its own only in a terminal session', async ($, on) => {
  resetSession($, on)
  const opened: string[] = []
  on('ui.open', (_$, e) => (opened.push(e.id), { value: { isPlaced: true } }))

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(opened).toEqual([])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(opened).toEqual(['ctx'])
})
