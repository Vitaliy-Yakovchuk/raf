import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateAssignment } from '../src/assignment.ts';

test('assignment accepts multi-letter and alphanumeric task IDs from OpenSpec', async () => {
  const root = process.cwd();
  const change = 'advance-trumpet-functionality-and-design';
  const items = ['1.3zi', '1.3zz22', '1.3zz85', '1.3zz166'].map(id => ({
    id,
    description: 'Implement the selected task',
  }));
  const result = await validateAssignment({
    root,
    selections: [{ change, items: items.map(({ id }) => ({ id })) }],
  }, {
    cli: {
      exec: async args => {
        assert.deepEqual(args, ['instructions', 'apply', '--change', change, '--json']);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            tasks: items.map(({ id, description }, index) => ({
              id: String(index + 1),
              description: `${id} ${description}`,
              done: false,
            })),
          }),
          stderr: '',
        };
      },
    },
    fs: {
      readText: async () => assert.fail('Unexpected file read'),
      listDirectories: async path => path === join(root, 'openspec', 'changes') ? [change] : [],
    },
  });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.snapshot.changes, [{ id: change, items }]);
});
