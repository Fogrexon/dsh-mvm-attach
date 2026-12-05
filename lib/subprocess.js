/**
 * `ctx.subprocess` for attached Bots.
 *
 * A process for an attached Bot runs in its container through mvm's `/spawn`
 * stream. Rather than re-implementing the seam's handle (bounded collection,
 * spill files, deadlines, kill escalation, terminals), the local runtime
 * launches a small bridge (bin/mvm-bridge.py) in its place: the bridge relays
 * stdin/stdout/stderr, forwards signals and exits with the remote exit code,
 * so everything the local runtime does to a process applies unchanged.
 *
 * Executables that only exist on the dsh host but are needed remotely are
 * shipped on first use: ripgrep (which the search tools spawn by its local
 * path) is a static binary and is copied to /usr/local/lib/mvm/bin/rg.
 *
 * @module dsh-mvm-attach/lib/subprocess
 */
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentAttachment } from './state.js';

export const BRIDGE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin', 'mvm-bridge.py');
export const REMOTE_TOOL_DIR = '/usr/local/lib/mvm/bin';
export const PYTHON = ['/usr/bin/python3', '/usr/local/bin/python3'].find((p) => existsSync(p)) ?? 'python3';

/** Host-only environment that must not leak into the container. */
const HOST_ONLY_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'TMPDIR', 'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'NODE_OPTIONS', 'NODE_PATH',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'DBUS_SESSION_BUS_ADDRESS',
]);

export function remoteEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined || value === null || HOST_ONLY_ENV.has(key)) continue;
    out[key] = String(value);
  }
  return out;
}

/** Map host-only executables to their shipped copy; returns argv and uploads. */
export function mapArgv(argv) {
  const [program, ...rest] = argv.map(String);
  if (program && program.startsWith('/') && basename(program) === 'rg' && existsSync(program)) {
    const remote = `${REMOTE_TOOL_DIR}/rg`;
    return { argv: [remote, ...rest], uploads: [{ local: program, remote, mode: 0o755 }] };
  }
  return { argv: [program, ...rest], uploads: [] };
}

export function bridgeRequest(attachment, { argv, cwd, env, pty = false, rows, cols, terminalType }) {
  const mapped = mapArgv(argv);
  const remoteCwd = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : attachment.cwd;
  return {
    instance: attachment.instance,
    argv: mapped.argv,
    cwd: remoteCwd,
    env: { ...remoteEnv(env), ...(terminalType ? { TERM: terminalType } : {}) },
    ...(attachment.user ? { user: attachment.user } : {}),
    pty,
    ...(rows ? { rows } : {}),
    ...(cols ? { cols } : {}),
    uploads: mapped.uploads,
  };
}

function bridgeEnv(request) {
  // The bridge itself runs on the host: give it a host environment plus the
  // request (the container's environment travels inside the request).
  return { MVM_ATTACH_REQUEST: JSON.stringify(request) };
}

export default class MvmSubprocessRuntime extends LocalSubprocessRuntime {
  constructor(...args) {
    super(...args);
    process.stdout.write('[mvm-attach] seam subprocess: mvm-aware\n');
  }

  async resolveExecutable(command, env, signal) {
    if (currentAttachment() === undefined) return super.resolveExecutable(command, env, signal);
    if (typeof command !== 'string' || command.length === 0) throw new Error('mvm-attach: executable must be non-empty');
    signal?.throwIfAborted();
    // The container's PATH decides; a missing program fails as exit 127 there.
    return command;
  }

  async terminalEnvironment(signal) {
    const attachment = currentAttachment();
    if (attachment === undefined) return super.terminalEnvironment(signal);
    signal?.throwIfAborted();
    return { platform: 'posix', defaultShell: attachment.shell || '/bin/sh' };
  }

  spawn(spec) {
    const attachment = currentAttachment();
    if (attachment === undefined) return super.spawn(spec);
    const request = bridgeRequest(attachment, spec);
    return super.spawn({
      ...spec,
      argv: [PYTHON, '-I', BRIDGE],
      cwd: homedir(),
      env: bridgeEnv(request),
    });
  }

  async spawnTerminal(spec) {
    const attachment = currentAttachment();
    if (attachment === undefined) return super.spawnTerminal(spec);
    const request = bridgeRequest(attachment, { ...spec, pty: true });
    return super.spawnTerminal({
      ...spec,
      argv: [PYTHON, '-I', BRIDGE],
      cwd: homedir(),
      env: bridgeEnv(request),
      // Shell-activity probes inspect a local shell's process tree; the shell
      // here is remote, so report it as a plain terminal.
      shellActivity: false,
    });
  }
}
