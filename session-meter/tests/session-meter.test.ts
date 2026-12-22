import { expect, mock, test, type Engine } from 'claude-code/testing'
import type { On, PromptOrigin, RenderSurface } from 'claude-code'

import { braille, cells, checkReset, commitPlaces, cross, duration, elapsed, fit, heaviest, levels, meter, note, nudge, pace, readOptions, target, tokens, toolName } from '../hooks/register'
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

test('the lowest context level re-arms after a compaction', () => {
  expect(cross(at(3), ['context:10'], levels(10)).fired).toEqual([])
  expect(cross(at(8), ['context:10'], levels(10)).fired).toEqual(['context:10'])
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
  on('session.id', () => ({ value: 'abcdef1234' }))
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
// resolved and the step is stored, before the continue prompt. The reset after it waits there for `then`.
type Hold = { at: 'queue' | 'compaction' | 'after' | 'resolved'; until: Promise<void>; then?: Promise<void> }

// The model's first step of a turn, then its context_reset call: the step shows the person `step.text`.
const callReset = async ($: Engine, input: Record<string, unknown>, index = 0) => {
  for await (const chunk of $.turn.step({ turnId: 't', index, model: 'opus', messageCount: 2 })) void chunk
  return $.tool.call({ tool: 'mcp__session-meter__context_reset', ...input })
}

// A row the host adds for a message, wrapped as one that came in over a running turn is. The desktop app's name no origin.
const addRow = ($: Engine, text: string, door: 'prompt' | 'delivery' | 'queue') =>
  $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'text', text: `The user sent:\n${text}\n` }] }, door, origin: { kind: 'unclassified' }, uuid: 'row' })

// A session at 80% context whose engine calls the reset path makes are recorded. A queued /compact or
// /clear runs as the person's would. `running` settles once the reset waits at `hold`.
const resetSession = ($: Engine, on: On, hold?: Hold, held = new Map<string, unknown>()) => {
  mock.clock(on)
  const isReady = (key: string, value: unknown) => key === 'resume' && value !== null && !(value as MeterResume).taken
  memoryState(on, held, (key, value) => (isReady(key, value) ? wait('resolved') : undefined))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.attach', (_$, e) => ({ clientId: e.clientId }))
  const surfaces: RenderSurface[] = []
  on('session.surfaces', () => ({ value: surfaces }))
  // As the host does, every plugin's $.state is emptied once the session.end hooks have run, a /clear's included.
  // A /clear starts a session with an id of its own.
  let ends = 0
  on('session.end', (_$, e) => (ends++, held.clear(), { sessionId: e.sessionId }))
  on('session.id', () => ({ value: `abcdef${1234 + ends}` }))
  // The host names a row that is not in the conversation as gone: one that Esc took back, and any from before a /clear.
  on('session.messages', () => ({ value: engine.takesPromptBack || ends > 0 ? { deny: 'no such row' } : [] }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  const tools: string[] = []
  on('tool.register', (_$, e) => (tools.push(e.name), { value: { tool: e.name } }))
  const fill: { percent: number; week?: number; fiveHour?: number } = { percent: 80 }
  const step = { text: 'Here is the table.' }
  on('turn.step', async function* (_$, e) {
    isRewritten = false
    yield { kind: 'thinking' as const, index: 0, text: 'Let me see.' }
    if (step.text) yield { kind: 'text' as const, index: 0, text: step.text }
    return { turnId: e.turnId, index: e.index, answer: step.text, toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('session.usage', () => {
    const rateLimits = [
      ...(fill.fiveHour === undefined ? [] : [{ kind: 'five_hour', percentUsed: fill.fiveHour, resetsAt: '2026-10-02T10:00:00Z' }]),
      ...(fill.week === undefined ? [] : [{ kind: 'seven_day', percentUsed: fill.week, resetsAt: '2026-10-04T21:00:00Z' }]),
    ]
    // The host does not know the next request's size from a compaction to the response after it.
    const promptCache = { ttl: '1h' as const, recacheTokens: isRewritten ? undefined : 160_000 }
    return { value: { startedAt: 0, context: { window: 200_000, percent: fill.percent }, rateLimits, promptCache } } as never
  })
  let isRewritten = false
  let begin = () => {}
  let begun = 0
  const running = new Promise<void>(resolve => (begin = resolve))
  const wait = async (at: Hold['at']) => {
    if (hold?.at !== at) return
    begun += 1
    begin()
    await [hold.until, hold.then][begun - 1]
  }
  const compacts: unknown[] = []
  // What the engine beneath the mod answers: a compaction that does not run, prompts it refuses, and what a queued command
  // that fails prints, as the host answers one the same way as one that ran. A message the person takes back from the queue has
  // been submitted, but does not enter the conversation.
  const engine: { compact: () => { skip: string } | undefined; refuses: (origin: string, text: string) => boolean; takesBack: (text: string) => boolean; takesPromptBack: boolean; fails: string } =
    { compact: () => undefined, refuses: () => false, takesBack: () => false, takesPromptBack: false, fails: '' }
  on('session.compact', async (_$, e) => {
    const refused = engine.compact()
    if (refused) return refused
    compacts.push(e.instructions)
    isRewritten = true
    await wait('compaction')
    return { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }] }
  })
  const submits: { text: string; context?: readonly string[] }[] = []
  on('prompt.submit', async (_$, e) => {
    if (engine.refuses(e.origin?.kind, e.text)) return { drop: 'policy' }
    submits.push({ text: e.text, context: e.context })
    const door = e.turnId === undefined ? 'prompt' as const : 'delivery' as const
    await addRow($, e.text, engine.takesBack(e.text) ? 'queue' : door)
    return { text: e.text }
  })
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  const toasts: string[] = []
  const timeouts: (number | undefined)[] = []
  on('ui.toast', (_$, e) => (toasts.push(e.text), timeouts.push(e.timeoutMs), { value: undefined }))
  const runs: string[] = []
  on('command.run', async (_$, e) => {
    runs.push(`/${e.command} ${e.args}`.trim())
    await wait('queue')
    if (engine.fails) return { text: engine.fails }
    if (e.command === 'compact') await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'go', toolUses: [] }], ...(e.args ? { instructions: e.args } : {}) })
    if (e.command === 'clear') await $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
    await wait('after')
    return { text: '' }
  })
  return { tools, compacts, submits, toasts, timeouts, runs, running, fill, step, surfaces, engine }
}

