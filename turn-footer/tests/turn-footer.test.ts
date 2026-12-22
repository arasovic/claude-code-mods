import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { clock, summary, tokens } from '../hooks/register'

test('duration and token formats', () => {
  expect(clock(3_400)).toBe('3s')
  expect(clock(64_000)).toBe('1m 4s')
  expect(clock(3_900_000)).toBe('1h 5m')
  expect(tokens(82_400)).toBe('82.4k')
  expect(tokens(950)).toBe('950')
})

test('summary skips empty parts and flags failures and a cold cache', () => {
  const s = { tools: 1, failed: 1, requests: 3, agents: ['a1', 'a2'], input: 100_000, cached: 10_000, output: 4_000 }
  expect(summary(s).map(p => p.t)).toEqual(['1 tool', '1 failed', '2 agents', '3 requests', '100k in  4.0k out', 'cache 10%'])
  expect(summary(s).find(p => p.t === 'cache 10%')?.c).toBe('error')
  expect(summary({ tools: 0, failed: 0, requests: 1, agents: [], input: 1000, cached: 960, output: 20 }).map(p => p.t)).toEqual(['1 request', '1.0k in  20 out', 'cache 96%'])
})

test('the summary line is indented by padding, which every surface draws two cells wide', async ($, on) => {
  const stats = { tools: 1, failed: 0, requests: 2, agents: [], input: 10_000, cached: 9_000, output: 500 }
  // Beneath the plugin the test stands for the engine's own line.
  on('ui.render', { component: 'TurnDuration' }, () => ({ type: 'Text', children: ['Baked for 4s'] }))
  on('state.get', { plugin: 'turn-footer', key: 'lines' }, async () => ({ value: { value: [{ row: 'r1', stats }], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'turn-footer', surface: 'desktop', component: 'TurnDuration', requestId: 'r1', props: { word: 'Baked', durationMs: 4_000 } })
  const texts = (await ui.findAll({ type: 'Text' })).map(r => r.text)
  const pad = (await ui.findAll({ type: 'Box' })).find(b => b.props.paddingLeft === 2)
  await ui.unmount()
  expect(pad?.text).toContain('1 tool')
  expect(texts.some(t => /^ +$/.test(t))).toBe(false)
})

type Stats = { tools: number; failed: number; requests: number; agents: string[]; input: number; cached: number; output: number }
const NONE: Stats = { tools: 0, failed: 0, requests: 0, agents: [], input: 0, cached: 0, output: 0 }
const TYPICAL: Stats = { ...NONE, tools: 12, requests: 5, input: 82_400, cached: 79_100, output: 4_000 }
const BUSY: Stats = { tools: 3, failed: 1, requests: 2, agents: ['a1'], input: 10_000, cached: 1_000, output: 500 }
const FULL: Stats = { tools: 12, failed: 2, requests: 5, agents: ['a1', 'a2'], input: 82_400, cached: 79_100, output: 4_000 }

// The plugin's stored stats: the running turn's, and those of the turn that finished last.
const shelf = (on: On) => {
  const held = { live: NONE, last: NONE }
  on('state.get', { plugin: 'turn-footer', key: 'live' }, async () => ({ value: { value: held.live, version: 1 } }))
  on('state.get', { plugin: 'turn-footer', key: 'last' }, async () => ({ value: { value: held.last, version: 1 } }))
  return held
}

// The cell as a surface draws it: its parts (the dots between them left out), the width of each row, and whether the engine's own drawing stays.
const draw = async ($: Engine, surface: 'terminal' | 'desktop', maxColumns: number, isWorking = false) => {
  const ui = await $.ui.mount({ plugin: 'turn-footer', surface, component: 'BesidePrompt', props: { maxColumns, floatRows: 0, floatColumns: 0, isWorking, view: {} } })
  const kept = await ui.keepsBeneath()
  const parts = (await ui.findAll({ type: 'Text' })).filter(t => t.text !== '·')
  const rows = (await ui.findAll({ type: 'Box' })).filter(b => /^\d$/.test(b.key ?? '')).map(b => b.props.width)
  await ui.unmount()
  return { kept, parts, texts: parts.map(t => t.text), rows }
}

test('the desktop draws the last finished turn beside the message box, in the tones of the summary line', async ($, on) => {
  // Every part, as small as it gets, so all six fit the cell's three rows.
  const small: Stats = { tools: 1, failed: 1, requests: 1, agents: ['a1'], input: 1_000, cached: 50, output: 20 }
  shelf(on).last = small
  const cell = await draw($, 'desktop', 40)
  expect(cell.kept).toBe(false)
  expect(cell.texts).toEqual(['1 tool', '1 failed', '1 agent', '1 request', '1.0k in  20 out', 'cache 5%'])
  const tone = (text: string) => cell.parts.find(t => t.text === text)?.props.color
  expect(tone('1 failed')).toBe('error')
  expect(tone('cache 5%')).toBe('error')
  expect(tone('1 tool')).toBeUndefined()
})

test('while a turn runs the cell shows its live stats, not the last finished turn', async ($, on) => {
  const held = shelf(on)
  held.last = TYPICAL
  held.live = BUSY
  const running = (await draw($, 'desktop', 40, true)).texts
  expect(running).toContain('1 failed')
  expect(running).not.toContain('12 tools')
  expect((await draw($, 'desktop', 40)).texts).toContain('12 tools')
})

test('the cell stays out until a turn has stats', async ($, on) => {
  shelf(on)
  expect((await draw($, 'desktop', 40)).kept).toBe(true)
  expect((await draw($, 'desktop', 40, true)).kept).toBe(true)
})

test('the terminal keeps its summary line and passes the site', async ($, on) => {
  const held = shelf(on)
  held.last = TYPICAL
  held.live = BUSY
  for (const isWorking of [false, true]) {
    const cell = await draw($, 'terminal', 40, isWorking)
    expect(cell.kept).toBe(true)
    expect(cell.texts).toEqual([])
  }
})

test('a narrow cell drops the lowest parts first and passes when nothing fits', async ($, on) => {
  shelf(on).last = FULL
  // At the cap the six parts need four rows: the agents go first, then the requests.
  expect((await draw($, 'desktop', 40)).texts).toEqual(['12 tools', '2 failed', '82.4k in  4.0k out', 'cache 96%'])
  // Five parts fit this width but need five rows: the agents go first, then the requests.
  expect((await draw($, 'desktop', 14)).texts).toEqual(['12 tools', '2 failed', 'cache 96%'])
  // The requests, the tokens and the cache rate are wider than this cell, so the parts left take a row each.
  expect((await draw($, 'desktop', 8)).texts).toEqual(['12 tools', '2 failed', '2 agents'])
  for (const columns of [5, 0]) {
    const cell = await draw($, 'desktop', columns)
    expect(cell.kept).toBe(true)
    expect(cell.texts).toEqual([])
  }
})

test('the cell takes the same width for a short summary and a long one', async ($, on) => {
  const held = shelf(on)
  held.last = { ...NONE, tools: 1 }
  const short = await draw($, 'desktop', 60)
  held.last = BUSY
  const long = await draw($, 'desktop', 60)
  expect(short.rows).toEqual([26])
  expect(long.rows).toEqual([26, 26, 26])
  // A cell with less room than the cap takes all of it, whatever the summary.
  expect((await draw($, 'desktop', 20)).rows).toEqual([20, 20, 20])
})
// The counting hooks themselves, with a turn beneath them that stands for Claude Code. Every request costs the same.
const session = ($: Engine, on: On) => {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, model: 'm' }
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('agent.spawn', (_$, e) => ({ model: 'm', agentId: e.prompt }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('ui.render', { component: 'TurnDuration' }, () => ({ type: 'Text', children: ['the engine line'] }))
  on('tool.call', () => ({ result: 'ran' }) as never)
  on('clock.now', () => ({ value: 0 }))
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage }
  })
  return {
    begin: (turnId: string, agentId?: string) => $.turn.start({ text: 'go', turnId, agentId }),
    request: async (agentId?: string) => {
      const step = $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, agentId })
      while (!(await step.next()).done);
    },
    read: async (times: number, agentId?: string) => {
      for (let i = 0; i < times; i++) await $.tool.call({ tool: 'Read', file_path: '/x', agentId } as never)
    },
    end: (turnId: string, agentId?: string) => $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId, agentId, reason: 'answer' }),
    // The row of the line that closes a turn, or of another notice.
    append: (uuid: string, agentId?: string, name = 'turn_duration') =>
      $.session.append({ message: { type: 'system', name, content: [] }, door: 'notice', origin: { kind: 'engine' }, uuid, agentId }),
    // The summary under the line of a row, whatever time that line shows.
    under: async (row: string, durationMs = 1_000) => {
      const ui = await $.ui.mount({ plugin: 'turn-footer', surface: 'terminal', component: 'TurnDuration', requestId: row, props: { word: 'Baked', durationMs } })
      const box = (await ui.findAll({ type: 'Box' })).find(b => b.props.paddingLeft === 2)
      await ui.unmount()
      return box?.text
    },
  }
}

