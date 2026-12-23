type Suite = {
  implementation: string;
  faults: [
    invariant: string,
    description: string,
    before: string,
    after: string,
    continueAfterViolation?: boolean,
  ][];
};

export const suites: Record<string, Suite> = {
  audit: {
    implementation: 'bun-execution',
    faults: [
      ['coversQualityOnce', '候補外を補わない', '!states.has(file) || ', ''],
      [
        'coversQualityOnce',
        '読み込み済みも監査する',
        "!states.has(file) || states.get(file) === 'keepPrevious'",
        'true',
      ],
    ],
  },
  batch: {
    implementation: 'batch-policy',
    faults: [
      ['completeSuccess', '読込件数を無視', 'batch.recorded !== batch.reported.length', 'false'],
      ['failedBatch', '失敗の証拠を求めない', 'batch.hasFailure()', 'true'],
      ['missingReport', '対象なしの通知を無視', '&& noTestsMessage()', ''],
    ],
  },
  'bun-execution': {
    implementation: 'bun-execution',
    faults: [
      [
        'selectedTestsRunOnce',
        '再試行でも差分指定',
        '!retry && selected.length',
        'selected.length',
      ],
      [
        'selectedTestsRunOnce',
        '選択した全件を二重に補完',
        "selected.filter((file) => states.get(file) === 'keepPrevious')",
        'selected',
      ],
    ],
  },
  classification: {
    implementation: 'classification-policy',
    faults: [
      ['exactPartition', '重複収集を許す', 'new Set(actual).size !== files.size', 'false'],
      ['exactPartition', 'assuranceもqualityに含める', 'files.difference(assurance)', 'files'],
    ],
  },
  command: {
    implementation: 'command-policy',
    faults: [
      [
        'priority',
        '取消より時間切れを優先',
        'status.timedOut && !status.cancelled',
        'status.timedOut',
      ],
      [
        'exitPolicy',
        '監視経由の診断済み終了を無視',
        'status.code === reportedFailureExitCode',
        'false',
      ],
    ],
  },
  'concurrent-verified': {
    implementation: 'record-publication',
    faults: [
      ['eligibleWriterCanFinish', '古い保存を認める', 'ticket >= published', 'true'],
      [
        'newestPublishedWins',
        '1つ前の番号でも上書きできる',
        'ticket >= published',
        'ticket >= published - 1',
        true,
      ],
      [
        'eligibleWriterCanFinish',
        '確保済みの番号で置換できない',
        'ticket >= published',
        'ticket > published',
      ],
    ],
  },
  mutation: {
    implementation: 'mutation-judgment',
    faults: [
      [
        'distinguishTimeout',
        '対照の時間切れを通常の失敗とする',
        "return 'timeout';\n  }\n  return result.code",
        "return 'failed';\n  }\n  return result.code",
      ],
      [
        'requiresEvidence',
        '失敗0件を検出に使う',
        "failed.length === 0 ? 'empty' : failed",
        'failed',
      ],
      [
        'noFalseKill',
        '対照の失敗も検出とする',
        "result.code === 0 ? 'killed' : 'failed'",
        "'killed'",
      ],
    ],
  },
  'mutation-comparison': {
    implementation: 'mutation-comparison',
    faults: [
      ['onlyConfirmedLosses', '子プロセスの可能性を無視', '!next.item.childProcess', 'true'],
      [
        'onlyConfirmedLosses',
        '実行時エラーも再検出とする',
        "next.status === 'Killed'",
        "next.outcome === 'killed'",
      ],
    ],
  },
  'record-changes': {
    implementation: 'record-changes',
    faults: [
      ['invalidateAffectedReads', '直上の親だけを無効化', 'parent = dirname(parent);', 'break;'],
      ['invalidateAffectedReads', '追加を見落とす', '!before.has(path)', 'false'],
    ],
  },
  'record-interruption': {
    implementation: 'record-publication',
    faults: [
      ['wholeFileOrPrevious', '保存先に直接書く', "path + '.tmp'", 'path'],
      [
        'wholeFileOrPrevious',
        '置換前に一時ファイルを削除',
        'io.rename(temp, path);',
        'io.remove(temp);',
      ],
    ],
  },
  'record-update': {
    implementation: 'record-update',
    faults: [
      ['trustedInputs', '未確定の結果を保存', '!settled || changed', 'changed'],
      ['trustedInputs', '入力の整合性を無視', '&& consistent()', ''],
    ],
  },
  records: {
    implementation: 'record-reuse',
    faults: [
      ['validInputs', '実行環境の違いを無視', 'recorded === basis', 'true'],
      ['validInputs', '差分外の内容を照合しない', 'read(path) === digest', 'true'],
    ],
  },
  reflog: {
    implementation: 'reflog',
    faults: [
      ['scanInOrder', '保存位置を再度読む', 'slice(index + 1)', 'slice(index)'],
      ['scanInOrder', 'selectorを無視', 'a.selector === b.selector', 'true'],
    ],
  },
  retry: {
    implementation: 'record-update',
    faults: [
      ['saveEligibility', '監査も保存', '!audit && (!retry || settled)', '!retry || settled'],
      [
        'retryFailedOnly',
        '失敗したテストを再試行しない',
        'entries.get(file)?.failed === true',
        'false',
      ],
      [
        'preserveInputs',
        '失敗時に以前の入力を破棄',
        'previous?.union(modules)',
        'result?.failed ? modules : previous?.union(modules)',
      ],
      [
        'missingResult',
        '読み込んだ初回実行の報告がないときに失敗記録を破棄',
        'if (!result || result.failed)',
        "if (!result && !previous) return 'dropRecord'; if (!result || result.failed)",
      ],
      ['noPassingTests', '全件skipを採用', 'result.passed > 0', 'result.passed >= 0'],
    ],
  },
  rollback: {
    implementation: 'edit-policy',
    faults: [
      ['preserveChanges', '外部編集も復元する', 'current === expected', 'true'],
      ['preserveChanges', '失敗時にも変更を残す', 'exitCode === 0', 'exitCode !== 0'],
    ],
  },
  selection: {
    implementation: 'selection-policy',
    faults: [
      ['noUnsafeSkip', '未追跡の変更を無視', 'unreached + untracked', 'unreached'],
      ['forcedInputs', '削除されたVitest入力を無視', 'vitest && !exists()', 'false'],
    ],
  },
  'setup-verify': {
    implementation: 'setup-verification',
    faults: [
      [
        'everyReceiptMatches',
        '余分なキーを許可',
        'Object.keys(actual).length === Object.keys(expected).length',
        'true',
      ],
      ['everyReceiptMatches', '先頭の記録だけ照合', 'of files)', 'of files.slice(0, 1))'],
    ],
  },
  verification: {
    implementation: 'verification-policy',
    faults: [
      [
        'onlyRetainedEdits',
        '根拠の一部だけで報告',
        'evidence.every',
        'evidence.length === 0 || evidence.some',
      ],
      [
        'noRetroactiveCredit',
        '過去の見逃しを無視',
        'knownVersions === 0 && !missed',
        'knownVersions === 0',
      ],
    ],
  },
  'verification-save': {
    implementation: 'verified',
    faults: [
      ['reuseAfterRun', '異なる版の全件検証を再利用する', ' && basis === currentBasis', ''],
      [
        'lastSuccessfulFullRun',
        '監査を全件成功として保存',
        'audit || outcome.kind',
        'outcome.kind',
      ],
      [
        'lastSuccessfulFullRun',
        '全件指定なしでも実行を確認',
        "requested ? 'saveAndConfirm' : 'save'",
        "'saveAndConfirm'",
      ],
    ],
  },
  verified: {
    implementation: 'verified',
    faults: [
      ['exactMatch', '比較元の違いを無視', 'comparison === currentComparison', 'true'],
      ['exactMatch', '旧形式も再利用', 'version === verifiedVersion', 'true'],
    ],
  },
  'verified-files': {
    implementation: 'verified',
    faults: [
      ['onlyMatchingContents', '差分から消えた入力を無視', '!paths.has(path)', 'false'],
      ['onlyMatchingContents', '読取不能を記録', "hash === 'unreadable'", 'false'],
      [
        'onlyMatchingContents',
        'パスだけで免除',
        'recorded[path] === hash',
        'recorded[path] !== undefined',
      ],
    ],
  },
  vitest: {
    implementation: 'vitest-policy',
    faults: [
      ['requiredFiles', '一部の報告だけで完了', 'selected.every', 'selected.some'],
      ['successfulTests', 'skip混在を常に許可', 'allowSkipped || passed === total', 'true'],
      ['numericCountsOnly', '総数を超える成功を許可', 'passed > total', 'false'],
      ['numericCountsOnly', '小数の件数を許可', 'Number.isSafeInteger(value)', 'true'],
      ['numericCountsOnly', '文字列の成功を許可', 'success === true', 'Boolean(success)'],
    ],
  },
  'vitest-reach': {
    implementation: 'vitest-reach',
    faults: [
      [
        'unionOfSources',
        '対象外からの到達を無視',
        '...unrecorded, ...outsideTargets',
        '...unrecorded',
      ],
      ['assuranceOnly', '共通のassuranceでも免除', '!common.has(file)', 'true'],
    ],
  },
  worktree: {
    implementation: 'record-reuse',
    faults: [
      ['localFailureAndCandidateOrder', '手元の失敗も他から補う', '!local.failed &&', ''],
      [
        'localFailureAndCandidateOrder',
        '最後の候補を優先',
        'candidates.find(',
        'candidates.findLast(',
      ],
    ],
  },
  'concurrent-records': {
    implementation: 'record-publication',
    faults: [
      [
        'preserveConcurrentResults',
        '無効化IDを比較しない',
        'initial.invalidated.get(file) !== latest.invalidated.get(file)',
        'false',
      ],
      [
        'preserveConcurrentResults',
        '借用した失敗で上書きする',
        'borrowed?.get(file) === next',
        'false',
      ],
      ['preserveConcurrentResults', '無効化IDを残さない', 'invalidated.set(file, revision);', ''],
      [
        'preserveConcurrentResults',
        '並行した成功を無効化しない',
        'changed && current?.failed',
        'changed',
      ],
      [
        'preserveConcurrentResults',
        '並行した失敗を削除する',
        'changed && current?.failed',
        'false',
      ],
      ['preserveConcurrentResults', '再検査後も無効化IDを残す', 'invalidated.delete(file);', ''],
      [
        'preserveConcurrentResults',
        '古い無効化一覧で上書きする',
        'new Map(latest.invalidated)',
        'new Map(initial.invalidated)',
      ],
      ['preserveConcurrentResults', '遅れた成功を常に採用する', 'next.failed || !changed', 'true'],
    ],
  },
};
