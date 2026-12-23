import { spawnSync } from 'node:child_process';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgresql://tomato:tomato@127.0.0.1:5434/tomato_test';

const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, DATABASE_URL: url },
});

process.exit(result.status ?? 1);