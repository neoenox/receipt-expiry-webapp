import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const ROOT = new URL('../', import.meta.url);
const WORKFLOW_FILE = new URL('../.github/workflows/ci.yml', ROOT);
const PACKAGE_FILE = new URL('package.json', ROOT);
const A11Y_SPEC_FILE = new URL('e2e/a11y.spec.js', ROOT);

/**
 * CI ワークフローの `- name: <name>` ステップ 1 つ分のブロックを取り出す。
 * ステップは 6 スペースインデントの `- name:` で区切られる。
 */
function stepBlock(workflow, name) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `ci.yml に "${name}" ステップが見つかりません`);
  const block = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (/^\s{6}- /.test(line)) break;
    block.push(line);
  }
  return block.join('\n');
}

const workflow = await fs.readFile(WORKFLOW_FILE, 'utf8');
const pkg = JSON.parse(await fs.readFile(PACKAGE_FILE, 'utf8'));
const a11ySpec = await fs.readFile(A11Y_SPEC_FILE, 'utf8');

// Issue #113: 本番依存の監査は blocking、devDependencies はレポートのみ。
test('CI は本番依存の監査を blocking で実行する', () => {
  const block = stepBlock(workflow, 'Audit production dependencies');
  assert.match(block, /run: npm audit --omit=dev --audit-level=high/);
  // ここに `|| true` が戻ると、脆弱性があっても CI が通ってしまう。
  assert.ok(!block.includes('|| true'), 'production audit は失敗させる必要があります');
});

test('CI は全依存の監査をレポートのみで実行する', () => {
  const block = stepBlock(workflow, 'Audit all dependencies (report only)');
  assert.match(block, /run: npm audit --audit-level=high \|\| true/);
});

// Issue #117: カバレッジは計測とレポートのみ。閾値は導入しない。
test('CI はカバレッジ計測ステップを持つ', () => {
  assert.match(stepBlock(workflow, 'Run tests with coverage'), /run: npm run test:coverage/);
  assert.match(workflow, /Publish coverage report to job summary/);
});

test('test:coverage は計測対象を functions/shared と public/js に絞る', () => {
  const script = pkg.scripts['test:coverage'];
  assert.ok(script, 'package.json に test:coverage がありません');
  assert.match(script, /--experimental-test-coverage/);
  assert.match(script, /--test-coverage-include="functions\/shared\/\*\*"/);
  assert.match(script, /--test-coverage-include="public\/js\/\*\*"/);
  assert.match(script, /tests\/\*\.js$/);
});

test('カバレッジ閾値で CI を落とす設定を入れていない', () => {
  // コメント中の言及（「閾値は導入しない」など）を拾わないよう、実効行だけを見る。
  const executable = [pkg.scripts['test:coverage'], ...workflow.split(/\r?\n/)]
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(executable, /--test-coverage-(lines|branches|functions)[=\s]/);
});

// Issue #116: axe-core によるアクセシビリティ自動テスト。
test('axe-core が devDependencies に入っている', () => {
  assert.ok(pkg.devDependencies['@axe-core/playwright'], '@axe-core/playwright がありません');
});

test('E2E の a11y スペックは serious / critical を 0 件必須にしている', () => {
  assert.match(a11ySpec, /from '@axe-core\/playwright'/);
  assert.match(a11ySpec, /BLOCKING_IMPACTS = \['serious', 'critical'\]/);
  // 在庫一覧・設定・プレビュー・結果確認の 4 画面をスキャンしている。
  for (const label of ['在庫一覧', '設定モーダル', '画像プレビューモーダル', '結果確認モーダル']) {
    assert.ok(a11ySpec.includes(label), `${label} のスキャンがありません`);
  }
});
