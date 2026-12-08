export async function runNestedTests(t) {
  await t.test('branch', async branch => {
    await branch.test('leaf', () => {});
  });
}
