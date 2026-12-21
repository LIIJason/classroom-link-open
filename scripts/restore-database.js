import { transaction, upgradeFirstEditionDatabase } from '../server/database.js';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export async function restoreDatabase(backupDirectory, destination) {
  const manifest = JSON.parse(await readFile(join(backupDirectory, 'latest.json'), 'utf8'));
  if (!manifest.verified || !/^classroom-first-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}\.sqlite$/.test(manifest.filename)
    || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error('备份清单无效');
  }

  // Refuse existing directories, including active application data directories.
  await mkdir(destination, { mode: 0o700 });
  const target = join(destination, 'classroom.sqlite');
  try {
    await copyFile(join(backupDirectory, manifest.filename), target);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(target)) hash.update(chunk);
    if (hash.digest('hex') !== manifest.sha256) throw new Error('备份 SHA-256 校验失败');

    const database = new DatabaseSync(target);
    try {
      database.exec('PRAGMA foreign_keys=ON');
      transaction(database, () => upgradeFirstEditionDatabase(database));
      if (database.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok'
        || database.prepare('PRAGMA foreign_key_check').all().length) {
        throw new Error('数据库完整性检查失败');
      }
      try {
        const keyPath = join(backupDirectory, 'email-verification.key');
        if ((await readFile(keyPath)).length !== 32) throw new Error('邮箱验证密钥不完整');
        await copyFile(keyPath, join(destination, 'email-verification.key'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return { backupAt: new Date(manifest.createdAt).toISOString(), verified: true };
    } finally {
      database.close();
    }
  } catch (error) {
    await rm(join(destination, 'email-verification.key'), { force: true });
    await rm(target, { force: true });
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [backupDirectory, destination] = process.argv.slice(2);
    if (!backupDirectory || !destination) throw new Error('用法 node scripts/restore-database.js <备份目录> <新的恢复目录>');
    console.log(JSON.stringify(await restoreDatabase(backupDirectory, destination)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
