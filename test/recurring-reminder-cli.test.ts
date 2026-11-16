import assert from 'node:assert/strict';
import test from 'node:test';
import { cliFixture, constants } from './reminder-fixture.ts';
import type { ExecutionResult } from '../src/cli.ts';

const at = '2030-01-01T00:00:00.000Z';
const text = 'Повний текст\n$HOME `literal` — без скорочень';
const args = ['reminder', 'recurring'];
const fields = (row: any) => ({ id: row.id, text: row.text, target: row.target, periodSeconds: row.periodSeconds, nextAt: row.nextAt });
function success(result: ExecutionResult): any {
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function failure(result: ExecutionResult) {
  assert.notEqual(result.exitCode, 0, result.stdout);
  const error = JSON.parse(result.stderr);
  assert.equal(typeof error.code, 'string');
  assert.ok(error.message);
  assert.ok(error.remediation);
  return error;
}

test('recurring catalog exposes CRUD through the shared catalog with no service dependency', () => {
  const commands = constants.commands.filter((command: { path: string[] }) => command.path.slice(0, 2).join(' ') === 'reminder recurring');
  assert.deepEqual(commands.map((command: { path: string[] }) => command.path[2]).sort(), ['add', 'list', 'remove', 'update']);
  for (const command of commands) assert.equal(command.requiresService, undefined);
});

test('recurring CLI persists CRUD between CLI invocations while service is stopped', async t => {
  const f = await cliFixture(t);
  const row = success(await f.run([...args, 'add', '--to', 'main', '--text', text, '--every', '1200', '--at', at]));
  assert.ok(row.id);
  assert.deepEqual(fields(row), { id: row.id, text, target: 'main', periodSeconds: 1200, nextAt: at });
  assert.deepEqual(success(await f.run([...args, 'list'])).map(fields), [fields(row)]);
  const changed = success(await f.run([...args, 'update', '--id', row.id, '--every', '0.5', '--text', 'updated']));
  assert.deepEqual(fields(changed), { ...fields(row), text: 'updated', periodSeconds: 0.5 });
  assert.deepEqual(success(await f.run([...args, 'list'])).map(fields), [fields(changed)]);
  success(await f.run([...args, 'remove', '--id', row.id]));
  assert.deepEqual(success(await f.run([...args, 'list'])), []);
  assert.equal(f.serviceTouched(), false);
});

test('recurring CLI rejects invalid/empty/unknown updates without partial writes', async t => {
  const f = await cliFixture(t);
  const row = success(await f.run([...args, 'add', '--to', 'main', '--text', text, '--every', '1200', '--at', at]));
  for (const patch of [[], ['--every', '0'], ['--every', '-1'], ['--every', 'Infinity'], ['--every', 'NaN'], ['--at', '2030-01-01T00:00:00'], ['--at', 'invalid']]) {
    failure(await f.run([...args, 'update', '--id', row.id, ...patch]));
    assert.deepEqual(success(await f.run([...args, 'list'])).map(fields), [fields(row)]);
  }
  failure(await f.run([...args, 'update', '--id', 'missing', '--text', 'x']));
  failure(await f.run([...args, 'remove', '--id', 'missing']));
  assert.deepEqual(success(await f.run([...args, 'list'])).map(fields), [fields(row)]);
  assert.equal(f.serviceTouched(), false);
});

test('recurring commands have JSON help from the shared CLI catalog', async t => {
  const f = await cliFixture(t);
  for (const action of ['add', 'list', 'update', 'remove']) {
    const help = success(await f.run(['help', ...args, action]));
    assert.match(JSON.stringify(help), /reminder.*recurring/);
    if (action === 'add' || action === 'update') {
      assert.match(JSON.stringify(help), /every/);
      assert.match(JSON.stringify(help), /at/);
    }
  }
  assert.equal(f.serviceTouched(), false);
});
