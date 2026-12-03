import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const files = ['server', 'public', 'student', 'scripts', 'tests'].flatMap((directory) =>
  readdirSync(directory).filter((name) => /\.(js|cjs)$/.test(name)).map((name) => join(directory, name)),
);
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`语法检查通过，${files.length} 个文件。`);
