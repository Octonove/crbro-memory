// ─── CRBRO File System Utilities ─────────────────────────────────
// Safe JSON read/write with error handling and atomic writes

import { promises as fs, closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withLock } from './lock.js';

/**
 * A file that exists and cannot be parsed. Its own class so a reader that
 * walks the whole cortex can skip it, say which file and move on, instead of
 * letting one bad neuron take recall, maintenance and consolidate down with it.
 * The message keeps the 2.x wording ("Corrupted JSON at <path>").
 */
export class CorruptJSONError extends Error {
  constructor(public readonly path: string, public readonly reason: string) {
    super(`CRBRO: Corrupted JSON at ${path}: ${reason}`);
    this.name = 'CorruptJSONError';
  }
}

/**
 * Text of a JSON file without a leading byte-order mark. Windows PowerShell
 * 5.1 (`Set-Content -Encoding utf8`, `Out-File`) writes one, and JSON.parse
 * rejects it: a neuron edited by hand that way became "corrupted" for every
 * reader although every byte of its content was fine.
 */
export function stripBOM(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Safely read and parse a JSON file. Returns null if file doesn't exist.
 * Never throws on missing file — only on corrupted JSON (CorruptJSONError).
 */
export async function readJSON<T>(filePath: string): Promise<T | null> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf-8');
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new CorruptJSONError(filePath, err instanceof Error ? err.message : String(err));
  }
  try {
    return JSON.parse(stripBOM(content)) as T;
  } catch (err: unknown) {
    throw new CorruptJSONError(filePath, err instanceof Error ? err.message : String(err));
  }
}

/**
 * Some network and shared folders refuse to flush. There the save goes on as
 * safe as the folder makes it; any other failure means the bytes are not stored.
 */
function ignoreNoFlush(err: unknown): void {
  if (!['EINVAL', 'ENOTSUP', 'ENOSYS', 'EPERM'].includes((err as NodeJS.ErrnoException)?.code ?? '')) throw err;
}

/** fsync for a caller that already holds the file open. See writeFlushed. */
export function flushSync(fd: number): void {
  try { fsyncSync(fd); } catch (err) { ignoreNoFlush(err); }
}

/**
 * Write a file and wait until the disk has its bytes. Every "temp, then
 * rename" needs it: the rename can reach the disk before the content, and a
 * power cut right after a save left the file at 0 bytes (issue 8, on XFS).
 */
export async function writeFlushed(file: string, data: string | Uint8Array): Promise<void> {
  const fh = await fs.open(file, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync().catch(ignoreNoFlush);
  } finally {
    await fh.close();
  }
}

/** The same for synchronous callers. */
export function writeFlushedSync(file: string, data: string | Uint8Array, mode?: number): void {
  const fd = openSync(file, 'w', mode);
  try {
    writeFileSync(fd, data);
    flushSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write JSON to file atomically (write to temp, flush, then rename).
 * Creates parent directories if they don't exist.
 */
export async function writeJSON<T>(
  filePath: string,
  data: T,
  options?: { pretty?: boolean }
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  // The temp name carries the pid plus a nonce: with a fixed name, two
  // processes writing the same file (three MCP servers share one brain on
  // the reference machine) could interleave writeFile calls on one temp
  // file and rename a torn JSON into place. Each writer now renames only
  // bytes it wrote entirely; last-writer-wins stays, corruption goes.
  const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  // Pretty by default: these files are meant to be read and diffed by humans.
  // The search index opts out — it reaches tens of MB and nobody reads it.
  // Compact files are all rebuilt from the others, so they skip the flush too.
  const derived = options?.pretty === false;
  const content = derived ? JSON.stringify(data) : JSON.stringify(data, null, 2);

  try {
    await (derived ? fs.writeFile(tempPath, content, 'utf-8') : writeFlushed(tempPath, content));
    await fs.rename(tempPath, filePath);
  } catch (err) {
    // A full disk, or Windows refusing the rename while another process holds
    // the target open. Leaving the temp file behind would litter the brain.
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Check if a file exists.
 */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a JSON file, let the caller change it, and write it back — all while
 * holding the file's lock, so a concurrent writer cannot slip in between the
 * read and the write.
 *
 * This is the fix for silent data loss: every mutation used to read the whole
 * neuron, edit it in memory and save it, so with two editors open the later
 * save erased whatever the other one had added. Measured before the lock: 80
 * facts requested across two processes, 42 survived, no errors reported.
 *
 * The mutator returns the value to write, or null to leave the file alone.
 */
export async function updateJSON<T>(
  filePath: string,
  mutate: (current: T | null) => Promise<T | null> | T | null,
  options?: { pretty?: boolean }
): Promise<T | null> {
  return withLock(filePath, async () => {
    const current = await readJSON<T>(filePath);
    const next = await mutate(current);
    if (next === null) return current;
    await writeJSON(filePath, next, options);
    return next;
  });
}

/**
 * Last modification time of a file, in milliseconds. 0 if it does not exist.
 */
export async function fileMtime(filePath: string): Promise<number> {
  try {
    const st = await fs.stat(filePath);
    return st.mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Most recent modification time among the files of a directory, in
 * milliseconds. Used to tell whether a derived file has fallen behind.
 */
export async function newestMtime(dirPath: string): Promise<number> {
  try {
    const files = await fs.readdir(dirPath);
    let newest = 0;
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const st = await fs.stat(path.join(dirPath, f));
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      } catch { /* skip */ }
    }
    return newest;
  } catch {
    return 0;
  }
}

/**
 * List all JSON files in a directory. Returns filenames without extension.
 */
export async function listJSONFiles(dirPath: string): Promise<string[]> {
  try {
    const files = await fs.readdir(dirPath);
    return files
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace('.json', ''));
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/**
 * Delete a JSON file. Returns true if deleted, false if didn't exist.
 */
export async function deleteJSON(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Move a file from one location to another.
 */
export async function moveFile(from: string, to: string): Promise<void> {
  const dir = path.dirname(to);
  await fs.mkdir(dir, { recursive: true });
  await fs.rename(from, to);
}

/**
 * Get the current date as ISO string (date only).
 */
export function today(): string {
  return new Date().toISOString().split('T')[0];
}

/**
 * Get the current datetime as ISO string.
 */
export function now(): string {
  return new Date().toISOString();
}
