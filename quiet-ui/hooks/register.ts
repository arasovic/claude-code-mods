import type { Register } from 'claude-code'

const OWN_SOURCES = ['shipped', 'organization']

// A suggestion (place 'prompt') never matches here; promptSuggestionEnabled is the setting for it.
export const register: Register = (on, options) => {
  if (options.upsells !== false) on('ui.offer', { place: 'toast', kind: 'upsell' }, () => ({ isShown: false }))
  if (options.hints !== false) on('ui.offer', { place: 'toast', kind: 'hint' }, () => ({ isShown: false }))
  // The engine may get fewer candidates, or none, but never a changed one.
  if (options.tips !== 'all') on('ui.tip', ($, e, next) => next({ ...e, candidates: e.candidates.filter(c => OWN_SOURCES.includes(c.source)) }))
}
