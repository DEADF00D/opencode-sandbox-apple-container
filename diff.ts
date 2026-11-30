/**
 * Unified diffs in the shape opencode's tools put in `metadata.files` (FileDiff.Info), so the TUI renders
 * the same diffs it does for the built-in tools. A small Myers line diff with 4 lines of context,
 * formatted like jsdiff's `formatPatch`.
 */
export interface FileDiff {
  file: string
  patch: string
  status: "added" | "deleted" | "modified"
  additions: number
  deletions: number
}

type Op = { type: " " | "-" | "+"; text: string; a: number; b: number }

const lines = (text: string) => {
  const parts = text.split("\n")
  const eol = text.endsWith("\n")
  if (eol) parts.pop()
  return { parts, eol }
}

/** Myers O(ND) shortest edit script over lines. */
function script(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  const max = n + m
  const v = new Int32Array(2 * max + 2)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!) ? v[max + k + 1]! : v[max + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[max + k] = x
      if (x >= n && y >= m) return backtrack(trace, a, b, max, d)
    }
  }
  return []
}

function backtrack(trace: Int32Array[], a: string[], b: string[], max: number, depth: number): Op[] {
  const ops: Op[] = []
  let x = a.length
  let y = b.length
  for (let d = depth; d >= 0; d--) {
    const v = trace[d]!
    const k = x - y
    const prevK = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!) ? k + 1 : k - 1
    const prevX = v[max + prevK]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) ops.push({ type: " ", text: a[--x]!, a: x, b: --y })
    if (d === 0) break
    if (x === prevX) ops.push({ type: "+", text: b[--y]!, a: x, b: y })
    else ops.push({ type: "-", text: a[--x]!, a: x, b: y })
  }
  return ops.reverse()
}

function structured(file: string, before: string, after: string, context = 4) {
  const A = lines(before)
  const B = lines(after)
  const ops = script(A.parts, B.parts)
  const out: string[] = [`Index: ${file}`, "=".repeat(67), `--- ${file}`, `+++ ${file}`]
  let additions = 0
  let deletions = 0
  const changes = ops.map((op, i) => (op.type === " " ? -1 : i)).filter((i) => i >= 0)
  let i = 0
  while (i < changes.length) {
    let start = Math.max(0, changes[i]! - context)
    let end = Math.min(ops.length, changes[i]! + context + 1)
    while (i + 1 < changes.length && changes[i + 1]! - context <= end) {
      i++
      end = Math.min(ops.length, changes[i]! + context + 1)
    }
    i++
    const hunk = ops.slice(start, end)
    const oldLines = hunk.filter((o) => o.type !== "+").length
    const newLines = hunk.filter((o) => o.type !== "-").length
    const oldStart = (hunk.find((o) => o.type !== "+")?.a ?? hunk[0]!.a) + (oldLines === 0 ? 0 : 1)
    const newStart = (hunk.find((o) => o.type !== "-")?.b ?? hunk[0]!.b) + (newLines === 0 ? 0 : 1)
    out.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`)
    for (const op of hunk) {
      out.push(op.type + op.text)
      if (op.type === "+") additions++
      if (op.type === "-") deletions++
      const lastA = op.type !== "+" && op.a === A.parts.length - 1 && !A.eol
      const lastB = op.type !== "-" && op.b === B.parts.length - 1 && !B.eol
      if ((op.type === " " && (lastA || lastB)) || (op.type === "-" && lastA) || (op.type === "+" && lastB))
        out.push("\\ No newline at end of file")
    }
  }
  return { patch: `${out.join("\n")}\n`, additions, deletions }
}

/** Same contract as opencode's `fileDiff`. */
export function fileDiff(file: string, before: string, after: string, status: FileDiff["status"] = "modified"): FileDiff {
  if (before === "" || after === "") return whole(file, before, after, status)
  return { file, status, ...structured(file, before, after) }
}

function whole(file: string, before: string, after: string, status: FileDiff["status"]): FileDiff {
  const header = `Index: ${file}\n${"=".repeat(67)}\n--- ${file}\n+++ ${file}\n`
  const added = before === ""
  const text = added ? after : before
  if (text === "") return { file, patch: header, status, additions: 0, deletions: 0 }
  const sign = added ? "+" : "-"
  const ended = text.endsWith("\n")
  const body = ended ? text.slice(0, -1) : text
  let count = 1
  for (let index = body.indexOf("\n"); index !== -1; index = body.indexOf("\n", index + 1)) count++
  const range = added ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`
  return {
    file,
    patch: `${header}${range}\n${sign}${body.replaceAll("\n", "\n" + sign)}\n${ended ? "" : "\\ No newline at end of file\n"}`,
    status,
    additions: added ? count : 0,
    deletions: added ? 0 : count,
  }
}

/** opencode's patch tool strips the common indentation from its diffs. */
export function trimDiff(diff: string) {
  const all = diff.split("\n")
  const isBody = (line: string) =>
    (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) && !line.startsWith("---") && !line.startsWith("+++")
  const content = all.filter(isBody)
  if (content.length === 0) return diff
  const indent = content.reduce((result, line) => {
    const value = line.slice(1)
    if (value.trim().length === 0) return result
    return Math.min(result, value.match(/^(\s*)/)?.[1]!.length ?? result)
  }, Infinity)
  if (indent === Infinity || indent === 0) return diff
  return all.map((line) => (isBody(line) ? line[0] + line.slice(1 + indent) : line)).join("\n")
}
