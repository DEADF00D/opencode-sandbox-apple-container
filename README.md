# opencode-sandbox-apple-container

The agent keeps OpenCode's own tools, `shell`, `read`, `write`, `edit`, `patch`, `glob` and `grep`,
with the same names, descriptions, inputs, outputs and messages. But they act on an Apple container
instead of your Mac. Nothing tells the model it's in a container: from its side, it's simply working
on a Linux machine where your project lives at `/workspace`.

The first time a session needs one of these tools, the TUI asks you to **pick a running container or
create a new one**. New containers mount your project at `/workspace`, with the working directory at
the matching subfolder.

## What the model sees

**Only container paths.** Tools take and return container paths. In addition, every request sent to
the model provider is rewritten before it leaves opencode, so that no path from your Mac remains.
The rewrite covers:

- opencode's environment block: working directory, workspace root, temp folder and platform (shown
  as `linux`);
- paths of instruction files and skills, with your home folder mapped to the container's home;
- the shell tool's "full output saved to …" files, which appear under `/tmp/.opencode-shell`. The
  `read` tool can open them, and containers the plugin creates also mount them there read-only;
- anything else that mentions your project or home folder, including the output of your own `!`
  commands.

Before a container is picked, the paths a new container would get (`/workspace/...`) are already
used, so nothing changes from the model's point of view when one is attached.

## How it works

- **`shell`**: OpenCode's own implementation is kept, including timeouts, background commands with
  notifications, and output truncation and output files. Only the process is redirected: a small
  wrapper, given to OpenCode as the shell, starts the command with `container exec` in the same
  working directory, under `bash` (or `sh` if the image has no bash).
- **`read`, `write`, `edit`, `patch`, `glob`, `grep`**: the built-in definitions are kept, and only
  their executors are replaced with ones that work on the container's files. `edit` matching and
  `patch` parsing are OpenCode's own code, vendored under `vendor/` (MIT). `glob` and `grep` use
  ripgrep with OpenCode's flags when the image has `rg`, otherwise `find`/`grep`.
- **Permissions and diffs** are the built-ins': the same `read` / `edit` / `glob` / `grep` /
  `external_directory` checks and the same diff previews in the TUI.
- **The system prompt** reports `Platform: linux`, and the `shell` description says Linux and bash.
- **Removed:** the `worktree_*` tools, which manage git worktrees on your Mac. File access from Code
  Mode's `Bun.file`/`fs` globals is denied, so no tool reaches your Mac's files. Web, MCP, skills and
  subagents work as usual.
- **Existing containers:** if you pick one that mounts the project somewhere else (for example at
  `/work`), that becomes the path the model sees. If it doesn't mount the project at all, the model
  works in the container's working directory.

## Install

```sh
cd /path/to/your/project
mkdir -p .opencode/plugins
unzip ~/Downloads/apple-container.zip -d .opencode/plugins/
```

Or unzip into `~/.config/opencode/plugins/` to use it in every project. Then start the opencode
TUI and type `/container` to check that it loaded. If it doesn't show up, add the plugin to
`opencode.jsonc` as shown below.

## Options

```jsonc
{
  "plugins": [{
    "package": "./.opencode/plugins/apple-container",
    "options": {
      "bin": "/usr/local/bin/container",   // path to Apple's CLI
      "autoSelectSingle": false,           // skip the picker if exactly one container runs
      "pickTimeout": 600,                  // seconds to wait for a pick
      "defaultImage": "ubuntu:24.04",      // suggested image for new containers
      "mountTarget": "/workspace",         // where new containers mount the project
      "cpus": 4,                           // new containers (Apple's default: 4)
      "memory": "4G",                      // new containers (Apple's default: 1G)
      "runArgs": ["--publish", "3000:3000"] // any extra `container run` flags
    }
  }]
}
```

## Good to know

- **The model is never told about the container.** When it has none (you declined the picker or it
  timed out), its tool call fails with an ordinary rejection. Details for you appear as TUI toasts.
- **If you delete or stop the container mid-session,** the plugin notices before the next call and the
  picker opens again so you can attach another container or create a new one. The waiting call then
  continues there.
  - **File tools:** a file tool that loses its container during the call reruns on the new one.
  - **Shell commands:** a command that loses its container while running ends with a non-zero exit
    code, and the picker opens right away. Apple's CLI messages (`Error: … container … not found`)
    are filtered out of command output and never reach the model.
  - **CLI not responding:** if the `container` service itself stops, the model sees a plain
    "Tool execution failed." and you get the real error as a toast.
- **Your own `!` shell commands** typed in the TUI still run on your Mac. Only the agent's commands
  run in the container.
- **Install `ripgrep` in the image** (`apt-get install ripgrep`, `apk add ripgrep`) to make `glob`
  and `grep` follow `.gitignore` exactly as they do on your Mac. Without it, they skip `.git` and
  hidden files but not ignored files.
- **Not reproduced:** loading nested `AGENTS.md` files when the agent reads into a subfolder, and
  formatters or LSP diagnostics after edits. Those run programs on your Mac.
- **Containers created by opencode** idle with `/bin/sh` and carry the label
  `opencode.plugin=apple-container`. To remove one:
  `container stop <name> && container delete <name>`.
- **Stopping a command:** when opencode stops a shell command, it stops the `container exec`
  process. Whether the process inside the container also stops depends on Apple's CLI.

## Requirements

- Apple's `container` CLI (`container system start` once after installing).
- `/bin/sh`, plus `cat`, `ls`, `find`, `grep`, `sed`, `mkdir` and `mv` inside the image.
  Most distro images have them.
- The picker needs the TUI. Headless runs (`opencode run`) time out unless `autoSelectSingle` is
  on and exactly one container is running.
