import { DatabaseSync, backup } from 'node:sqlite';
import { mkdir, readdir, rename, rm, stat, statfs, writeFile,readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// SQLite's online backup includes committed WAL data; copying the database file does not.
export async function backupDatabase(source, directory, now = new Date()) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const space = await statfs(directory);
  const original = await stat(source);
  if (space.bavail * space.bsize < original.size * 3 + 256 * 1024 ** 2) throw new Error('Insufficient backup disk space');
  const filename = `classroom-${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.sqlite`;
  const destination = join(directory, filename);
  const temporary = destination + '.pending';
  let database;
  try {
    database = new DatabaseSync(source, { readOnly: true });
    // Encrypted MFA secrets require this separate server key when restoring the database.
    try {
      const key=await readFile(join(dirname(source),'mfa.key'));
      if(key.length!==32)throw new Error('Invalid MFA key');
      await writeFile(join(directory,'mfa.key.pending'),key,{mode:0o600});
      await rename(join(directory,'mfa.key.pending'),join(directory,'mfa.key'));
    } catch(error) {
      if(error.code!=='ENOENT')throw error;
      const table=database.prepare("SELECT 1 FROM sqlite_master WHERE name='user_mfa'").get();
      if(table && database.prepare('SELECT 1 FROM user_mfa LIMIT 1').get())throw new Error('Missing MFA key');
    }
    await backup(database, temporary);
    database.close(); database = undefined;
    const check = new DatabaseSync(temporary);
    try {
      check.exec('PRAGMA journal_mode=DELETE');
      if (check.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Invalid backup');
      if (check.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Invalid backup references');
    } finally { check.close(); }
    await rename(temporary, destination);
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(destination)) digest.update(chunk);
    const result = { filename, createdAt: now.getTime(), bytes: (await stat(destination)).size, sha256: digest.digest('hex'), verified: true };
    const manifest = join(directory, 'latest.json');
    await writeFile(manifest + '.pending', JSON.stringify(result), { mode: 0o600 });
    await rename(manifest + '.pending', manifest);
    // Only rotate files made by this module, after the new verified backup is durable.
    const files = (await readdir(directory)).filter(name => /^classroom-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}\.sqlite$/.test(name)).sort().reverse();
    for (const name of files.slice(14)) await rm(join(directory, name));
    return result;
  } finally {
    database?.close();
    await rm(temporary, { force: true });
    await rm(temporary + '-wal', { force: true });
    await rm(temporary + '-shm', { force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  backupDatabase(process.argv[2], process.argv[3]).then(value => console.log(JSON.stringify(value))).catch(() => { console.error('DATABASE_BACKUP_FAILED'); process.exitCode = 1; });
}
