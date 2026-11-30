/**
 * apple-container — TUI part.
 *
 * Shows a picker when the server part asks which Apple container a session may use,
 * offers "New container…" to create one, and adds /container to pick or switch any time.
 */
import { Plugin } from "@opencode/plugin/tui"
import {
  AppleContainer,
  type ContainerInfo,
  type CreateDefaults,
  type CreateInput,
  type MountMode,
  type PickRequest,
  type Notice,
  type Progress,
  type Result,
} from "./rpc.js"

const NEW = "\u0000new"

type Choice = { type: "pick"; id: string } | ({ type: "create" } & Omit<CreateInput, "sessionID">)

export default Plugin.define({
  id: "apple-container",
  setup(context) {
    const rpc = context.client.rpc(AppleContainer)
    const here = context.location?.directory
    const at = (directory?: string) => (directory ? { location: { directory } } : undefined)
    // JSON Schema contracts are untyped at compile time; give the calls their real shapes.
    const api = {
      select: (input: { sessionID: string; containerID: string | null }, directory?: string) =>
        rpc.select(input, at(directory)) as Promise<Result>,
      create: (input: CreateInput, directory?: string) => rpc.create(input, at(directory)) as Promise<Result>,
      pending: (directory?: string) => rpc.pending({}, at(directory)) as Promise<{ requests: PickRequest[] }>,
      containers: (directory?: string) =>
        rpc.containers({}, at(directory)) as Promise<{ containers: ContainerInfo[] }>,
      current: (sessionID: string, directory?: string) =>
        rpc.current({ sessionID }, at(directory)) as Promise<{ containerID: string | null }>,
      defaults: (sessionID: string, directory?: string) =>
        rpc.defaults({ sessionID }, at(directory)) as Promise<CreateDefaults>,
    }

    const queue: { request: PickRequest; directory?: string }[] = []
    let showing: string | undefined // root session whose picker is open
    let answeredElsewhere = false

    const sessionTitle = (sessionID: string) => {
      const session = context.data.session.get(sessionID) as { title?: string } | undefined
      return session?.title ? `"${session.title}"` : "this session"
    }

    /** Picker with a "New container…" entry; walks through the create form when chosen. */
    const choose = async (
      sessionID: string,
      containers: ContainerInfo[],
      defaults: CreateDefaults,
      current?: string,
    ): Promise<Choice | undefined> => {
      for (;;) {
        const picked = await context.ui.dialog.select<string>({
          title: `Apple container for ${sessionTitle(sessionID)}`,
          placeholder: "Search containers",
          current,
          options: [
            {
              title: "New container…",
              value: NEW,
              description: `Start a fresh Linux VM (default image ${defaults.image})`,
              category: "Create",
            },
            ...containers.map((c) => ({
              title: c.id,
              value: c.id,
              description: `${c.image}  ·  ${c.state}${c.created ? "  ·  made by opencode" : ""}`,
              category: "Running",
            })),
          ],
        })
        if (picked === undefined || answeredElsewhere) return undefined
        if (picked !== NEW) return { type: "pick", id: picked }

        const image = await context.ui.dialog.prompt({
          title: "Image",
          description: "OCI image to run, e.g. ubuntu:24.04, debian:stable, node:22, python:3.12. Pulled if needed.",
          value: defaults.image,
        })
        if (answeredElsewhere) return undefined
        if (!image?.trim()) continue

        const name = await context.ui.dialog.prompt({
          title: "Container name",
          description: "Letters, digits, _ . - (also used with `container stop` / `container rm`).",
          value: defaults.name,
        })
        if (answeredElsewhere) return undefined
        if (!name?.trim()) continue

        const mount = await context.ui.dialog.select<MountMode>({
          title: `Share ${defaults.projectDir} with the container?`,
          options: [
            { title: "Read-write", value: "rw", description: "Same path inside the container; the agent can edit your files" },
            { title: "Read-only", value: "ro", description: "Same path inside the container; the agent can only read" },
            { title: "Don't share", value: "none", description: "The container starts empty; the project's paths won't exist" },
          ],
        })
        if (answeredElsewhere) return undefined
        if (!mount) continue

        return { type: "create", image: image.trim(), name: name.trim(), mount }
      }
    }

    const apply = async (sessionID: string, choice: Choice, directory?: string) => {
      const result =
        choice.type === "pick"
          ? await api.select({ sessionID, containerID: choice.id }, directory)
          : await api.create({ sessionID, image: choice.image, name: choice.name, mount: choice.mount }, directory)
      if (!result.ok) {
        context.ui.toast.show({ message: result.message ?? "Something went wrong", variant: "error" })
        return false
      }
      if (choice.type === "pick") context.ui.toast.show({ message: `Agent is using container ${choice.id}`, variant: "success" })
      return true
    }

    const next = async () => {
      if (showing) return
      const item = queue.shift()
      if (!item) return
      const { request, directory } = item
      showing = request.sessionID
      answeredElsewhere = false
      void context.attention
        .notify({ title: "OpenCode", message: "Pick an Apple container for the agent", sound: { name: "question" } })
        .catch(() => {})
      const choice = await choose(request.sessionID, request.containers, request.defaults)
      showing = undefined
      if (!answeredElsewhere) {
        if (!choice) await api.select({ sessionID: request.sessionID, containerID: null }, directory)
        else if (!(await apply(request.sessionID, choice, directory))) queue.unshift(item) // let them try again
      }
      void next()
    }

    const enqueue = (request: PickRequest, directory?: string) => {
      if (showing === request.sessionID || queue.some((q) => q.request.sessionID === request.sessionID)) return
      queue.push({ request, directory })
      void next()
    }

    const ours = (directory?: string) => !here || !directory || directory === here

    const offRequested = rpc.events.on("requested", (event) => {
      if (ours(event.location?.directory)) enqueue(event.data as unknown as PickRequest, event.location?.directory)
    })

    /** Another client answered (or creation started): drop or close this session's picker. */
    const settle = (sessionID: string) => {
      const index = queue.findIndex((q) => q.request.sessionID === sessionID)
      if (index !== -1) queue.splice(index, 1)
      if (showing === sessionID) {
        answeredElsewhere = true
        context.ui.dialog.clear()
      }
    }

    const offResolved = rpc.events.on("resolved", (event) => settle((event.data as { sessionID: string }).sessionID))

    const offProgress = rpc.events.on("progress", (event) => {
      if (!ours(event.location?.directory)) return
      const p = event.data as unknown as Progress
      if (p.status === "creating") settle(p.sessionID)
      context.ui.toast.show({
        message: p.message,
        variant: p.status === "failed" ? "error" : p.status === "created" ? "success" : "info",
      })
    })

    const offNotice = rpc.events.on("notice", (event) => {
      if (!ours(event.location?.directory)) return
      const n = event.data as unknown as Notice
      context.ui.toast.show({ message: n.message, variant: n.variant })
    })

    // Catch up on requests made before this TUI connected.
    void api
      .pending(here)
      .then(({ requests }) => requests.forEach((r) => enqueue(r, here)))
      .catch(() => {})

    // /container — pick, create or switch the container for the open session.
    context.keymap.layer(() => ({
      commands: [
        {
          id: "apple-container.pick",
          title: "Pick or create Apple container",
          description: "Choose or create the Apple container the agent uses in this session",
          palette: true,
          slash: { name: "container" },
          run: async () => {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({ message: "Open a session first", variant: "warning" })
              return
            }
            const [{ containers }, { containerID }, defaults] = await Promise.all([
              api.containers(here),
              api.current(route.sessionID, here),
              api.defaults(route.sessionID, here),
            ])
            answeredElsewhere = false
            const choice = await choose(route.sessionID, containers, defaults, containerID ?? undefined)
            if (choice) await apply(route.sessionID, choice, here)
          },
        },
      ],
    }))

    return () => {
      offRequested()
      offResolved()
      offProgress()
      offNotice()
    }
  },
})