test('a compact with next submits it as the next prompt, and one without next or with wait waits for the user', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { tools, compacts, submits, toasts } = resetSession($, on)
  const reset = async (input: Record<string, unknown>) => {
    await callReset($, input)
    await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  }

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(tools).toEqual(['context_reset'])
  await reset({ mode: 'compact', next: 'run the tests' })
  expect(compacts).toEqual(['The work continues with: run the tests'])
  expect(submits.map(p => p.text)).toEqual(['session-meter compacted the conversation. Continue: run the tests'])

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
  expect(held.get('held')).toEqual([])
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

// A reset session whose Bash prints `out.stdout`; `run` returns the context the call's result carries. Git answers in
// `git.folder`, as the -C options name it, from HEAD's own log there: the newest move first, each a letter for the hash it
// repeats and why HEAD moved. A Bash call adds `git.next` to it. No repository, and no git at all, are switches.
type Move = [hash: string, why: string]
const commitSession = ($: Engine, on: On) => {
  const { fill, submits } = resetSession($, on)
  const out = { stdout: '[main 1a2b3c4] Add the parser\n 2 files changed, 31 insertions(+), 4 deletions(-)\n', isError: false }
  const git = { moves: [['a', 'commit (initial): init']] as Move[], next: [] as Move[], folder: '', isRepo: true, isDown: false }
  const argvs: string[] = []
  on('session.cwd', () => ({ value: '/repo' }))
  mock.env(on, { HOME: '/home/me' })
  on('process.run', (_$, e) => {
    argvs.push(e.argv.join(' '))
    if (git.isDown) throw new Error('git: not found')
    const at = e.argv.findIndex(word => word === 'rev-parse' || word === 'log')
    const isThere = git.isRepo && e.argv.slice(1, at).filter(word => word !== '-C').join(' ') === git.folder
    const rows = e.argv[at] === 'log' ? git.moves.map(([letter, why]) => `${letter.repeat(40)} ${letter.repeat(7)} ${why}`) : git.moves.slice(0, 1).map(([letter]) => letter.repeat(40))
    return { value: { exitCode: !isThere ? 128 : rows.length === 0 ? 1 : 0, stdout: isThere ? rows.map(row => row + '\n').join('') : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', (_$, e) => {
    if (e.tool === 'Bash') git.moves = [...git.next.splice(0), ...git.moves]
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

test('a quiet commit (empty stdout) counts by HEAD, and a failed or no-op commit does not', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, git, run } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  out.stdout = ''

  git.next = [['b', 'commit: test: quiet commit']]
  expect(await run(QUIET)).toEqual([nudge(80)])

  // A commit with nothing to commit prints nothing under -q and leaves HEAD where it was.
  expect(await run(QUIET)).toBeUndefined()

  // The first commit of a repository: no HEAD before, one after.
  git.moves = []
  git.next = [['c', 'commit (initial): init']]
  expect(await run(QUIET)).toEqual([nudge(80)])

  // A command that fails can still have made its commit, such as one whose push is refused.
  out.isError = true
  git.next = [['d', 'commit: test: quiet commit']]
  expect(await run(`${QUIET} && git push`)).toEqual([nudge(80)])
  expect(await run(QUIET)).toBeUndefined()
})

test('a quiet commit counts in the folder the command commits in, and a HEAD that moved for another reason does not', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, git, run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()
  out.stdout = ''

  git.folder = '../other'
  git.next = [['b', 'commit: x']]
  expect(await run('cd ../other && git commit -q -m "x"')).toEqual([nudge(80)])
  git.next = [['c', 'commit: x']]
  expect(await run('git -C ../other commit -q -m "x"')).toEqual([nudge(80)])

  git.folder = ''
  git.next = [['d', 'checkout: moving from main to feat/commit-nudge']]
  expect(await run('git checkout -q feat/commit-nudge')).toBeUndefined()
  git.next = [['e', 'checkout: moving from feat/commit-nudge to next']]
  expect(await run('git checkout -q next && git commit -q -m "nothing to commit"')).toBeUndefined()
  git.next = [['f', 'reset: moving to HEAD~1']]
  expect(await run('git reset -q --hard HEAD~1; git log --grep commit')).toBeUndefined()
})

test('a commit command that failed and committed nothing carries no context note, and the next call does', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { fill, out, run, settle } = commitSession($, on)
  fill.percent = 30
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()
  fill.percent = 64
  Object.assign(out, { stdout: '', isError: true })
  expect(await run(QUIET)).toBeUndefined()
  out.isError = false
  expect((await run('ls'))?.[0]).toContain('context window is 64% full')
})

test('the places of a commit are the cd calls before it and its own -C, then the session folder', () => {
  expect(commitPlaces('git log')).toEqual([])
  expect(commitPlaces('cd -- /a && git commit -qm x')).toEqual([['-C', '/a'], []])
  expect(commitPlaces('git add -A && git commit -qm x')).toEqual([[]])
  expect(commitPlaces('cd /a/b && git add -A && git commit -qm x && cd /c')).toEqual([['-C', '/a/b'], []])
  expect(commitPlaces('cd "/my repo"; git -c user.name="A B" -C sub --no-pager commit -qm x')).toEqual([['-C', '/my repo', '-C', 'sub'], []])
  expect(commitPlaces('(cd ~/work/x && git commit -qm x)', '/home/me')).toEqual([['-C', '/home/me/work/x'], []])
})

test('once a reset is set, a commit in the same turn does not ask for it again', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()
  expect(await run()).toEqual([nudge(80)])
  await callReset($, { mode: 'compact', next: 'step' })
  expect(await run()).toBeUndefined()
})

test('git is read only for a command that can commit, and the summary line still counts a commit made elsewhere', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, argvs, run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()

  expect(await run('git log -1')).toBeUndefined()
  expect(await run('git commit -q -m "x"', 'a1')).toBeUndefined()
  expect(argvs).toEqual([])

  // A folder git cannot find leaves the summary line to do the work.
  expect(await run('cd "$OTHER" && git commit -m "x"')).toEqual([nudge(80)])
  out.stdout = ''
  expect(await run('cd "$OTHER" && git commit -q -m "x"')).toBeUndefined()
})

