import fs from 'node:fs';
import path from 'node:path';

import {
  existsAsUser,
  isDirAsUser,
  mkdirAsUser,
  overwriteFileAsUser,
  ownerForPath,
  readFileAsUser,
  readRegularFilesAsUser,
} from '@/services/user-fs.js';

/**
 * File access for flows that respects who owns a project folder.
 *
 * One server can serve several Linux users. A project under another mapped
 * user's home is read and written AS that user, so the document, PROJECT.md
 * and the `.flows/` records stay theirs and the service user never needs (or
 * gains) access to their home. Everything else is plain fs.
 */

const MAX_READ_CHARS = 400_000;

/** Used by the flow engine, the flow projects service and the flows service for every file of a project folder. */
export const flowFiles = {
  /** Text of a file, or null when it does not exist or cannot be read. */
  async read(file: string): Promise<string | null> {
    const owner = ownerForPath(file);
    try {
      const text = owner ? String(await readFileAsUser(owner, file)) : fs.readFileSync(file, 'utf8');
      return text.length > MAX_READ_CHARS ? text.slice(0, MAX_READ_CHARS) : text;
    } catch {
      return null;
    }
  },

  /**
   * The first `limit` bytes of each named file directly in a folder. Only
   * regular files: a link could lead out of the project. Never throws.
   */
  async readRegular(dir: string, names: string[], limit: number): Promise<Array<{ name: string; bytes: Buffer }>> {
    const owner = ownerForPath(dir);
    if (owner) return readRegularFilesAsUser(owner, dir, names, limit).catch(() => []);
    const found: Array<{ name: string; bytes: Buffer }> = [];
    for (const name of names) {
      let fd: number | null = null;
      try {
        fd = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        if (!fs.fstatSync(fd).isFile()) continue;
        const buffer = Buffer.alloc(limit);
        found.push({ name, bytes: buffer.subarray(0, fs.readSync(fd, buffer, 0, limit, 0)) });
      } catch {
        // Missing, a link, or not readable: not a source.
      } finally {
        if (fd !== null) fs.closeSync(fd);
      }
    }
    return found;
  },

  /** Writes a text file, creating its folder. Throws with the reason when the owner cannot write there. */
  async write(file: string, text: string): Promise<void> {
    const owner = ownerForPath(file);
    if (owner) {
      await mkdirAsUser(owner, path.dirname(file));
      await overwriteFileAsUser(owner, file, text);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  },

  async exists(file: string): Promise<boolean> {
    const owner = ownerForPath(file);
    return owner ? existsAsUser(owner, file) : fs.existsSync(file);
  },

  async isDirectory(dir: string): Promise<boolean> {
    const owner = ownerForPath(dir);
    if (owner) return isDirAsUser(owner, dir);
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  },

  /** Last change of a file the service user can stat; null for another user's file (not worth a process per call). */
  modifiedAt(file: string): string | null {
    if (ownerForPath(file)) return null;
    try {
      return fs.statSync(file).mtime.toISOString();
    } catch {
      return null;
    }
  },
};