test('a turn that a background agent\'s report opens has its own summary, though its line shows a longer time', async ($, on) => {
  const { begin, request, read, end, append, under } = session($, on)
  await begin('t1')
  await read(1)
  await request()
  await begin('s1', 'a1')
  await end('t1')
  await append('r1')
  await request('a1')
  await end('s1', 'a1')

  await begin('t2')
  await request()
  await request()
  await end('t2')
  await append('r2')
  // Claude Code counts this line from the prompt that started the agent.
  expect(await under('r2', 21_155)).toBe('2 requests  ·  220 in  10 out  ·  cache 91%')
  expect(await under('r1')).toBe('1 tool  ·  1 request  ·  110 in  5 out  ·  cache 91%')
})

test('turns of the same length keep their own summaries, whichever comes first, the row or the end of the turn', async ($, on) => {
  const { begin, read, end, append, under } = session($, on)
  await begin('t1')
  await read(1)
  await end('t1')
  await append('r1')
  await begin('t2')
  await read(2)
  await append('r2')
  await end('t2')
  expect(await under('r1')).toBe('1 tool')
  expect(await under('r2')).toBe('2 tools')
})

test('a line of an agent, of an earlier session or of another notice has no summary', async ($, on) => {
  const { begin, read, end, append, under } = session($, on)
  await begin('t1')
  await read(1)
  await append('agent', 'a1')
  await append('other', undefined, 'local_command')
  await end('t1')
  await append('r1')
  expect(await under('r1')).toBe('1 tool')
  for (const row of ['agent', 'other', 'earlier']) expect(await under(row)).toBeUndefined()
})

