import { expect, mock, test, type TestBody } from 'claude-code/testing'
import type { PromptOrigin, SessionPromptCache, TurnUsage } from 'claude-code'

import { cacheStatus, missCauses } from '../hooks/register'

const BAND = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} }
const MIN = 60_000
const LIFETIME = { '5m': 5 * MIN, '1h': 60 * MIN }
const HIT: TurnUsage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, model: 'opus' }
const WRITE: TurnUsage = { ...HIT, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000 }
// The start of the prompt still read from the cache, the rest written again.
const PARTIAL: TurnUsage = { ...HIT, cache_read_input_tokens: 300, cache_creation_input_tokens: 1000 }
const MOSTLY_READ: TurnUsage = { ...HIT, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300 }

const warm = (expiresAt: number, ttl: SessionPromptCache['ttl'] = '5m'): SessionPromptCache => ({ isWarm: true, expiresAt, ttl })

test('the status counts down and turns yellow in the last fifth of the lifetime, for either lifetime', () => {
  expect(cacheStatus(0, undefined)).toBeUndefined()
  expect(cacheStatus(1_000, warm(5 * MIN))).toMatchObject({ tone: 'success', value: '4:59' })
  expect(cacheStatus(239_000, warm(5 * MIN))).toMatchObject({ tone: 'success', value: '1:01' })
  expect(cacheStatus(240_000, warm(5 * MIN))).toMatchObject({ tone: 'warning', value: '1:00', hint: 'send soon' })
  expect(cacheStatus(1_000, warm(60 * MIN, '1h'))).toMatchObject({ tone: 'success', value: '59:59' })
  expect(cacheStatus(2_879_000, warm(60 * MIN, '1h'))).toMatchObject({ tone: 'success', value: '12:01' })
  expect(cacheStatus(2_880_000, warm(60 * MIN, '1h'))).toMatchObject({ tone: 'warning', value: '12:00', hint: 'send soon' })
})

test('a cold cache names the tokens the next message writes, when Claude Code says how many', () => {
  expect(cacheStatus(1, { ...warm(0), recacheTokens: 182_400 })).toEqual({ tone: 'error', value: 'cold', hint: 'next message re-writes 182k tokens' })
  expect(cacheStatus(1, { ...warm(0), recacheTokens: 800 })?.hint).toBe('next message re-writes 800 tokens')
  expect(cacheStatus(1, warm(0))?.hint).toBeUndefined()
  // Nothing is cached after a response that wrote nothing: cold, whatever the clock says.
  expect(cacheStatus(1, { isWarm: false, ttl: '5m' })).toMatchObject({ tone: 'error', value: 'cold' })
})

test('the miss causes read plainly, without the unknown one', () => {
  expect(missCauses(undefined)).toBeUndefined()
  expect(missCauses(['unknown'])).toBeUndefined()
  expect(missCauses(['unknown', 'model_changed', 'fast_mode_changed'])).toBe('model changed, fast mode changed')
  expect(missCauses(['cache_scope_or_ttl_changed', 'betas_changed', 'ttl_expired_1h', 'likely_server_side'])).toBe(
    'cache lifetime changed, API features changed, expired (1 h), likely server side',
  )
  expect(missCauses(['a_cause_from_a_newer_build'])).toBe('a cause from a newer build')
})

