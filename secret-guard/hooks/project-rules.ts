import type { EngineInterface } from 'claude-code'

// Rules a project adds in .claude/secret-guard.json. They only add: nothing in the file turns off or narrows a built-in rule,
// and nothing in it can slow the guard down. A glob is matched by a loop, and a pattern is a literal prefix followed by a
// bounded run of one character set, so both take time in proportion to the text.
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

// What sensitivePath asks of a path rule. A RegExp fits it.
export type PathRule = { test(path: string): boolean }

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
const partMatches = (glob: string, part: string) => {
  let g = 0, p = 0, star = -1, resume = 0
  while (p < part.length) {
    if (glob[g] === '*') star = g++, resume = p
    else if (g < glob.length && (glob[g] === '?' || glob[g] === part[p])) g++, p++
    else if (star >= 0) g = star + 1, p = ++resume
    else return false
  }
  while (glob[g] === '*') g++
  return g === glob.length
}

// A glob as a path rule, matched on folder names without a regular expression. A glob with no slash matches a file name in any
// folder. One with a slash matches that path at the end of a path, from a folder boundary, or from the root when it starts with
// a slash. A trailing slash means everything below. '*' and '?' stay inside one folder name, and a folder name of '**' spans
// any number of folders. The rule takes a path in lowercase. Undefined for a glob that is too long or has no literal character.
export const globRule = (glob: string): PathRule | undefined => {
  let g = glob.toLowerCase().replace(/^(?:\.\/)+/, '')
  if (g.endsWith('/')) g += '**'
  if (g.length > MAX_GLOB || !/[^*?/]/.test(g)) return undefined
  // A part of '**' in a row is one, and a glob that is not rooted may start anywhere.
  const parts = [...(g.startsWith('/') ? [] : ['**']), ...g.split('/').filter(Boolean)]
    .filter((part, at, all) => part !== '**' || all[at - 1] !== '**')
  return {
    test(path) {
      const names = path.split('/').filter(Boolean)
      // ahead[i]: the glob parts after this one match the names from i on.
      let ahead = Array.from({ length: names.length + 1 }, (_, at) => at === names.length)
      for (let at = parts.length - 1; at >= 0; at--) {
        const part = parts[at]!
        const here = new Array<boolean>(names.length + 1).fill(false)
        for (let name = names.length; name >= 0; name--)
          here[name] = part === '**' ? ahead[name]! || (name < names.length && here[name + 1]!)
            : name < names.length && ahead[name + 1]! && partMatches(part, names[name]!)
        ahead = here
      }
      return ahead[0]!
    },
  }
}

const escapeLiteral = (text: string) => text.replace(/[.*+?^$()|{}[\]\\-]/g, '\\$&')

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const inRange = (n: unknown, [low, high]: readonly [number, number]): n is number => Number.isInteger(n) && (n as number) >= low && (n as number) <= high
// A key can be any text, so only a plain short one is named.
const keyName = (key: string) => /^[\w.-]{1,40}$/.test(key) ? key : 'a key with an odd name'

// { prefix, chars, length } as a regular expression: the prefix as typed, then a run of one character set of that length, taken
// as long as it goes up to the largest length. Nothing follows the run, so a search never goes back over what it read. The reason
// for a refusal otherwise.
const patternRule = (entry: Record<string, unknown>): RegExp | string => {
  const { prefix, chars, length } = entry
  if (typeof prefix !== 'string' || !inRange(prefix.length, PREFIX_LENGTH) || /[\r\n]/.test(prefix)) return 'invalid prefix'
  if (typeof chars !== 'string' || !Object.hasOwn(CHAR_SETS, chars)) return 'invalid chars'
  const [min, max] = Array.isArray(length) ? (length.length === 2 ? length : []) : [length, length]
  if (!inRange(min, RUN_LENGTH) || !inRange(max, RUN_LENGTH) || min > max) return 'invalid length'
  return new RegExp(`${escapeLiteral(prefix)}[${CHAR_SETS[chars]}]{${min},${max}}`, 'g')
}

// 'reserved' holds the names of the built-in rules: a project rule cannot take one.
export const parseProjectRules = (text: string, reserved: ReadonlySet<string>): ProjectRules => {
  let json: unknown
  try { json = JSON.parse(text) } catch { return noRules(['file (invalid JSON)']) }
  if (!isRecord(json)) return noRules(['file (not an object)'])

  const rules = noRules()
  for (const key of Object.keys(json)) if (key !== 'files' && key !== 'patterns') rules.skipped.push(`${keyName(key)} (unknown key)`)

  const files = json.files === undefined ? [] : Array.isArray(json.files) ? (json.files as unknown[]) : undefined
  if (!files) rules.skipped.push('files (not a list)')
  for (const [at, glob] of (files ?? []).entries()) {
    if (at === MAX_FILES) rules.skipped.push(`files (more than ${MAX_FILES}, the rest are left out)`)
    if (at >= MAX_FILES) continue
    const rule = typeof glob === 'string' ? globRule(glob) : undefined
    if (!rule) rules.skipped.push(`files[${at}] (${typeof glob === 'string' ? 'invalid glob' : 'not a string'})`)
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

// Reads the project's file once. Undefined when there is none. A file that cannot be used leaves the built-in rules as they
// are and shows up in 'skipped'.
export async function loadProjectRules($: EngineInterface, cwd: string, reserved: ReadonlySet<string>): Promise<ProjectRules | undefined> {
  const path = `${cwd.replace(/\/$/, '')}/${PROJECT_FILE}`
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (!stat) return undefined
  if (stat.kind !== 'file') return noRules(['file (could not be read)'])
  if (stat.size > MAX_BYTES) return noRules(['file (over 64 KB)'])
  try {
    return parseProjectRules(await $.fs.read(path), reserved)
  } catch {
    return noRules(['file (could not be read)'])
  }
}