test('with no repository or no git, a commit command leaves the result as it was', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { out, git, run, settle } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await settle()
  out.stdout = ''
  git.next = [['b', 'commit: x']]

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
  git.next = [['b', 'commit: x']]
  fill.percent = 64

  expect(await run(QUIET)).toEqual([nudge(64)])
  // The turn's level fired with the nudge, so the next call carries no note. The nudge left the prompt's level alone,
  // so the next prompt still carries the note, once.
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
// The person wrote between the request and the compaction.
const LATER = 'session-meter compacted the conversation. The user may have written since you left this step. If it still applies, continue: run the tests'

test('a prompt whose hook runs before the compaction is done gets no step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'compaction', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')

  expect(submits.map(p => p.text)).toEqual(['both codes are 200', LATER])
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
  expect(submits.map(p => p.text)).toEqual(['a note from a linked session', LATER])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt dequeued after the compaction, while the /compact call is pending, gets no step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'after', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')

  expect(submits.map(p => p.text)).toEqual(['both codes are 200', LATER])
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
const startDesktop = async ($: Engine, on: On, env: Record<string, string> = { HOME: '/home/me' }, folder: { shell: string; hasRoot?: false } = { shell: '/repo' }) => {
  on('session.cwd', () => ({ value: folder.shell }))
  if (folder.hasRoot !== false) on('session.root', () => ({ value: '/repo' }))
  mock.env(on, env)
  const written: string[] = []
  on('fs.write', (_$, e) => (written.push(e.path), { value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  return written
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
  const armed: MeterResume = { alone, carried: 'session-meter compacted the conversation before this message. Its next step was: run the tests' }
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
  const { submits, engine } = resetSession($, on)
  await startDesktop($, on)

  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(submits[0]?.text).toContain('working directory /repo.')

  // A settings hook refuses the mod's own message, so the handoff goes with the person's.
  engine.refuses = origin => origin === 'plugin'
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  await $.prompt.submit(GO_ON)
  expect(submits).toHaveLength(2)
  expect(submits[1]?.text).toBe('go on')
  expect(submits[1]?.context?.join('\n')).toContain('working directory /repo.')
})

test('a message typed while the clear waits is named in the handoff, starts the count again and settles its usage note', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const held = new Map<string, unknown>([['continues', 4]])
  const { submits, running, fill } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) }, held)
  await startClear($, on)
  fill.week = 85
  await sendDuringReset($, running, release, 'also update the changelog')

  expect(submits.map(p => p.text)).toEqual(['also update the changelog', expect.stringContaining(HANDOFF.trim())])
  expect(submits[0]?.context?.join('\n')).toContain('7-day usage window is at 85%')
  expect(submits[1]?.text).toContain('the user also wrote the following')
  expect(submits[1]?.text).toContain('also update the changelog')
  expect(submits[1]?.context?.join('\n')).not.toContain('7-day usage window')
  // The person wrote, and the mod has sent one message since.
  expect(held.get('continues')).toBe(1)
})

test('a message typed right after the clear is not named as one from before it', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'after', until: new Promise<void>(resolve => (release = resolve)) })
  await startClear($, on)
  await sendDuringReset($, running, release, 'hello again')
  expect(submits.map(p => p.text)).toEqual(['hello again', expect.stringContaining(HANDOFF.trim())])
  expect(submits[1]?.text).not.toContain('hello again')
})

test('a message typed before the clear that enters the new conversation is not quoted in the handoff', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running, engine } = resetSession($, on, { at: 'after', until: new Promise<void>(resolve => (release = resolve)) })
  engine.takesBack = text => text === 'use port 4000'
  await startClear($, on)
  await $.prompt.submit({ text: 'use port 4000', ...OVER_TURN })
  const turn = endTurn($)
  await running
  await addRow($, 'use port 4000', 'prompt')
  release()
  await turn
  expect(submits.at(-1)?.text).toContain(HANDOFF.trim())
  expect(submits.at(-1)?.text).not.toContain('use port 4000')
})