test('an agent that starts between the end of a turn and its line leaves the summary alone', async ($, on) => {
  const { begin, request, read, end, append, under } = session($, on)
  await begin('t1')
  await read(1)
  await end('t1')
  await begin('s1', 'a1')
  await request('a1')
  await append('r1')
  expect(await under('r1')).toBe('1 tool')
})

test('a line that comes while the mod handles the end of the turn has that turn\'s summary', async ($, on) => {
  const { begin, read, end, append, under } = session($, on)
  let during: (() => Promise<unknown>) | undefined
  const once = async () => {
    const act = during
    during = undefined
    await act?.()
  }
  on('state.set', { plugin: 'turn-footer', key: 'opener' }, async (_$, e, next) => {
    const result = await next(e)
    await once()
    return result
  })
  await begin('t1')
  await read(1)
  await end('t1')
  await append('r1')
  await begin('t2')
  await read(2)
  during = () => append('r2')
  await end('t2')
  expect(during).toBeUndefined()
  expect(await under('r2')).toBe('2 tools')
})

test('a turn that ends while the mod handles its line keeps its summary, also when an agent starts at once', async ($, on) => {
  const { begin, read, end, append, under } = session($, on)
  let during: (() => Promise<unknown>) | undefined
  on('state.get', { plugin: 'turn-footer', key: 'live' }, async (_$, e, next) => {
    const act = during
    during = undefined
    await act?.()
    return next(e)
  })
  await begin('t1')
  await read(1)
  during = async () => {
    await end('t1')
    await begin('s1', 'a1')
  }
  await append('r1')
  expect(during).toBeUndefined()
  expect(await under('r1')).toBe('1 tool')
})

test('a main turn that starts while a forked skill starts or ends keeps its own counts', async ($, on) => {
  const { begin, request, read, end, append, under } = session($, on)
  let during: (() => Promise<unknown>) | undefined
  // The main turn starts right after the mod has read who holds the running turn.
  on('state.get', { plugin: 'turn-footer', key: 'opener' }, async (_$, e, next) => {
    const result = await next(e)
    const act = during
    during = undefined
    await act?.()
    return result
  })
  await begin('t1')
  await read(3)
  await end('t1')
  await append('r1')

  await begin('f1', 'f1')
  during = () => begin('t2')
  await end('f1', 'f1')
  // A request, for a tool call of the main thread takes the place back.
  await request()
  await append('r2')
  await end('t2')
  expect(await under('r2')).toBe('1 request  ·  110 in  5 out  ·  cache 91%')

  during = () => begin('t3')
  await begin('f2', 'f2')
  await request()
  await request()
  await append('r3')
  await end('t3')
  expect(await under('r3')).toBe('2 requests  ·  220 in  10 out  ·  cache 91%')
})

