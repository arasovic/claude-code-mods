import type { EngineInterface, Register, SessionPromptCache } from 'claude-code'

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`)

const TTL_MS = { '5m': 300_000, '1h': 3_600_000 }

// Typed at the terminal, over Remote Control, or in an SDK host such as the desktop app.
const USER_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

// The model settings that run another model in plan mode. $.session.model() names the one outside it.
const PLAN_SWAPS = new Set<unknown>(['opusplan', 'opusplan[1m]', 'haiku'])

const MISS_LABELS: Readonly<Record<string, string>> = {
  system_prompt_changed: 'system prompt changed',
  tools_changed: 'tools changed',
  model_changed: 'model changed',
  fast_mode_changed: 'fast mode changed',
  cache_scope_or_ttl_changed: 'cache lifetime changed',
  betas_changed: 'API features changed',
  effort_changed: 'effort changed',
  thinking_mode_changed: 'thinking changed',
  thinking_display_changed: 'thinking display changed',
  auto_mode_changed: 'auto mode changed',
  overage_changed: 'extra usage changed',
  extra_body_changed: 'request options changed',
  defer_loading_changed: 'tool loading changed',
  messages_rewritten: 'conversation rewritten',
  ttl_expired_5m: 'expired (5 min)',
  ttl_expired_1h: 'expired (1 h)',
  likely_server_side: 'likely server side',
}

export function missCauses(causes: readonly string[] | undefined): string | undefined {
  const names = (causes ?? []).filter(c => c !== 'unknown').map(c => MISS_LABELS[c] ?? c.replaceAll('_', ' '))
  return names.length > 0 ? names.join(', ') : undefined
}

type Status = { tone: 'success' | 'warning' | 'error'; value: string; hint?: string; missed?: string }

export function cacheStatus(now: number, cache: SessionPromptCache | undefined, missed?: string): Status | undefined {
  if (cache === undefined) return undefined
  const left = cache.expiresAt === undefined ? 0 : cache.expiresAt - now
  if (!cache.isWarm || left <= 0) {
    const hint = cache.recacheTokens === undefined ? undefined : `next message re-writes ${tokens(cache.recacheTokens)} tokens`
    return { tone: 'error', value: 'cold', hint, missed }
  }
  const secs = Math.ceil(left / 1000)
  const value = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
  return left <= TTL_MS[cache.ttl] / 5 ? { tone: 'warning', value, hint: 'send soon', missed } : { tone: 'success', value, missed }
}

// The engine moves the expiry with every request, so this is a reading and the clock does the counting.
let snapshot: SessionPromptCache | undefined
// The model that the request behind the snapshot went to, as $.session.model() spells it, or the setting that chose it in plan mode.
let snapshotModel: string | undefined
let missed: string | undefined
let shown: Status | undefined

// The setting that names another model than $.session.model(), while plan mode is on.
async function planSwap($: EngineInterface) {
  try {
    if ((await $.state.get({ plugin: 'engine', key: 'mode' })).value !== 'plan') return undefined
    const setting = (await $.config.list()).find(row => row.key === 'model')?.value
    return PLAN_SWAPS.has(setting) ? String(setting) : undefined
  } catch {
    return undefined
  }
}

async function tick($: EngineInterface) {
  const [now, swap, sessionModel] = await Promise.all([$.clock.now(), planSwap($), $.session.model().catch(() => undefined)])
  const model = swap ?? sessionModel
  // Each model has a cache of its own. The engine still calls the old one warm after a switch, but the next message cannot read it.
  const isSwitched = model !== undefined && snapshotModel !== undefined && model !== snapshotModel
  const status = cacheStatus(now, snapshot && isSwitched ? { ...snapshot, isWarm: false } : snapshot, missed)
  if (JSON.stringify(status) !== JSON.stringify(shown)) {
    shown = status
    $.ui.invalidate('ui.render')
  }
}

async function forget($: EngineInterface) {
  snapshot = undefined
  missed = undefined
  await tick($)
}

export const register: Register = (on, options) => {
  on('turn.step', async function* ($, e, next) {
    // A subagent's requests carry their own prefix; only the main thread's keep its cache alive.
    if (e.agentId !== undefined) return yield* next(e)
    const before = snapshot
    // The request's own model: a skill can name another one than the session's, for its turn alone.
    // Plan mode is read before the request, since it can start during the reply.
    const model = (await planSwap($)) ?? e.model
    const result = yield* next(e)
    const cache = (await $.session.usage()).promptCache
    if (cache !== undefined) snapshot = cache
    const usage = result.usage
    // Without a response the cache is still the one before this request.
    if (usage) snapshotModel = model
    // lastMissCauses names the latest miss, which may be older than this request, so the request's own usage decides:
    // it wrote more than it read, and either read nothing or its causes differ from the snapshot before it.
    // A request with nothing cached before it, the first of a session for one, has nothing to miss.
    if (usage && before?.expiresAt !== undefined && usage.cache_creation_input_tokens > usage.cache_read_input_tokens) {
      const hasNewCauses = JSON.stringify(cache?.lastMissCauses) !== JSON.stringify(before.lastMissCauses)
      if (usage.cache_read_input_tokens === 0 || hasNewCauses) missed = missCauses(cache?.lastMissCauses)
    }
    return result
  })

  // A miss shows until the person sends their next prompt. A prompt they did not type, such as a task notification, leaves it.
  // It clears before next(e), which resolves once the turn has started: clearing after could drop a miss that turn set.
  on('prompt.submit', async ($, e, next) => {
    if (!e.isMeta && USER_ORIGINS.has(e.origin.kind)) missed = undefined
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    // Only a main-thread response starts the line, so a measurement after a clear or a compaction cannot bring it back.
    if (snapshot !== undefined && e.changed.includes('promptCache') && e.promptCache !== undefined) snapshot = e.promptCache
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // The band is shared: other plugins (next-steps) draw beneath this hook, so keep what they drew.
    const below = await next(e)
    if (e.props.hasSurvey || shown === undefined) return below
    const { Box, Text } = $.ui.resolve(e)
    // A theme-colored dot, not an emoji: the desktop draws emoji as large glossy balls beside other plugins' flat text.
    return (
      <Box flexDirection="column">
        {below}
        <Text wrap="truncate-end">
          <Text color={shown.tone}>●</Text> <Text dimColor>cache</Text>{' '}
          <Text weight="semibold" tabular>
            {shown.value}
          </Text>
          {shown.hint !== undefined && <Text dimColor>{` · ${shown.hint}`}</Text>}
          {shown.missed !== undefined && <Text dimColor>{` · missed: ${shown.missed}`}</Text>}
        </Text>
      </Box>
    )
  })

  // A timer started inside a turn.step dispatch dies with it; session.start's runs until the module reloads.
  on('session.start', async ($, e, next) => ($.clock.every(1000, () => void tick($)), next(e)))

  // After /clear, /resume or a compaction the next request writes a new prefix whatever the clock says.
  on('session.end', async ($, e, next) => (await forget($), next(e)))
  // Claude Code tells once a session that a seated cc-plugin-sec-default skipped this hook. skipCompactHook leaves it out,
  // so the notice stops and only /compact, below, clears the band at once.
  if (options.skipCompactHook !== true) {
    // A subagent's compaction leaves the main thread's prefix alone; a skipped one or a precompute changes nothing.
    on('session.compact', async ($, e, next) => {
      const result = await next(e)
      if (e.agentId === undefined && e.trigger !== 'precompute' && result.skip === undefined) await forget($)
      return result
    })
  }
  // A seated cc-plugin-sec-default sends session.compact past user-tier mods; /compact, typed or a plugin's, still
  // shows here. An automatic compaction needs neither: the request after it restarts the clock.
  on('command.run', { command: 'compact' }, async ($, e, next) => {
    const result = await next(e)
    // A compaction that ran leaves recacheTokens out until the next response. An empty, cancelled or failed one leaves the cache as it was.
    if ((await $.session.usage()).promptCache?.recacheTokens === undefined) await forget($)
    return result
  })
}
