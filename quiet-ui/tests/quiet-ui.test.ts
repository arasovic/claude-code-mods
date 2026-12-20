import { expect, test, type TestBody } from 'claude-code/testing'

type Source = 'shipped' | 'organization' | 'marketplace' | 'served'

const tip = (id: string, source: Source) => ({ id, source, priority: 0, sessionsSinceShown: null })
const ALL_TIPS = [tip('built-in', 'shipped'), tip('plugin-suggestion', 'marketplace'), tip('team-note', 'organization'), tip('served-promo', 'served')]

// Claude Code's own answer beneath the hook: every offer shows and the first tip it is given is picked.
// The ids that reach it are what the hook let through.
function core(...[$, on]: Parameters<TestBody>) {
  const reached = { offers: [] as string[], tips: [] as string[][] }
  on('ui.offer', (_$, e) => (reached.offers.push(e.id), { isShown: true }))
  on('ui.tip', (_$, e) => (reached.tips.push(e.candidates.map(c => c.id)), { id: e.candidates[0]?.id ?? null }))
  const toast = async (kind: 'upsell' | 'hint') => (await $.ui.offer({ kind, place: 'toast', id: `${kind}-id` })).isShown
  return { reached, toast }
}

test('with the defaults an upsell toast and a hint toast are declined', async ($, on) => {
  const { reached, toast } = core($, on)

  expect(await toast('upsell')).toBe(false)
  expect(await toast('hint')).toBe(false)
  expect(reached.offers).toEqual([])
})

for (const [option, kind, other] of [['upsells', 'upsell', 'hint'], ['hints', 'hint', 'upsell']] as const) {
  test(`with ${option} off, ${kind} toasts show and ${other} toasts are still declined`, { options: { [option]: false } }, async ($, on) => {
    const { reached, toast } = core($, on)

    expect(await toast(kind)).toBe(true)
    expect(await toast(other)).toBe(false)
    expect(reached.offers).toEqual([`${kind}-id`])
  })
}

test('a prompt suggestion is never touched', async ($, on) => {
  const { reached } = core($, on)

  expect((await $.ui.offer({ kind: 'suggestion', place: 'prompt', id: 'prompt-suggestion' })).isShown).toBe(true)
  expect(reached.offers).toEqual(['prompt-suggestion'])
})

test('tips "own" passes only the shipped and organization candidates', async ($, on) => {
  const { reached } = core($, on)

  expect(await $.ui.tip({ candidates: ALL_TIPS })).toEqual({ id: 'built-in' })
  expect(reached.tips).toEqual([['built-in', 'team-note']])
})

test('tips "own" leaves no candidate when every one comes from elsewhere', async ($, on) => {
  const { reached } = core($, on)

  expect(await $.ui.tip({ candidates: [tip('plugin-suggestion', 'marketplace'), tip('served-promo', 'served')] })).toEqual({ id: null })
  expect(reached.tips).toEqual([[]])
})

test('tips "all" passes every candidate', { options: { tips: 'all' } }, async ($, on) => {
  const { reached } = core($, on)

  await $.ui.tip({ candidates: ALL_TIPS })
  expect(reached.tips).toEqual([['built-in', 'plugin-suggestion', 'team-note', 'served-promo']])
})