test('a subagent that starts inside a turn adds to its counts', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  await begin('t1')
  await request()
  await read(3)
  await begin('s1', 'a1')
  await request('a1')
  await read(1, 'a1')
  await end('s1', 'a1')
  const all = ['4 tools', '1 agent', '2 requests', '220 in  10 out', 'cache 91%']
  expect((await draw($, 'desktop', 40, true)).texts).toEqual(all)
  await end('t1')
  expect((await draw($, 'desktop', 40)).texts).toEqual(all)

  // The next turn starts from nothing.
  await begin('t2')
  await request()
  await end('t2')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['1 request', '110 in  5 out', 'cache 91%'])
})

test('a background agent that runs on into the next turn is not counted there', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  await begin('t1')
  await request()
  await begin('s1', 'a1')
  await request('a1')
  await end('t1')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['1 agent', '2 requests', '220 in  10 out', 'cache 91%'])

  await begin('t2')
  await request()
  await read(5, 'a1')
  await request('a1')
  await end('t2')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['1 request', '110 in  5 out', 'cache 91%'])

  // Resumed in a later turn, it is work of that turn.
  await begin('t3')
  await begin('s2', 'a1')
  await read(2, 'a1')
  await end('t3')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['2 tools'])
})

test('an agent started by a background agent of an earlier turn is not counted in the running one', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  // The spawn answers with the child's id, which is the prompt here. On the host that comes while the hooks on the child's turn.start still run.
  const answer = (id: string, parentAgentId?: string) => $.agent.spawn({ prompt: id, parentAgentId } as never)
  const spawn = async (id: string, parentAgentId?: string) => void (await begin(id, id), await answer(id, parentAgentId))
  await begin('t1')
  await spawn('a1')
  await request('a1')
  await end('t1')

  await begin('t2')
  await request()
  await spawn('a2', 'a1')
  await answer('a3', 'a2')
  await begin('a3', 'a3')
  for (const id of ['a2', 'a3']) {
    await read(3, id)
    await request(id)
  }
  expect((await draw($, 'desktop', 40, true)).texts).toEqual(['1 request', '110 in  5 out', 'cache 91%'])
  // One that the running turn starts still counts there, with its own child.
  await spawn('b1')
  await spawn('b2', 'b1')
  await read(1, 'b2')
  await end('t2')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['1 tool', '1 request', '110 in  5 out', 'cache 91%'])

  // Resumed by the main thread, it is work of that turn.
  await begin('t3')
  await spawn('a2')
  await read(2, 'a2')
  await end('t3')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['2 tools'])
})

test('with no main turn yet, as after a /clear, each typed forked skill counts from zero', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  for (const fork of ['f1', 'f2']) {
    await begin(fork, fork)
    await request(fork)
    await read(2, fork)
    expect((await draw($, 'desktop', 40, true)).texts).toEqual(['2 tools', '1 agent', '1 request', '110 in  5 out', 'cache 91%'])
    await end(fork, fork)
  }
})

test('an agent whose start the mod did not hear counts only in the turn it is first heard in', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  // The mod was loaded again while the agent ran.
  await begin('t1')
  await request('a1')
  await end('t1')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['1 agent', '1 request', '110 in  5 out', 'cache 91%'])

  await begin('t2')
  await request()
  await read(5, 'a1')
  await request('a1')
  await end('t2')
  expect((await draw($, 'desktop', 40)).texts).toEqual(['1 request', '110 in  5 out', 'cache 91%'])
})

test('a forked skill that the person types counts from zero, with the agents it starts', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  await begin('t1')
  await read(3)
  await end('t1')
  for (const fork of ['f1', 'f2']) {
    await begin(fork, fork)
    await request(fork)
    await begin(`${fork}-s`, `${fork}-a`)
    await read(2, `${fork}-a`)
    await end(`${fork}-s`, `${fork}-a`)
    await read(1, fork)
    expect((await draw($, 'desktop', 40, true)).texts).toEqual(['3 tools', '1 agent', '1 request', '110 in  5 out', 'cache 91%'])
    await end(fork, fork)
  }
  // Its end is no finished turn.
  expect((await draw($, 'desktop', 40)).texts).toEqual(['3 tools'])
})

test('an agent that starts and ends inside a turn neither resets nor finishes it, also right after a reload', async ($, on) => {
  const { begin, request, read, end } = session($, on)
  // No turn.start of the running main turn: the mod was loaded inside it.
  await read(3)
  await begin('s1', 'a1')
  await request('a1')
  await end('s1', 'a1')
  await begin('s2', 'a2')
  await request('a2')
  const all = ['3 tools', '2 agents', '2 requests', '220 in  10 out', 'cache 91%']
  expect((await draw($, 'desktop', 40, true)).texts).toEqual(all)
  expect((await draw($, 'desktop', 40)).kept).toBe(true)
  await end('t1')
  expect((await draw($, 'desktop', 40)).texts).toEqual(all)
})
