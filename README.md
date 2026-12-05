# dsh-mvm-attach

Attach DS Bot Bots to mvm containers. An attached Bot keeps
its own native tools — file read/write/edit, bash, search, terminal — but every one of them runs
**inside its container** instead of on the dsh host. Several Bots may share one container, and a
Bot without an attachment works on the host exactly as before.

Installed as a **plugin** into a dsh profile. Nothing in the dsh install or its `node_modules`
is modified.

## What it does

Four host-plane seams are swapped for mvm-aware subclasses. Each replacement extends the
implementation it replaces and calls straight through to it unless the calling Bot is attached,
so an unattached Bot (and everything outside a Bot turn) behaves exactly as stock:

| seam | stock | with dsh-mvm-attach |
| --- | --- | --- |
| `ctx.fs` | `SandboxedFileSystem` | targets keyed `mvm://<instance><path>` run in the container |
| `ctx.subprocess` | `LocalSubprocessRuntime` | commands run through a bridge on mvm's `/spawn` stream |
| `ctx.shell` (bash) | `SandboxBashExecutor` | plain `bash -c` in the container — the container is the boundary |
| working directory | `WorkingDirectoryService` | each Bot keeps its own container-side cwd |

dsh's patch layer cannot rename a row, so the stock rows are disabled and these rows inserted;
`cordis.patch.yml` is the whole wiring.

## Bot tools

| tool | who | what |
| --- | --- | --- |
| `container_status` | any Bot | its own attachment, every attachment, and the containers mvm lets dsh reach |
| `container_attach(bot, instance, cwd?, user?)` | Main Bots | attach a Bot to a container |
| `container_detach(bot)` | Main Bots | detach it again |
| `mvm_fetch(path, maxBytes?)` | attached Bots | copy a container path to the host work tree and return the host path |

`container_status` also lists the containers this dsh may exec into: mvm's token must allow it
(its own children, or a `targets` / `exec_targets` entry).

## Handing files to the user

Paths inside a container do not exist for the user, so an attached Bot must copy what it wants to
show to the host first:

- `mvm_fetch` copies one container path (a file, or a directory as a whole) to
  `~/work/pod-exports/<bot>/<UTC stamp>/<name>` and returns that host path.
- The copy runs `tar` in the container through the same bridge and unpacks on the host; nothing is
  buffered whole in memory.
- `maxBytes` caps the copy (default 256 MiB, `MVM_EXPORT_MAX_BYTES` changes the default). A path
  over the limit is refused before anything is copied; a directory that grows past it mid-copy
  aborts and leaves nothing behind.
- While a Bot is attached, the results of `bash`, `read`, `write`, `edit`, `grep`, `glob` and
  `working_directory` carry a short note saying so and pointing at `mvm_fetch` and assetd.

For images the team convention is to put the file into assetd and link
`https://dsh.fogrex.work/asset/f/<key>` instead of a host path.

## Requirements

- mvm running beside the dsh container, with **a guest socket** bind-mounted in:
  `mvm guest-socket enable <dsh instance>` (default path `/var/lib/mvm-api/api.sock`).
- mvm's agent token at `/etc/mvm/agent-token` (mvm installs it for the dsh container).
- `python3` on the dsh host — the subprocess seam launches `bin/mvm-bridge.py`, a stand-in
  process that relays stdio, signals, tty mode and window resizes to the container.

Paths are configurable:

| variable | default |
| --- | --- |
| `MVM_ATTACH_SOCKET` | `/var/lib/mvm-api/api.sock` |
| `MVM_ATTACH_TOKEN_FILE` | `/etc/mvm/agent-token` |
| `DSH_MVM_ATTACH_STORE` | `$DSH_HOME/mvm-attach.json` (`~/.dsh/mvm-attach.json`) |

## Install

From the packed tarball kept in this repository:

```sh
dsh plugin --profile <profile> add file:/path/to/dsh-mvm-attach-0.1.0.tgz
```

From a checkout:

```sh
dsh plugin --profile <profile> add link:/path/to/dsh-mvm-attach
```

Then add `dsh-mvm-attach` to `dsh.profile.bundles` in the profile's `package.json` and restart the
harness — a plugin bundle is composed at boot. Attachments live in `~/.dsh/mvm-attach.json`, so
they survive a restart; the container is re-attached on the first turn after it.

## Layout

```
index.js              registry + the three Bot tools
client.js             browser half (labels attached Bots)
cordis.patch.yml      the row wiring
lib/fs.js             ctx.fs for attached Bots
lib/subprocess.js     ctx.subprocess + the bridge launcher
lib/shell.js          ctx.shell for attached Bots
lib/working-directory.js  per-Bot container cwd
lib/state.js          attachment table + "which Bot is calling"
lib/export.js         mvm_fetch: container path -> host work tree (tar through the bridge)
lib/mvm.js            mvm API client on the guest socket
bin/mvm-bridge.py     stdio/signal/tty relay to mvm's /spawn stream
test/                 node:test suites (container tests are opt-in) and the client fixture
```

## Tests

```sh
npm test                                          # unit tests only
MVM_ATTACH_TEST_INSTANCE=<scratch container> npm test   # + live container tests
```

## Notes and limits

- All Bots share one dsh process, so a per-Bot mvm token would not separate them; the attachment
  table is what routes each Bot. Keep that in mind when granting `exec_targets`.
- Only Main Bots may attach or detach; any Bot may read `container_status`.
- Commands run as plain `bash -c` in the container — no host sandbox launcher (bwrap/landlock)
  wraps them. The container is the isolation boundary, not the sandbox.
- The bridge copies host-only executables it needs (for example a static `rg`) into the container
  when they are missing or stale.

## License

MIT.
