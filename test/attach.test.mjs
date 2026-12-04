// Live tests against a real, disposable mvm container that dsh may exec in.
// Nothing runs unless the container is named explicitly:
//   MVM_ATTACH_TEST_INSTANCE=<scratch container> node --test test/
// Everything happens under /tmp/mvm-attach-plugin-test in the container and is
// removed at the end.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const INSTANCE = process.env.MVM_ATTACH_TEST_INSTANCE;
if (!INSTANCE) {
  console.log('# skipped: set MVM_ATTACH_TEST_INSTANCE to a disposable container');
  process.exit(0);
}
const ROOT = '/tmp/mvm-attach-plugin-test';
process.env.DSH_MVM_ATTACH_STORE = join(mkdtempSync(join(tmpdir(), 'mvm-attach-')), 'store.json');

const state = await import('../lib/state.js');
const { default: MvmFileSystem, parseRemote, remotePath } = await import('../lib/fs.js');
const { BRIDGE, bridgeRequest, mapArgv, remoteEnv } = await import('../lib/subprocess.js');
const { fsOp } = await import('../lib/mvm.js');

const user = await fsOp(INSTANCE, { op: 'user' });
const attachment = { botId: 'b1', bot: 'tester', instance: INSTANCE, cwd: ROOT, user: user.name, home: user.home, shell: user.shell };
await fsOp(INSTANCE, { op: 'mkdir', path: ROOT });

// The seam methods only use `this` for prototype helpers on remote targets.
const fs = Object.create(MvmFileSystem.prototype);
const as = (fn) => state.withAttachment(attachment, fn);

after(async () => {
  spawnSync('python3', ['-I', BRIDGE], {
    env: { ...process.env, MVM_ATTACH_REQUEST: JSON.stringify(bridgeRequest({ ...attachment, user: 'root' }, { argv: ['rm', '-rf', ROOT, '/usr/local/lib/mvm/bin'], cwd: '/' })) },
  });
  rmSync(process.env.DSH_MVM_ATTACH_STORE, { force: true });
});

test('routing follows the attachment and the session-to-bot map', () => {
  state.state.rt = { selfOf: (id) => (id === 's-attached' ? 'b1' : undefined), taskOwners: new Map([['t-1', { botId: 'b1' }]]) };
  state.setAttachment('b1', { bot: 'tester', instance: INSTANCE, cwd: ROOT });
  state.state.agents = { currentInitiator: () => ({ id: 's-attached' }) };
  assert.equal(state.currentAttachment()?.instance, INSTANCE);
  state.state.agents = { currentInitiator: () => ({ id: 't-1' }) };
  assert.equal(state.currentAttachment()?.instance, INSTANCE, 'a delegated task follows its Bot');
  state.state.agents = { currentInitiator: () => ({ id: 's-other' }) };
  assert.equal(state.currentAttachment(), undefined, 'another Bot stays local');
  state.state.agents = { currentInitiator: () => undefined };
  assert.equal(state.currentAttachment(), undefined, 'outside a Bot turn stays local');
  assert.equal(state.withAttachment(null, () => { state.state.agents = { currentInitiator: () => ({ id: 's-attached' }) }; return state.currentAttachment(); }), undefined,
    'an explicit local boundary wins');
  state.removeAttachment('b1');
});

test('hand edits to the store are picked up', async () => {
  const { writeFileSync } = await import('node:fs');
  state.state.rt = { selfOf: (id) => (id === 's-x' ? 'bx' : undefined), taskOwners: new Map() };
  state.state.agents = { currentInitiator: () => ({ id: 's-x' }) };
  assert.equal(state.currentAttachment(), undefined);
  writeFileSync(state.STORE_PATH, JSON.stringify({ version: 1, bots: { bx: { bot: 'x', instance: INSTANCE, cwd: '/' } } }));
  assert.equal(state.currentAttachment()?.instance, INSTANCE);
  state.removeAttachment('bx');
  assert.equal(state.currentAttachment(), undefined);
  state.state.agents = undefined;
});

test('paths resolve inside the container', async () => {
  const t = await as(() => fs.resolve('notes/a.txt', { cwd: ROOT }));
  assert.deepEqual(parseRemote(t), { instance: INSTANCE, path: `${ROOT}/notes/a.txt` });
  assert.equal(fs.processPath(t), `${ROOT}/notes/a.txt`);
  assert.equal(remotePath(attachment, '~/x'), `${user.home}/x`);
  assert.equal(remotePath(attachment, '../../etc/hostname', '/tmp/a'), '/etc/hostname');
  const root = await as(() => fs.resolve(ROOT));
  assert.equal(fs.contains(root, t), true);
  const other = await as(() => fs.resolve('/etc'));
  assert.equal(fs.contains(root, other), false);
});

