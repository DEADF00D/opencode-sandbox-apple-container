/**
 * ripgrep-style `--glob` matching, used when the container has no `rg`:
 * a pattern without `/` matches a file name at any depth; with `/` it matches the path from the search root.
 * Supports **, *, ?, [...] and {a,b}.
 */
export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${body(glob)}$`)
}

function body(glob: string): string {
  let re = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?"
        i += 2
      } else {
        re += ".*"
        i += 1
      }
    } else if (c === "*") re += "[^/]*"
    else if (c === "?") re += "[^/]"
    else if (c === "[") {
      const close = glob.indexOf("]", i + 1)
      if (close === -1) re += "\\["
      else {
        const set = glob.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\")
        re += `[${set}]`
        i = close
      }
    } else if (c === "{") {
      const close = glob.indexOf("}", i)
      if (close === -1) re += "\\{"
      else {
        re += `(?:${glob
          .slice(i + 1, close)
          .split(",")
          .map(body)
          .join("|")})`
        i = close
      }
    } else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return re
}

export function globMatcher(pattern: string) {
  const anchored = pattern.startsWith("/")
  const clean = pattern.replace(/^\//, "")
  const re = globToRegExp(clean)
  if (!anchored && !clean.includes("/")) return (rel: string) => re.test(rel.slice(rel.lastIndexOf("/") + 1))
  return (rel: string) => re.test(rel)
}
