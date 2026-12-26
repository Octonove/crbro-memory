// 2.12.3. Issue 8: a rename can reach the disk before the content it renames,
// and a power cut right after a save left the project's file at 0 bytes (XFS).
// Issue 7: repeating a consolidate wrote its summary twice, and a guard left by
// a crash blocked the saves that needed it until somebody ran maintenance.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) };
});

const { readJSON, writeJSON } = await import('../src/utils/fs.js');
const { writeQuarantine } = await import('../src/engine/quarantine.js');
const { writeGuarded } = await import('../src/engine/installio.js');
const { detectBackend, setSecret, getSecret } = await import('../src/engine/keychain.js');
const { Brain } = await import('../src/engine/brain.js');
const { Hippocampus } = await import('../src/engine/hippocampus.js');

let dir: string;
let handle: { sync(): Promise<void> };
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crbro-corte-'));
  const fh = await fs.open(path.join(dir, 'probe'), 'w');
  handle = Object.getPrototypeOf(fh);
  await fh.close();
  await fs.rm(path.join(dir, 'probe'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

const failing = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };

describe('a save reaches the disk before it takes the name of the old file (issue 8)', () => {
  it('writeJSON flushes, then renames', async () => {
    const sync = vi.spyOn(handle, 'sync');
    const rename = vi.spyOn(fs, 'rename');
    await writeJSON(path.join(dir, 'n.json'), { a: 1 });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.invocationCallOrder[0]).toBeLessThan(rename.mock.invocationCallOrder[0]);
  });

  it('files rebuilt from the others are written without the wait', async () => {
    const sync = vi.spyOn(handle, 'sync');
    await writeJSON(path.join(dir, 'index.json'), { a: 1 }, { pretty: false });
    expect(sync).not.toHaveBeenCalled();
  });

  it('a folder that cannot flush still saves', async () => {
    vi.spyOn(handle, 'sync').mockImplementation(failing('EINVAL'));
    await writeJSON(path.join(dir, 'n.json'), { a: 1 });
    expect(await readJSON(path.join(dir, 'n.json'))).toEqual({ a: 1 });
  });

  it('a disk that fails to store the bytes keeps the old file and leaves no temporary', async () => {
    const file = path.join(dir, 'n.json');
    await writeJSON(file, { a: 1 });
    vi.spyOn(handle, 'sync').mockImplementation(failing('ENOSPC'));
    await expect(writeJSON(file, { a: 2 })).rejects.toThrow('ENOSPC');
    expect(await readJSON(file)).toEqual({ a: 1 });
    expect(await fs.readdir(dir)).toEqual(['n.json']);
  });

  it('so do the copies kept before deleting', async () => {
    const sync = vi.spyOn(handle, 'sync');
    await writeQuarantine(dir, 'project_x', { a: 1 });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('and the client settings the installer edits', () => {
    const file = path.join(dir, 'settings.json');
    fsSync.writeFileSync(file, '{}');
    let whenFlushed = '';
    vi.mocked(fsSync.fsyncSync).mockImplementationOnce(() => { whenFlushed = fsSync.readFileSync(file, 'utf8'); });
    writeGuarded(file, '{"a":1}');
    expect(whenFlushed).toBe('{}');
    expect(fsSync.readFileSync(file, 'utf8')).toBe('{"a":1}');
  });
});

// The key store is a file of ours only on Windows (DPAPI): elsewhere the system keeps it.
describe.runIf(os.platform() === 'win32' && detectBackend().backend !== null)('the key store', () => {
  it('is flushed too', async () => {
    vi.stubEnv('CRBRO_KEYS_DIR', dir);
    vi.mocked(fsSync.fsyncSync).mockClear();
    await setSecret('POWER_CUT_TEST', 'not-a-real-secret');
    expect(vi.mocked(fsSync.fsyncSync)).toHaveBeenCalled();
    expect(await getSecret('POWER_CUT_TEST')).toBe('not-a-real-secret');
    vi.unstubAllEnvs();
  }, 60_000);
});

describe('repeating a consolidate changes nothing (issue 7)', () => {
  const log = async (...summaries: string[]) => {
    const brain = new Brain(dir);
    await brain.initialize();
    const hippocampus = new Hippocampus(brain);
    for (const summary of summaries) await hippocampus.logSession({ summary, topics_touched: ['project_x'] });
    return (await hippocampus.getToday())!.summary;
  };

  it('the same summary is written once', async () => {
    expect(await log('we did things', 'we did things')).toBe('we did things');
  });

  it('also when another one came in between, or when it has several parts', async () => {
    const partes = 'first part\n---\nsecond part';
    expect(await log(partes, 'other work', partes)).toBe(`${partes}\n---\nother work`);
  });

  it('a different summary is still added, even if an earlier one contains it', async () => {
    expect(await log('we did things and more', 'we did things')).toBe('we did things and more\n---\nwe did things');
  });
});

describe('a guard left by a crash', () => {
  it('is cleared at boot in every folder that takes locks, and a fresh one is not', async () => {
    const brain = new Brain(dir);
    await brain.initialize();
    const p = brain.paths;
    const viejos = [p.neuron('project_x'), p.synapse('s'), p.session('session_2026-12-24'), p.activeContext(), path.join(p.root, 'projects.json')]
      .map(f => `${f}.lock.guard`);
    const hace = new Date(Date.now() - 60 * 60_000);
    for (const g of viejos) { await fs.writeFile(g, ''); await fs.utimes(g, hace, hace); }
    const reciente = `${p.neuron('project_y')}.lock.guard`;
    await fs.writeFile(reciente, '');

    await brain.boot();
    expect(viejos.filter(g => fsSync.existsSync(g))).toEqual([]);
    expect(fsSync.existsSync(reciente)).toBe(true);
  });
});
