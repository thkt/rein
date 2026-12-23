export function readResult(
  log: string,
  status: number | null,
  quality: string[],
  requireAll: boolean,
) {
  const rows = [...log.matchAll(/^RESULT (\S+) (true|false)$/gm)];
  const files = rows.map((row) => String(row[1])).toSorted();
  const failed = rows
    .filter((row) => row[2] === 'false')
    .map((row) => String(row[1]))
    .toSorted();
  const count = (kind: string) =>
    [...log.matchAll(new RegExp('^\\s*(\\d+) ' + kind + '$', 'gm'))].reduce(
      (sum, match) => sum + Number(match[1]),
      0,
    );
  const skipped = count('skip');
  const valid =
    status === (failed.length > 0 ? 1 : 0) &&
    files.length === new Set(files).size &&
    files.every((file) => quality.includes(file)) &&
    (requireAll ? files.length === quality.length : files.length > 0) &&
    count('fail') === failed.length &&
    count('pass') === files.length - failed.length &&
    skipped === 0;
  const reason = log.match(/^quality全件の理由: (.+)$/m)?.[1];
  return {
    files,
    count: files.length,
    failed,
    skipped,
    valid,
    selectionReasons: log.match(/^選択理由: .+$/gm) ?? [],
    reason,
    log: valid ? undefined : log,
  };
}

type RunResult = { files: string[]; failed: string[]; valid: boolean };

export function outcome(selected: RunResult, full: RunResult) {
  if (!selected.valid || !full.valid) {
    return 'unknown';
  }
  const inside = full.failed.filter((file) => selected.files.includes(file));
  if (
    inside.length !== selected.failed.length ||
    inside.some((file) => !selected.failed.includes(file))
  ) {
    return 'unstable';
  }
  if (inside.length > 0) {
    return 'inside';
  }
  return full.failed.length > 0 ? 'outside' : 'undetected';
}

export function rate(results: string[]) {
  const missed = results.filter((result) => result === 'outside').length;
  const detected = missed + results.filter((result) => result === 'inside').length;
  return { missed, detected, ratio: detected === 0 ? null : missed / detected };
}
