// Live tests for the host-side export path against a disposable mvm container.
// Nothing runs unless the container is named explicitly:
//   MVM_ATTACH_TEST_INSTANCE=<scratch container> node --test test/
// Everything happens under /tmp/mvm-attach-export-test in the container and is
// removed at the end, together with the host-side copies.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const INSTANCE = process.env.MVM_ATTACH_TEST_INSTANCE;
if (!INSTANCE) {
  console.log('# skipped: set MVM_ATTACH_TEST_INSTANCE to a disposable container');
  process.exit(0);
}

const ROOT = '/tmp/mvm-attach-export-test';
const hostRoot = mkdtempSync(join(tmpdir(), 'mvm-export-'));
process.env.DSH_MVM_ATTACH_STORE = join(hostRoot, 'store.json');
process.env.MVM_EXPORT_ROOT = hostRoot;

const { fsOp } = await import('../lib/mvm.js');
const { exportPath, remoteSize, EXPORT_ROOT, DEFAULT_MAX_BYTES } = await import('../lib/export.js');
const { BRIDGE, bridgeRequest } = await import('../lib/subprocess.js');

const user = await fsOp(INSTANCE, { op: 'user' });
const attachment = { botId: 'b1', bot: 'export tester', instance: INSTANCE, cwd: '/', user: user.name };
await fsOp(INSTANCE, { op: 'mkdir', path: ROOT, recursive: true });
await fsOp(INSTANCE, { op: 'mkdir', path: `${ROOT}/bundle`, recursive: true });
await fsOp(INSTANCE, { op: 'write', path: `${ROOT}/note.txt`, content: 'hello from the container\n' });
await fsOp(INSTANCE, { op: 'write', path: `${ROOT}/bundle/a.txt`, content: 'alpha\n' });
await fsOp(INSTANCE, { op: 'write', path: `${ROOT}/bundle/b.txt`, content: 'bravo\n' });
await fsOp(INSTANCE, { op: 'write', path: `${ROOT}/empty.txt`, content: '' });

after(() => {
  spawnSync('python3', ['-I', BRIDGE], {
    env: { ...process.env, MVM_ATTACH_REQUEST: JSON.stringify(bridgeRequest({ ...attachment, user: 'root' }, { argv: ['rm', '-rf', ROOT], cwd: '/' })) },
  });
  rmSync(hostRoot, { recursive: true, force: true });
});

test('a file is copied to the host with identical bytes', async () => {
  const out = await exportPath(attachment, { path: `${ROOT}/note.txt`, root: hostRoot });
  assert.equal(out.kind, 'file');
  assert.equal(out.source, `${ROOT}/note.txt`);
  assert.equal(out.instance, INSTANCE);
  assert.ok(out.hostPath.startsWith(join(hostRoot, 'export-tester')), out.hostPath);
  assert.equal(readFileSync(out.hostPath, 'utf8'), 'hello from the container\n');
  assert.equal(out.bytes, Buffer.byteLength('hello from the container\n'));
  assert.equal(out.files, 1);
});

test('a directory is exported whole and keeps its layout', async () => {
  const out = await exportPath(attachment, { path: `${ROOT}/bundle/`, root: hostRoot });
  assert.equal(out.kind, 'directory');
  assert.equal(out.files, 3); // bundle, bundle/a.txt, bundle/b.txt
  const root = join(out.hostPath);
  assert.ok(existsSync(root), root);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'alpha\n');
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'bravo\n');
  assert.equal(out.bytes, Buffer.byteLength('alpha\n') + Buffer.byteLength('bravo\n'));
});

test('the size limit refuses a path before copying and names both sizes', async () => {
  const size = await remoteSize(attachment, ROOT);
  assert.ok(size >= 24, String(size));
  await assert.rejects(
    () => exportPath(attachment, { path: ROOT, root: hostRoot, maxBytes: 10 }),
    /over the 10 B export limit/,
  );
});

test('a missing path fails with the container error, not an empty export', async () => {
  await assert.rejects(
    () => exportPath(attachment, { path: `${ROOT}/absent.png`, root: hostRoot }),
    /FS_NOT_FOUND|No such file|cannot stat|FS_/,
  );
});

test('the mvm_fetch handler copies through the attachment and returns the host path', async () => {
  const [{ fetchToHost }, state] = await Promise.all([import('../index.js'), import('../lib/state.js')]);
  state.state.rt = { selfOf: (id) => (id === 's-attached' ? 'b1' : undefined) };
  state.setAttachment('b1', { bot: 'export tester', instance: INSTANCE, cwd: '/', user: user.name });
  state.state.agents = { currentInitiator: () => ({ id: 's-attached' }) };
  const answer = await fetchToHost(undefined, { path: `${ROOT}/note.txt` }, {});
  assert.match(answer, /Host path: /);
  const hostPath = answer.split('\n').find((line) => line.startsWith('Host path: ')).slice('Host path: '.length);
  assert.equal(readFileSync(hostPath, 'utf8'), 'hello from the container\n');

  state.state.agents = { currentInitiator: () => undefined };
  const refused = await fetchToHost(undefined, { path: `${ROOT}/note.txt` }, {});
  assert.match(refused, /only works while you are attached/);
});

test('the export root is absolute and the default ceiling is sane', () => {
  // MVM_EXPORT_ROOT points at this test's temp tree; the shipped default is ~/work/pod-exports.
  assert.equal(EXPORT_ROOT, hostRoot);
  assert.ok(DEFAULT_MAX_BYTES >= 1024 * 1024, String(DEFAULT_MAX_BYTES));
});
