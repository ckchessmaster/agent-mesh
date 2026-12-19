import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StrataLogTailer } from './strata-log-tailer.js';

describe('StrataLogTailer', () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('skips pre-existing log lines by default and forwards newly appended lines', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-tailer-'));
    tmpDirs.push(dir);
    const logPath = path.join(dir, 'polystrata-server-default.log');
    await fs.writeFile(logPath, 'old-line-1\nold-line-2\n', 'utf8');

    const sent: Array<Record<string, unknown>> = [];
    const tailer = new StrataLogTailer({
      runnerId: 'chris-desktop',
      getTargets: () => [{ instanceId: 'default', logPath }],
      send: (msg) => sent.push(msg),
      nowImpl: () => new Date('2026-12-19T18:00:00.000Z'),
    });

    // First poll captures the existing file offset without replaying old lines.
    await tailer.pollOnce();
    expect(sent).toHaveLength(0);

    // Append a partial line, then complete it on the next poll.
    await fs.appendFile(logPath, 'POST /v1/chat/completions ', 'utf8');
    await tailer.pollOnce();
    expect(sent).toHaveLength(0);

    await fs.appendFile(logPath, '400\nERROR: bad payload\n', 'utf8');
    await tailer.pollOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: 'strata_log_lines',
      runnerId: 'chris-desktop',
      instanceId: 'default',
      lines: ['POST /v1/chat/completions 400', 'ERROR: bad payload'],
      timestamp: '2026-12-19T18:00:00.000Z',
    });
  });

  it('resets offset when the log file is truncated', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-tailer-'));
    tmpDirs.push(dir);
    const logPath = path.join(dir, 'polystrata-server-default.log');
    await fs.writeFile(logPath, 'line-1-before-rotation\nline-2-before-rotation\n', 'utf8');

    const sent: Array<Record<string, unknown>> = [];
    const tailer = new StrataLogTailer({
      runnerId: 'chris-desktop',
      getTargets: () => [{ instanceId: 'default', logPath }],
      send: (msg) => sent.push(msg),
      startFromBeginning: true,
    });

    await tailer.pollOnce();
    expect(sent).toHaveLength(1);

    await fs.writeFile(logPath, 'restarted\n', 'utf8');
    await tailer.pollOnce();
    expect(sent).toHaveLength(2);
    expect((sent[1] as { lines: string[] }).lines).toEqual(['restarted']);
  });
});