// The engine under the mod: `engine.cache` is what `$.session.usage()` answers, `engine.usage` what the next request reports.
async function setup($: Parameters<TestBody>[0], on: Parameters<TestBody>[1]) {
  const clock = mock.clock(on)
  const engine = {
    cache: undefined as SessionPromptCache | undefined,
    usage: HIT as TurnUsage | null,
    reads: 0,
    model: 'opus' as string | undefined,
    // The model setting as /model took it, and the permission mode.
    setting: 'opus',
    mode: 'default' as string | undefined,
    // The model a request names when it is not the session's.
    asks: undefined as string | undefined,
    duringStep: undefined as (() => void) | undefined,
  }
  on('session.usage', () => {
    engine.reads += 1
    return { value: { startedAt: 0, context: { window: 200_000 }, rateLimits: [], promptCache: engine.cache } }
  })
  on('session.model', () => (engine.model === undefined ? { deny: 'no model' } : { value: engine.model }))
  on('state.get', { plugin: 'engine', key: 'mode' }, () => (engine.mode === undefined ? { deny: 'no mode' } : { value: { value: engine.mode, version: 1 } }) as never)
  on('config.list', () => ({ value: [{ key: 'model', value: engine.setting }] }) as never)
  on('turn.step', async function* () {
    engine.duringStep?.()
    return { turnId: 't', index: 0, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: engine.usage }
  })
  // Another plugin's band (next-steps) beneath this one must stay drawn.
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>next steps</Text>
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const messages = [{ role: 'user' as const, text: 'summary', toolUses: [] }]
  on('session.compact', (_$, e) => (e.instructions === 'skip' ? { skip: 'vetoed' } : { messages }))
  on('command.run', () => ({ text: '' }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  await $.session.start({ cwd: '/x', surface: null, isInteractive: true })

  // A request that the engine served at the clock's time: the cache it holds after it expires one lifetime later.
  const respond = async (usage: TurnUsage | null, cache: Partial<SessionPromptCache> = {}, agentId?: string) => {
    const ttl = cache.ttl ?? '5m'
    engine.usage = usage
    engine.cache = { isWarm: true, expiresAt: clock.now() + LIFETIME[ttl], ttl, ...cache }
    const step = $.turn.step({ turnId: 't', index: 0, model: engine.asks ?? engine.model ?? 'opus', messageCount: 1, agentId })
    while (!(await step.next()).done);
  }
  const submit = (origin: PromptOrigin = { kind: 'composer' }) => $.prompt.submit({ text: 'next', wait: false, origin })
  const band = async () => {
    const ui = await $.ui.mount({ plugin: 'cache-timer', surface: 'terminal', component: 'AbovePrompt', requestId: 'band', props: BAND })
    expect(await ui.find({ type: 'Text', text: 'next steps' })).toBeDefined()
    const text = (await ui.find({ type: 'Text', text: /cache/ }))?.text
    await ui.unmount()
    return text
  }
  return { clock, engine, messages, respond, submit, band }
}

test('the band counts down from the expiry Claude Code reports and moves with it', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  expect(await band()).toBeUndefined()

  await respond(HIT, { recacheTokens: 182_400 })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
  await clock.advance(239_000)
  expect(await band()).toBe('● cache 1:00 · send soon')
  await clock.advance(60_000)
  expect(await band()).toBe('● cache cold · next message re-writes 182k tokens')

  // Between turns the engine's measurement carries a moved expiry; one that left the cache alone changes nothing.
  const cache = (ttl: '5m' | '1h') => ({ context: { window: 200_000 }, rateLimits: [], promptCache: warm(clock.now() + LIFETIME[ttl], ttl) })
  await $.session.measure({ ...cache('5m'), changed: ['context'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache cold · next message re-writes 182k tokens')
  await $.session.measure({ ...cache('1h'), changed: ['promptCache'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 59:59')

  // The ticks only count; the one reading came after the request.
  expect(engine.reads).toBe(1)
})

test('a miss shows its causes; a later hit leaves them and the next prompt clears them', async ($, on) => {
  const { clock, respond, submit, band } = await setup($, on)
  const causes = { lastMissCauses: ['ttl_expired_5m' as const, 'tools_changed' as const] }

  await respond(WRITE)
  await clock.advance(6 * MIN)
  expect(await band()).toBe('● cache cold')
  await respond(WRITE, causes)
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: expired (5 min), tools changed')

  // lastMissCauses names the latest miss, so a hit can still come with it; the hit leaves the label.
  await respond(HIT, causes)
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: expired (5 min), tools changed')

  // A later miss in the same turn replaces it.
  await respond(WRITE, { lastMissCauses: ['model_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: model changed')

  // A notification or a plugin's prompt is not the person's; their own prompt clears the label.
  await submit({ kind: 'task-notification' })
  await submit({ kind: 'plugin', name: 'other' })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:58 · missed: model changed')
  await submit()
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:57')
})

test('a partial miss counts when its causes are new', async ($, on) => {
  const { clock, respond, band } = await setup($, on)

  await respond(HIT)
  await clock.advance(MIN)
  await respond(PARTIAL, { lastMissCauses: ['system_prompt_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: system prompt changed')
})

test('a request that wrote more than it read is no miss without new causes, and none when it wrote less', async ($, on) => {
  const { clock, respond, band } = await setup($, on)
  const old = { lastMissCauses: ['tools_changed' as const] }

  // A large tool result early in a session writes much and reads some; the causes are an older miss's.
  await respond(HIT, old)
  await clock.advance(MIN)
  await respond(PARTIAL, old)
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')

  // New causes on a request that wrote less than it read do not make it a miss either.
  await respond(MOSTLY_READ, { lastMissCauses: ['model_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')

  // The same causes again after a request that read nothing still count: it read nothing.
  await respond(WRITE, { lastMissCauses: ['model_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: model changed')
})

test('a miss with no cause worth showing adds nothing', async ($, on) => {
  const { clock, respond, band } = await setup($, on)

  await respond(WRITE)
  await clock.advance(6 * MIN)
  await respond(WRITE, { lastMissCauses: ['unknown'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('the first request of a session shows no miss', async ($, on) => {
  const { clock, respond, band } = await setup($, on)

  await respond(WRITE, { lastMissCauses: ['system_prompt_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('a subagent request changes nothing', async ($, on) => {
  const { clock, engine, respond, submit, band } = await setup($, on)

  await respond(HIT)
  await clock.advance(MIN)
  await respond(WRITE, { lastMissCauses: ['tools_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: tools changed')

  // A subagent's hit neither moves the expiry nor clears the miss.
  const reads = engine.reads
  await respond(HIT, { ttl: '1h' }, 'sub')
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:58 · missed: tools changed')
  expect(engine.reads).toBe(reads)

  // A subagent's miss shows nothing.
  await submit()
  await respond(WRITE, { lastMissCauses: ['model_changed'] }, 'sub')
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:57')
})

test('after a model switch the line is cold, and warm again after switching back', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  await respond(HIT, { recacheTokens: 9000 })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')

  engine.model = 'sonnet'
  await clock.advance(1000)
  expect(await band()).toBe('● cache cold · next message re-writes 9k tokens')
  engine.model = 'opus'
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:57')

  // The new model's first response starts its own count.
  engine.model = 'sonnet'
  await respond(WRITE, { lastMissCauses: ['model_changed'] })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59 · missed: model changed')
})

test('a switch during a reply is cold too: the cache belongs to the model the request was sent to', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  engine.duringStep = () => (engine.model = 'sonnet')
  await respond(HIT)
  await clock.advance(1000)
  expect(await band()).toBe('● cache cold')
})

test('a request that got no response leaves the cache with the old model', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  await respond(HIT)
  engine.model = 'sonnet'
  await respond(null)
  await clock.advance(1000)
  expect(await band()).toBe('● cache cold')
})

test('a skill that names its own model leaves the session cold', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  await respond(HIT)
  await clock.advance(6 * MIN)
  // $.session.model() still says opus, and the next message goes there.
  engine.asks = 'sonnet'
  await respond(WRITE)
  await clock.advance(1000)
  expect(await band()).toBe('● cache cold')

  engine.asks = undefined
  await respond(WRITE)
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('a setting that runs another model in plan mode is cold when plan mode starts or ends, and counts inside it', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  for (const [setting, model, asks] of [
    ['opusplan', 'claude-sonnet-5-6', 'claude-opus-5-6'],
    ['opusplan[1m]', 'claude-sonnet-5-6', 'My-Opus[1m]'],
    ['haiku', 'claude-haiku-5-5', 'claude-sonnet-5-6'],
  ] as const) {
    Object.assign(engine, { setting, model, mode: 'default', asks: undefined })
    await respond(HIT)
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:59')

    engine.mode = 'plan'
    await clock.advance(1000)
    expect(await band()).toBe('● cache cold')
    engine.asks = asks
    await respond(WRITE)
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:59')

    engine.mode = 'default'
    await clock.advance(1000)
    expect(await band()).toBe('● cache cold')
  }
})

test('opusplan past 200k tokens stays on the model of the session in plan mode, until a smaller reply', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  const reply = (total: number): TurnUsage => ({ ...HIT, input_tokens: 10, cache_creation_input_tokens: 90, output_tokens: 1000, cache_read_input_tokens: total - 1100 })
  for (const setting of ['opusplan', 'opusplan[1m]']) {
    Object.assign(engine, { setting, model: 'sonnet', mode: 'plan', asks: 'opus' })
    // The request that passed the limit went to opus, and the next one goes to sonnet.
    await respond(reply(200_001))
    await clock.advance(1000)
    expect(await band()).toBe('● cache cold')
    engine.asks = 'sonnet'
    await respond(reply(200_001))
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:59')
    await respond(null)
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:59')
    // The end of plan mode changes no model then.
    engine.mode = 'default'
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:58')

    engine.mode = 'plan'
    await respond(reply(200_000))
    await clock.advance(1000)
    expect(await band()).toBe('● cache cold')
  }
  // haiku has no such limit.
  Object.assign(engine, { setting: 'haiku', model: 'haiku', asks: 'sonnet' })
  await respond(reply(250_000))
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('a new setting that names the model plan mode already ran keeps the count', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  for (const [setting, model, planned] of [
    ['opusplan', 'sonnet', 'opus'],
    ['haiku', 'haiku', 'sonnet'],
  ] as const) {
    Object.assign(engine, { setting, model, mode: 'plan', asks: planned })
    await respond(HIT)
    Object.assign(engine, { setting: planned, model: planned })
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:59')
    // And back.
    Object.assign(engine, { setting, model })
    await clock.advance(1000)
    expect(await band()).toBe('● cache 4:58')
  }
})

test('plan mode that starts during a reply leaves the cache with the model the request was sent to', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  Object.assign(engine, { setting: 'opusplan', model: 'sonnet' })
  engine.duringStep = () => (engine.mode = 'plan')
  await respond(HIT)
  await clock.advance(1000)
  expect(await band()).toBe('● cache cold')
})

test('plan mode changes nothing for any other setting, or when the mode cannot be read', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  engine.setting = 'best'
  await respond(HIT)
  engine.mode = 'plan'
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
  await respond(HIT)
  engine.mode = undefined
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('a model that cannot be read never turns the line cold', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  await respond(HIT)
  engine.model = undefined
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
  await respond(HIT)
  engine.model = 'opus'
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('the desktop draws the state as the dot color', async ($, on) => {
  const { clock, respond } = await setup($, on)
  await respond(HIT)
  const dot = async () => {
    const ui = await $.ui.mount({ plugin: 'cache-timer', surface: 'desktop', component: 'AbovePrompt', requestId: 'band', props: BAND })
    const color = (await ui.find({ type: 'Text', text: /^●$/ }))?.props.color
    await ui.unmount()
    return color
  }

  await clock.advance(1000)
  expect(await dot()).toBe('success')
  await clock.advance(240_000)
  expect(await dot()).toBe('warning')
  await clock.advance(60_000)
  expect(await dot()).toBe('error')
})

test('only a main-thread compaction that ran blanks the line, until the next response', async ($, on) => {
  const { clock, messages, respond, band } = await setup($, on)

  await respond(HIT)
  await respond(WRITE, { lastMissCauses: ['tools_changed'] })
  await clock.advance(1000)
  await $.session.compact({ trigger: 'auto', agentId: 'sub', messages })
  await $.session.compact({ trigger: 'auto', instructions: 'skip', messages })
  await $.session.compact({ trigger: 'precompute', messages })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:58 · missed: tools changed')

  await $.session.compact({ trigger: 'auto', messages })
  await clock.advance(1000)
  expect(await band()).toBeUndefined()
  // A measurement still holding the old cache does not bring the line back.
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], promptCache: warm(clock.now() + MIN), changed: ['promptCache'] })
  await clock.advance(1000)
  expect(await band()).toBeUndefined()

  await respond(HIT)
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('/compact blanks the line even when session.compact never reaches the mod', async ($, on) => {
  const { clock, respond, band } = await setup($, on)
  await respond(HIT)
  const run = (command: string) => $.command.run({ origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 }, command, args: '' })

  await run('model')
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')

  await run('compact')
  await clock.advance(1000)
  expect(await band()).toBeUndefined()

  await respond(HIT)
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')
})

test('a /compact that compacted nothing leaves the line running', async ($, on) => {
  const { clock, engine, respond, band } = await setup($, on)
  const compact = () => $.command.run({ origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 }, command: 'compact', args: '' })

  await respond(HIT, { recacheTokens: 9000 })
  await compact()
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')

  // A compaction that ran takes the figure away.
  engine.cache = { ...engine.cache!, recacheTokens: undefined }
  await compact()
  await clock.advance(1000)
  expect(await band()).toBeUndefined()
})

test('skipCompactHook leaves the line to /compact', { options: { skipCompactHook: true } }, async ($, on) => {
  const { clock, messages, respond, band } = await setup($, on)
  await respond(HIT)

  await $.session.compact({ trigger: 'auto', messages })
  await clock.advance(1000)
  expect(await band()).toBe('● cache 4:59')

  await $.command.run({ origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 }, command: 'compact', args: '' })
  await clock.advance(1000)
  expect(await band()).toBeUndefined()
})
