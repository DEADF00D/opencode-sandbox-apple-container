/**
 * The `read` tool's paging and model-facing formatting, matching opencode's built-in read
 * (packages/core/src/tool/plugin/read.ts and tool/read-filesystem.ts, MIT License, Copyright (c) 2025 opencode).
 */
import path from "node:path"
import { pathToFileURL } from "node:url"
import { FileError, type Files } from "./files.js"

export const MAX_READ_LINES = 2_000
export const MAX_READ_BYTES = 50 * 1024
export const MAX_MEDIA_INGEST_BYTES = 20 * 1024 * 1024
export const EXCERPT_CHARS = 2_000

export type OversizedLine = { line: number; bytes: number; excerpt: string }
export type TextPage = { type: "text"; offset: number; next?: number; content: string; lineCount: number; oversized?: OversizedLine }
export type DirectoryContent = { type: "directory"; next?: number; entries: string[] }
export type Media = { type: "media"; uri: string; mime: string; name: string; bytes: Uint8Array }
export type Page = TextPage | DirectoryContent | Media

export class ReadError extends Error {}

const detectMedia = (b: Uint8Array) => {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x)
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png"
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg"
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif"
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp"
  if (at(0, 0x25, 0x50, 0x44, 0x46)) return "application/pdf"
  return undefined
}

/** Reads one page of a file or directory, like opencode's ReadToolFileSystem.read. */
export async function readPage(
  files: Files,
  absolute: string,
  display: { resource: string; hostAbsolute: string },
  page: { offset?: number; limit?: number },
): Promise<Page> {
  const kind = await files.stat(absolute)
  if (kind === "missing") throw new FileError("ENOENT", "not found")
  if (kind === "directory") {
    if (page.offset !== undefined && page.offset < 0)
      throw new ReadError(`A negative offset only works for files, and ${display.resource} is a directory`)
    return listing(await files.list(absolute), page)
  }

  const bytes = await files.read(absolute)
  const media = detectMedia(bytes)
  if (media) {
    if (bytes.length > MAX_MEDIA_INGEST_BYTES)
      throw new ReadError(`Media exceeds ${MAX_MEDIA_INGEST_BYTES} byte ingestion limit: ${display.resource}`)
    return {
      type: "media",
      uri: pathToFileURL(display.hostAbsolute).href,
      mime: media,
      name: path.basename(display.hostAbsolute),
      bytes,
    }
  }
  if (bytes.includes(0)) throw new ReadError(`Cannot read binary file: ${display.resource}`)

  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
  const paged = bytes.length > MAX_READ_BYTES || page.offset !== undefined || page.limit !== undefined
  const all = text.split("\n")
  if (all.at(-1) === "") all.pop()
  if (!paged && all.length <= MAX_READ_LINES) return { type: "text", content: text, offset: 1, lineCount: all.length }

  const total = all.length
  const limit = Math.min(page.limit || MAX_READ_LINES, MAX_READ_LINES)
  const requested = page.offset || 1
  let start = requested < 0 ? Math.max(1, total + requested + 1) : requested
  if (start > total) {
    // An offset past the end returns the file's tail.
    start = total
    let size = 0
    while (start > 1 && total - start + 1 < limit) {
      size += Buffer.byteLength(all[start - 2]!) + 1
      if (size > MAX_READ_BYTES) break
      start--
    }
    if (total === 0) return { type: "text", content: "", offset: 1, lineCount: 0 }
  }

  const entries: string[] = []
  let size = 0
  let oversized: OversizedLine | undefined
  let line = start
  for (; line <= total && entries.length < limit; line++) {
    const text = all[line - 1]!
    const cost = Buffer.byteLength(text) + 1
    if (cost - 1 > MAX_READ_BYTES) {
      if (entries.length === 0) {
        oversized = { line, bytes: cost - 1, excerpt: text.slice(0, EXCERPT_CHARS) }
        line++
      }
      break
    }
    if (entries.length > 0 && size + cost > MAX_READ_BYTES) break
    entries.push(text)
    size += cost
  }
  return {
    type: "text",
    content: entries.join("\n"),
    offset: oversized?.line ?? start,
    lineCount: entries.length,
    ...(line <= total ? { next: line } : {}),
    ...(oversized ? { oversized } : {}),
  }
}

