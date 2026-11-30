/**
 * File access for the replacement tools: paths as opencode shows them (host view), translated to
 * the container through its mounts, and the primitive operations run with `container exec`.
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import type { Cli, Mount } from "./cli.js"

export type Kind = "file" | "directory" | "missing"
export interface DirEntry {
  name: string
  type: "file" | "directory"
}

/** The primitive file operations the tools need. Paths are absolute in the backend's own namespace. */
export interface Files {
  stat(p: string): Promise<Kind>
  read(p: string, maxBytes?: number): Promise<Buffer>
  list(p: string): Promise<DirEntry[]>
  write(p: string, data: string | Uint8Array): Promise<void>
  remove(p: string): Promise<void>
  move(from: string, to: string): Promise<void>
}

export class FileError extends Error {
  constructor(
    readonly code: "ENOENT" | "EISDIR" | "ENOTDIR" | "E2BIG" | "EIO",
    message: string,
  ) {
    super(message)
  }
}

/** Files inside a container. */
export function containerFiles(cli: Cli, id: string, signal?: AbortSignal): Files {
  const sh = async (script: string, args: string[], stdin?: string | Uint8Array, maxBytes?: number) => {
    const r = await cli.sh(id, script, args, { stdin, signal, maxBytes })
    if (r.code === 2) throw new FileError("ENOENT", r.stderr.trim() || "No such file or directory")
    if (r.code === 3) throw new FileError("EISDIR", "Is a directory")
    if (r.code === 4) throw new FileError("ENOTDIR", "Not a directory")
    if (r.code !== 0) throw new FileError("EIO", r.stderr.trim() || `exit ${r.code}`)
    return r
  }
  return {
    async stat(p) {
      const r = await sh('if [ -d "$1" ]; then echo directory; elif [ -e "$1" ]; then echo file; else echo missing; fi', [p])
      return r.stdout.trim() as Kind
    },
    async read(p, maxBytes = 64 * 1024 * 1024) {
      const r = await sh('[ -e "$1" ] || exit 2; [ -d "$1" ] && exit 3; cat -- "$1"', [p], undefined, maxBytes)
      if (r.truncated) throw new FileError("E2BIG", `File is larger than ${maxBytes} bytes`)
      return r.bytes
    },
    async list(p) {
      const r = await sh('[ -e "$1" ] || exit 2; [ -d "$1" ] || exit 4; cd -- "$1" && ls -1Ap', [p])
      return r.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => (line.endsWith("/") ? { name: line.slice(0, -1), type: "directory" } : { name: line, type: "file" }))
    },
    async write(p, data) {
      await sh('[ -d "$1" ] && exit 3; mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', [p], data)
    },
    async remove(p) {
      await sh('[ -e "$1" ] || exit 2; [ -d "$1" ] && exit 3; rm -f -- "$1"', [p])
    },
    async move(from, to) {
      await sh('[ -e "$1" ] || exit 2; mkdir -p -- "$(dirname -- "$2")" && mv -f -- "$1" "$2"', [from, to])
    },
  }
}

/** Files on this machine; used only for opencode's own shell output files. */
export const hostFiles: Files = {
  async stat(p) {
    const info = await fs.stat(p).catch(() => undefined)
    return info ? (info.isDirectory() ? "directory" : "file") : "missing"
  },
  async read(p) {
    return fs.readFile(p).catch((e: NodeJS.ErrnoException) => {
      throw new FileError(e.code === "EISDIR" ? "EISDIR" : "ENOENT", e.message)
    })
  },
  async list(p) {
    const entries = await fs.readdir(p, { withFileTypes: true })
    return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }))
  },
  async write() {
    throw new FileError("EIO", "read-only")
  },
  async remove() {
    throw new FileError("EIO", "read-only")
  },
  async move() {
    throw new FileError("EIO", "read-only")
  },
}

/** A path as opencode would resolve it, and where it lives in the container. */
export interface Target {
  /** Absolute path in opencode's (host) view. */
  absolute: string
  /** How permissions and messages name it: relative inside the project, absolute outside. */
  resource: string
  /** The same file inside the container. */
  inContainer: string
  /** Set when the path is outside the project, like opencode's external_directory boundary. */
  external?: { directory: string; resource: string }
}

/** Host ↔ container path translation from the container's folder mounts. */
export class PathMap {
  constructor(
    readonly projectDir: string,
    private readonly mounts: Mount[],
    private readonly home = "/root",
  ) {}

  toContainer(hostAbsolute: string) {
    const m = this.longest(hostAbsolute, (x) => x.source)
    return m ? m.destination.replace(/\/$/, "") + hostAbsolute.slice(m.source.replace(/\/$/, "").length) : hostAbsolute
  }

  toHost(containerAbsolute: string) {
    const m = this.longest(containerAbsolute, (x) => x.destination)
    return m ? m.source.replace(/\/$/, "") + containerAbsolute.slice(m.destination.replace(/\/$/, "").length) : containerAbsolute
  }

  resolve(input: string, kind?: "file" | "directory"): Target {
    const raw = input === "~" ? this.home : input.startsWith("~/") ? path.posix.join(this.home, input.slice(2)) : input
    const absolute = path.posix.resolve(this.projectDir, raw)
    const inside = absolute === this.projectDir || absolute.startsWith(`${this.projectDir}/`)
    const resource = inside ? path.posix.relative(this.projectDir, absolute) || "." : absolute
    const directory = kind === "directory" ? absolute : path.posix.dirname(absolute)
    return {
      absolute,
      resource,
      inContainer: this.toContainer(absolute),
      ...(inside ? {} : { external: { directory, resource: path.posix.join(directory, "*") } }),
    }
  }

  private longest(p: string, key: (m: Mount) => string) {
    return this.mounts
      .filter((m) => m.kind === "folder")
      .filter((m) => {
        const base = key(m).replace(/\/$/, "")
        return p === base || p.startsWith(`${base}/`)
      })
      .sort((a, b) => key(b).length - key(a).length)[0]
  }
}
