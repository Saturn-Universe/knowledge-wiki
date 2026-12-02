import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it } from 'vitest';
import { projectRoot } from './helpers.js';

const root = path.resolve(process.env.SATURN_ROOT ??
  (process.platform === 'win32' ? 'F:/Saturn' : '/mnt/f/Saturn'));
const localSaturn = Boolean(process.env.SATURN_ROOT) || existsSync(path.join(root, 'package.json'));
const exec = promisify(execFile);

describe.skipIf(!localSaturn)('Saturn host compatibility', () => {
  it.each([
    ['schema', 'validates and loads all four installed Mode definitions'],
    ['filter', 'freezes all eight role snapshots and selects the Verifier via native spawn_team v3'],
    ['wire', 'sends all eight role snapshots through the openai-responses wire bridge without schema changes'],
    ['registrar', 'loads the bundle and registers tools and context through the Host adapter'],
    ['skill', 'discovers and opens the bundled Skill using the native Skill tool'],
  ])('%s · %s', async check => {
    await exec(process.execPath, [path.join(projectRoot, 'tests', 'saturn-compat.mjs'), root, check]);
  }, 20_000);
});
