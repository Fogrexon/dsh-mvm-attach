/**
 * `ctx.fs` for attached Bots.
 *
 * Extends the stock provider (SandboxedFileSystem, itself a LocalFileSystem)
 * and changes one thing: when the calling Bot is attached to an mvm container,
 * `resolve()` returns a target keyed `mvm://<instance><path>`, and every method
 * given such a target runs in that container through mvm. All other targets
 * go to the local implementation untouched.
 *
 * Semantics follow the local provider: versions guard writes
 * (FS_STALE_VERSION), `createIfAbsent` on an existing file is FS_NOT_OBSERVED,
 * edits and patches see LF text and keep a CRLF file CRLF, and `before`/`after`
 * carry the text for diffs. Edits and patches are applied here and written
 * back with the version they were read at, so a concurrent change by another
 * Bot (or anything inside the container) is refused rather than overwritten.
 *
 * @module dsh-mvm-attach/lib/fs
 */
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox';
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs';
import { posix } from 'node:path';
import { fsOp } from './mvm.js';
import { currentAttachment } from './state.js';

export const PREFIX = 'mvm://';

export function remoteTarget(instance, path) {
  return { targetKey: FsTargetKey(`${PREFIX}${instance}${path}`), displayPath: path };
}

/** `{ instance, path }` for a remote target, undefined for a local one. */
export function parseRemote(target) {
  const key = String(target?.targetKey ?? '');
  if (!key.startsWith(PREFIX)) return undefined;
  const rest = key.slice(PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  return { instance: rest.slice(0, slash), path: rest.slice(slash) };
}

/** A model-supplied path as an absolute path inside the attachment's container. */
export function remotePath(attachment, path, cwd) {
  let text = String(path ?? '');
  if (text.trim() === '') throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND');
  const home = attachment.home || '/root';
  if (text === '~') text = home;
  else if (text.startsWith('~/')) text = posix.join(home, text.slice(2));
  if (!text.startsWith('/')) {
    const base = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : attachment.cwd || home;
    text = posix.join(base, text);
  }
  return posix.normalize(text);
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n');
}

/** Split CRLF files into LF text plus a flag, like the local provider's readForEdit. */
function forEdit(text) {
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  return { content: normalizeLineEndings(text), crlf };
}

function restore(content, crlf) {
  return crlf ? content.replace(/\n/g, '\r\n') : content;
}

function literalEdit(content, edit, displayPath) {
  const { oldString, newString, replaceAll } = edit;
  if (typeof oldString !== 'string' || oldString === '') {
    throw new FsError(`cannot edit "${displayPath}": old_string must be non-empty`, 'FS_EDIT_NOT_FOUND');
  }
  let count = 0;
  for (let at = content.indexOf(oldString); at !== -1; at = content.indexOf(oldString, at + oldString.length)) count += 1;
  if (count === 0) throw new FsError(`cannot edit "${displayPath}": old_string not found`, 'FS_EDIT_NOT_FOUND');
  if (count > 1 && !replaceAll) {
    throw new FsError(`cannot edit "${displayPath}": old_string matches ${count} times; add context or set replace_all`, 'FS_AMBIGUOUS_EDIT');
  }
  if (replaceAll) return content.split(oldString).join(newString);
  const at = content.indexOf(oldString);
  return content.slice(0, at) + newString + content.slice(at + oldString.length);
}

function info(result) {
  if (result === null || result === undefined) return undefined;
  return {
    version: FsVersion(result.version),
    type: result.type,
    ...(result.size === undefined ? {} : { size: result.size }),
  };
}

function refuseReadOnly(policy, verb, displayPath) {
  if (policy?.mode === 'read-only') {
    throw new FsError(`cannot ${verb} "${displayPath}": the session is read-only`, 'FS_SANDBOX_DENIED');
  }
}

export default class MvmFileSystem extends SandboxedFileSystem {
  constructor(...args) {
    super(...args);
    process.stdout.write('[mvm-attach] seam fs: mvm-aware\n');
  }

  async resolve(path, opts) {
    const attachment = currentAttachment();
    if (attachment === undefined) return super.resolve(path, opts);
    if (opts?.signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED');
    return remoteTarget(attachment.instance, remotePath(attachment, path, opts?.cwd));
  }

  processPath(target) {
    const remote = parseRemote(target);
    return remote === undefined ? super.processPath(target) : remote.path;
  }

  fileUrl(target) {
    return parseRemote(target) === undefined ? super.fileUrl(target) : String(target.targetKey);
  }

  contains(parent, child) {
    const a = parseRemote(parent);
    const b = parseRemote(child);
    if (a === undefined && b === undefined) return super.contains(parent, child);
    if (a === undefined || b === undefined || a.instance !== b.instance) return false;
    const rel = posix.relative(a.path, b.path);
    return rel === '' || (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel));
  }

  async watch(target, changed, signal) {
    // Nothing watches inside a container; callers treat a watch as a hint.
    if (parseRemote(target) !== undefined) return async () => {};
    return super.watch(target, changed, signal);
  }

  async stat(target, signal) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.stat(target, signal);
    return info(await fsOp(remote.instance, { op: 'stat', path: remote.path }, signal));
  }

  async lstat(path, opts, signal) {
    const attachment = currentAttachment();
    if (attachment === undefined) return super.lstat(path, opts, signal);
    const abs = remotePath(attachment, path, opts?.cwd);
    return info(await fsOp(attachment.instance, { op: 'lstat', path: abs }, signal));
  }

  async readRemote(remote, signal) {
    return fsOp(remote.instance, { op: 'read', path: remote.path }, signal);
  }

  async readText(target, signal) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.readText(target, signal);
    return (await this.readRemote(remote, signal)).text;
  }

  async streamText(target, signal) {
    if (parseRemote(target) === undefined) return super.streamText(target, signal);
    const text = await this.readText(target, signal);
    return (async function* one() { yield text; })();
  }

  async readBytes(target, signal, maxBytes) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.readBytes(target, signal, maxBytes);
    const result = await fsOp(remote.instance, { op: 'readBytes', path: remote.path, maxBytes }, signal);
    return new Uint8Array(Buffer.from(result.data, 'base64'));
  }

  async readByteRange(target, range, signal) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.readByteRange(target, range, signal);
    const result = await fsOp(remote.instance, {
      op: 'readBytes', path: remote.path, offset: range.offset, length: range.length,
    }, signal);
    return new Uint8Array(Buffer.from(result.data, 'base64'));
  }

  async listDir(target, signal) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.listDir(target, signal);
    const result = await fsOp(remote.instance, { op: 'list', path: remote.path }, signal);
    return result.entries.map((entry) => ({
      name: entry.name,
      type: entry.type,
      target: remoteTarget(remote.instance, entry.path),
      ...(entry.version === undefined ? {} : { version: FsVersion(entry.version) }),
      ...(entry.size === undefined ? {} : { size: entry.size }),
    }));
  }

  /** Write text with the local provider's intent semantics. */
  async writeRemote(remote, displayPath, content, expected, signal) {
    const body = { op: 'write', path: remote.path, content };
    if (expected?.kind === 'replaceIfVersion') body.intent = { kind: 'replaceIfVersion', version: String(expected.version) };
    if (expected?.kind === 'createIfAbsent') body.intent = { kind: 'createIfAbsent' };
    try {
      return await fsOp(remote.instance, body, signal);
    } catch (error) {
      if (error instanceof FsError && error.code === 'FS_ALREADY_EXISTS') {
        throw new FsError(`cannot overwrite existing "${displayPath}" without reading it first`, 'FS_NOT_OBSERVED');
      }
      if (error instanceof FsError && error.code === 'FS_STALE_VERSION') {
        throw new FsError(`cannot write "${displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
      }
      throw error;
    }
  }

  async writeText(target, content, expected, signal, sandboxPolicy) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.writeText(target, content, expected, signal, sandboxPolicy);
    refuseReadOnly(sandboxPolicy, 'write', target.displayPath);
    const result = await this.writeRemote(remote, target.displayPath, content, expected, signal);
    return {
      operation: result.operation,
      version: FsVersion(result.version),
      before: result.before ?? null,
      after: normalizeLineEndings(content),
    };
  }

  /** Read, check the expected version, transform, write back at that version. */
  async rewrite(target, remote, expected, verb, signal, transform) {
    const current = await this.readRemote(remote, signal).catch((error) => {
      if (error instanceof FsError && error.code === 'FS_NOT_FOUND') {
        throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
      }
      throw error;
    });
    if (expected !== undefined && String(expected.version) !== current.version) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
    }
    const { content, crlf } = forEdit(current.text);
    const after = transform(content);
    const written = await this.writeRemote(remote, target.displayPath, restore(after, crlf),
      { kind: 'replaceIfVersion', version: current.version }, signal);
    return { version: FsVersion(written.version), before: content, after };
  }

  async editText(target, edit, expected, signal, sandboxPolicy) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.editText(target, edit, expected, signal, sandboxPolicy);
    refuseReadOnly(sandboxPolicy, 'edit', target.displayPath);
    return this.rewrite(target, remote, expected, 'edit', signal,
      (content) => literalEdit(content, edit, target.displayPath));
  }

  async patchText(target, hunks, expected, signal, sandboxPolicy) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.patchText(target, hunks, expected, signal, sandboxPolicy);
    refuseReadOnly(sandboxPolicy, 'patch', target.displayPath);
    return this.rewrite(target, remote, expected, 'patch', signal,
      (content) => this.patchContent(target, content, hunks));
  }

  async deleteFile(target, expected, signal, sandboxPolicy) {
    const remote = parseRemote(target);
    if (remote === undefined) return super.deleteFile(target, expected, signal, sandboxPolicy);
    refuseReadOnly(sandboxPolicy, 'delete', target.displayPath);
    try {
      const result = await fsOp(remote.instance, {
        op: 'delete', path: remote.path,
        ...(expected === undefined ? {} : { expectedVersion: String(expected.version) }),
      }, signal);
      return { before: result.before ?? null };
    } catch (error) {
      if (error instanceof FsError && (error.code === 'FS_NOT_FOUND' || error.code === 'FS_STALE_VERSION')) {
        throw new FsError(`cannot delete "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
      }
      throw error;
    }
  }

  async moveFile(source, destination, options, signal, sandboxPolicy) {
    const from = parseRemote(source);
    const to = parseRemote(destination);
    if (from === undefined && to === undefined) {
      return super.moveFile(source, destination, options, signal, sandboxPolicy);
    }
    if (from === undefined || to === undefined || from.instance !== to.instance) {
      throw new FsError(`cannot move "${source.displayPath}" to "${destination.displayPath}": they are on different machines`, 'FS_IO_ERROR');
    }
    if (String(source.targetKey) === String(destination.targetKey)) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET');
    }
    refuseReadOnly(sandboxPolicy, 'move', source.displayPath);
    const current = await this.readRemote(from, signal).catch((error) => {
      if (error instanceof FsError && error.code === 'FS_NOT_FOUND') {
        throw new FsError(`cannot move "${source.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
      }
      throw error;
    });
    if (options.expectedSource !== undefined && String(options.expectedSource.version) !== current.version) {
      throw new FsError(`cannot move "${source.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
    }
    const { content, crlf } = forEdit(current.text);
    const after = options.hunks === undefined ? content : this.patchContent(source, content, options.hunks);
    const written = await this.writeRemote(to, destination.displayPath, restore(after, crlf),
      options.expectedDestination, signal);
    const outcome = {
      operation: written.operation,
      version: FsVersion(written.version),
      before: written.before ?? null,
      after,
    };
    try {
      await fsOp(from.instance, { op: 'delete', path: from.path, expectedVersion: current.version }, signal);
    } catch (error) {
      if (!(error instanceof FsError)) throw error;
      return {
        sourceBefore: content, destination: outcome, sourceDeleted: false,
        sourceFailure: { code: error.code, message: error.message },
      };
    }
    return { sourceBefore: content, destination: outcome, sourceDeleted: true };
  }
}
