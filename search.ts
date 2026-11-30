/**
 * `glob` and `grep` inside the container. Uses ripgrep with the same flags as opencode when the
 * image has `rg`; otherwise falls back to find/grep with the same output shape.
 */
import type { Cli } from "./cli.js"
import { globMatcher } from "./glob.js"

export const MAX_SUBMATCHES = 100
export const MAX_LINE_CHARS = 2_000

export interface Match {
  path: string
  line: number
  offset: number
  text: string
  submatches: { text: string; start: number; end: number }[]
}

export class SearchError extends Error {
  constructor(
    readonly kind: "glob" | "regex" | "other",
    message: string,
  ) {
    super(message)
  }
}

const hasRg = new Map<string, Promise<boolean>>()
/** Forget what we learned about a container (it was replaced, maybe by one with the same name). */
export const forgetContainer = (id: string) => hasRg.delete(id)
const rgIn = (cli: Cli, id: string) => {
  let found = hasRg.get(id)
  if (!found) {
    found = cli.sh(id, "command -v rg >/dev/null 2>&1").then((r) => r.code === 0)
    hasRg.set(id, found)
    found.catch(() => hasRg.delete(id))
  }
  return found
}

const norm = (p: string) => p.replace(/^\.\//, "")

/** Relative paths of files under `cwd` matching `pattern`, at most `limit + 1`. */
export async function glob(
  cli: Cli,
  id: string,
  cwd: string,
  input: { pattern: string; hidden?: boolean; limit: number },
  signal?: AbortSignal,
) {
  if (await rgIn(cli, id)) {
    const args = [
      "--no-config",
      "--files",
      ...(input.hidden ? ["--hidden"] : []),
      `--glob=${input.pattern}`,
      ...(input.hidden ? [] : ["--glob=!**/.*"]),
      "--glob=!**/.git/**",
      ".",
    ]
    const r = await cli.sh(id, 'cd -- "$1" && shift && rg "$@" | head -n "$LIMIT"'.replace("$LIMIT", String(input.limit + 1)), [cwd, ...args], { signal })
    if (r.code !== 0 && r.code !== 1 && !r.stdout) {
      const message = r.stderr.trim()
      throw /glob/i.test(message) ? new SearchError("glob", message) : new SearchError("other", message)
    }
    return r.stdout.split("\n").filter(Boolean).map(norm)
  }
  const prune = input.hidden ? "-name .git" : "-name '.*'"
  const r = await cli.sh(id, `cd -- "$1" && find . -mindepth 1 \\( ${prune} \\) -prune -o -type f -print 2>/dev/null`, [cwd], {
    signal,
    maxBytes: 32 * 1024 * 1024,
  })
  const match = globMatcher(input.pattern)
  const out: string[] = []
  for (const line of r.stdout.split("\n")) {
    if (!line) continue
    const rel = norm(line)
    if (match(rel)) out.push(rel)
    if (out.length > input.limit) break
  }
  return out
}

const around = (text: string, at: number) => {
  const start = Math.max(0, Math.min(at - MAX_LINE_CHARS / 2, text.length - MAX_LINE_CHARS))
  const rest = text.slice(start)
  return (start > 0 ? "..." : "") + rest.slice(0, MAX_LINE_CHARS) + (rest.length > MAX_LINE_CHARS ? "..." : "")
}
const preview = (text: string, matchByte = 0) =>
  text.length <= MAX_LINE_CHARS ? text : around(text, Buffer.from(text).subarray(0, matchByte).toString("utf8").length)

/** Matching lines under `cwd` (or in `file` within it), at most `limit + 1`. */
export async function grep(
  cli: Cli,
  id: string,
  cwd: string,
  input: { pattern: string; file?: string; include?: string; literal?: boolean; caseSensitive?: boolean; limit: number },
  signal?: AbortSignal,
): Promise<Match[]> {
  const target = input.file ?? "."
  if (await rgIn(cli, id)) {
    const args = [
      "--no-config",
      "--json",
      "--hidden",
      "--no-messages",
      ...(input.literal ? ["--fixed-strings"] : []),
      ...(input.caseSensitive === false ? ["--ignore-case"] : []),
      ...(input.include ? [`--glob=${input.include}`] : []),
      "--glob=!**/.git/**",
      "--",
      input.pattern,
      target,
    ]
    const r = await cli.sh(id, 'cd -- "$1" && shift && rg "$@"', [cwd, ...args], { signal, maxBytes: 16 * 1024 * 1024 })
    if (r.code === 2 && !r.stdout) {
      // rg needs --no-messages off to explain; ask again for the message.
      const why = await cli.sh(id, 'cd -- "$1" && shift && rg "$@" 2>&1 >/dev/null | head -n 20', [cwd, ...args.filter((a) => a !== "--no-messages" && a !== "--json")])
      const message = why.stdout.trim()
      throw /glob/i.test(message) ? new SearchError("glob", message) : new SearchError("regex", message)
    }
    const matches: Match[] = []
    for (const line of r.stdout.split("\n")) {
      if (!line.startsWith('{"type":"match"')) continue
      const data = JSON.parse(line).data
      const text = (o: any) => (typeof o?.text === "string" ? o.text : Buffer.from(o?.bytes ?? "", "base64").toString("utf8"))
      const lineText = text(data.lines).replace(/\r?\n$/, "")
      matches.push({
        path: norm(text(data.path)),
        line: data.line_number,
        offset: data.absolute_offset,
        text: preview(lineText, data.submatches[0]?.start),
        submatches: data.submatches
          .slice(0, MAX_SUBMATCHES)
          .map((s: any) => ({ text: text(s.match), start: s.start, end: s.end })),
      })
      if (matches.length > input.limit) break
    }
    return matches
  }

  // Fallback: plain grep. Probes for -Z (NUL after the file name) and -b (byte offsets), which busybox may lack.
  const script = [
    'cd -- "$1" || exit 2; shift',
    'if grep -P "" /dev/null >/dev/null 2>&1; [ $? -ne 2 ]; then mode=-P; else mode=-E; fi',
    '[ "$LITERAL" = 1 ] && mode=-F',
    'z=; grep -Z "" /dev/null >/dev/null 2>&1; [ $? -ne 2 ] && z=Z',
    'b=; grep -b "" /dev/null >/dev/null 2>&1; [ $? -ne 2 ] && b=b',
    'echo "format:$z$b"',
    'exec grep -rnIH$z$b $mode "$@"',
  ].join("\n")
  const args = [
    ...(input.caseSensitive === false ? ["-i"] : []),
    ...(input.include ? [`--include=${input.include}`] : []),
    "--exclude-dir=.git",
    "-e",
    input.pattern,
    "--",
    target,
  ]
  const r = await cli.sh(id, script.replace('"$LITERAL"', input.literal ? "1" : "0"), [cwd, ...args], {
    signal,
    maxBytes: 16 * 1024 * 1024,
  })
  if (r.code === 2) throw new SearchError("regex", r.stderr.trim())
  const newline = r.stdout.indexOf("\n")
  const format = r.stdout.slice("format:".length, newline)
  const nulNames = format.includes("Z")
  const offsets = format.includes("b")
  const row = new RegExp(`^(\\d+):${offsets ? "(\\d+):" : "()"}`)
  let re: RegExp | undefined
  try {
    re = new RegExp(input.literal ? input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : input.pattern, input.caseSensitive === false ? "gi" : "g")
  } catch {
    re = undefined
  }
  const matches: Match[] = []
  for (const raw of r.stdout.slice(newline + 1).split("\n")) {
    if (!raw) continue
    // file\0line:offset:text with -Z, otherwise file:line:offset:text (a ':' in a file name is ambiguous there).
    const split = nulNames ? raw.indexOf("\0") : raw.search(offsets ? /:\d+:\d+:/ : /:\d+:/)
    if (split === -1) continue
    const file = raw.slice(0, split)
    const rest = raw.slice(split + 1)
    const head = row.exec(rest)
    if (!head) continue
    const lineNo = head[1]!
    const offset = head[2] || "0"
    const text = rest.slice(head[0].length).replace(/\r$/, "")
    const submatches: Match["submatches"] = []
    if (re) {
      re.lastIndex = 0
      for (const m of text.matchAll(re)) {
        if (m[0] === "" || submatches.length >= MAX_SUBMATCHES) break
        const start = Buffer.byteLength(text.slice(0, m.index))
        submatches.push({ text: m[0], start, end: start + Buffer.byteLength(m[0]) })
      }
    }
    matches.push({
      path: input.file ?? norm(file),
      line: Number(lineNo),
      offset: Number(offset),
      text: preview(text, submatches[0]?.start),
      submatches,
    })
    if (matches.length > input.limit) break
  }
  return matches
}
