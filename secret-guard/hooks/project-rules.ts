import type { EngineInterface } from 'claude-code'

// Rules a project adds in .claude/secret-guard.json. They only add: nothing in the file turns off or narrows a built-in rule.
// A glob is matched by a loop whose steps are counted against a budget per call, and a pattern is a literal prefix followed by a
// bounded run of one character set.
export const PROJECT_FILE = '.claude/secret-guard.json'
export const MAX_BYTES = 64 * 1024
export const MAX_FILES = 50
export const MAX_PATTERNS = 20
const MAX_GLOB = 200
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
const PREFIX_LENGTH = [3, 40] as const
const RUN_LENGTH = [8, 200] as const
const CHAR_SETS: Readonly<Record<string, string>> = {
  alnum: 'A-Za-z0-9', hex: '0-9a-fA-F', base64: 'A-Za-z0-9+/=', base64url: 'A-Za-z0-9_-', word: 'A-Za-z0-9_',
}

// The glob matching one call may do, in steps. A call that needs more is refused: 50 globs on a folder of long names could
// otherwise keep the hook process busy past the 20 seconds after which Claude Code kills it, for every mod. A step takes about
// 0.1 microseconds, so the bound is about a second. 50 ordinary globs on a folder of 1000 files need about a third of it.
export type Budget = { left: number }
export const MATCH_STEPS = 10_000_000
export const TOO_MUCH_MATCHING = 'the project\'s file globs take too long to check for this call'
export const matchBudget = (): Budget => ({ left: MATCH_STEPS })
const spend = (budget: Budget, steps: number) => {
  budget.left -= steps
  if (budget.left < 0) throw TOO_MUCH_MATCHING
}

// What sensitivePath asks of a path rule. A RegExp fits it.
export type PathRule = { test(path: string, budget?: Budget): boolean }

export type ProjectRules = {
  paths: PathRule[]
  // The paths whose glob holds a space. A quoted word in a command is held to these and the built-in spaced rules only.
  spacedPaths: PathRule[]
  patterns: [name: string, pattern: RegExp][]
  // Entries left out, by key name or position, never by their text.
  skipped: string[]
}

export const noRules = (skipped: string[] = []): ProjectRules => ({ paths: [], spacedPaths: [], patterns: [], skipped })

// One path part against one glob part: '*' matches any run of characters, '?' one. Two pointers, and a star remembers where to
// resume, so the work is at most the glob's length times the part's.
const partMatches = (glob: string, part: string, budget: Budget) => {
  let g = 0, p = 0, star = -1, resume = 0
  while (p < part.length) {
    spend(budget, 1)
    if (glob[g] === '*') star = g++, resume = p
    else if (g < glob.length && (glob[g] === '?' || glob[g] === part[p])) g++, p++
    else if (star >= 0) g = star + 1, p = ++resume
    else return false
  }
  while (glob[g] === '*') g++
  return g === glob.length
}

// The folder names of a path, split once for all the globs it is held to.
let lastSplit = { path: '', names: [] as string[] }
const namesOf = (path: string, budget: Budget) => {
  if (lastSplit.path !== path) {
    spend(budget, path.length)
    lastSplit = { path, names: path.split('/').filter(Boolean) }
  }
  return lastSplit.names
}

// The form paths and globs are compared in. macOS can hand back an accent as a letter and a mark, so both sides are composed.
export const pathKey = (path: string) => path.toLowerCase().normalize('NFC')