test('a message refused while the clear waits does not start the count again', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const held = new Map<string, unknown>([['continues', 3]])
  const { running, engine } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) }, held)
  engine.refuses = (_origin, text) => text === 'blocked'
  await startClear($, on)
  await sendDuringReset($, running, release, 'blocked')
  expect(held.get('continues')).toBe(4)
})

test('a clear that ran and then failed to go on leaves no word in the new conversation that it did not run', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits, toasts } = resetSession($, on)
  await startDesktop($, on, undefined, { shell: '/repo', hasRoot: false })
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(toasts.at(-1)).toContain('; handoff saved to ~/.claude/handoffs/')
  await $.prompt.submit(GO_ON)
  expect(submits.at(-1)?.context?.join('\n') ?? '').not.toContain('did not run')
})

test('the path of the handoff the model reads is the path that was written, with or without a home folder', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits } = resetSession($, on)
  const written = await startDesktop($, on, {})
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(written[0]).toMatch(/^\/repo\/\.claude\/handoffs\//)
  expect(submits[0]?.text).toContain(`saved to ${written[0]}:`)
})

test('a crossed usage level shows the person one toast, both windows in one, and a full context alone shows none', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { toasts, timeouts, fill, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.prompt.submit(GO_ON)
  expect(toasts).toEqual([])

  // The other window is known too and has crossed nothing.
  fill.fiveHour = 20
  fill.week = 85
  // A refused message takes no note to the model, so there is nothing to show yet.
  engine.refuses = () => true
  await $.prompt.submit(GO_ON)
  expect(toasts).toEqual([])
  engine.refuses = () => false
  await $.prompt.submit(GO_ON)
  await $.prompt.submit(GO_ON)
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toMatch(/^7-day usage at 85%, resets in /)
  expect(timeouts).toEqual([10_000])

  fill.week = 91
  await $.prompt.submit(GO_ON)
  expect(toasts).toHaveLength(2)
  expect(toasts[1]).toContain('7-day usage at 91%')

  // Both windows cross with one message.
  fill.week = 50
  fill.fiveHour = 20
  await $.prompt.submit(GO_ON)
  fill.week = 85
  fill.fiveHour = 82
  await $.prompt.submit(GO_ON)
  expect(toasts).toHaveLength(3)
  expect(toasts[2]).toMatch(/^5-hour usage at 82%, resets in \S+ · 7-day usage at 85%, resets in /)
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

test('at the limit a clear is refused, so the person finds the conversation, and it runs once they wrote', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>([['continues', 5]])
  const { submits, runs } = resetSession($, on, undefined, held)
  await startDesktop($, on)

  const refused = await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(refused.isError).toBe(true)
  expect(refused.result).toContain('the work already continued on its own 5 times in a row')
  expect(runs).toEqual([])

  await $.prompt.submit(GO_ON)
  expect((await endReset($, { mode: 'clear', handoff: HANDOFF })).isError).toBeUndefined()
  expect(runs).toEqual(['/clear'])
  expect(submits.at(-1)?.text).toContain(HANDOFF.trim())
})

const TASK = { text: 'Background command finished', wait: false, origin: { kind: 'task-notification' } } as const
const COMPACT = { options: { contextAction: 'compact', autoOpen: false } }

test('a step that waits for the person is left by a background task or another session, and goes with the person\'s next message', COMPACT, async ($, on) => {
  const { submits } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await endReset($, { mode: 'compact', next: 'A = keep the table, B = drop it', wait: true })

  await $.prompt.submit(TASK)
  await $.prompt.submit({ text: 'a note', wait: false, origin: { kind: 'peer' } })
  for (const sent of submits) expect(sent.context?.join('\n') ?? '').not.toContain('A = keep')
  await $.prompt.submit({ text: 'B', wait: false, origin: { kind: 'composer' } })
  expect(submits[2]?.context?.join('\n')).toContain('A = keep the table, B = drop it')
})

test('with nobody there, background tasks that report do not carry the work past the limit', COMPACT, async ($, on) => {
  const { submits } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  for (let step = 1; step <= 12; step++) {
    await endReset($, { mode: 'compact', next: `step ${step}` })
    await $.prompt.submit(TASK)
  }
  const told = submits.filter(p => p.text.includes('Continue: step') || p.context?.some(c => c.includes('Its next step was')))
  expect(told.map(p => p.text)).toEqual([1, 2, 3, 4, 5].map(continuing))
})

test('a background task that runs ahead of the continue prompt carries the step and counts as an automatic continue', COMPACT, async ($, on) => {
  let release = () => {}
  const held = new Map<string, unknown>()
  const { submits, running } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) }, held)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'step 1' })
  const turn = $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  await running
  await $.prompt.submit(TASK)
  release()
  await turn

  expect(submits.map(p => p.text)).toEqual([TASK.text])
  expect(submits[0]?.context?.join('\n')).toContain('Its next step was: step 1')
  expect(held.get('continues')).toBe(1)
})

