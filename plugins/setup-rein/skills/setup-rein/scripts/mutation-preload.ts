// 生成元: thkt/rein scripts/build.ts。直接編集せず、正本を変更して再生成してください
// バージョン: 0.6.4
import { beforeEach } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const originalBunOptions = process.env.REIN_MUTATION_BUN_OPTIONS;

const childrenCreated = '    const children = new Set();\n';
const childrenStopped =
  '        async close() {\n            for (const child of children)\n                killGroup(child);\n';

function stopChildrenOnExit(source: string) {
  if (source.split(childrenCreated).length !== 2 || source.split(childrenStopped).length !== 2) {
    console.error(
      '@mizchi/mutator-bunの取消の処理を書き換えられませんでした。mutatorの版で取消の処理が変わっています。psを実行できない環境では、取消の後にテストのプロセスが残ることがあります',
    );
    return source;
  }
  return source
    .replace(
      childrenCreated,
      `${childrenCreated}    const stopChildren = () => {\n        for (const child of children)\n            killGroup(child);\n    };\n    process.once('exit', stopChildren);\n`,
    )
    .replace(
      childrenStopped,
      "        async close() {\n            process.off('exit', stopChildren);\n            stopChildren();\n",
    );
}

function insideTestRunner() {
  try {
    beforeEach(() => {});
    return true;
  } catch {
    return false;
  }
}

if (
  originalBunOptions !== undefined &&
  process.env.MUTATOR_BUN_MANIFEST !== undefined &&
  insideTestRunner()
) {
  const value: unknown = JSON.parse(originalBunOptions);
  if (typeof value === 'string') {
    process.env.BUN_OPTIONS = value;
  } else {
    delete process.env.BUN_OPTIONS;
  }
  const instrumentation = process.env.REIN_MUTATOR_BUN_PRELOAD;
  assert(
    instrumentation !== undefined,
    'REIN_MUTATOR_BUN_PRELOADがありません。mutationの計測のpreloadを読み込めません',
  );
  require(instrumentation);
  const preloadsFromRoot: unknown = JSON.parse(process.env.REIN_MUTATION_USER_PRELOADS ?? '[]');
  assert(
    Array.isArray(preloadsFromRoot) && preloadsFromRoot.every((item) => typeof item === 'string'),
    'REIN_MUTATION_USER_PRELOADSの形が想定と違います。bunArgsのpreloadを読み込めません',
  );
  const [root = '', ...preloads] = preloadsFromRoot;
  for (const preload of preloads) {
    // oxlint-disable-next-line no-await-in-loop
    await import(Bun.resolveSync(preload, root));
  }
} else if (originalBunOptions !== undefined && process.env.MUTATOR_BUN_MANIFEST === undefined) {
  Bun.plugin({
    name: 'rein-mutator-bun-cancel',
    setup(build) {
      build.onLoad(
        { filter: /[\\/]@mizchi[\\/]mutator-bun[\\/]dist[\\/]session\.js$/ },
        ({ path }) => ({ contents: stopChildrenOnExit(readFileSync(path, 'utf8')), loader: 'js' }),
      );
    },
  });
}
