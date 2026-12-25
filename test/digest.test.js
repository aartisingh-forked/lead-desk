import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('digestWindow uses explicit IST (+05:30) bounds regardless of host TZ=UTC', () => {
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const result = digestWindow(new Date('2026-12-25T03:30:00.000Z'));
    console.log(JSON.stringify({
      ymd: result.ymd,
      start: result.start.toISOString(),
      end: result.end.toISOString(),
    }));
  `;

  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });

  const result = JSON.parse(output.trim());
  assert.deepEqual(result, {
    ymd: '2026-12-24',
    start: '2026-12-23T18:30:00.000Z',
    end: '2026-12-24T18:29:59.999Z',
  });
});
