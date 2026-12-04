/**
 * Client for mvm's API on this container's own socket.
 *
 * mvm bind-mounts a socket into the dsh container (`mvm guest-socket enable`)
 * that accepts only this container's tokens; the token is the one mvm installs
 * at /etc/mvm/agent-token. File operations are one small JSON request each.
 *
 * @module dsh-mvm-attach/lib/mvm
 */
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { FsError } from '@deepseek-ai/dsh-fs';

export const SOCKET_PATH = process.env.MVM_ATTACH_SOCKET ?? '/var/lib/mvm-api/api.sock';
export const TOKEN_FILE = process.env.MVM_ATTACH_TOKEN_FILE ?? '/etc/mvm/agent-token';

const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });

let token;
let tokenMtime = 0;

function bearer() {
  // mvm rotates the token in place; re-read it when the file changes.
  const mtime = statSync(TOKEN_FILE).mtimeMs;
  if (token === undefined || mtime !== tokenMtime) {
    token = readFileSync(TOKEN_FILE, 'utf8').trim();
    tokenMtime = mtime;
  }
  return token;
}

export class MvmError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'MvmError';
    this.status = status;
    this.code = code;
  }
}

/** One JSON request to mvm-api; resolves `{ status, body }`. */
export function request(method, path, body, signal) {
  return new Promise((resolve, reject) => {
    let payload;
    try {
      payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    } catch (error) {
      reject(error);
      return;
    }
    let auth;
    try {
      auth = bearer();
    } catch (error) {
      reject(new MvmError(`mvm token unreadable (${TOKEN_FILE}): ${error.message}`, 0, 'no_token'));
      return;
    }
    const req = http.request({
      socketPath: SOCKET_PATH,
      agent,
      method,
      path,
      headers: {
        Authorization: `Bearer ${auth}`,
        ...(payload === undefined ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        }),
      },
      signal,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        if (text !== '') {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { error: text };
          }
        }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
      res.on('error', reject);
    });
    req.on('error', (error) => {
      if (error?.code === 'ENOENT' || error?.code === 'ECONNREFUSED') {
        reject(new MvmError(`mvm socket ${SOCKET_PATH} is not available (${error.code});`
          + ' is the guest socket enabled (mvm guest-socket enable) and mvm-api running?', 0, 'no_socket'));
        return;
      }
      reject(error);
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Throw the right error for a non-2xx answer. */
function failure(status, body, what) {
  const message = typeof body?.error === 'string' ? body.error : JSON.stringify(body);
  return new MvmError(`${what}: mvm answered ${status}: ${message}`, status, body?.code);
}

/**
 * One file operation in `instance`. FS_* failures come back as FsError with
 * mvm's code, so tools see the same vocabulary as from the local backend.
 */
export async function fsOp(instance, body, signal) {
  if (signal?.aborted) throw new FsError(`${body.op} aborted`, 'FS_ABORTED');
  let answer;
  try {
    answer = await request('POST', `/v1/instances/${encodeURIComponent(instance)}/fs`, body, signal);
  } catch (error) {
    if (signal?.aborted) throw new FsError(`${body.op} aborted`, 'FS_ABORTED');
    throw new FsError(`mvm container ${instance}: ${error.message}`, 'FS_IO_ERROR', { cause: error });
  }
  const { status, body: reply } = answer;
  if (status === 200) return reply.result;
  if (status === 422 && typeof reply?.code === 'string' && reply.code.startsWith('FS_')) {
    throw new FsError(`${reply.error}`, reply.code);
  }
  if (status === 403 || status === 401) {
    throw new FsError(`mvm container ${instance}: ${reply?.error ?? 'forbidden'}`, 'FS_PERMISSION_DENIED');
  }
  throw new FsError(`mvm container ${instance}: ${status} ${reply?.error ?? ''}`.trim(), 'FS_IO_ERROR');
}

export async function api(method, path, body) {
  const { status, body: reply } = await request(method, path, body);
  if (status < 200 || status >= 300) throw failure(status, reply, `${method} ${path}`);
  return reply;
}
