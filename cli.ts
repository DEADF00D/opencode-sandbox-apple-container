/** Thin wrapper around Apple's `container` CLI. */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import type { ContainerInfo, MountMode } from "./rpc.js"

export const LABEL = "opencode.plugin=apple-container"

/** Keeps a created container alive; exits promptly on `container stop`. */
const KEEPALIVE = "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done"

export interface RunOptions {
  stdin?: string | Uint8Array
  signal?: AbortSignal
  timeoutMs?: number
  /** Stop collecting stdout past this many bytes. */
  maxBytes?: number
}

export interface RunResult {
  bytes: Buffer
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  truncated: boolean
}

export interface Mount {
  kind: "folder" | "volume"
  source: string
  destination: string
  readonly: boolean
}

export interface ContainerDetails extends ContainerInfo {
  os: string
  arch: string
  workdir?: string
  mounts: Mount[]
}

export interface CreateOptions {
  name: string
  image: string
  session: string
  mount: MountMode
  hostDir: string
  mountTarget: string
  /** Working directory inside the container (defaults to mountTarget). */
  workdir?: string
  /** More folders to share, e.g. opencode's shell output directory. */
  extraMounts?: { source: string; target: string; readonly?: boolean }[]
  cpus?: number
  memory?: string
  extraArgs?: string[]
  signal?: AbortSignal
}

const parseMounts = (raw: unknown): Mount[] =>
  (Array.isArray(raw) ? raw : []).flatMap((m: any): Mount[] => {
    const type = m?.type
    const kind = typeof type === "string" ? type : type && typeof type === "object" ? Object.keys(type)[0] : undefined
    const readonly = Array.isArray(m?.options) && m.options.includes("ro")
    if (kind === "virtiofs") return [{ kind: "folder", source: String(m.source), destination: String(m.destination), readonly }]
    if (kind === "volume") {
      return [{ kind: "volume", source: String(type?.volume?.name ?? m.source), destination: String(m.destination), readonly }]
    }
    return []
  })

export function makeCli(bin?: string) {
  // Servers launched from the desktop app often lack /usr/local/bin on PATH.
  const exe = bin ?? (existsSync("/usr/local/bin/container") ? "/usr/local/bin/container" : "container")

  const run = (args: string[], options: RunOptions = {}) =>
    new Promise<RunResult>((resolve, reject) => {
      const max = options.maxBytes ?? 64 * 1024 * 1024
      const child = spawn(exe, args, { stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] })
      const out: Buffer[] = []
      const err: Buffer[] = []
      let outBytes = 0
      let truncated = false
      let timedOut = false

      child.stdout!.on("data", (chunk: Buffer) => {
        if (outBytes < max) out.push(chunk)
        else truncated = true
        outBytes += chunk.length
      })
      child.stderr!.on("data", (chunk: Buffer) => {
        if (err.length < 1024) err.push(chunk)
      })

      const kill = () => child.kill("SIGTERM")
      const timer = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true
            kill()
          }, options.timeoutMs)
        : undefined
      options.signal?.addEventListener("abort", kill, { once: true })

      child.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        reject(error.code === "ENOENT" ? new CliMissing(exe) : error)
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", kill)
        const bytes = Buffer.concat(out)
        resolve({
          bytes: truncated ? bytes.subarray(0, max) : bytes,
          stdout: bytes.toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          code,
          timedOut,
          truncated,
        })
      })

      if (options.stdin !== undefined) child.stdin!.end(options.stdin)
    })

  /** Running containers. */
  const list = async (): Promise<ContainerDetails[]> => {
    const result = await run(["list", "--format", "json"], { maxBytes: 16 * 1024 * 1024 })
    if (result.code !== 0) throw new Error(`container list failed: ${result.stderr.trim() || `exit ${result.code}`}`)
    const parsed: unknown = JSON.parse(result.stdout || "[]")
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((c: any): ContainerDetails => {
        const config = c?.configuration ?? {}
        return {
          id: String(config.id ?? c?.id ?? ""),
          image: String(config.image?.reference ?? c?.image ?? ""),
          state: String(c?.status?.state ?? c?.status ?? c?.state ?? "running"),
          created: config.labels?.["opencode.plugin"] === "apple-container",
          os: String(config.platform?.os ?? "linux"),
          arch: String(config.platform?.architecture ?? ""),
          workdir: config.initProcess?.workingDirectory || undefined,
          mounts: parseMounts(config.mounts),
        }
      })
      .filter((c) => c.id !== "")
  }

  /** Whether a container is running. */
  const exists = async (id: string) => (await list()).some((c) => c.id === id)

  /**
   * Run `/bin/sh -c script sh ...args` inside a container. The scripts are ours, so an `Error: ...` line on stderr
   * comes from the CLI itself: it becomes ContainerGone or CliFailure, never text a tool could pass on.
   */
  const sh = async (id: string, script: string, args: string[] = [], options: RunOptions = {}) => {
    const result = await run(["exec", ...(options.stdin !== undefined ? ["-i"] : []), id, "/bin/sh", "-c", script, "sh", ...args], options)
    if (result.code !== 0 && /^Error: /m.test(result.stderr)) {
      const alive = await exists(id).catch(() => true)
      if (!alive) throw new ContainerGone(id)
      throw new CliFailure(result.stderr.trim())
    }
    return result
  }

  /** Start a detached container that idles until stopped. Pulls the image if needed. */
  const create = async (o: CreateOptions) => {
    if (o.mount !== "none" && o.hostDir.includes(":")) throw new Error(`Cannot share ${o.hostDir}: the path contains ":".`)
    const args = [
      "run",
      "--detach",
      "--progress",
      "none",
      "--name",
      o.name,
      "--label",
      LABEL,
      "--label",
      `opencode.session=${o.session}`,
      ...(o.mount === "none" ? [] : ["--volume", `${o.hostDir}:${o.mountTarget}${o.mount === "ro" ? ":ro" : ""}`]),
      ...(o.mount === "none" ? [] : ["--workdir", o.workdir ?? o.mountTarget]),
      ...(o.extraMounts ?? []).flatMap((m) => ["--volume", `${m.source}:${m.target}${m.readonly ? ":ro" : ""}`]),
      ...(o.cpus ? ["--cpus", String(o.cpus)] : []),
      ...(o.memory ? ["--memory", o.memory] : []),
      ...(o.extraArgs ?? []),
      "--entrypoint",
      "/bin/sh",
      o.image,
      "-c",
      KEEPALIVE,
    ]
    const result = await run(args, { signal: o.signal, maxBytes: 256 * 1024 })
    if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `container run exited with ${result.code}`)
  }

  return { exe, run, list, exists, sh, create }
}

export type Cli = ReturnType<typeof makeCli>

/** The container stopped or was deleted while a tool was using it. */
export class ContainerGone extends Error {
  constructor(readonly id: string) {
    super(`container ${id} is gone`)
  }
}

/** The CLI failed for another reason (service not running, ...). Only the user sees the message. */
export class CliFailure extends Error {}

export class CliMissing extends Error {
  constructor(readonly exe: string) {
    super(`Apple's \`container\` CLI was not found (${exe}). Install it or set the "bin" plugin option.`)
  }
}

/** Container names: letters, digits, `_ . -`; must start alphanumeric; at most 63 chars. */
export const validName = (name: string) => name.length <= 63 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)