// A glob as a path rule, matched on folder names without a regular expression. A glob with no slash matches a file name in any
// folder. One with a slash matches that path at the end of a path, from a folder boundary. One that starts with a slash matches
// from the project's root and from the file system's, and one that starts with '~/' from the home folder. A trailing slash means
// everything below. '*' and '?' stay inside one folder name, and a folder name of '**' spans any number of folders. The rule
// takes a path as pathKey gives it. Undefined for a glob that is too long or has no literal character.
export const globRule = (glob: string, home = '', root = ''): PathRule | undefined => {
  let g = pathKey(glob).replace(/^(?:\.\/)+/, '')
  if (g.endsWith('/')) g += '**'
  if (g.length > MAX_GLOB || !/[^*?/~]/.test(g)) return undefined
  const folder = (path: string) => pathKey(path).replace(/\\/g, '/')
  const full = g.startsWith('~/') ? [folder(home) + g.slice(1)] : g.startsWith('/') ? [g, folder(root) + g] : ['**/' + g]
  // A part of '**' in a row is one.
  const choices = full.map(each => each.split('/').filter(Boolean).filter((part, at, all) => part !== '**' || all[at - 1] !== '**'))
  const matches = (parts: string[], names: string[], budget: Budget) => {
    // Most paths fail on the file name, which is cheap to see.
    const last = parts.at(-1)!
    if (last !== '**' && !partMatches(last, names.at(-1) ?? '', budget)) return false
    // ahead[i]: the glob parts after this one match the names from i on.
    let ahead = Array.from({ length: names.length + 1 }, (_, at) => at === names.length)
    for (let at = parts.length - 1; at >= 0; at--) {
      spend(budget, names.length + 1)
      const part = parts[at]!
      const here = new Array<boolean>(names.length + 1).fill(false)
      for (let name = names.length; name >= 0; name--)
        here[name] = part === '**' ? ahead[name]! || (name < names.length && here[name + 1]!)
          : name < names.length && ahead[name + 1]! && partMatches(part, names[name]!, budget)
      ahead = here
    }
    return ahead[0]!
  }
  return {
    test(path, budget = matchBudget()) {
      const names = namesOf(path, budget)
      return choices.some(parts => matches(parts, names, budget))
    },
  }
}

// Why a glob could never match a path, or undefined when it can.
const globProblem = (glob: unknown) =>
  typeof glob !== 'string' ? 'not a string'
  : /[{}[\]]/.test(glob) ? 'braces and brackets are not supported'
  : glob.split('/').includes('..') ? '".." is not supported'
  : undefined

const escapeLiteral = (text: string) => text.replace(/[.*+?^$()|{}[\]\\-]/g, '\\$&')

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const inRange = (n: unknown, [low, high]: readonly [number, number]): n is number => Number.isInteger(n) && (n as number) >= low && (n as number) <= high
// A key can be any text, so only a plain short one is named.
const keyName = (key: string) => /^[\w.-]{1,40}$/.test(key) ? key : 'a key with an odd name'

// { prefix, chars, length } as a regular expression: the prefix as typed, then a run of one character set of that length, taken
// as long as it goes up to the largest length. Nothing follows the run, so a match never gives back what it took. A run under
// the smallest length is no match, and the search reads it again from the next prefix inside it, so with a prefix such as 'aaa' a
// character can be read up to 240 times (the longest prefix and run). The reason for a refusal otherwise.
const patternRule = (entry: Record<string, unknown>): RegExp | string => {
  const { prefix, chars, length } = entry
  if (typeof prefix !== 'string' || !inRange(prefix.length, PREFIX_LENGTH) || /[\r\n]/.test(prefix)) return 'invalid prefix'
  if (typeof chars !== 'string' || !Object.hasOwn(CHAR_SETS, chars)) return 'invalid chars'
  const [min, max] = Array.isArray(length) ? (length.length === 2 ? length : []) : [length, length]
  if (!inRange(min, RUN_LENGTH) || !inRange(max, RUN_LENGTH) || min > max) return 'invalid length'
  return new RegExp(`${escapeLiteral(prefix)}[${CHAR_SETS[chars]}]{${min},${max}}`, 'g')
}

