/**
 * Executors that replace opencode's built-in read, write, edit, patch, glob and grep.
 * Each keeps the built-in's input, output, messages, permissions and metadata; only the files differ:
 * they are the container's.
 */
import path from "node:path"
import { CliFailure, ContainerGone, type Cli } from "./cli.js"
import { fileDiff, trimDiff, type FileDiff } from "./diff.js"
import { FileError, hostFiles, type Files, type PathMap, type Target } from "./files.js"
import { notFound, readPage, ReadError, toModelContent, toOutput, tooLarge, type TextPage } from "./read.js"
import { glob, grep, SearchError, MAX_LINE_CHARS, MAX_SUBMATCHES, type Match } from "./search.js"
import { Bom } from "./vendor/bom.js"
import { findOccurrences, matchView, missHint } from "./vendor/edit-match.js"
import { derive, joinBom, parse, type Hunk } from "./vendor/patch.js"

export interface Ctx {
  sessionID: string
  agent: string
  messageID: string
  id: string
  signal: AbortSignal
  codemode?: boolean
}

export interface Env {
  id: string
  cli: Cli
  files: Files
  map: PathMap
}

export interface Deps {
  projectDir: string
  /** The session's container. Throws a model-facing error when there is none. */
  env(ctx: Ctx): Promise<Env>
  assert(ctx: Ctx, request: { action: string; resources: string[]; save: string[]; metadata?: Record<string, unknown> }): Promise<void>
  /** Files on this machine the model may read: opencode's shell output files. */
  hostReadable: Set<string>
  /** Built-in executors, for inputs that never touch a filesystem (skill:// URIs). */
  original: Partial<Record<string, (input: any, ctx: any) => Promise<any>>>
}

const DEFAULT_SEARCH_LIMIT = 100
const MAX_OUTPUT_BYTES = 50 * 1024

const fail = (message: string): never => {
  throw new Error(message)
}

/** Container-level failures go up to the guard in server.ts, which re-prompts or tells the user. */
const passthrough = (error: unknown) => {
  if (error instanceof ContainerGone || error instanceof CliFailure) throw error
}

const reason = (error: unknown) => {
  if (error instanceof FileError) {
    if (error.code === "ENOENT") return "file does not exist"
    if (error.code === "EISDIR") return "path is a directory"
    return error.message
  }
  return error instanceof Error ? error.message : String(error)
}

