/**
 * RPC contract shared by the server part (server.ts) and the TUI part (tui.ts).
 * The server asks for a container through the `requested` event; the TUI shows a
 * picker and answers with `select`, or with `create` to start a new container.
 */
import { Rpc } from "@opencode/plugin/rpc"

const str = { type: "string" } as const

const container = {
  type: "object",
  properties: { id: str, image: str, state: str, created: { type: "boolean" } },
  required: ["id", "image", "state"],
} as const

const defaults = {
  type: "object",
  properties: { image: str, name: str, projectDir: str, mountTarget: str },
  required: ["image", "name", "projectDir", "mountTarget"],
} as const

const request = {
  type: "object",
  properties: { sessionID: str, containers: { type: "array", items: container }, defaults },
  required: ["sessionID", "containers", "defaults"],
} as const

const result = {
  type: "object",
  properties: { ok: { type: "boolean" }, message: str },
  required: ["ok"],
} as const

const session = { type: "object", properties: { sessionID: str }, required: ["sessionID"] } as const
const empty = { type: "object", properties: {} } as const

export const AppleContainer = Rpc.define({
  id: "apple-container",
  methods: {
    /** Requests still waiting for an answer, so a TUI that connects late can catch up. */
    pending: {
      input: empty,
      output: { type: "object", properties: { requests: { type: "array", items: request } }, required: ["requests"] },
    },
    /** Running containers. */
    containers: {
      input: empty,
      output: { type: "object", properties: { containers: { type: "array", items: container } }, required: ["containers"] },
    },
    /** The container picked for a session (or its root session), if any. */
    current: {
      input: session,
      output: { type: "object", properties: { containerID: { type: ["string", "null"] } }, required: ["containerID"] },
    },
    /** Suggested values for the "New container" form. */
    defaults: { input: session, output: defaults },
    /** Pick a container for a session. `containerID: null` declines the pending request. */
    select: {
      input: {
        type: "object",
        properties: { sessionID: str, containerID: { type: ["string", "null"] } },
        required: ["sessionID", "containerID"],
      },
      output: result,
    },
    /** Start creating a container for a session. Returns at once; watch the `progress` event. */
    create: {
      input: {
        type: "object",
        properties: { sessionID: str, image: str, name: str, mount: { type: "string", enum: ["rw", "ro", "none"] } },
        required: ["sessionID", "image", "name", "mount"],
      },
      output: result,
    },
  },
  events: {
    requested: { schema: request },
    resolved: {
      schema: {
        type: "object",
        properties: { sessionID: str, containerID: { type: ["string", "null"] } },
        required: ["sessionID", "containerID"],
      },
    },
    /** Something the user should know (the model is never told). */
    notice: {
      schema: {
        type: "object",
        properties: { message: str, variant: { type: "string", enum: ["info", "warning", "error"] } },
        required: ["message", "variant"],
      },
    },
    progress: {
      schema: {
        type: "object",
        properties: {
          sessionID: str,
          status: { type: "string", enum: ["creating", "created", "failed"] },
          name: str,
          message: str,
        },
        required: ["sessionID", "status", "name", "message"],
      },
    },
  },
})

// Type aliases (not interfaces) so they satisfy the RPC event data type.
export type ContainerInfo = { id: string; image: string; state: string; created?: boolean }
export type CreateDefaults = { image: string; name: string; projectDir: string; mountTarget: string }
export type PickRequest = { sessionID: string; containers: ContainerInfo[]; defaults: CreateDefaults }
export type MountMode = "rw" | "ro" | "none"
export type CreateInput = { sessionID: string; image: string; name: string; mount: MountMode }
export type Progress = { sessionID: string; status: "creating" | "created" | "failed"; name: string; message: string }
export type Result = { ok: boolean; message?: string }
export type Notice = { message: string; variant: "info" | "warning" | "error" }