test('a step whose message was refused beneath the mod still reaches the model', COMPACT, async ($, on) => {
  let release = () => {}
  const { submits, running, engine } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) })
  engine.refuses = (_origin, text) => text === 'blocked'
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  // Refused while the continue prompt is still to come: that prompt goes out as if nothing had happened.
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'blocked')
  expect(submits.map(p => p.text)).toEqual([ALONE])

  // Refused with no prompt to follow: the step waits for the next message.
  await endReset($, { mode: 'compact', next: 'A or B', wait: true })
  expect(await $.prompt.submit({ text: 'blocked', wait: false, origin: { kind: 'composer' } })).toEqual({ drop: 'policy' })
  await $.prompt.submit(GO_ON)
  expect(submits.at(-1)?.context?.join('\n')).toContain('A or B')
})

test('when the reset did not run, the person\'s next message tells the model so and keeps its step', COMPACT, async ($, on) => {
  const { submits, compacts, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const toldNext = async () => (await $.prompt.submit(GO_ON), submits.at(-1)?.context?.join('\n') ?? '')
  const NOT_RUN = 'did not run the compact you asked for before this message'

  engine.compact = () => ({ skip: 'a hook said no' })
  await endReset($, { mode: 'compact', next: 'run the tests' })
  const vetoed = await toldNext()
  expect(vetoed).toContain(`${NOT_RUN}: a hook said no. The conversation is as it was. You left this for after it: run the tests`)
  expect(vetoed).toContain('call context_reset again')
  expect(await toldNext()).not.toContain(NOT_RUN)

  engine.compact = () => {
    throw new Error('API Error 529')
  }
  await endReset($, { mode: 'compact', next: 'run the tests' })
  expect(await toldNext()).toContain(`${NOT_RUN}: `)

  for (const reason of ['error', 'aborted'] as const) {
    await callReset($, { mode: 'compact', next: 'run the tests' })
    await $.turn.complete({ answer: '', durationMs: 1_000, isAborted: reason === 'aborted', reason, turnId: 't' })
    expect(await toldNext(), reason).toContain('You left this for after it: run the tests')
  }
  expect(compacts).toEqual([])
  expect(submits.every(p => p.text === 'go on')).toBe(true)
})

// Ends the turn that made the reset call, and what the next message of the person carries.
const endTurn = ($: Engine) => $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
const OVER_TURN = { wait: false, origin: { kind: 'composer' }, turnId: 't' } as const
// The next turn runs already, and the host then refuses to compact. It throws, which a mock cannot; the mod reads both alike.
const startNextTurn = (engine: ReturnType<typeof resetSession>['engine'], says = 'a turn is running (compacting is between turns)') => {
  engine.compact = () => ({ skip: says })
}
const endNextTurn = (engine: ReturnType<typeof resetSession>['engine']) => {
  engine.compact = () => undefined
}

test('in the terminal a message typed during the turn runs first, and the compaction follows at the end of its turn', COMPACT, async ($, on) => {
  const { submits, compacts, toasts, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await $.prompt.submit({ text: 'also fix the typo', ...OVER_TURN })
  // The message started its own turn as this one ended.
  startNextTurn(engine)
  await endTurn($)
  expect(compacts).toEqual([])
  expect(toasts.at(-1)).toBe('session-meter: another turn goes first; the compaction follows it')

  endNextTurn(engine)
  await endTurn($)
  expect(compacts).toEqual(['The work continues with: run the tests'])
  expect(submits.map(p => p.text)).toEqual(['also fix the typo', LATER])
  await $.prompt.submit(GO_ON)
  expect(submits.at(-1)?.context?.join('\n') ?? '').not.toContain('did not run')
  // The next reset starts from a clean slate.
  await endReset($, { mode: 'compact', next: 'run the tests' })
  expect(submits.at(-1)?.text).toBe(ALONE)
})

test('a reset asked for again in the turn that ran first replaces the one that waits', COMPACT, async ($, on) => {
  const { submits, compacts, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'old step' })
  startNextTurn(engine)
  await endTurn($)
  endNextTurn(engine)
  await endReset($, { mode: 'compact', next: 'new step' })
  expect(compacts).toEqual(['The work continues with: new step'])
  expect(submits.map(p => p.text)).toEqual(['session-meter compacted the conversation. Continue: new step'])
})

test('the handoff message quotes what the person wrote from the moment the handoff was being written, and nothing else', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running, engine } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) })
  await startDesktop($, on)
  // Answered by the turn that then writes the handoff.
  await $.prompt.submit({ text: 'start the work', wait: false, origin: { kind: 'composer' } })
  for await (const chunk of $.turn.step({ turnId: 't', index: 0, model: 'opus', messageCount: 2 })) void chunk
  await $.prompt.submit({ text: 'typed while it was written', ...OVER_TURN })
  await callReset($, { mode: 'clear', handoff: HANDOFF }, 1)
  engine.refuses = (_origin, text) => text === 'refused'
  const turn = endTurn($)
  await running
  await $.prompt.submit({ text: 'typed while it waited', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'refused', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'from another session', wait: false, origin: { kind: 'peer' } })
  release()
  await turn

  const text = submits.at(-1)?.text ?? ''
  expect(text).toContain('files for what it changed:\ntyped while it was written\ntyped while it waited')
  for (const other of ['start the work', 'refused', 'from another session']) expect(text).not.toContain(other)
})