const utf8 = (bytes: Uint8Array, display: string) => {
  try {
    return Bom.split(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    return fail(
      `Unable to edit ${display}: file is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte that is not UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first`,
    )
  }
}

/** One edit at a time per file, like the built-ins' file locks. */
const locks = new Map<string, Promise<unknown>>()
const withLock = async <A>(keys: string[], body: () => Promise<A>): Promise<A> => {
  const previous = Promise.all(keys.map((k) => locks.get(k)?.catch(() => {})))
  const run = previous.then(body)
  for (const k of keys) locks.set(k, run)
  try {
    return await run
  } finally {
    for (const k of keys) if (locks.get(k) === run) locks.delete(k)
  }
}

export function makeTools(deps: Deps) {
  const external = async (ctx: Ctx, target: Target, metadata?: Record<string, unknown>) => {
    if (!target.external) return
    await deps.assert(ctx, {
      action: "external_directory",
      resources: [target.external.resource],
      save: [target.external.resource],
      ...(metadata ? { metadata } : {}),
    })
  }

  // ------------------------------------------------------------------------------------- read
  const read = async (input: { path: string; offset?: number; limit?: number }, ctx: Ctx) => {
    if (input.limit === 0) fail("Limit must be a positive integer")
    if (input.path.startsWith("skill://") && deps.original.read) return deps.original.read(input, ctx)

    let files: Files
    let target: Target
    let toHost = (p: string) => p
    const hostPath = path.resolve(deps.projectDir, input.path)
    if (deps.hostReadable.has(hostPath)) {
      files = hostFiles
      target = { absolute: hostPath, resource: hostPath, inContainer: hostPath }
    } else {
      const env = await deps.env(ctx)
      files = env.files
      toHost = (p) => env.map.toHost(p)
      target = env.map.resolve(input.path)
      await external(ctx, target)
      await deps.assert(ctx, { action: "read", resources: [target.resource], save: ["*"] })
    }

    let page
    try {
      page = await readPage(files, target.inContainer, { resource: target.resource, hostAbsolute: target.absolute }, input)
    } catch (error) {
      passthrough(error)
      if (error instanceof FileError && error.code === "ENOENT") fail(await notFound(files, input.path, target.inContainer, toHost))
      if (error instanceof ReadError) fail(error.message)
      fail(`Unable to read ${input.path}`)
    }
    const text = page!.type === "text" ? (page as TextPage) : undefined
    if (text?.oversized && ctx.codemode) fail(tooLarge(text.oversized, text.next))
    return {
      output: toOutput(page!),
      content: toModelContent(input.path, input.offset, page!),
      metadata: { truncated: page!.type !== "media" && (page!.next !== undefined || !!text?.oversized) },
    }
  }

  // ------------------------------------------------------------------------------------ write
  const write = async (input: { path: string; content: string }, ctx: Ctx) => {
    const env = await deps.env(ctx)
    const target = env.map.resolve(input.path, "file")
    await external(ctx, target)
    return withLock([target.inContainer], async () => {
      try {
        const current = await env.files
          .read(target.inContainer)
          .then((bytes) => Bom.split(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)))
          .catch((error) => (error instanceof FileError && error.code === "ENOENT" ? undefined : Promise.reject(error)))
        await deps.assert(ctx, {
          action: "edit",
          resources: [target.resource],
          save: ["*"],
          metadata: {
            files: [fileDiff(target.resource, current?.text ?? "", Bom.split(input.content).text, current ? "modified" : "added")],
          },
        })
        const incoming = Bom.split(input.content)
        await env.files.write(target.inContainer, Bom.join(incoming.text, incoming.bom || (current?.bom ?? false)))
        return { output: `${current ? "Wrote" : "Created"} file successfully: ${target.resource}` }
      } catch (error) {
        passthrough(error)
        if (isPermission(error)) throw error
        throw new Error(`Unable to write ${input.path}`)
      }
    })
  }

  // ------------------------------------------------------------------------------------- edit
  const edit = async (input: { path: string; oldString: string; newString: string; replaceAll?: boolean }, ctx: Ctx) => {
    if (input.oldString === input.newString) fail("No changes to apply: oldString and newString are identical.")
    if (input.oldString === "") fail("oldString must not be empty. Use write to create or overwrite a file.")
    const env = await deps.env(ctx)
    const target = env.map.resolve(input.path, "file")
    await external(ctx, target)
    return withLock([target.inContainer], async () => {
      const bytes = await env.files.read(target.inContainer).catch((error) => {
        passthrough(error)
        if (error instanceof FileError && error.code === "ENOENT") fail(`File not found: ${input.path}`)
        if (error instanceof FileError && error.code === "EISDIR") fail(`Path is a directory, not a file: ${input.path}`)
        return fail(`Unable to edit ${input.path}`)
      })
      const original = utf8(bytes, input.path)
      const source = original.text
      const endingsOnly = input.oldString.replaceAll("\r", "") === input.newString.replaceAll("\r", "")
      const { matches, replace } = endingsOnly
        ? { matches: findOccurrences(source, input.oldString), replace: () => input.newString }
        : matchView(source, input.oldString, input.newString)
      const replacements = matches.length
      const selected = input.replaceAll === true ? matches : matches.slice(0, 1)
      const replaced = [
        ...selected.flatMap((match, index) => [source.slice(selected[index - 1]?.end ?? 0, match.start), replace(match)]),
        source.slice(selected.at(-1)?.end ?? 0),
      ].join("")
      const preview =
        replacements > 0 && (replacements === 1 || input.replaceAll === true) ? fileDiff(target.resource, source, replaced) : undefined
      await deps.assert(ctx, {
        action: "edit",
        resources: [target.resource],
        save: ["*"],
        ...(preview ? { metadata: { files: [preview] } } : {}),
      })
      if (replacements === 0) {
        const hint = missHint(source, input.oldString, input.newString)
        fail(
          `Could not find oldString in ${input.path}. It must match exactly, including whitespace and indentation.${hint ? `\n\n${hint}` : ""}`,
        )
      }
      if (replacements > 1 && input.replaceAll !== true)
        fail(
          `Found ${replacements} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`,
        )
      if (replaced === source)
        fail(
          endingsOnly
            ? `No changes to apply: ${input.path} already has those line endings.`
            : `No changes to apply: the edit leaves ${input.path} unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.`,
        )
      await env.files.write(target.inContainer, Bom.join(replaced, original.bom)).catch((error) => {
        passthrough(error)
        fail(`Unable to edit ${input.path}`)
      })
      return {
        output: `Edited ${target.resource} (${replacements} replacement${replacements === 1 ? "" : "s"})`,
        metadata: { files: [fileDiff(target.resource, source, replaced)] },
      }
    })
  }

  // ------------------------------------------------------------------------------------ patch
  type Prepared = Hunk & { target: Target; content?: string; before: string; after: string; moveTarget?: Target }

  const patch = async (input: { patchText: string }, ctx: Ctx) => {
    if (!input.patchText) fail("patchText is required")
    const parsed = parse(input.patchText)
    if (!parsed.ok) return fail(`patch verification failed: ${parsed.error.message}`)
    const hunks = parsed.value
    if (hunks.length === 0) fail("patch rejected: empty patch")
    const env = await deps.env(ctx)
    const resolve = async (value: string) => {
      const target = env.map.resolve(value, "file")
      await external(ctx, target, target.external ? { filepath: target.absolute, parentDir: target.external.directory } : undefined)
      return target
    }
    const keys = hunks.flatMap((h) => [h.path, ...(h.type === "update" && h.movePath ? [h.movePath] : [])])
    return withLock(keys.map((k) => env.map.resolve(k).inContainer), async () => {
      const completed: string[] = []
      const prepared: Prepared[] = []
      const updates = new Map<string, { target: Target; content: string | null }>()
      const readText = async (target: Target) => utf8(await env.files.read(target.inContainer), target.resource)

      for (const hunk of hunks) {
        try {
          const target = await resolve(hunk.path)
          const key = target.inContainer
          if (hunk.type === "add") {
            prepared.push({ ...hunk, target, content: hunk.contents, before: "", after: Bom.split(hunk.contents).text })
            updates.set(key, { target, content: hunk.contents })
            continue
          }
          if (hunk.type === "delete") {
            const previous = updates.get(key)?.content
            if (previous === null) return fail(`patch verification failed: Failed to delete ${target.resource}: file does not exist`)
            const before =
              previous !== undefined
                ? Bom.split(previous).text
                : (
                    await readText(target).catch((error) => {
                      passthrough(error)
                      return fail(`patch verification failed: Failed to delete ${target.resource}: ${reason(error)}`)
                    })
                  ).text
            prepared.push({ ...hunk, target, before, after: "" })
            updates.set(key, { target, content: null })
            continue
          }
          const previous = updates.get(key)?.content
          if (previous === null)
            return fail(`patch verification failed: Failed to read file to update ${target.absolute}: file does not exist`)
          const original =
            previous ??
            (await readText(target)
              .then((c) => Bom.join(c.text, c.bom))
              .catch((error) => {
                passthrough(error)
                return fail(`patch verification failed: Failed to read file to update ${target.absolute}: ${reason(error)}`)
              }))
          const before = Bom.split(original).text
          let update
          try {
            update = derive(hunk.path, hunk.chunks, original)
          } catch (error) {
            fail(`patch verification failed: ${reason(error)}`)
          }
          const move = hunk.movePath ? await resolve(hunk.movePath) : undefined
          const moveTarget = move && move.inContainer !== key ? move : undefined
          const next = joinBom(update!.content, update!.bom)
          prepared.push({ ...hunk, target, content: next, before, after: update!.content, moveTarget })
          if (moveTarget) {
            updates.set(key, { target, content: null })
            updates.set(moveTarget.inContainer, { target: moveTarget, content: next })
          } else updates.set(key, { target, content: next })
        } catch (error) {
          passthrough(error)
          if (isPermission(error) || (error instanceof Error && error.message.startsWith("patch verification failed")))
            throw error
          fail(`Unable to prepare patch at ${hunk.path}`)
        }
      }

      const patchFile = (change: Prepared): FileDiff => {
        const diff = fileDiff(
          change.target.absolute,
          change.before,
          change.after,
          change.type === "add" ? "added" : change.type === "delete" ? "deleted" : "modified",
        )
        return { ...diff, file: (change.moveTarget ?? change.target).resource, patch: trimDiff(diff.patch) }
      }
      const files = prepared.map(patchFile)
      const targets = prepared.flatMap((c) => [c.target, ...(c.moveTarget ? [c.moveTarget] : [])])
      await deps.assert(ctx, {
        action: "edit",
        resources: [...new Set(targets.map((t) => t.resource))],
        save: ["*"],
        metadata: {
          filepath: targets.map((t) => t.resource).join(", "),
          diff: files.map((f) => `${f.patch}\n`).join(""),
          files,
        },
      })

      const failed = (operation: string, error: unknown) =>
        (passthrough(error), fail(`${operation}: ${reason(error)}${completed.length ? `. Completed before failure: ${completed.join(", ")}` : ""}`))
      for (const change of prepared) {
        const destination = change.moveTarget ?? change.target
        if (change.type === "delete")
          await env.files.remove(change.target.inContainer).catch((e) => failed(`Failed to delete ${change.target.resource}`, e))
        else
          await env.files
            .write(destination.inContainer, change.content!)
            .catch((e) => failed(`Failed to write ${destination.resource}`, e))
        if (change.moveTarget)
          await env.files
            .remove(change.target.inContainer)
            .catch((e) => failed(`Wrote ${change.moveTarget!.resource} but failed to remove ${change.target.resource}`, e))
        completed.push(destination.resource)
      }
      return {
        output: {},
        content: [
          "Success. Updated the following files:",
          ...files.map((f) => `${f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"} ${f.file}`),
        ].join("\n"),
        metadata: { files },
      }
    })
  }

  // ------------------------------------------------------------------------------------- glob
  const globTool = async (input: { pattern: string; path?: string; hidden?: boolean; limit?: number }, ctx: Ctx) => {
    const searchPath = input.path === "undefined" || input.path === "null" ? undefined : input.path
    const env = await deps.env(ctx)
    const target = env.map.resolve(searchPath ?? ".", "directory")
    await external(ctx, target)
    await deps.assert(ctx, {
      action: "glob",
      resources: [input.pattern],
      save: ["*"],
      metadata: { root: searchPath ?? ".", path: searchPath, hidden: input.hidden, limit: input.limit },
    })
    const kind = await env.files.stat(target.inContainer)
    if (kind === "missing") fail(`Search path does not exist: ${searchPath ?? "."}`)
    if (kind !== "directory") fail(`Search path is not a directory: ${searchPath ?? "."}`)
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT
    let found: string[]
    try {
      found = await glob(env.cli, env.id, target.inContainer, { pattern: input.pattern, hidden: input.hidden, limit }, ctx.signal)
    } catch (error) {
      passthrough(error)
      if (error instanceof SearchError && error.kind === "glob") return fail(`Invalid glob in pattern ${error.message}`)
      return fail(`Unable to find files matching ${input.pattern}`)
    }
    const truncated = found.length > limit
    const entries = found.slice(0, limit).map((rel) => ({
      path: path.relative(deps.projectDir, env.map.toHost(path.posix.join(target.inContainer, rel))),
      type: "file" as const,
    }))
    const lines = entries.length === 0 ? ["No files found"] : entries.map((e) => path.resolve(deps.projectDir, e.path))
    if (truncated)
      lines.push(
        "",
        `(Results are truncated: showing first ${entries.length} results. Consider using a more specific path or pattern.)`,
      )
    return { output: entries, content: lines.join("\n"), metadata: { count: entries.length, truncated } }
  }

  // ------------------------------------------------------------------------------------- grep
  const grepTool = async (
    input: { pattern: string; path?: string; include?: string; literal?: boolean; caseSensitive?: boolean; limit?: number },
    ctx: Ctx,
  ) => {
    const env = await deps.env(ctx)
    const target = env.map.resolve(input.path ?? ".")
    await external(ctx, target)
    await deps.assert(ctx, {
      action: "grep",
      resources: [input.pattern],
      save: ["*"],
      metadata: {
        root: ".",
        path: input.path,
        include: input.include,
        literal: input.literal,
        caseSensitive: input.caseSensitive,
        limit: input.limit,
      },
    })
    const kind = await env.files.stat(target.inContainer)
    if (kind === "missing") fail(`Search path does not exist: ${input.path ?? "."}`)
    const cwd = kind === "directory" ? target.inContainer : path.posix.dirname(target.inContainer)
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT
    let found: Match[]
    try {
      found = await grep(
        env.cli,
        env.id,
        cwd,
        {
          pattern: input.pattern,
          file: kind === "file" ? path.posix.basename(target.inContainer) : undefined,
          include: input.include,
          literal: input.literal,
          caseSensitive: input.caseSensitive,
          limit,
        },
        ctx.signal,
      )
    } catch (error) {
      passthrough(error)
      if (error instanceof SearchError && error.kind === "glob") return fail(`Invalid glob in include ${error.message}`)
      if (error instanceof SearchError && error.kind === "regex") return fail(`Invalid regex pattern: ${error.message}`)
      return fail(`Unable to grep for ${input.pattern}`)
    }
    const truncated = found.length > limit
    const matches = found.slice(0, limit).map((m) => ({
      entry: { path: path.relative(deps.projectDir, env.map.toHost(path.posix.join(cwd, m.path))), type: "file" as const },
      line: m.line,
      offset: m.offset,
      text: m.text,
      submatches: m.submatches,
    }))
    const rendered = render(
      matches.map((m) => ({ ...m, entry: { ...m.entry, path: path.resolve(deps.projectDir, m.entry.path) } })),
      truncated,
    )
    return { output: matches, content: rendered.content, metadata: { matches: matches.length, truncated: rendered.truncated } }
  }

  return { read, write, edit, patch, glob: globTool, grep: grepTool }
}

