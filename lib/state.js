/**
 * Which Bot is calling, and which mvm container it is attached to.
 *
 * The seam methods (`ctx.fs.resolve`, `ctx.subprocess.spawn`, ...) are not
 * told who is calling. dsh-agent records the Agent that drives the current
 * asynchronous chain (`ctx.agents.currentInitiator()`), and DS Bot maps an
 * Agent's Session to its Bot (`rt.selfOf`, or `rt.taskOwners` for a delegated
 * task). Together they name the Bot behind any seam call made during its turn.
 *
 * Attachments are kept in one JSON file (`~/.dsh/mvm-attach.json`), keyed by
 * Bot id: several Bots may share one container, and a Bot without an entry
 * works on the dsh host as before.
 *
 * @module dsh-mvm-attach/lib/state
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const STORE_PATH = process.env.DSH_MVM_ATTACH_STORE
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'mvm-attach.json');

/** Live services, filled in by the main plugin (index.js) once they exist. */
export const state = {
  /** DS Bot runtime (from the native plugin host). */
  rt: undefined,
  /** dsh-agent's `agents` service. */
  agents: undefined,
  logger: undefined,
};

/** An explicit attachment for code that runs outside the initiator chain. */
const forced = new AsyncLocalStorage();

let cache;
let cacheStamp;

function emptyStore() {
  return { version: 1, bots: {} };
}

function stampOf() {
  try {
    const st = statSync(STORE_PATH);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return 'absent';
  }
}

/** The attachment table; re-read when the file changes, so it can be edited by hand. */
export function loadStore() {
  const stamp = stampOf();
  if (cache !== undefined && stamp === cacheStamp) return cache;
  cacheStamp = stamp;
  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
    cache = parsed && typeof parsed === 'object' && parsed.bots ? parsed : emptyStore();
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', `[mvm-attach] cannot read ${STORE_PATH}: ${error.message}; using no attachments`);
    cache = emptyStore();
  }
  return cache;
}

function saveStore(store) {
  mkdirSync(dirname(STORE_PATH), { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  cache = store;
  cacheStamp = stampOf();
}

/** Test hook: forget the cached store (the file is re-read on next use). */
export function resetStoreCache() {
  cache = undefined;
  cacheStamp = undefined;
}

export function listAttachments() {
  return Object.entries(loadStore().bots).map(([botId, entry]) => ({ botId, ...entry }));
}

export function attachmentOfBot(botId) {
  if (botId === undefined) return undefined;
  const entry = loadStore().bots[botId];
  return entry === undefined ? undefined : { botId, ...entry };
}

export function setAttachment(botId, entry) {
  const store = structuredClone(loadStore());
  store.bots[botId] = entry;
  saveStore(store);
}

export function removeAttachment(botId) {
  const store = structuredClone(loadStore());
  const had = store.bots[botId];
  delete store.bots[botId];
  saveStore(store);
  return had;
}

/** The Bot a Session speaks for: its chat, a group seat, a past segment, or a task. */
export function botOfSession(sessionId) {
  const rt = state.rt;
  if (rt === undefined || typeof sessionId !== 'string' || sessionId === '') return undefined;
  return rt.selfOf?.(sessionId) ?? rt.taskOwners?.get?.(sessionId)?.botId;
}

export function attachmentForSession(sessionId) {
  return attachmentOfBot(botOfSession(sessionId));
}

export function sessionIdOf(agent) {
  return agent?.id ?? agent?.session?.id;
}

/** The attachment of whoever is calling right now, or undefined (work locally). */
export function currentAttachment() {
  const explicit = forced.getStore();
  if (explicit !== undefined) return explicit === null ? undefined : explicit;
  let agent;
  try {
    agent = state.agents?.currentInitiator?.();
  } catch {
    // The agents service is being disposed: nothing to route any more.
    return undefined;
  }
  return agent === undefined ? undefined : attachmentForSession(sessionIdOf(agent));
}

/** Run `operation` as `attachment` (null = force local), whatever the initiator. */
export function withAttachment(attachment, operation) {
  return forced.run(attachment ?? null, operation);
}

export function log(level, line) {
  const logger = state.logger;
  if (typeof logger?.[level] === 'function') logger[level](line);
  else (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
}
