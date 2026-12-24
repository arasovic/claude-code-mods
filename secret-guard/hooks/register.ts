import type { EngineInterface, FsEntry, FsStat, Register, SessionAppendDoor } from 'claude-code'
import { ENV_CHECK_TOOL, ENV_PATHS, envCheck, envCheckSpec } from './env-check'
import {
  loadProjectRules, matchBudget, pathKey, PROJECT_FILE, TOO_MUCH_MATCHING, type Budget, type PathRule, type ProjectRules,
} from './project-rules'
import {
  braceWords, commandSegments, globPart, isGlob, jqReadsEnvironment, pathWords, quotedWords, unquotedWords, withoutDataHeredocs,
  withoutHeredocs, withoutJqFilter,
} from './shell-read'

// Derived from gitleaks' default rules, loosened where key formats change.
const SECRET_RULES: readonly [string, RegExp][] = [
  ['private-key', /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ['aws-key', /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g],
  ['github-token', /\b(?:gh[pousr]_[0-9A-Za-z]{36}|github_pat_\w{82})\b/g],
  ['slack-token', /\bxox[abpers]-[0-9A-Za-z-]{10,}/g],
  ['slack-webhook', /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{43,56}/g],
  ['stripe-key', /\b[sr]k_(?:test|live|prod)_[0-9A-Za-z]{10,99}\b/g],
  ['google-api-key', /\bAIza[\w-]{35}(?![\w-])/g],
  ['anthropic-key', /\bsk-ant-[\w-]{20,}/g],
  ['openai-key', /\bsk-(?:proj|svcacct|admin)-[\w-]{20,}/g],
  // OpenRouter, Groq and xAI follow trufflehog's detectors; gitleaks has no rule for them.
  ['openrouter-key', /\bsk-or-v1-[0-9a-f]{64}\b/g],
  ['groq-key', /\bgsk_[A-Za-z0-9]{52}\b/g],
  ['xai-key', /\bxai-\w{80}\b/g],
  ['huggingface-token', /\bhf_[A-Za-z]{34}\b/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['gitlab-token', /\bglpat-[\w-]{20,}(?:\.[0-9a-z]{9}\b)?/g],
  ['vault-token', /\bhvs\.[\w-]{90,}/g],
  ['shopify-token', /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/g],
  ['sendgrid-key', /\bSG\.[\w=.-]{66}/g],
  ['age-key', /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}\b/g],
  ['jwt',/\bey[A-Za-z0-9_-]{17,}\.ey[A-Za-z0-9_-]{17,}\.[A-Za-z0-9_-]{10,}/g],
]

// What a listing puts before a line it shows: grep and rg (`a.txt:1:`, `a.txt:`, `HEAD:a.txt:1:`, `a.txt-3-` for a context line, a path
// with a space only beside a line number), diff (`+`, `-`, `> `, `< `) and numbered text (`12<tab>`, bat's `12 ` and `12 │ `).
// A path here holds no quote, brace or `=`, so code and JSON are not read as one.
const SHOWN_BY = String.raw`(?<shownBy>(?:(?:[^\s:"'{=]+:){1,4}|[^\s:"'{=][^\n:"'{=]*:\d+:(?:\d+:)?|(?:[^\s:"'{=][^\n:"'{=]{0,200}?-)?\d+-| ?[+-]{1,2}|[<>] |[ \t]*\d+(?:[ \t]| *[│→]))[ \t]*)`

// The rest of a value after its first character. #, $ and < start a comment, a $reference and a <placeholder> only at the front, but
// a `${…}` part ends the value, and so does a closing tag (`</event>`).
const REST = String.raw`(?:[^\s"'<$]|<(?!\/)|\$(?![{(]))`
// A quoted word with a colon after it, on the line below a name, is the next key of a YAML map.
const KEY_AHEAD = String.raw`["'][^"'\n]*["'][ \t]*:`
// These names say where a secret is: POSTGRES_PASSWORD_FILE, AWS_SECRET_NAME.
const NOT_A_PLACE = String.raw`(?!\w*_(?:FILE|PATH|NAME)\b)`

// .env style: UPPER_CASE name, unquoted or quoted value, not a $reference or <placeholder>. A leading quote is a list item
// (`"POSTGRES_PASSWORD=…",` in docker inspect). AUTH and PASS count only as the last whole word (REDISCLI_AUTH, DB_PASS),
// so AUTHOR, BYPASS and GOOGLE_OAUTH stay; PWD needs a prefix, so the shell's PWD and OLDPWD stay.
// Passwords are often short, so they hide from 8 characters and other secrets from 12. An opening tag may come first: the first
// line a Monitor watch reports reaches the model as `<event>DB_PASSWORD=…`.
// A dash before the name is a list item, the usual form in a compose file (`- DB_PASSWORD=…`). ENV and ARG are a Dockerfile's.
// Only a quoted value may stand on a later line, as a formatter writes it.
const envLine = (name: string, min: number) =>
  new RegExp(String.raw`^(?<head>(?:<[\w-]+>)?(?:[^\S\r\n]*|${SHOWN_BY})(?<item>-[ \t]+)?["']?(?:(?:export|ENV|ARG)[ \t]+)?${NOT_A_PLACE}(?:${name})[ \t]*=(?:[ \t]*["']?|\s*(?!${KEY_AHEAD})["']))(?<value>[^\s"'#$<]${REST}{${min - 1},})`, 'gm')
// Kubernetes: `- name: DB_PASSWORD` with its `value:` on the next line. `{{ … }}` is a template's reference.
const nameAndValue = (name: string, min: number) =>
  new RegExp(String.raw`(?<head>\bname:[ \t]+["']?${NOT_A_PLACE}(?:${name})["']?[ \t]*\r?\n(?:[ \t]*|${SHOWN_BY})value:[ \t]+["']?)(?<value>[^\s"'#$<{]${REST}{${min - 1},})`, 'g')
// code, JSON: a quoted literal assigned to a secret-shaped name. A formatter may put the literal on the next line. A `{name}`
// part means a template. The name is searched from the start of its word only: from every place in it, a long `w-w-w-…` would
// take quadratic time.
const quotedLiteral = (name: string, min: number) =>
  new RegExp(String.raw`(?<head>(?<![\w.-])[\w.-]*(?:${name})["']?\s*[:=](?:[ \t]*|\s*(?!${KEY_AHEAD}))(["']))(?<value>[^"'\s$<{](?:[^"'\s<{]|<(?!\/)|\{(?![^"'\s{}]*\})){${min - 1},})(?=\2)`, 'gi')

// Only the value is hidden; the name stays so the model knows the key exists.
// The look-ahead finds the word once, so a long `TOKENTOKEN…` is not read again from each of them.
const KEY_NAMES = String.raw`(?=[A-Z0-9_]*(?:SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL))[A-Z0-9_]+|(?:[A-Z0-9_]*_)?AUTH`
const LITERAL_KEYS = 'secret|token|(?:api|access|private|secret)[_-]?key'
const LITERAL_PASSWORDS = 'password|passwd|passphrase'
const PASSWORD_NAMES = String.raw`(?=[A-Z0-9_]*(?:PASSWORD|PASSWD|PASSPHRASE))[A-Z0-9_]+|(?:[A-Z0-9_]*_)?PASS|[A-Z0-9_]*_PWD`
const ASSIGNMENTS = [
  envLine(KEY_NAMES, 12),
  envLine(PASSWORD_NAMES, 8),
  nameAndValue(KEY_NAMES, 12),
  nameAndValue(PASSWORD_NAMES, 8),
  quotedLiteral(LITERAL_KEYS, 12),
  quotedLiteral(LITERAL_PASSWORDS, 8),
  // YAML, ini, .npmrc, Java properties: an unquoted value that runs to the end of the line. It needs a digit, and code punctuation
  // or a dotted name (`token: getToken(a),`, `password: config.db.password1`, `token: res.tokens[0]`) or a type (`token: Uint8Array`)
  // means it is code.
  new RegExp(String.raw`^(?<head>(?:<[\w-]+>)?(?:[ \t]*|${SHOWN_BY})(?:-[ \t]+)?(?:\/\/\S{1,200}:)?[\w.-]*(?:${LITERAL_KEYS}|${LITERAL_PASSWORDS})[ \t]*(?::[ \t]+|=(?![=>])[ \t]*))(?<value>(?=\S*\d)(?![A-Za-z_]\w*(?:\.\w+)+[ \t\r]*$|(?:(?:big)?u?int|float)\d+(?:clamped)?array\b)[^\s(,;{[\]$<#"'](?:[^\s(,;{[\]<"']|<(?!\/)){7,})(?=(?:<\/[\w-]+>)?[ \t\r]*$)`, 'gim'),
  // the password in a connection URL: redis://:pass@host, postgres://user:pass@host; it runs to the last @
  /(?<head>(?<![\w+.-])[\w+.-]*:\/\/[^\s:/@]*:)(?<value>[^\s/$<{[][^\s/]{7,})(?=@)/gi,
  // the password in a connection string: `Server=db;Password=…;`. A digit, and neither a path, a pattern, a dotted name nor a call
  /(?<head>(?:;[ \t]*(?:password|pwd)=|(?<![\w.$=-])(?:password|pwd)=(?=[^\s;"']{8,200};)))(?<value>(?=[^\s;"']{0,200}\d)(?!\w+(?:\.\w+)+[;"'\s]|[\w.]+\()[^\s;"'#$<{/~.[][^\s;"']{7,})/gi,
  // a HAR header or cookie value
  /(?<head>"name"\s*:\s*"(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)"\s*,\s*"value"\s*:\s*")(?<value>(?:[^"\\]|\\.){8,})(?=")/gi,
  // an Authorization header's credential, quoted or escaped in code and JSON; `Bearer YOUR_TOKEN` has no digit, so it
  // stays, and "basic" or "bearer" in prose has no header name. A folded header goes on in an indented line.
  /(?<head>\bauthorization[\\"'\x60]*\s*[:=]\s*[\\"'\x60]*(?:bearer|basic)(?:[ \t]+|[ \t]*\r?\n[ \t]+))(?<value>(?=[\w.~+/=-]*\d)(?=[\w.~+/=-]*[A-Za-z])[\w.~+/=-]{20,})/gi,
  // a credential in a URL query; the search for a digit is bounded, because `?token=?token=…` starts one at every name
  /(?<head>[?&](?:access_token|refresh_token|id_token|token|api_?key|client_secret|sig|signature|x-amz-signature|x-amz-security-token)=)(?<value>(?=[^\s&#"'<>$]{0,500}\d)[^\s&#"'<>$]{12,})/gi,
]

const tag = (rule: string) => `[secret-guard: ${rule}]`
const isExample = (match: string) => /example|dummy|placeholder/i.test(match)
// A file path is where a key lives, not the key (GOOGLE_APPLICATION_CREDENTIALS=/home/me/sa.json).
const isPath = (value: string) => /^(?:~|\.{1,2})?\/\S*\.\w+$/.test(value)
const hideable = (value: string) => !isExample(value) && !value.includes('[secret-guard') && !isPath(value)
// A listing shows source code line by line, and there a spaced `=` mostly sets a constant: `X_TOKEN = C.X_TOKEN`, `= TOKEN_READ |`,
// `= Set.new([`, `= 0x80,`, `= 'oauth2-token-header'`, a URL. So a value there needs a digit and must not read as a number, a call or
// joined words. A word is short and holds one run of digits, which a random key rarely keeps to.
const WORD = String.raw`(?:[a-z]{1,14}(?:\d{1,5}[a-z]{0,14})?|\d{1,5}[a-z]{0,14})`
const SHOWN_CODE = new RegExp(String.raw`^(?:(?:0x[\da-f]+|\d+)\W*$|https?:|[\w.:%]*[([{]|_*${WORD}(?:[._:-]+${WORD})+\W*$)`, 'i')
const isShownCode = (head: string, value: string) => /\s=\s*["']?$/.test(head) && (!/\d/.test(value) || SHOWN_CODE.test(value))
// In a whole file only a dotted name or a call after a spaced `=` is code (`X_TOKEN = C.X_TOKEN`, `= os.environ.get(`), since
// `DB_PASSWORD = correcthorsebattery` is a password. A call's value ends in punctuation, where the quote or the space cut it.
const NAME = String.raw`_*[a-z]{1,14}(?:\d{1,5}[a-z]{0,14})?(?:_+${WORD})*`
const CODE = new RegExp(String.raw`^${NAME}(?:(?:\.${NAME})+[,;)]*|(?:\.${NAME})*[([](?:.*[(),;:[\]])?)$`, 'i')
const isCode = (head: string, value: string) => /\s=[ \t]*$/.test(head) && CODE.test(value)

// Hides the known key formats.
const scrubKeys = (text: string, rules: string[]) => {
  let out = text
  for (const [rule, pattern] of SECRET_RULES) {
    out = out.replace(pattern, match => {
      // A cut-off private key runs to the end of the text, so the example check would read unrelated words.
      if (rule !== 'private-key' && isExample(match)) return match
      rules.push(rule)
      return tag(rule)
    })
  }
  return out
}

// The end of a private key whose start is not in the text, as in a Read from the middle of the file: from its END line upward, every
// line that ends in base64, behind what a listing puts before it. Only the last two may be short (a rest and PGP's checksum). One END
// counts per line, since each looks back to the start of its line.
const KEY_END = /(-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----)[^\n]*/g
const KEY_LINE = /^(?:.{0,300}[:-]\d+[:-]|\S{0,300}:|[ \t]*\d+(?:[ \t]| *[│→])|[<>+-])?[ \t"']*([A-Za-z0-9+/=]+)[ \t"',\\nr\r]*$/
const keyTails = (text: string): Span[] => [...text.matchAll(KEY_END)].flatMap(end => {
  let start = -1
  let lineStart = text.lastIndexOf('\n', end.index) + 1
  for (let count = 0; lineStart > 0; count++) {
    const from = text.lastIndexOf('\n', lineStart - 2) + 1
    const run = lineStart - from > 1000 ? undefined : KEY_LINE.exec(text.slice(from, lineStart - 1))?.[1]
    if (run === undefined || (run.length < 40 && count > 1)) break
    if (run.length >= 40) start = from + text.slice(from, lineStart - 1).lastIndexOf(run)
    lineStart = from
  }
  return start < 0 ? [] : [span(start, end.index + end[1]!.length - start, 'private-key')]
})

type Span = { start: number; end: number; rule?: string }
const span = (start: number, length: number, rule?: string): Span => ({ start, end: start + length, rule })

export const scrub = (text: string): { text: string; rules: string[] } => {
  const rules: string[] = []
  const known = scrubKeys(text, rules)
  // The assignments and the project's own formats read the same text, and what either finds is hidden. If one ran on the
  // other's output, a project format could take the `DB_` off `DB_PASSWORD=…` and leave the password. The project named each
  // format, so the example check does not apply to it. A tag already in the text is a span without a rule, so it stays whole.
  const spans = [...known.matchAll(/\[secret-guard: [a-z0-9-]+\]/g)].map(match => span(match.index, match[0].length))
  const tags = spans.length
  spans.push(...keyTails(known))
  for (const pattern of ASSIGNMENTS) for (const match of known.matchAll(pattern)) {
    const { head = '', value = '', shownBy, item } = match.groups ?? {}
    // A dash can also be a diff's removed line.
    if (hideable(value) && !isCode(head, value) && !((shownBy || item) && isShownCode(head, value))) spans.push(span(match.index + head.length, value.length, 'secret-value'))
  }
  for (const [rule, pattern] of project?.patterns ?? [])
    for (const match of known.matchAll(pattern)) spans.push(span(match.index, match[0].length, rule))
  if (spans.length === tags) return { text: known, rules }

  // Overlapping spans become one tag, named after the project's format when it has a part in it.
  const merged: Span[] = []
  for (const next of spans.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (!last || next.start >= last.end) merged.push(next)
    else {
      last.end = Math.max(last.end, next.end)
      if (last.rule === undefined || last.rule === 'secret-value') last.rule = next.rule ?? last.rule
    }
  }
  let out = ''
  let at = 0
  for (const { start, end, rule } of merged) {
    if (rule === undefined) continue
    rules.push(rule)
    out += known.slice(at, start) + tag(rule)
    at = end
  }
  return { text: out + known.slice(at), rules }
}

// A string field named like a secret is hidden whole. Paging cursors are named like tokens but are not secrets, and neither is
// fetch's `credentials: 'same-origin'` (its other modes, omit and include, are too short to hide).
const SECRET_FIELD = /(?:secret|token|password|passwd|passphrase|(?:api|access|private|secret)[_-]?key|credentials?|(?:^|[_-])auth|[_-]pwd)$/i
const CURSOR_FIELD = /(?:page|pagination|next|sync|continuation)_?token$/i
const secretField = (key: string, value: unknown) =>
  typeof value === 'string' && SECRET_FIELD.test(key) && !CURSOR_FIELD.test(key) && value !== 'same-origin' &&
  /^[^\s$<{](?:[^\s{]|\{(?![^\s{}]*\})){7,}$/.test(value) && !/^\d+$/.test(value) && hideable(value)

// Rewrites every string inside a value, keeping its shape.
export const scrubDeep = <T>(value: T, found: string[]): T => {
  if (typeof value === 'string') {
    const s = scrub(value)
    found.push(...s.rules)
    return s.text as T
  }
  if (Array.isArray(value)) return value.map(v => scrubDeep(v, found)) as T
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (!secretField(k, v)) return [k, scrubDeep(v, found)]
      found.push('secret-value')
      return [k, tag('secret-value')]
    })) as T
  return value
}

// When the scrub fails, a row keeps its blocks but none of its text. Only text and a tool result's content can be rewritten;
// the engine puts back every other block.
const WITHHELD = '[secret-guard: the check failed, so this text was withheld]'
export const withheld = <T extends { type: string; [field: string]: unknown }>(content: T[]): T[] =>
  content.map(block =>
    block.type === 'text' ? { ...block, text: WITHHELD }
    : block.type === 'tool_result' ? { ...block, content: typeof block.content === 'string' ? WITHHELD : [{ type: 'text', text: WITHHELD }] }
    : block)

// Browser profiles and password-manager data, whose paths can hold spaces (`Application Support`, `User Data`, `Login Data`,
// `Group Containers`). Local State holds the key that decrypts Chromium's cookies and passwords.
const SPACED_PATHS: readonly RegExp[] = [
  /\/library\/(application support|cookies)\/.*\/(login data|cookies|cookies\.sqlite|key4\.db|logins\.json)$/,
  /\/(google-chrome[^/]*|chromium|chrome|brave-browser|bravesoftware|microsoft-edge[^/]*|edge|firefox|mozilla)\/.*\/(login data[^/]*|(extension )?cookies(-journal)?|web data(-journal)?|local state|vpn tokens(-journal)?|cookies\.sqlite(-shm|-wal)?|key4\.db|logins(-backup)?\.(json|db)|formhistory\.sqlite)$/,
  /\/(library\/application support|appdata\/roaming)\/bitwarden(\/|$)/, /\/appdata\/local\/1password\/data(\/|$)/,
  /\/library\/group containers\/2bua8c4s2c\.com\.(1password|agilebits)(\/|$)/,
]

// Matched against the lowercased path with forward slashes and a leading slash.
const SENSITIVE_PATHS: readonly RegExp[] = [
  ...ENV_PATHS,
  /\/\.(aws|gem|cargo|config\/git)\/credentials(\.toml)?$/, /\/credentials\.json$/, /\/service-account[^/]*\.json$/, /\/\.vault-token$/, /\/\.vault_pass$/,
  // A bare `e.key` or `event.key` in a command is code reading a field (`store.get(e.key)`), not a key file; a path to one still counts.
  /^(?!\/([a-z]|this|self|event|evt|entry|item|node|props|row|pair|kv|obj)\.key$).*\.(key|p12|pfx|jks|keystore|ppk)$/,
  /\/id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /\/\.ssh\/(?!(known_hosts[^/]*|config|authorized_keys|[^/]+\.pub)$)[^/]+$/,
  /\/\.(npmrc|pypirc|netrc|git-credentials|pgpass|my\.cnf|s3cfg)$/, /\/_netrc$/,
  /\/\.(bash|zsh|sh|python|node_repl|psql|mysql|sqlite|rediscli)_history$/, /\/\.zhistory$/, /\/fish_history$/, /\/\.zsh_sessions\/[^/]+\.history(new)?$/,
  /\/\.aws\/(sso|cli)\/cache\//, /\/\.config\/gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials\/)/,
  /\/\.azure\/(accesstokens\.json|msal_token_cache[^/]*)$/, /\/\.kube\/config(-[^/]+)?$/, /\/\.docker\/config\.json$/,
  /\/\.config\/gh\/hosts\.yml$/, /\/\.config\/glab-cli\/config\.yml$/, /\/\.config\/rclone\/rclone\.conf$/,
  /\/\.gnupg\/[^/]+/, /\/\.terraform\.d\/credentials\.tfrc\.json$/,
  /\.tfstate(\.backup)?$/, /\/terraform\.tfvars(\.json)?$/, /\.auto\.tfvars(\.json)?$/,
  // Coding agents keep their logins in an auth.json under a dot folder (`~/.codex`, `~/.pi/agent`).
  /\/\.claude\/\.credentials\.json$/, /\/\.[^/]+\/(?:[^/]+\/)*auth\.json$/, /\/\.gemini\/oauth_creds\.json$/,
  /\/\.wrangler\/config\/default\.toml$/, /\/\.config\/github-copilot\/(apps|hosts)\.json$/,
  /\/library\/keychains\//, ...SPACED_PATHS,
  // A vault folder counts as a whole, so `tar` or `cp -r` of it is caught.
  /\.kdbx$/, /\/(\.password-store|\.config\/(1password|bitwarden)|\.(lastpass|bitwarden)|\.var\/app\/com\.bitwarden\.desktop)(\/|$)/,
  // Any `environ`: in `/proc/$(pgrep x)/environ` the `$(` splits the path, leaving `/environ`.
  /\/environ$/, /\/run\/secrets\//, /\/etc\/shadow$/, /\/etc\/ssh\/ssh_host_[^/]+_key$/,
]

const withHome = (path: string, home: string) => path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home)

// What the project's .claude/secret-guard.json adds, read at session start. Module state starts over on reload, and session.start
// runs again then. Every path check starts from the built-in rules plus the project's, so a project can only add.
const BUILT_IN_RULES: ReadonlySet<string> = new Set([...SECRET_RULES.map(([rule]) => rule), 'secret-value'])
let project: ProjectRules | undefined
let activePaths: readonly PathRule[] = SENSITIVE_PATHS
let activeSpacedPaths: readonly PathRule[] = SPACED_PATHS
// The tag of a hidden value, by any rule name: a resumed session can hold tags of a project rule that is gone.
const EMITTED_TAG = /\[secret-guard: [a-z0-9][a-z0-9-]{0,39}\]/

const useProjectRules = (rules: ProjectRules | undefined) => {
  project = rules
  activePaths = [...SENSITIVE_PATHS, ...(rules?.paths ?? [])]
  activeSpacedPaths = [...SPACED_PATHS, ...(rules?.spacedPaths ?? [])]
}

export const sensitivePath = (path: string, home: string, rules = activePaths, budget = matchBudget()): boolean => {
  // `$APPDATA` and `$LOCALAPPDATA` (Git Bash) and their `%…%` forms (cmd) become Windows paths, so the AppData rules see them.
  const expanded = withHome(path, home)
    .replace(/^(?:\$\{?|%)(local)?appdata(?:\}|%)?(?=[\\/]|$)/i, (_, local) => `C:\\AppData\\${local ? 'Local' : 'Roaming'}`)
  // A backslash separates directories only in a Windows path; elsewhere it is part of a search pattern (`grep '\.env'`).
  const isWindowsPath = /^(?:[a-z]:\\|\\\\)/i.test(expanded)
  const p = pathKey(('/' + (isWindowsPath ? expanded.replace(/\\/g, '/') : expanded)).replace(/\/+/g, '/'))
  return rules.some(r => r.test(p, budget))
}

const SECRET_NAME = String.raw`[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL)`
const KNOWN_NAME = String.raw`(?:(?:DB|DATABASE|SMTP|MAIL|ADMIN)_PASS|MYSQL_PWD|REDISCLI_AUTH)\b`
// Options between a program and its subcommand, each with a value or without one: `kubectl -n prod get secret`. Only options, so that
// `git commit -m "… credential fill"` runs.
const OPTIONS = String.raw`(?:\s+-\S*(?:\s+(?:"[^"]*"|'[^']*'|[^\s"'-]\S*))?)*\s+`
const after = (program: string, subcommand: string) => new RegExp(`^${program}${OPTIONS}(?:${subcommand})`)

const SECRET_COMMANDS: readonly RegExp[] = [
  /^(printenv|compgen -v)\b/, /^(set|export|export -p)$/,
  // declare and typeset print every variable when given no name, and a named one with -p (zsh's -m takes a name pattern).
  /^(declare|typeset)(\s+-\S+)*$/, /^(declare|typeset)\b.*\s-[a-zA-Z]*[pm]/,
  /^(sops\b.*\s(-d|--decrypt|decrypt)|age\b.*\s(-d|--decrypt)|gpg2?\b.*\s(-[a-zA-Z]*d|--decrypt|--export-secret-(sub)?keys))(\s|=|$)/,
  /^ansible-vault (view|decrypt)\b/,
  // pass prints an entry by default; listing, managing and copying to the clipboard do not.
  /^pass(?=\s+\S)(?!\s+(ls|list|find|search|insert|add|rm|remove|delete|mv|rename|cp|copy|git|init|help|version|edit|--help|--version)(\s|$))(?!.*\s(-c\d*|--clip(=\d+)?)(\s|$))/,
  after('gcloud', String.raw`secrets versions access\b|auth (?:application-default )?print-(?:access|identity)-token\b`), after('az', String.raw`keyvault secret (?:show|download)\b`),
  after('security', String.raw`(?:find-generic-password|find-internet-password|dump-keychain)\b`),
  /^gh auth (token|status .*(-t|--show-token))\b/,
  after('aws', String.raw`configure (?:get|export-credentials)|sts get-session-token|secretsmanager get-secret-value|ssm get-parameters?\b.*--with-decryption`),
  /^az account get-access-token\b/,
  after('kubectl', String.raw`config view .*--raw|get secrets?\b`),
  // credential.helper names the helper program, not a secret.
  after('git', String.raw`credential fill|config .*--get.*credential(?!\.helper\b)`),
  after('vault', String.raw`(?:read|kv get)\b`), after('doppler', String.raw`secrets\b`), /^heroku auth:token\b/,
  // Global options can come before the subcommand (`bw --session x get …`). A session key opens the whole vault, so the
  // commands that print one count too.
  /^bw\b(?=.*\s(get|export|receive|unlock)\b|.*\slist\s+items\b)/,
  /^op\b(?=.*\s(read|inject|signin)\b|.*\sdocument\s+get\b|.*\sitems?\s+get\b.*\s--(reveal|otp|format)\b)/,
  new RegExp(String.raw`^(echo|printf|print)\b.*\$\{?${SECRET_NAME}|<<<\s*["']?\$\{?${SECRET_NAME}`, 'i'),
  // Names known to hold a secret, since `echo "$TESTS_PASS passed"`, $ORIG_PWD and $USE_AUTH hold none.
  new RegExp(String.raw`^(echo|printf|print)\b.*\$\{?${KNOWN_NAME}|<<<\s*["']?\$\{?${KNOWN_NAME}`),
]

// `env` with no command prints the environment, whatever options or assignments come with it.
const ASSIGNMENT = String.raw`[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'"])*`
const ENV_ALONE = new RegExp(String.raw`^(?:${ASSIGNMENT}\s+)*(?:\S*\/)?env(?:\s+(?:-[uC]\s+\S+|-\S+|${ASSIGNMENT}))*$`)

// A script that prints one secret-named variable (`node -p process.env.GITHUB_TOKEN`, `print(os.getenv("API_KEY"))`). The print
// and the read sit in one statement; `!process.env.X` only tests it.
const ENV_VALUE = String.raw`(?<!!)(?:process\.env(?:\.|\[\s*["'\x60])|os\.environ(?:\.get\(\s*|\[\s*)["']|os\.getenv\(\s*["']|ENV(?:\.fetch\(\s*|\[\s*)["'])${SECRET_NAME}(?:_\w*)?\b`
const PRINTS_SECRET_VARIABLE = new RegExp(String.raw`\b(?:console\.\w+|print|puts|pp?|JSON\.stringify|json\.dumps|write)\b[^;&|\n]*?${ENV_VALUE}`, 'i')

// Outside these, ls or stat print only a name; through a pipe, `$(…)` or a backtick that name reaches a command that reads it.
const PASSES_OUTPUT = /(?<!\|)\|(?!\|)|\$\(|\x60/

// The command a segment runs: without leading `NAME=value` assignments or `env` and its options, and without the directory of a
// full path, so `AWS_PROFILE=x aws …`, `env -i printenv` and `/usr/bin/printenv` meet the rules above. Bare `env` stays.
const commandHead = (segment: string) =>
  segment.replace(/^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S)*\s+|env(?:\s+-[uC]\s+\S+|\s+-\S+)*\s+)+/, '').replace(/^\S*\/(?=\S)/, '')

// Prose names files too (`copy .env.example, then`). Trailing punctuation after a name is dropped, but not after `.` or `/`,
// so `~/.ssh/.` still names the folder.
const withoutTrailingPunctuation = (word: string) => word.replace(/(?<=[^./])[.,;:!?)]+$/, '')

// These touch a credential file without printing what is in it. ssh-keygen and ssh-add print a public key at most, except
// `ssh-keygen -i`, which prints a converted private key.
const NON_READING = new Set(['ls', 'stat', 'test', '[', 'touch', 'chmod', 'chown', 'rm', 'ssh-keygen', 'ssh-add'])

// ssh, scp and sftp read the key given with -i or IdentityFile and print none of it, also in `GIT_SSH_COMMAND="ssh -i …"`. Only
// their own options count, up to the destination: in `ssh host grep -i x .env` the -i is the remote grep's. The letters are the
// options that take a value. Returns the indexes of the key words.
const SSH_VALUE_OPTIONS = new Map([['ssh', 'BbcDEeFIiJLlmOoPpQRSWw'], ['scp', 'cDFiJloPSX'], ['sftp', 'BbcDFiJloPRSsX']])
const sshKeys = (words: string[], commandIndex: number) => {
  const keys = new Set<number>()
  words.forEach((program, start) => {
    const values = SSH_VALUE_OPTIONS.get(program.replace(/^\S*\//, ''))
    if (!values || (start !== commandIndex && !(start < commandIndex && words[start - 1] === 'GIT_SSH_COMMAND'))) return
    // The ssh in GIT_SSH_COMMAND ends where the real command starts.
    const end = start === commandIndex ? words.length : commandIndex
    for (let index = start + 1; index < end; index++) {
      const word = words[index] ?? ''
      if (!word.startsWith('-') || word === '--') break
      const at = [...word].findIndex((letter, position) => position > 0 && values.includes(letter))
      if (at === -1) continue
      const value = at + 1 < word.length ? index : ++index
      if (value >= end) break
      if (word[at] === 'i') keys.add(value)
      // pathWords splits `-o IdentityFile=key` at `=`, so an -o value is two words.
      else if (word[at] === 'o' && /identityfile$/i.test(words[value] ?? '') && value + 1 < end) keys.add(++index)
      else if (word[at] === 'o') index++
    }
  })
  return keys
}

// A commit message, title or body names files without reading them, so its quoted text is not read. In git only -m takes
// text (`-t` names a template file), and a message or body file (`-F`, `--body-file`) is still read.
const QUOTED_TEXT = String.raw`("(?:[^"\\$\x60]|\\.)*"|'[^']*')`
const GIT_MESSAGE = new RegExp(String.raw`(?<=\s(?:-[a-zA-Z]*m|--message)[\s=])${QUOTED_TEXT}`, 'g')
const GH_TEXT = new RegExp(String.raw`(?<=\s(?:-[tbn]|--title|--body|--notes)[\s=])${QUOTED_TEXT}`, 'g')
const withoutProse = (segment: string, head: string) =>
  /^git (commit|tag|merge|stash)\b/.test(head) ? segment.replace(GIT_MESSAGE, '""')
  : /^gh (issue|pr|release) /.test(head) ? segment.replace(GH_TEXT, '""')
  : segment

// The words a segment reads as files. Undefined when its command only names them; an ssh key or a cp or mv target is left out.
const readWords = (seg: string, head: string, text: string, passesOutput: boolean, keepsQuoted = false): string[] | undefined => {
  const words = pathWords(withoutJqFilter(text), keepsQuoted)
  // The command comes from the head: pathWords splits `ls=1 cat .env` at `=`, so its first word is `ls`.
  // `if`, `while` and `!` can stand before a test (`if [ ! -f .env ]; then`).
  const cmd = head.replace(/^(?:(?:if|elif|while|until|!)\s+)+(?=(?:test|\[)\s)/, '').split(/\s+/)[0] ?? ''
  if (NON_READING.has(cmd) && !passesOutput && !(cmd === 'ssh-keygen' && /\s-[a-zA-Z]*i/.test(head))) return undefined
  const keys = sshKeys(words, pathWords(seg, keepsQuoted).length - pathWords(head, keepsQuoted).length)
  const read = words.filter((_, index) => !keys.has(index))
  // cp and mv read only their sources: a credential file as the target is setup, as the source it could be copied out and read.
  return cmd === 'cp' || cmd === 'mv' ? read.slice(1, -1) : read
}

export const secretCommand = (command: string, home: string, budget = matchBudget()): string | undefined => {
  // A script that prints the whole environment is printenv by another name.
  const runnable = withoutDataHeredocs(command)
  if (/\b(console\.log|print|JSON\.stringify|json\.dumps)\(\s*(process\.env|os\.environ)\s*\)/.test(runnable)) return 'printing the whole environment prints secrets'
  if (PRINTS_SECRET_VARIABLE.test(runnable)) return 'printing a secret-named variable prints its value'
  const passesOutput = PASSES_OUTPUT.test(runnable)
  for (const seg of commandSegments(runnable)) {
    const head = commandHead(seg)
    if (ENV_ALONE.test(seg)) return '`env` with no command prints the whole environment'
    if (SECRET_COMMANDS.some(r => r.test(head))) return `\`${head.split(/\s+/).slice(0, 3).join(' ')}\` prints secrets`
    if (jqReadsEnvironment(head)) return '`env` in a jq filter prints the whole environment'
    const text = withoutProse(seg, head)
    const sources = readWords(seg, head, text, passesOutput)
    if (!sources) continue
    const token = sources.find(w => sensitivePath(withoutTrailingPunctuation(w), home, activePaths, budget))
    if (token) return `${token} is a credential file`
    // A quoted sentence ends like many paths (`-m "~/.ssh/config: add a host"`), so a whole quoted word is held only to
    // the rules for paths with spaces, the ones that need one.
    const quotedPath = quotedWords(text).find(word => sensitivePath(word, home, activeSpacedPaths, budget))
    if (quotedPath) return `${quotedPath} is a credential file`
  }
  return undefined
}

// The field that names the file, or the list of files, a tool opens or sends.
const FILE_TOOLS: Record<string, string> = {
  Read: 'file_path', Edit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path', Grep: 'path', LSP: 'filePath',
  SendUserFile: 'files', SendFile: 'files', Artifact: 'file_path', ArtifactData: 'file_path', Projects: 'local_path',
}
// The tools whose `command` a shell runs.
const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell'])
const LOCAL_WRITES = new Set(['Write', 'Edit', 'NotebookEdit'])

// Every file a call opens or sends. `files` of an Artifact is a list of { path } or a map of published path to a source or { from },
// and its sources start at `root`. A DesignSync localPath starts at a folder an earlier call named, so its own spelling is all there is.
const filePaths = (tool: string, args: Record<string, unknown>): string[] => {
  const entries = (value: unknown) => (value !== null && typeof value === 'object' ? Object.values(value) : []) as (Record<string, unknown> | null)[]
  const paths: unknown[] = [args[FILE_TOOLS[tool] ?? '']].flat()
  if (tool === 'Artifact') for (const entry of entries(args.files)) {
    const source = typeof entry === 'string' ? entry : entry?.from ?? entry?.path
    if (typeof source === 'string') paths.push(joinPath(typeof args.root === 'string' && args.root ? args.root : '.', source))
  }
  if (tool === 'Artifact' || tool === 'ArtifactData') paths.push(...entries(args.writes).map(write => write?.file_path))
  if (tool === 'DesignSync') paths.push(...entries(args.files).map(file => file?.localPath))
  return paths.filter(path => typeof path === 'string')
}

// A tag in a file write, a shell command (`sed -i`, `>`) or an MCP call can replace the real value. A command's description is only
// shown, and an old_string holding a tag cannot match the file anyway, so checking every other field costs nothing.
export const writesPlaceholder = (tool: string, args: Record<string, unknown>) =>
  (LOCAL_WRITES.has(tool) || SHELL_TOOLS.has(tool) || tool.startsWith('mcp__')) &&
  EMITTED_TAG.test(JSON.stringify(SHELL_TOOLS.has(tool) ? { ...args, description: undefined } : args))

const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value !== null && typeof value === 'object' ? Object.values(value).flatMap(strings) : []

// The JSON text shows a value beside its field name (`"password":"…"`). It also escapes quotes, backslashes and line breaks, so a
// key after a line break or a project prefix with a quote is looked for in the fields themselves.
const sendsSecret = (args: Record<string, unknown>) =>
  scrub(JSON.stringify(args)).rules.length > 0 || strings(args).some(text => {
    const rules: string[] = []
    scrubKeys(text, rules)
    return rules.length > 0 || (project?.patterns ?? []).some(([, pattern]) => text.search(pattern) !== -1)
  })

const READ_HINT = `Do not try another way to read it. To learn whether a .env-style file sets a variable, call ${ENV_CHECK_TOOL} (load it with ToolSearch first), which never shows the value. Otherwise use a template such as .env.example, or ask the user to run the step and share only what is safe.`
const SEND_HINT = 'Take the secret out of the call. If the step needs it, ask the user to run it themselves.'
const FAILED_HINT = 'Do not retry it the same way. Tell the user, who can run the step themselves.'
const RAN_HINT = 'Do not run it again. Check its effect another way, or tell the user it may have run.'
const OLD_HINT = 'The file holds the real value there, so the text cannot match. Use an old_string that leaves out the hidden value, such as the lines before or after it.'
const WRITE_HINT = 'That would replace the real value with the tag. Change only what you need and leave hidden values untouched, or ask the user to make the change.'

// Module state starts over on reload; the counts are this load's.
const tally = { hidden: 0, blocked: 0, scrubOff: true }
let home = ''

// What was blocked or hidden, for /secret-guard. Sources and categories are fixed labels (a tool name, a door, a rule name),
// never the text of a command, a path or a value: those can hold the secret itself.
type Kind = 'blocked' | 'hidden'
type Group = { kind: Kind; source: string; category: string; count: number }
const BLOCKED = {
  file: 'credential file',
  link: 'link to a credential file',
  command: 'secret command',
  commandFile: 'credential file in a command',
  tooMany: 'too many file checks',
  tooMuch: 'too much glob matching',
  send: 'would send a secret',
  tag: 'would write a hidden-value tag',
  oldTag: 'hidden-value tag in old_string',
  failedBefore: 'check failed before the call',
  failedAfter: 'check failed after the call started',
  mention: 'credential file mention',
} as const
const RECENT_LIMIT = 10
const groups = new Map<string, Group>()
const recent: { at: number; kind: Kind; source: string; category: string }[] = []

// A cheap push: the tool.call handler that runs when a check fails has one second.
const record = (kind: Kind, source: string, category: string, count = 1) => {
  const key = [kind, source, category].join('\0')
  const group = groups.get(key) ?? { kind, source, category, count: 0 }
  group.count += count
  groups.set(key, group)
  recent.push({ at: Date.now(), kind, source, category })
  if (recent.length > RECENT_LIMIT) recent.shift()
}

// One event per rule, with the rule's count: a result that held three keys of one kind is one hide of that rule.
const recordHidden = (source: string, found: string[]) => {
  const counts = new Map<string, number>()
  for (const rule of found) counts.set(rule, (counts.get(rule) ?? 0) + 1)
  for (const [rule, count] of counts) record('hidden', source, rule, count)
}

const COMMAND = 'secret-guard'
const commandSpec = { name: COMMAND, description: 'Shows what secret-guard blocked or hid in this session', immediate: true } as const

// The engine puts the plugin name before the answer, so the text does not repeat it.
// toTimeString starts with the local HH:MM:SS.
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)

// What the project's file added and what it left out, by key name only: an entry's text could be a secret.
const SKIPPED_SHOWN = 10
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const projectLines = () => {
  if (!project) return []
  const rows = project.skipped.slice(0, SKIPPED_SHOWN).map(item => `  skipped: ${item}`)
  if (project.skipped.length > SKIPPED_SHOWN) rows.push(`  and ${project.skipped.length - SKIPPED_SHOWN} more skipped`)
  return [`Project rules: ${count(project.paths.length, 'file')}, ${count(project.patterns.length, 'pattern')} (${PROJECT_FILE})`, ...rows]
}

export const blocksView = (t: typeof tally = tally) => {
  if (t.blocked === 0 && t.hidden === 0) return ['Nothing blocked or hidden since this load.', ...projectLines()].join('\n')
  const lines = [`Since this load: ${t.blocked} blocked, ${t.hidden} hidden`, ...projectLines()]
  for (const [kind, title] of [['blocked', 'Blocked'], ['hidden', 'Hidden']] as const) {
    const rows = [...groups.values()].filter(g => g.kind === kind).sort((a, b) => b.count - a.count)
    if (rows.length > 0) lines.push('', title, ...rows.map(g => `  ${g.source} · ${g.category}: ${g.count}`))
  }
  lines.push('', `Last ${recent.length}, newest first`, ...[...recent].reverse().map(r => `  ${clock(r.at)}  ${r.kind}  ${r.source} · ${r.category}`))
  return lines.join('\n')
}

export const statusText = (t: typeof tally) => {
  const light = t.blocked > 0 ? '🔴' : t.hidden > 0 ? '🟡' : '🟢'
  const parts = [t.hidden > 0 ? `${t.hidden} hidden` : 'none seen', t.blocked > 0 ? `${t.blocked} blocked` : '']
  return `${light} secrets: ${parts.filter(Boolean).join(', ')}${t.scrubOff ? ' · env scrub off' : ''}`
}

function show($: EngineInterface) {
  $.ui.status(statusText(tally))
}

// Reads the project's file. A file that cannot be used leaves the built-in rules on, and one toast says what was skipped,
// by key name, never by the text of an entry.
const TOAST_SHOWN = 5
const loadProject = async ($: EngineInterface, cwd: string, isLatest: () => boolean) => {
  const rules = await loadProjectRules($, cwd, home, BUILT_IN_RULES).catch(() => undefined)
  if (!isLatest()) return
  useProjectRules(rules)
  if (!rules || rules.skipped.length === 0) return
  const more = rules.skipped.length - TOAST_SHOWN
  try {
    $.ui.toast(`${PROJECT_FILE} skipped: ${rules.skipped.slice(0, TOAST_SHOWN).join(', ')}${more > 0 ? `, and ${more} more` : ''}`, { timeoutMs: 10_000 })
  } catch { /* the view lists them too */ }
}

// Rows and calls can come in before session.start has run, as when Claude Code replaces the hooks process, so every check waits
// for the rules, but not longer than this. Without them the built-in rules hold, and rules that come late still take effect. Of two
// loads the one that started last wins.
const LOAD_WAIT_MS = 3000
let loading: Promise<void> | undefined
let loads = 0
const load = ($: EngineInterface, cwd?: string) => new Promise<void>(resolve => {
  const id = ++loads
  const timer = $.clock.after(LOAD_WAIT_MS, resolve)
  const read = async () => {
    home = (await $.env.get('HOME')) ?? ''
    await loadProject($, cwd ?? (await $.session.cwd()), () => id === loads)
  }
  void read().catch(() => { /* the built-in rules are on */ }).then(() => (timer.cancel(), resolve()))
})

// A link named like any file can lead to a credential file.
const leadsToCredentialFile = async ($: EngineInterface, path: string, budget = matchBudget()) => {
  const real = (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
  return real !== undefined && sensitivePath(real, home, activePaths, budget)
}

const joinPath = (dir: string, path: string) => path.startsWith('/') || dir === '.' ? path : `${dir.replace(/\/$/, '')}/${path}`

// The words that a command reads, as paths: home spelled out, under a plain `cd` before them. A word with `$` or a backtick is
// left out, an option too, and so is all that echo and printf get, since they open nothing. A quoted word comes whole. A name that
// `find` only prints is no file read.
const fileWords = (command: string) => {
  const runnable = withoutHeredocs(command)
  const passesOutput = PASSES_OUTPUT.test(runnable)
  const words: { word: string; path: string; isQuoted: boolean }[] = []
  let dir = '.'
  for (const seg of commandSegments(runnable)) {
    const head = commandHead(seg)
    const cd = /^cd\s+([^\s'"\\$`-][^\s'"\\$`]*)$/.exec(head)
    if (cd) dir = joinPath(dir, withHome(cd[1] ?? '', home))
    if (cd || /^(echo|printf)\b/.test(head)) continue
    const unquoted = unquotedWords(seg)
    const text = withoutProse(seg, head)
    let cmd: string | undefined = pathWords(head)[0]
    for (const word of readWords(seg, head, text, passesOutput) ?? []) {
      const path = withHome(word, home)
      if (word === cmd) cmd = undefined
      else if (unquoted.has(word) && !word.startsWith('-') && !/[$`]/.test(path)) words.push({ word, path: joinPath(dir, path), isQuoted: false })
    }
    if (/^find\b/.test(head) && !passesOutput && !/\s-(?:exec|ok)/.test(head)) continue
    for (const word of readWords(seg, head, text, passesOutput, true) ?? []) {
      const path = withHome(word, home)
      if (word !== '' && !unquoted.has(word) && !word.startsWith('-') && !/[$`]/.test(path)) words.push({ word, path: joinPath(dir, path), isQuoted: true })
    }
  }
  return words
}

// Every plain word costs a call, the numbers of a `for` loop too, so a low limit refuses everyday commands. The calls run one by one
// and stop the hook's 10-second clock, so this keeps the wait short.
const FS_CALLS = 1024
const TOO_MANY = `the command needs more than ${FS_CALLS} file system checks`
const TOO_MANY_HINT = 'Split it into smaller commands, or name the files instead of a pattern.'
const TOO_MUCH_HINT = `Name fewer files in one call, or tell the user that ${PROJECT_FILE} holds globs that are slow to match.`
// What may let `*` match a dotfile: a command that can change shell options, whatever it sets (`shopt -s dotglob`, zsh's
// `setopt globdots` or `set -4`, `eval`, a sourced file, or a command name that is not a plain word, after `then`, `{` or a
// precommand such as `noglob` too), an option name anywhere, a GLOBIGNORE, or a zsh D qualifier such as `*(D)`. Names are matched
// with quotes, backslashes and underscores taken out, since zsh ignores underscores and case in option names.
const OPTION_COMMAND = new RegExp(String.raw`^(?:(?:if|then|else|elif|do|while|until|!|\{|noglob|nocorrect|-|command|exec|time|nohup|sudo)\s+)*`
  + String.raw`(?:(?:set|setopt|unsetopt|shopt|emulate|eval|source|builtin)\b|\.\s|[$'"\\\x60])`)
const DOT_GLOB = /dotglob|globdots|globignore|[*?\]]\([^()|]*D/i
const dotGlob = (command: string) =>
  DOT_GLOB.test(command.replace(/['"\\_]/g, '')) || commandSegments(command).some(seg => OPTION_COMMAND.test(commandHead(seg)))

// After the name check: expands the globs and braces the shell would (`cat ~/.aw?/credentials`) and follows links (`cat notes`,
// where notes leads to .env). The deny names the word typed, never where it leads.
// ponytail: `**` is one level; past FS_CALLS calls it denies, a split command passes.
const fileReason = async ($: EngineInterface, command: string, budget: Budget): Promise<string | undefined> => {
  const dots = dotGlob(command)
  let calls = 0
  const cache = <T>(map: Map<string, Promise<T | undefined>>, key: string, run: () => Promise<T>) => {
    const hit = map.get(key)
    if (hit) return hit
    if (++calls > FS_CALLS) throw TOO_MANY
    const made = run().catch(() => undefined)
    map.set(key, made)
    return made
  }
  const lists = new Map<string, Promise<FsEntry[] | undefined>>()
  const stats = new Map<string, Promise<FsStat | undefined>>()
  const list = (dir: string) => cache(lists, dir, () => $.fs.list(dir))
  const stat = (path: string) => cache(stats, path, () => $.fs.stat(path, { resolve: true }))
  const real = async (path: string) => (await stat(path))?.realPath
  const isCredentialFile = (path: string) => sensitivePath(path, home, activePaths, budget)

  // Walks a glob a folder at a time. A match keeps its entry when the last part was a pattern.
  const matches = async (pattern: string) => {
    const parts = pattern.split('/')
    const first = parts.findIndex(isGlob)
    let found: { path: string; dir?: string; entry?: FsEntry }[] = [{ path: parts.slice(0, first).join('/') || (pattern.startsWith('/') ? '/' : '.') }]
    for (const [at, part] of parts.entries()) {
      if (at < first || part === '') continue
      const re = isGlob(part) ? globPart(part, dots) : undefined
      const isLast = at === parts.length - 1
      const next: typeof found = []
      for (const { path } of found) {
        if (!re) next.push({ path: joinPath(path, part) })
        else for (const entry of (await list(path)) ?? [])
          if (re.test(entry.name) && (isLast || entry.kind === 'dir' || entry.isLink)) next.push({ path: joinPath(path, entry.name), dir: path, entry })
      }
      found = next
    }
    return found
  }

  try {
    for (const { word, path, isQuoted } of fileWords(command)) {
      // Quoted text may be a sentence that names a file, so a quoted word counts only when the file is there.
      if (isQuoted) {
        if (isCredentialFile(path) && await stat(path)) return `${word} is a credential file`
        continue
      }
      const paths = braceWords(path)
      if (!paths) return TOO_MANY
      for (const each of paths) {
        const isPattern = each !== path || isGlob(each)
        if (isCredentialFile(each)) return `${word} ${isPattern ? 'matches' : 'is'} a credential file`
        for (const { path: found, dir, entry } of isGlob(each) ? await matches(each) : [{ path: each }]) {
          if (isCredentialFile(found)) return `${word} matches a credential file`
          // A plain entry's own path is its folder's, so one stat per folder covers every match in it.
          const base = entry && !entry.isLink && dir ? await real(dir) : undefined
          const to = base !== undefined && entry ? joinPath(base, entry.name) : await real(found)
          if (to !== undefined && isCredentialFile(to)) return `${word} leads to a credential file`
        }
      }
    }
  } catch (error) {
    if (error === TOO_MANY) return TOO_MANY
    throw error
  }
  return undefined
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await (loading = load($, e.cwd))
    tally.scrubOff = (await $.env.get('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')) !== '1'
    show($)
    // The status and the tool matter more than the command: a refused registration must not stop them.
    try { await $.command.register(commandSpec) } catch { /* the status line still shows the counts */ }
    await $.tool.register(envCheckSpec)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    await (loading ??= load($))
    const args = e as Record<string, unknown>
    const deny = (category: string, reason: string, hint = READ_HINT) => {
      tally.blocked++
      record('blocked', e.tool, category)
      show($)
      return { deny: `secret-guard: ${reason}. ${hint}` }
    }

    const budget = matchBudget()
    try {
      for (const path of filePaths(e.tool, args)) {
        if (sensitivePath(path, home, activePaths, budget)) return deny(BLOCKED.file, `${path} is a credential file`)
        if (await leadsToCredentialFile($, path, budget)) return deny(BLOCKED.link, `${path} leads to a credential file`)
      }
      if (SHELL_TOOLS.has(e.tool) && typeof args.command === 'string') {
        const printed = secretCommand(args.command, home, budget)
        if (printed) return deny(BLOCKED.command, printed)
        const reason = await fileReason($, args.command, budget)
        if (reason) return reason === TOO_MANY ? deny(BLOCKED.tooMany, reason, TOO_MANY_HINT) : deny(BLOCKED.commandFile, reason)
      }
    } catch (error) {
      if (error === TOO_MUCH_MATCHING) return deny(BLOCKED.tooMuch, TOO_MUCH_MATCHING, TOO_MUCH_HINT)
      throw error
    }
    if (!LOCAL_WRITES.has(e.tool) && sendsSecret(args)) return deny(BLOCKED.send, 'this call would send a secret', SEND_HINT)
    if (writesPlaceholder(e.tool, args)) {
      return e.tool === 'Edit' && !writesPlaceholder(e.tool, { ...args, old_string: undefined })
        ? deny(BLOCKED.oldTag, 'old_string holds a hidden-value tag', OLD_HINT)
        : deny(BLOCKED.tag, 'this call would write a hidden-value tag', WRITE_HINT)
    }

    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError) return ran
    const found: string[] = []
    const result = scrubDeep(ran.result, found)
    if (found.length === 0) return ran
    tally.hidden += found.length
    recordHidden(e.tool, found)
    show($)
    return { result, context: ran.context }
  }).catch(($, e, next) => {
    // A failed hook is skipped, so the tool would run, or its raw result would stand. Refuse in both cases: replaying `next`
    // here would hand back the unscrubbed result. The handler has one second, so it does nothing else.
    tally.blocked++
    record('blocked', e.tool, next.called ? BLOCKED.failedAfter : BLOCKED.failedBefore)
    show($)
    // Once `next` was called the tool may have run (a push, a write), and a refusal undoes nothing, so the model must not
    // read it as "did not run".
    return next.called
      ? { deny: `secret-guard: the check failed after the call started. It may have run; its output was withheld. ${RAN_HINT}` }
      : { deny: `secret-guard: the check failed, so the call was refused before it ran. ${FAILED_HINT}` }
  })

  // Added after the hook above, so its argument check and result scrub run around this one.
  on('tool.call', { tool: ENV_CHECK_TOOL }, ($, e) => envCheck($, home, e as Record<string, unknown>))
    .catch(() => ({ isError: true as const, result: 'env_check failed. Ask the user to check the file.' }))

  // A file added with `@` raises no tool.call. Its deny reason reaches only the debug log, so a toast tells the user.
  on('prompt.mention', async ($, e, next) => {
    await (loading ??= load($))
    if (!sensitivePath(e.path, home) && !(await leadsToCredentialFile($, e.path))) return next(e)
    tally.blocked++
    record('blocked', '@ mention', BLOCKED.mention)
    show($)
    $.ui.toast(`@${e.mention} was not attached, because it is a credential file.`)
    return { deny: 'secret-guard: a credential file' }
  }).catch(($, e, next) => next.called ? next(e) : { deny: 'secret-guard: the check failed' })

  // Every other row: prompts typed or pasted, model output, attachments, compaction summaries, error results.
  // A seated cc-plugin-sec-default sends attachments, hook context, compaction summaries, Skill messages and the notes of
  // prepend- and append-tier plugins past this hook, and Claude Code says so once a session. skipBypassedRows leaves those
  // rows out, so the notice stops; on a setup where it is not seated, they then go unscrubbed. Claude Code picks the hooks
  // it tells of by a matcher's literal values only, a RegExp counting as a match, so every tool message stays out, not
  // only Skill's. A note's row does not name its plugin's tier, so notes stay in: a managed plugin that appends notes
  // brings the notice back (no built-in one does).
  const doors: { door?: readonly SessionAppendDoor[] } = options.skipBypassedRows === true
    ? { door: ['prompt', 'command', 'response', 'tool-result', 'delivery', 'note', 'notice', 'queue'] }
    : {}
  on('session.append', doors, async ($, e, next) => {
    await (loading ??= load($))
    const found: string[] = []
    const content = scrubDeep(e.message.content, found)
    if (found.length === 0) return next(e)
    tally.hidden += found.length
    recordHidden(e.door, found)
    show($)
    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => next.called ? next(e) : next({ ...e, message: { ...e.message, content: withheld(e.message.content) } }))

  // A guard that throws is skipped, so a failed view answers with a fixed line.
  on('command.run', { command: COMMAND }, () => ({ text: blocksView(), isTextDisplayOnly: true as const }))
    .catch(() => ({ text: 'The view failed.', isTextDisplayOnly: true as const }))
}
