import assert from 'node:assert/strict';
import type { KeyReport, MutationReport, MutationRequest } from './mutator.ts';

export function mutationRequest(args: string[]): MutationRequest {
  const usage = `mutationは「mutation <モジュール> [--with-assurance]」か「mutation <モジュール> --key <鍵> [--with-assurance]」か「mutation <モジュール> --compare <変更前のmutation.json> [--with-assurance]」の形で呼びます: ${args.join(' ')}`;
  const given = args.filter((arg) => arg !== '--');
  const [module, ...options] = given;
  const rest = options.filter((option) => option !== '--with-assurance');
  const withAssurance = rest.length < options.length;
  assert(
    module !== undefined && !module.startsWith('-') && options.length - rest.length <= 1,
    usage,
  );
  const [flag, key, ...extra] = rest;
  if (flag === undefined) {
    return { module, key: undefined, withAssurance };
  }
  assert(
    (flag === '--key' || flag === '--compare') &&
      key !== undefined &&
      key !== '' &&
      extra.length === 0,
    usage,
  );
  if (flag === '--compare') {
    return { module, compare: key, withAssurance };
  }
  return { module, key, withAssurance };
}

export function reportMutation(report: MutationReport | KeyReport) {
  console.log(JSON.stringify(report, null, 2));
  if ('verdict' in report) {
    assert(
      report.unobserved === undefined,
      `既存のテストがこの壊し方を拾っているかを判定できませんでした（${report.unobserved}）: ${report.key}`,
    );
    assert(
      report.verdict !== 'survived' && report.verdict !== 'uncovered',
      `テストは、この壊し方を拾いません（${report.verdict}）: ${report.key}`,
    );
    if (report.verdict === 'error') {
      assert.fail(`壊し方を判定できませんでした: ${report.reason}`);
    }
    return;
  }
  if (report.comparison) {
    const { lost, uncertain } = report.comparison;
    assert(
      lost.length === 0,
      `以前検出した壊し方を${lost.length}件見逃しました。comparison.lostを確認してください`,
    );
    assert(
      uncertain.length === 0,
      `以前検出した壊し方のうち${uncertain.length}件は判定できません。comparison.uncertainを確認してください`,
    );
  }
  assert(
    report.errors.length === 0,
    `mutatorが判定を返さなかった壊し方が${report.errors.length}件あります。errorsのreasonを確かめてください`,
  );
  if (report.survived.length + report.uncovered.length === 0) {
    console.error(`テストをすり抜けた壊し方は0件です（時間切れ${report.timedOut.length}件）`);
  }
}
