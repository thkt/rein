import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../src/values.ts';
import { openRecords } from '../src/records.ts';
import { affectedChanges } from '../src/changes.ts';
import { excluded, quality, setup } from './selection-faults.ts';
import { outcome, rate, readResult } from './selection-result.ts';

const cli = join(import.meta.dir, '../bin/rein');
const affected = [cli, 'affected', '--base', 'HEAD', '--explain'];
const all = ['test', '--parallel=1', ...quality.map((file) => './' + file)];
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir(), NO_COLOR: '1' };
function run(cwd: string, args: string[], seed = false) {
  const start = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: seed ? { ...env, REIN_FULL: '1' } : env,
    timeout: 30000,
  });
  const ms = performance.now() - start;
  const log = result.stdout + '\n' + result.stderr;
  return { ...readResult(log, result.status, quality, args === all || seed), ms };
}

const update = (failed: boolean) =>
  new Map([['child.test.ts', { inputs: new Set(['child.test.ts']), failed }]]);

async function checkRecords(root: string, commit: string, overlap: boolean) {
  const changes = await affectedChanges(
    root,
    { ref: 'HEAD', commit, diagnosticSubject: 'HEAD' },
    'bun',
  );
  const slow = await openRecords(root, changes, quality, undefined);
  assert.deepEqual(
    [...slow.previous.keys()].toSorted(),
    quality.toSorted(),
    '全qualityの依存記録が必要です',
  );
  if (!overlap) {
    return;
  }
  const fast = await openRecords(root, changes, quality, undefined);
  await fast.save(update(true), true);
  await slow.save(update(false), true);
}

type Fault = keyof ReturnType<typeof setup> | 'overlap';
async function trial(fault: Fault, omit: boolean) {
  const start = performance.now();
  const cwd = mkdtempSync(join(tmpdir(), 'rein-selection-'));
  try {
    const faults = setup(cwd, omit);
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.org',
          ...args,
        ],
        { cwd, env },
      );
    git('init', '-q');
    git('add', '.');
    git('commit', '--no-gpg-sign', '-qm', 'baseline');
    const baseline = run(cwd, affected, true);
    assert(baseline.valid && baseline.failed.length === 0, baseline.log);
    await checkRecords(cwd, git('rev-parse', 'HEAD').toString().trim(), fault === 'overlap');
    faults[fault === 'overlap' ? 'child' : fault]();
    const selected = run(cwd, affected);
    writeFileSync(join(cwd, '.git', 'selected.json'), JSON.stringify(selected));
    const full = run(cwd, all);
    const ms = performance.now() - start;
    return {
      selected,
      full,
      outcome: outcome(selected, full),
      ms,
      overheadMs: ms - selected.ms,
      baselineMs: baseline.ms,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function evaluate(groupName: string, fault: Fault, omit = fault === 'overlap') {
  const trials = [await trial(fault, omit), await trial(fault, omit)];
  const signatures = trials.map(({ selected, full, outcome: verdict }) =>
    JSON.stringify([selected.files, selected.failed, full.failed, verdict]),
  );
  const result = signatures[0] === signatures[1] ? trials[0]?.outcome : 'unstable';
  assert(result !== undefined);
  const row = { group: groupName, fault, omit, result, trials };
  console.log(JSON.stringify(row));
  return result;
}

const sources = [
  'bin/rein',
  ...new Bun.Glob('src/**/*.ts').scanSync('.'),
  'scripts/evaluate-selection.ts',
  'scripts/selection-result.ts',
  'scripts/selection-faults.ts',
].toSorted();
console.log(
  JSON.stringify({
    sourceHash: sha256(JSON.stringify(sources.map((path) => [path, sha256(readFileSync(path))]))),
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    bun: Bun.version,
    quality,
    assurance: excluded,
  }),
);
const control = await evaluate('control', 'child', true);
const restored = await evaluate('control', 'child');
assert.equal(control, 'outside');
assert.equal(restored, 'inside');
async function group(name: string, faults: Fault[]) {
  const results = await Array.fromAsync(faults, (fault) => evaluate(name, fault));
  console.log(JSON.stringify({ name, ...rate(results) }));
  if (
    results.some((value, index) => value !== (faults[index] === 'weak' ? 'undetected' : 'inside'))
  ) {
    process.exitCode = 1;
  }
}
if (process.argv.includes('--holdout')) {
  await group('holdout', ['concurrent', 'conditional', 'move', 'config', 'overlap', 'deletion']);
} else {
  await group('tuning', ['verified', 'child', 'weak', 'stale']);
}