test('a message of an earlier turn does not soften the next step', COMPACT, async ($, on) => {
  const { submits, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.prompt.submit({ text: 'typed over an earlier turn', ...OVER_TURN })
  await endReset($, { mode: 'compact', next: 'run the tests' })
  expect(submits.at(-1)?.text).toBe(ALONE)
  // Neither does one of this turn that a hook refused.
  engine.refuses = (_origin, text) => text === 'blocked'
  await $.prompt.submit({ text: 'blocked', ...OVER_TURN })
  await callReset($, { mode: 'compact', next: 'run the tests' }, 1)
  await endTurn($)
  expect(submits.at(-1)?.text).toBe(ALONE)
})

test('a message the person took back from the queue is not quoted in the handoff', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits, engine } = resetSession($, on)
  engine.takesBack = text => text === 'delete the old branch'
  await startDesktop($, on)
  await callReset($, { mode: 'clear', handoff: HANDOFF })
  await $.prompt.submit({ text: 'delete the old branch', ...OVER_TURN })
  await $.prompt.submit({ text: 'use port 4000', ...OVER_TURN })
  await endTurn($)
  expect(submits.at(-1)?.text).toContain('for what it changed:\nuse port 4000')
  expect(submits.at(-1)?.text).not.toContain('delete the old branch')
})

test('a message read after a /clear is quoted in the next handoff, while a reset from before the /clear never ran', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits, engine } = resetSession($, on)
  await startDesktop($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  startNextTurn(engine)
  await endTurn($)
  await $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
  endNextTurn(engine)
  await callReset($, { mode: 'nothing yet' })
  await $.prompt.submit({ text: 'use port 4000', ...OVER_TURN })
  await callReset($, { mode: 'clear', handoff: HANDOFF }, 1)
  await endTurn($)
  expect(submits.at(-1)?.text).toContain('for what it changed:\nuse port 4000')
})

test('a compaction that fails, or that the person stops, is told to the model and not tried again', COMPACT, async ($, on) => {
  const { submits, compacts, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  engine.compact = () => ({ skip: 'Compaction canceled' })
  await endReset($, { mode: 'compact', next: 'run the tests' })
  engine.compact = () => undefined
  await $.prompt.submit(GO_ON)
  expect(submits[0]?.context?.join('\n')).toContain('did not run the compact you asked for before this message: Compaction canceled. The')
  await endTurn($)
  expect(compacts).toEqual([])
})

test('every way the host says that another turn came first defers the compaction', COMPACT, async ($, on) => {
  const { compacts, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  for (const says of ['a turn is running (compacting is between turns)', 'a turn is in flight; the conversation compacts between turns', 'a newer turn began before the compaction could be applied']) {
    startNextTurn(engine, says)
    await endReset($, { mode: 'compact', next: says })
    endNextTurn(engine)
    await endTurn($)
    expect(compacts.at(-1)).toBe(`The work continues with: ${says}`)
  }
})

test('a reset asked for in the turn that took the step along runs, while the continue prompt of the first still waits', COMPACT, async ($, on) => {
  let release = () => {}
  const { submits, compacts, running } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'step 1' })
  const first = endTurn($)
  await running
  await $.prompt.submit(GO_ON)
  const again = await endReset($, { mode: 'compact', next: 'step 2' })
  expect(again.isError).toBeUndefined()
  release()
  await first
  expect(compacts).toEqual(['The work continues with: step 1', 'The work continues with: step 2'])
  expect(submits.map(p => p.text)).toEqual(['go on', continuing(2)])
})

test('a step message that is out of date leaves the step of the reset after it alone', COMPACT, async ($, on) => {
  const held = new Map<string, unknown>()
  let releaseFirst = () => {}
  let releaseSecond = () => {}
  const { submits, running } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (releaseFirst = resolve)), then: new Promise<void>(resolve => (releaseSecond = resolve)) }, held)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'step 1' })
  const first = endTurn($)
  await running
  await $.prompt.submit(GO_ON)
  await callReset($, { mode: 'compact', next: 'step 2' })
  const second = endTurn($)
  // Any call to the engine gives the second reset time to store its step.
  for (let i = 0; i < 100 && (held.get('resume') as MeterResume | null)?.alone !== continuing(2); i++) await addRow($, 'anything', 'queue')
  releaseFirst()
  await first
  releaseSecond()
  await second
  expect(submits.map(p => p.text)).toEqual(['go on', continuing(2)])
})

test('a /clear the person typed ends the reset, whenever it runs', COMPACT, async ($, on) => {
  const held = new Map<string, unknown>()
  const { submits, compacts, toasts, engine } = resetSession($, on, undefined, held)
  const clear = () => $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  // Before the compaction. A write on its way can still land in the new conversation.
  await callReset($, { mode: 'compact', next: 'old step' })
  const job = held.get('pending')
  await clear()
  held.set('pending', job)
  await endTurn($)
  expect(compacts).toEqual([])

  // During it: whether it then fails or not, the new conversation hears nothing.
  for (const result of [undefined, { skip: 'a turn is running' }, { skip: 'API Error' }]) {
    await callReset($, { mode: 'compact', next: 'old step' })
    const turn = new Promise<void>(resolve => (engine.compact = () => (void clear().then(() => resolve()), result)))
    await Promise.all([endTurn($), turn])
    engine.compact = () => undefined
    expect(held.get('pending') ?? null).toBeNull()
    await $.prompt.submit(GO_ON)
    expect(submits.at(-1)?.context?.join('\n') ?? '').not.toContain('old step')
  }
  expect(submits.every(p => p.text === 'go on')).toBe(true)
  expect(toasts.some(t => t.includes('skipped'))).toBe(false)
})