// 'reserved' holds the names of the built-in rules: a project rule cannot take one.
export const parseProjectRules = (text: string, reserved: ReadonlySet<string>, home = '', root = ''): ProjectRules => {
  let json: unknown
  // An editor on Windows may save a byte order mark, which JSON.parse refuses.
  try { json = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return noRules(['file (invalid JSON)']) }
  if (!isRecord(json)) return noRules(['file (not an object)'])

  const rules = noRules()
  for (const key of Object.keys(json)) if (key !== 'files' && key !== 'patterns') rules.skipped.push(`${keyName(key)} (unknown key)`)

  const files = json.files === undefined ? [] : Array.isArray(json.files) ? (json.files as unknown[]) : undefined
  if (!files) rules.skipped.push('files (not a list)')
  for (const [at, glob] of (files ?? []).entries()) {
    if (at === MAX_FILES) rules.skipped.push(`files (more than ${MAX_FILES}, the rest are left out)`)
    if (at >= MAX_FILES) continue
    const problem = globProblem(glob)
    const rule = problem ? undefined : globRule(glob as string, home, root)
    if (!rule) rules.skipped.push(`files[${at}] (${problem ?? 'invalid glob'})`)
    else {
      rules.paths.push(rule)
      if ((glob as string).includes(' ')) rules.spacedPaths.push(rule)
    }
  }

  const patterns = json.patterns === undefined ? {} : isRecord(json.patterns) ? json.patterns : undefined
  if (!patterns) rules.skipped.push('patterns (not an object)')
  for (const [at, [name, entry]] of Object.entries(patterns ?? {}).entries()) {
    if (at === MAX_PATTERNS) rules.skipped.push(`patterns (more than ${MAX_PATTERNS}, the rest are left out)`)
    if (at >= MAX_PATTERNS) continue
    const label = NAME.test(name) ? `patterns.${name}` : `patterns[${at}]`
    if (!NAME.test(name)) rules.skipped.push(`${label} (invalid name)`)
    else if (reserved.has(name)) rules.skipped.push(`${label} (name of a built-in rule)`)
    else if (!isRecord(entry)) rules.skipped.push(`${label} (not an object)`)
    else {
      for (const key of Object.keys(entry)) if (!['prefix', 'chars', 'length'].includes(key)) rules.skipped.push(`${label}.${keyName(key)} (unknown key)`)
      const rule = patternRule(entry)
      if (typeof rule === 'string') rules.skipped.push(`${label} (${rule})`)
      else rules.patterns.push([name, rule])
    }
  }
  return rules
}

// The folder that holds the project's file: the nearest one from the session's folder up to the one that holds .git, a folder or,
// in a linked worktree, a file. Outside a repository only the session's own folder counts.
async function projectRoot($: EngineInterface, cwd: string): Promise<string | undefined> {
  const start = cwd.replace(/[\\/]+$/, '')
  let found: string | undefined
  for (let dir = start; ;) {
    if (found === undefined && await $.fs.stat(`${dir}/${PROJECT_FILE}`).catch(() => undefined)) found = dir
    if (await $.fs.stat(`${dir}/.git`).catch(() => undefined)) return found
    const cut = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'))
    if (cut < 0) return found === start ? found : undefined
    dir = dir.slice(0, cut)
  }
}

// Reads the project's file once. Undefined when there is none. A file that cannot be used leaves the built-in rules as they
// are and shows up in 'skipped'.
export async function loadProjectRules($: EngineInterface, cwd: string, home: string, reserved: ReadonlySet<string>): Promise<ProjectRules | undefined> {
  const root = await projectRoot($, cwd)
  if (root === undefined) return undefined
  const path = `${root}/${PROJECT_FILE}`
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (!stat) return undefined
  if (stat.kind !== 'file') return noRules(['file (could not be read)'])
  if (stat.size > MAX_BYTES) return noRules(['file (over 64 KB)'])
  try {
    return parseProjectRules(await $.fs.read(path), reserved, home, root)
  } catch {
    return noRules(['file (could not be read)'])
  }
}
