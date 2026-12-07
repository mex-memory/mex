import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from './commands.mjs';

test('a failing command keeps stdout, and a success is the stdout itself', async () => {
  const ok = await run(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(ok, 'ok');
  await assert.rejects(
    () => run(process.execPath, ['-e', 'process.stdout.write(process.env.OUT); process.exit(1)'], { env: { ...process.env, OUT: 'only-on-stdout' } }),
    (error) => {
      assert.match(error.message, /only-on-stdout/);
      assert.equal(error.message.includes('not-on-stdout'), false);
      return true;
    },
  );
});