test('a step whose conversation was cleared ahead of it is dropped', COMPACT, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  const turn = endTurn($)
  await running
  await $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
  release()
  await turn
  expect(submits).toEqual([])
  await $.prompt.submit(GO_ON)
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('when the conversation was compacted before the turn ended, the step goes on without a second compaction', COMPACT, async ($, on) => {
  const { submits, compacts, toasts, fill } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  fill.percent = 12
  await endTurn($)
  expect(compacts).toEqual([])
  expect(toasts).toEqual([])
  expect(submits.map(p => p.text)).toEqual(['The conversation was compacted. Continue: run the tests'])
})

test('a reset that waited at the limit goes on alone once the person has written', COMPACT, async ($, on) => {
  const held = new Map<string, unknown>([['continues', 5]])
  const { submits, engine } = resetSession($, on, undefined, held)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await $.prompt.submit({ text: 'go on', ...OVER_TURN })
  startNextTurn(engine)
  await endTurn($)
  endNextTurn(engine)
  await endTurn($)
  expect(submits.map(p => p.text)).toEqual(['go on', LATER])
})

const stopTurn = ($: Engine) => $.turn.complete({ answer: '', durationMs: 1_000, isAborted: true, reason: 'aborted', turnId: 't' })
const runStep = async ($: Engine) => {
  for await (const chunk of $.turn.step({ turnId: 't', index: 0, model: 'opus', messageCount: 2 })) void chunk
}

test('in the terminal, what a prompt carried goes with the next one when Esc took the prompt back, and only then', COMPACT, async ($, on) => {
  const { submits, fill, step, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  fill.week = 85
  await endReset($, { mode: 'compact', next: 'A or B', wait: true })
  const carries = async () => {
    await $.prompt.submit(GO_ON)
    const text = submits.at(-1)?.context?.join('\n') ?? ''
    return ['A or B', '7-day usage window is at 85%', 'context window is 80% full'].filter(part => text.includes(part)).length
  }
  expect(await carries()).toBe(3)
  // A message typed over the turn does not take its place.
  await $.prompt.submit({ text: 'one more thing', ...OVER_TURN })
  await stopTurn($)
  engine.takesPromptBack = true
  expect(await carries()).toBe(3)
  // Thinking is no answer yet.
  step.text = ''
  await runStep($)
  await stopTurn($)
  expect(await carries()).toBe(3)
  // Text stood in the input box, so the prompt stayed in the conversation, and so did what came with it.
  await stopTurn($)
  engine.takesPromptBack = false
  expect(await carries()).toBe(0)
})

test('what came back with a stopped prompt goes with one prompt only', COMPACT, async ($, on) => {
  const { submits, fill, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  fill.week = 85
  await $.prompt.submit(GO_ON)
  await stopTurn($)
  engine.takesPromptBack = true
  await $.prompt.submit(GO_ON)
  await $.prompt.submit(GO_ON)
  expect(submits.map(p => p.context?.length ?? 0)).toEqual([1, 1, 0])
})

test('a prompt stopped after the first text of the answer carried its notes for good', COMPACT, async ($, on) => {
  const { submits, fill, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  fill.week = 85
  await $.prompt.submit(GO_ON)
  await runStep($)
  await stopTurn($)
  engine.takesPromptBack = true
  await $.prompt.submit(GO_ON)
  expect(submits.map(p => p.context?.length ?? 0)).toEqual([1, 0])
})

test('a step whose prompt was stopped before a /clear does not go into the next conversation', COMPACT, async ($, on) => {
  const { submits } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await endReset($, { mode: 'compact', next: 'A or B', wait: true })
  await $.prompt.submit(GO_ON)
  expect(submits.at(-1)?.context?.join('\n')).toContain('A or B')
  await stopTurn($)
  await $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
  await $.prompt.submit(GO_ON)
  expect(submits.at(-1)?.context?.join('\n') ?? '').not.toContain('A or B')
})

test('a prompt whose turn failed, or that the desktop app stopped, stays in the conversation with what it carried', COMPACT, async ($, on) => {
  const { submits, fill } = resetSession($, on)
  fill.week = 85
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.prompt.submit(GO_ON)
  await $.turn.complete({ answer: '', durationMs: 1_000, isAborted: false, reason: 'error', turnId: 't' })
  await $.prompt.submit(GO_ON)
  expect(submits.map(p => p.context?.length ?? 0)).toEqual([1, 0])

  fill.week = 91
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.prompt.submit(GO_ON)
  await $.turn.complete({ answer: '', durationMs: 1_000, isAborted: true, reason: 'aborted', turnId: 't' })
  await $.prompt.submit(GO_ON)
  expect(submits.map(p => p.context?.length ?? 0)).toEqual([1, 0, 1, 0])
})

test('a note whose prompt was refused beneath goes with the next one', COMPACT, async ($, on) => {
  const { submits, engine, fill } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  fill.week = 85
  engine.refuses = () => true
  await $.prompt.submit(GO_ON)
  engine.refuses = () => false
  await $.prompt.submit(GO_ON)
  expect(submits[0]?.context?.join('\n')).toContain('7-day usage window is at 85%')
  expect(submits[0]?.context?.join('\n')).toContain('context window is 80% full')
})

test('after a clear the message names the project folder, and the folder the shell was in when that is another one', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits } = resetSession($, on)
  await startDesktop($, on, { HOME: '/home/me' }, { shell: '/repo/web' })
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(submits[0]?.text).toContain('The work goes on in the working directory /repo. The old conversation last worked in /repo/web. Its handoff')
})

test('a queued /compact or /clear that failed is not taken for one that ran', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  const { submits, toasts, engine } = resetSession($, on)
  await startDesktop($, on)
  engine.fails = 'Error during compaction: API Error 529'
  await endReset($, { mode: 'compact', next: 'run the tests' })
  expect(submits).toEqual([])
  expect(toasts.at(-1)).toBe('session-meter: compaction skipped: Error during compaction: API Error 529')
  await $.prompt.submit(GO_ON)
  expect(submits[0]?.context?.join('\n')).toContain('did not run the compact you asked for before this message: Error during compaction: API Error 529. The conversation is as it was. You left this for after it: run the tests')

  engine.fails = 'Not now'
  await endReset($, { mode: 'clear', handoff: HANDOFF })
  expect(submits).toHaveLength(1)
  expect(toasts.at(-1)).toContain('session-meter: clear failed: Error: Not now; handoff saved to')
  await $.prompt.submit(GO_ON)
  expect(submits[1]?.context?.join('\n')).toContain('did not run the clear you asked for')
})

test('while a queued reset waits behind another turn, a second call is told so and does not compact twice', COMPACT, async ($, on) => {
  let release = () => {}
  const { submits, running, runs } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  const turn = endTurn($)
  await running
  await $.prompt.submit(TASK)
  const again = await endReset($, { mode: 'compact', next: 'another step' })
  expect(again.isError).toBe(true)
  expect(again.result).toContain('Already set: the compact you asked for before runs when this turn ends')
  release()
  await turn
  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual([TASK.text, ALONE])
})

test('what several resets left for the person all goes with the next message, the last three at most', COMPACT, async ($, on) => {
  const { submits } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  for (const next of ['note 1', 'note 2', 'note 3', 'note 4']) await endReset($, { mode: 'compact', next, wait: true })
  // A step that goes on alone in between does not take their place, nor them along.
  await endReset($, { mode: 'compact', next: 'run the tests' })
  expect(submits.map(p => p.text)).toEqual([ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('note 4')

  await $.prompt.submit(GO_ON)
  const carried = submits[1]?.context?.join('\n') ?? ''
  for (const kept of ['note 2', 'note 3', 'note 4']) expect(carried).toContain(kept)
  expect(carried).not.toContain('note 1')
  await $.prompt.submit(GO_ON)
  expect(submits[2]?.context?.join('\n') ?? '').not.toContain('note 4')
})

test('word that a reset did not run is dropped once a compaction has run since', COMPACT, async ($, on) => {
  const { submits, fill, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const skipOnce = async () => {
    engine.compact = () => ({ skip: 'a hook said no' })
    await endReset($, { mode: 'compact', next: 'run the tests' })
    engine.compact = () => undefined
  }
  // The mod's own compaction, with the context still over the level after it.
  await skipOnce()
  await endReset($, { mode: 'compact', next: 'A or B', wait: true })
  await $.prompt.submit(GO_ON)
  expect(submits[0]?.context?.join('\n')).toContain('A or B')
  expect(submits[0]?.context?.join('\n')).not.toContain('did not run')

  // Any other compaction shows in the context.
  await skipOnce()
  fill.percent = 20
  await $.prompt.submit(GO_ON)
  expect(submits[1]?.context?.join('\n') ?? '').not.toContain('did not run')
})

test('a message a hook refused neither starts the count again nor takes what waits', COMPACT, async ($, on) => {
  const held = new Map<string, unknown>([['continues', 5]])
  const { submits, engine } = resetSession($, on, undefined, held)
  engine.refuses = (_origin, text) => text === 'blocked'
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await endReset($, { mode: 'compact', next: 'step 6' })
  await $.prompt.submit({ text: 'blocked', wait: false, origin: { kind: 'composer' } })
  expect(held.get('continues')).toBe(5)
  await $.prompt.submit(GO_ON)
  expect(held.get('continues')).toBe(0)
  expect(submits[0]?.context?.join('\n')).toContain('Its next step was: step 6')
})

test('a step whose own prompt is refused or cannot be sent goes with the person\'s next message', COMPACT, async ($, on) => {
  const { submits, engine } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const ways: ((origin: string) => boolean)[] = [
    origin => origin === 'plugin',
    origin => {
      if (origin === 'plugin') throw new Error('the queue is full')
      return false
    },
  ]
  for (const refuses of ways) {
    engine.refuses = refuses
    await endReset($, { mode: 'compact', next: 'run the tests' })
    engine.refuses = () => false
    await $.prompt.submit(GO_ON)
    expect(submits.at(-1)?.text).toBe('go on')
    expect(submits.at(-1)?.context?.filter(c => c.includes('Its next step was: run the tests'))).toHaveLength(1)
    await $.prompt.submit(GO_ON)
    expect(submits.at(-1)?.context?.join('\n') ?? '').not.toContain('run the tests')
  }
})

test('a turn the person stopped and one that failed are told apart', COMPACT, async ($, on) => {
  const { submits } = resetSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  for (const [reason, why] of [['aborted', 'the user stopped the turn'], ['error', 'the turn ended in an error']] as const) {
    await callReset($, { mode: 'compact', next: 'run the tests' })
    await $.turn.complete({ answer: '', durationMs: 1_000, isAborted: reason === 'aborted', reason, turnId: 't' })
    await $.prompt.submit(GO_ON)
    expect(submits.at(-1)?.context?.join('\n')).toContain(why)
  }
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
