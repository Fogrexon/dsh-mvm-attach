/**
 * Host-side exit for container paths.
 *
 * An attached Bot's file and shell tools speak about paths inside its container
 * (`/home/rdp/shot.png`). The user cannot open those. This module copies one
 * container path into the host work tree (`~/work/pod-exports/`) so the Bot can
 * hand over a path that exists on the machine the user looks at.
 *
 * The copy runs `tar` in the container through the same bridge the subprocess
 * seam uses (bin/mvm-bridge.py -> mvm's /spawn stream) and extracts the archive
 * on the host. A container path is streamed, never read into memory whole, and
 * a size limit guards against pulling an accidentally huge tree.
 *
 * @module dsh-mvm-attach/lib/export
 */

import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BRIDGE, PYTHON } from './subprocess.js';
import { fsOp } from './mvm.js';

/** Where host copies land; one directory per Bot and export. */
export const EXPORT_ROOT = process.env.MVM_EXPORT_ROOT ?? join(homedir(), 'work', 'pod-exports');

/** Default ceiling for one export (bytes). */
export const DEFAULT_MAX_BYTES = (() => {
  const configured = Number(process.env.MVM_EXPORT_MAX_BYTES);
  return Number.isFinite(configured) && configured > 0 ? configured : 256 * 1024 * 1024;
})();

/** Archive overhead allowed on top of the size limit (512-byte tar headers and padding). */
const TAR_SLACK = 8 * 1024 * 1024;

/** A refused or failed export; the message is written for the model to read. */
export class ExportError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** A directory component that cannot escape its parent on the host. */
export function safeComponent(value) {
  const cleaned = String(value ?? '').replace(/[^\w.@+-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64);
  return cleaned === '' ? 'export' : cleaned;
}

/** One request in the container through the stdio bridge; rejects on a non-zero exit. */
export function runBridge(attachment, argv, { cwd = '/', onStdout, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = {
      instance: attachment.instance,
      argv,
      cwd,
      env: {},
      ...(attachment.user ? { user: attachment.user } : {}),
      pty: false,
      uploads: [],
    };
    const child = spawn(PYTHON, ['-I', BRIDGE], {
      env: { ...process.env, MVM_ATTACH_REQUEST: JSON.stringify(request) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    if (onStdout) child.stdout.on('data', (chunk) => onStdout(chunk, child));
    else child.stdout.resume();
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', abort);
      reject(new ExportError(`cannot start the container bridge: ${error.message}`, 'EXPORT_BRIDGE'));
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        reject(new ExportError('export aborted', 'EXPORT_ABORTED'));
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim().split('\n').slice(-3).join(' | ');
        reject(new ExportError(`${argv[0]} exited ${code}${detail ? `: ${detail}` : ''}`, 'EXPORT_FAILED'));
        return;
      }
      resolve({ code });
    });
  });
}

/** Total bytes of one container path (`du -sb`), or undefined when du cannot tell. */
export async function remoteSize(attachment, path, { signal } = {}) {
  let out = '';
  try {
    await runBridge(attachment, ['du', '-sb', '--', path], {
      cwd: '/',
      signal,
      onStdout: (chunk) => { if (out.length < 200) out += chunk.toString('utf8'); },
    });
  } catch {
    return undefined;
  }
  const bytes = Number(out.trim().split(/\s+/)[0]);
  return Number.isFinite(bytes) ? bytes : undefined;
}

/** Copy one container path under the host export root and return where it landed. */
export async function exportPath(attachment, options = {}) {
  const { maxBytes = DEFAULT_MAX_BYTES, root = EXPORT_ROOT, now = new Date(), signal } = options;
  const given = typeof options.path === 'string' ? options.path.trim() : '';
  if (!given.startsWith('/')) throw new ExportError('`path` must be absolute inside the container (for example /home/user/report.png)', 'EXPORT_PATH');
  const source = given.replace(/\/+$/, '') || '/';
  if (source === '/') throw new ExportError('refusing to export the container root; name a file or a directory', 'EXPORT_PATH');
  const remoteName = basename(source);
  if (remoteName === '.' || remoteName === '..') throw new ExportError('`path` must name a file or directory, not "." or ".."', 'EXPORT_PATH');
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;

  // Fail early with mvm's own words when the path is missing or unreadable.
  const found = await fsOp(attachment.instance, { op: 'stat', path: source }, signal);
  const kind = found?.type === 'directory' ? 'directory' : 'file';

  const size = await remoteSize(attachment, source, { signal });
  if (size !== undefined && size > limit) {
    throw new ExportError(
      `${source} is ${formatBytes(size)}, over the ${formatBytes(limit)} export limit. Export a smaller path, or pass a larger maxBytes when you really need it.`,
      'EXPORT_TOO_LARGE',
    );
  }

  const stamp = `${now.toISOString().slice(0, 10).replaceAll('-', '')}-${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}${String(now.getUTCSeconds()).padStart(2, '0')}`;
  const directory = join(root, safeComponent(attachment.bot ?? attachment.botId ?? 'bot'), stamp);
  mkdirSync(directory, { recursive: true });

  const archive = join(directory, `.export-${process.pid}-${Date.now()}.tar`);
  let streamed = 0;
  const ceiling = limit + TAR_SLACK;
  try {
    await new Promise((resolve, reject) => {
      const out = createWriteStream(archive);
      out.on('error', reject);
      const finish = () => out.end(() => resolve());
      out.on('finish', resolve);
      runBridge(attachment, ['tar', '-C', dirname(source), '-cf', '-', '--', remoteName], {
        cwd: '/',
        signal,
        onStdout: (chunk, child) => {
          streamed += chunk.length;
          if (streamed > ceiling) {
            child.kill('SIGKILL');
            out.destroy();
            reject(new ExportError(`${source} grew past the ${formatBytes(limit)} export limit while copying; nothing was exported.`, 'EXPORT_TOO_LARGE'));
            return;
          }
          if (!out.write(chunk)) {
            child.stdout.pause();
            out.once('drain', () => child.stdout.resume());
          }
        },
      }).then(finish, (error) => { out.destroy(); reject(error); });
    });

    const listing = spawnSync('tar', ['-tf', archive], { encoding: 'utf8' });
    if (listing.status !== 0) throw new ExportError(`cannot read the archive from the container: ${listing.stderr?.trim() ?? 'tar failed'}`, 'EXPORT_ARCHIVE');
    const entries = String(listing.stdout).split('\n').filter((line) => line !== '');
    if (entries.length === 0) throw new ExportError(`${source} produced nothing to export`, 'EXPORT_EMPTY');

    const unpack = spawnSync('tar', ['-xf', archive, '-C', directory], { encoding: 'utf8' });
    if (unpack.status !== 0) throw new ExportError(`cannot unpack the export: ${unpack.stderr?.trim() ?? 'tar failed'}`, 'EXPORT_ARCHIVE');

    const hostPath = join(directory, remoteName);
    if (!existsSync(hostPath)) throw new ExportError(`the export did not produce ${hostPath}`, 'EXPORT_EMPTY');
    const bytes = kind === 'directory' ? directoryBytes(hostPath) : statSync(hostPath).size;
    return {
      hostPath,
      kind,
      bytes,
      files: entries.length,
      source,
      instance: attachment.instance,
    };
  } finally {
    rmSync(archive, { force: true });
  }
}

function directoryBytes(dir) {
  let total = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        total += statSync(path).size;
      } catch {
        // A file vanishing between listing and stat does not fail the export.
      }
    }
  };
  walk(dir);
  return total;
}