const listing = (items: { name: string; type: "file" | "directory" }[], page: { offset?: number; limit?: number }): DirectoryContent => {
  const offset = page.offset || 1
  const limit = Math.min(page.limit || MAX_READ_LINES, MAX_READ_LINES)
  const visible = items
    .map((item) => ({ name: item.name + (item.type === "directory" ? "/" : ""), directory: item.type === "directory" }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
  const selected = visible.slice(offset - 1, offset - 1 + limit)
  return {
    type: "directory",
    entries: selected.map((entry) => entry.name),
    ...(offset - 1 + selected.length < visible.length ? { next: offset + selected.length } : {}),
  }
}

export const toOutput = (output: Page) => {
  if (output.type === "media") return { type: output.type, uri: output.uri, mime: output.mime, name: output.name }
  if (output.type === "directory") return output
  return { type: output.type, offset: output.offset, content: output.content, ...(output.next === undefined ? {} : { next: output.next }) }
}

const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`)
const excerptChars = EXCERPT_CHARS.toLocaleString("en-US")

export const tooLarge = (line: OversizedLine, next: number | undefined) =>
  `Line ${line.line} is ${size(line.bytes)}, more than the ${size(MAX_READ_BYTES)} one read returns, so it isn't shown.` +
  (next === undefined ? "" : ` Continue reading with offset: ${next}.`)

/** Verbatim from opencode's read tool. */
export const toModelContent = (p: string, offset: number | undefined, output: Page) => {
  if (output.type === "media")
    return [
      { type: "text" as const, text: output.mime === "application/pdf" ? "PDF read successfully" : "Image read successfully" },
      {
        type: "file" as const,
        uri: `data:${output.mime};base64,${Buffer.from(output.bytes).toString("base64")}`,
        mime: output.mime,
        name: p,
      },
    ]

  if (output.type === "directory") {
    const start = offset || 1
    const content = [
      output.entries.length === 0
        ? `Read directory ${p}, 0 entries`
        : `Read directory ${p}, entries ${start}-${start + output.entries.length - 1}`,
      ...output.entries,
    ]
    if (output.next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${output.next}]`)
    return content.join("\n")
  }

  const start = output.offset
  const pastEnd = offset !== undefined && start < offset
  if (output.oversized) {
    const oversized = output.oversized
    const content = [
      `Read file ${p}, line ${oversized.line}` +
        (pastEnd
          ? ` (offset ${offset} is past the end; the file has ${oversized.line} ${oversized.line === 1 ? "line" : "lines"})`
          : ""),
      `${oversized.line}: [line ${oversized.line} is ${size(oversized.bytes)}; only its first ${excerptChars} characters are shown below]`,
      oversized.excerpt,
    ]
    if (output.next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${output.next}]`)
    return content.join("\n")
  }
  const lines = output.lineCount === 0 ? [] : output.content.split("\n").slice(0, output.lineCount)
  const total = start + lines.length - 1
  const content = [
    (lines.length === 0 ? `Read file ${p}, 0 lines` : `Read file ${p}, lines ${start}-${total}`) +
      (pastEnd ? ` (offset ${offset} is past the end; the file has ${total} ${total === 1 ? "line" : "lines"})` : ""),
  ]
  lines.forEach((line, index) => content.push(`${start + index}: ${line}`))
  if (output.next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${output.next}]`)
  return content.join("\n")
}

// ---- "File not found" suggestions, as in opencode's read tool -------------------------------

const canonical = (name: string) =>
  name.normalize("NFC").replace(/[  ]/g, " ").replace(/[‘’]/g, "'")
const stem = (name: string) => name.slice(0, name.length - path.extname(name).length) || name
const editDistance = (a: string, b: string) => {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    previous = current
  }
  return previous[b.length]!
}

export const similar = (names: readonly string[], requested: string) => {
  const name = requested.toLowerCase()
  const wanted = stem(name)
  const typos = wanted.length < 3 ? 0 : wanted.length < 5 ? 1 : 2
  const tier = (candidate: string) => {
    if (candidate === name) return 1
    if (canonical(candidate) === canonical(name)) return
    const found = stem(candidate)
    if (found === wanted) return 2
    if (
      Math.min(found.length, wanted.length) >= 3 &&
      (candidate.includes(name) || name.includes(candidate) || found.includes(wanted) || wanted.includes(found))
    )
      return 3
    if (typos > 0 && Math.abs(found.length - wanted.length) <= typos && editDistance(found, wanted) <= typos) return 4
  }
  return names
    .filter((entry) => entry !== requested)
    .flatMap((entry) => {
      const rank = tier(entry.toLowerCase())
      return rank === undefined ? [] : [{ entry, rank, distance: editDistance(entry.toLowerCase(), name) }]
    })
    .sort((a, b) => a.rank - b.rank || a.distance - b.distance || a.entry.localeCompare(b.entry))
    .slice(0, 3)
    .map((match) => match.entry)
}

/** The "File not found" message, with the same folder and spelling hints as the built-in. */
export async function notFound(files: Files, input: string, inContainer: string, toHost: (p: string) => string = (p) => p) {
  const didYouMean = (s: string[]) => (s.length === 0 ? [] : [`Did you mean one of these?\n${s.slice(0, 3).join("\n")}`])
  const names = async (dir: string) => (await files.list(dir).catch(() => undefined))?.map((e) => e.name)
  const folder = path.posix.dirname(inContainer)
  const found = await names(folder)
  if (found)
    return [
      `File not found: ${input}`,
      ...didYouMean(similar(found, path.posix.basename(input)).map((e) => path.posix.join(path.posix.dirname(input), e))),
    ].join("\n\n")
  let child = folder
  let parent = path.posix.dirname(folder)
  while (parent !== child) {
    const entries = await names(parent)
    if (entries) {
      return [
        `File not found: ${input}`,
        `The folder ${toHost(child)} does not exist. The nearest folder that does is ${toHost(parent)}.`,
        ...didYouMean(similar(entries, path.posix.basename(child)).map((e) => toHost(path.posix.join(parent, e)))),
      ].join("\n\n")
    }
    child = parent
    parent = path.posix.dirname(parent)
  }
  return `File not found: ${input}`
}