/** A user's rejection or a deny rule: let it through unchanged. */
const isPermission = (error: unknown) =>
  !!error && typeof error === "object" && ("_tag" in error || (error as Error).name?.includes("Permission"))

// ---- grep rendering, verbatim from opencode's grep tool ----------------------------------------------
type Rendered = { entry: { path: string }; line: number; text: string; submatches: unknown[] }
const note = (match: Rendered) => {
  const count = match.submatches.length
  if (count < 2 || match.text.length <= MAX_LINE_CHARS) return ""
  return ` (${count < MAX_SUBMATCHES ? count : `${count}+`} matches, showing the first)`
}
const notice = (shown: number) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`
const render = (matches: Rendered[], truncated: boolean, maxBytes = MAX_OUTPUT_BYTES) => {
  const lines = matches.length === 0 ? ["No matches found"] : [`Found ${matches.length} matches`]
  const budget = maxBytes - Buffer.byteLength(`\n\n${notice(matches.length)}`)
  let bytes = Buffer.byteLength(lines[0]!)
  let current = ""
  let shown = 0
  for (const match of matches) {
    const next = current === match.entry.path ? [] : [...(current ? [""] : []), `${match.entry.path}:`]
    next.push(`  Line ${match.line}${note(match)}: ${match.text}`)
    const size = next.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    if (bytes + size > budget) break
    bytes += size
    lines.push(...next)
    current = match.entry.path
    shown++
  }
  const cut = truncated || shown < matches.length
  if (cut) lines.push("", notice(shown))
  return { content: lines.join("\n"), truncated: cut }
}