test('write, read, edit, patch with versions', async () => {
  const t = await as(() => fs.resolve('a.txt'));
  const created = await fs.writeText(t, 'one\ntwo\n', { kind: 'createIfAbsent' });
  assert.equal(created.operation, 'create');
  await assert.rejects(fs.writeText(t, 'x', { kind: 'createIfAbsent' }), { code: 'FS_NOT_OBSERVED' });
  assert.equal(await fs.readText(t), 'one\ntwo\n');
  const info = await fs.stat(t);
  assert.equal(info.type, 'file');
  assert.equal(info.version, created.version);
  const edited = await fs.editText(t, { oldString: 'two', newString: 'TWO', replaceAll: false }, { version: info.version });
  assert.equal(edited.after, 'one\nTWO\n');
  await assert.rejects(fs.editText(t, { oldString: 'one', newString: '1', replaceAll: false }, { version: info.version }),
    { code: 'FS_STALE_VERSION' }, 'a second Bot holding the old version is refused');
  await assert.rejects(fs.editText(t, { oldString: 'nope', newString: '', replaceAll: false }), { code: 'FS_EDIT_NOT_FOUND' });
  await assert.rejects(fs.writeText(t, 'x', { kind: 'replaceIfVersion', version: info.version }), { code: 'FS_STALE_VERSION' });
  const hunks = [{ lineNumber: 1, oldLines: ['one'], newLines: ['ONE'], isEndOfFile: false }];
  const patched = await fs.patchText(t, hunks, { version: edited.version });
  assert.equal(patched.after, 'ONE\nTWO\n');
  await assert.rejects(fs.patchText(t, hunks, { version: patched.version }), { code: 'FS_PATCH_MISMATCH' });
});

test('CRLF files stay CRLF through an edit', async () => {
  const t = await as(() => fs.resolve('crlf.txt'));
  await fs.writeText(t, 'a\r\nb\r\n');
  const out = await fs.editText(t, { oldString: 'b', newString: 'c', replaceAll: false });
  assert.equal(out.after, 'a\nc\n');
  const raw = Buffer.from(await fs.readBytes(t, undefined, 1024)).toString();
  assert.equal(raw, 'a\r\nc\r\n');
});

test('list, move, delete, lstat', async () => {
  const dir = await as(() => fs.resolve('.'));
  const names = (await fs.listDir(dir)).map((e) => e.name);
  assert.ok(names.includes('a.txt'));
  const src = await as(() => fs.resolve('a.txt'));
  const dst = await as(() => fs.resolve('moved/b.txt'));
  const moved = await fs.moveFile(src, dst, {});
  assert.equal(moved.sourceDeleted, true);
  assert.equal(await fs.stat(src), undefined);
  assert.equal((await as(() => fs.lstat('moved/b.txt', { cwd: ROOT }))).type, 'file');
  const gone = await fs.deleteFile(dst);
  assert.equal(typeof gone.before, 'string');
  await assert.rejects(fs.deleteFile(dst), { code: 'FS_STALE_VERSION' });
});

test('read-only sessions cannot write remotely', async () => {
  const t = await as(() => fs.resolve('ro.txt'));
  await assert.rejects(fs.writeText(t, 'x', undefined, undefined, { mode: 'read-only' }), { code: 'FS_SANDBOX_DENIED' });
});

test('bridge: exit code, stdio, cwd, user, env', () => {
  const request = bridgeRequest(attachment, {
    argv: ['sh', '-c', 'pwd; id -un; echo "$FOO"; cat; echo err >&2; exit 5'],
    cwd: ROOT, env: { FOO: 'bar', PATH: '/host/only', HOME: '/host' },
  });
  assert.equal(request.env.PATH, undefined, 'host PATH is not sent');
  const done = spawnSync('python3', ['-I', BRIDGE], {
    input: 'piped\n', env: { ...process.env, MVM_ATTACH_REQUEST: JSON.stringify(request) },
  });
  assert.equal(done.status, 5);
  assert.equal(done.stdout.toString(), `${ROOT}\n${user.name}\nbar\npiped\n`);
  assert.equal(done.stderr.toString(), 'err\n');
});

test('bridge: SIGTERM stops the remote job', () => {
  const request = bridgeRequest(attachment, { argv: ['sh', '-c', 'sleep 30; echo never'], cwd: ROOT });
  const started = Date.now();
  const done = spawnSync('python3', ['-I', BRIDGE], {
    env: { ...process.env, MVM_ATTACH_REQUEST: JSON.stringify(request) }, timeout: 1500, killSignal: 'SIGTERM',
  });
  assert.ok(Date.now() - started < 8000);
  assert.ok(!done.stdout.toString().includes('never'));
});

test('ripgrep is shipped on first use and runs in the container', () => {
  const rg = spawnSync('node', ['-e', 'import("@deepseek-ai/dsh-util-ripgrep").then(m=>m.resolveRgPath()).then(p=>console.log(p))'], { cwd: join(import.meta.dirname, '..') });
  const rgPath = rg.stdout.toString().trim();
  assert.ok(rgPath.endsWith('/rg'), `local rg found (${rg.stderr})`);
  const mapped = mapArgv([rgPath, '--version']);
  assert.equal(mapped.argv[0], '/usr/local/lib/mvm/bin/rg');
  const request = bridgeRequest(attachment, { argv: [rgPath, '--no-config', '-n', 'TWO', ROOT], cwd: ROOT });
  const done = spawnSync('python3', ['-I', BRIDGE], { env: { ...process.env, MVM_ATTACH_REQUEST: JSON.stringify(request) } });
  assert.equal(done.status, 1, `rg ran remotely (no match after the move): ${done.stderr}`);
  assert.deepEqual(remoteEnv({ A: '1', PATH: 'x' }), { A: '1' });
});
