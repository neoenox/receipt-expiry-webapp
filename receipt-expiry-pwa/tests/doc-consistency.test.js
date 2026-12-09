import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ANALYSIS_RATE } from '../functions/shared/limits.js';

// 03_プログラム設計書_詳細設計書.md に書かれた定数がコードとずれたら CI で検出する。
// 値そのものをテストに複写せず、コード側の定数を読み取って設計書の記述と突き合わせる。

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, '..');
const repoRoot = join(appRoot, '..');

const designDoc = readFileSync(join(repoRoot, '03_プログラム設計書_詳細設計書.md'), 'utf8');
const dbSource = readFileSync(join(appRoot, 'public/js/db.js'), 'utf8');
const swSource = readFileSync(join(appRoot, 'public/sw.js'), 'utf8');
const notifyToml = readFileSync(join(appRoot, 'wrangler.notify.toml'), 'utf8');

test('design doc tracks the IndexedDB version in db.js', () => {
  const version = Number(dbSource.match(/DB_VERSION\s*=\s*(\d+)/)?.[1]);
  assert.ok(version > 0, 'db.js から DB_VERSION を取得できません');
  assert.ok(designDoc.includes('DB_VERSION'), '設計書が DB_VERSION に言及していません');
  assert.ok(
    designDoc.includes(`現在の値は ${version}`),
    `設計書の DB バージョン記述が db.js (DB_VERSION=${version}) と一致しません`,
  );
});

test('design doc tracks the service worker cache name', () => {
  const version = swSource.match(/CACHE_PREFIX\}v(\d+)/)?.[1];
  assert.ok(version, 'sw.js からキャッシュバージョンを取得できません');
  const cacheName = `receipt-expiry-v${version}`;
  assert.ok(
    designDoc.includes(cacheName),
    `設計書に現在のキャッシュ名 ${cacheName} が記載されていません`,
  );
});

test('design doc tracks the notify worker cron schedule', () => {
  const cronsLine = notifyToml.match(/crons\s*=\s*\[([^\]]*)\]/)?.[1];
  assert.ok(cronsLine, 'wrangler.notify.toml から crons を取得できません');
  const schedules = [...cronsLine.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(schedules.length > 0, 'wrangler.notify.toml に cron スケジュールがありません');
  for (const cron of schedules) {
    assert.ok(
      designDoc.includes(cron),
      `設計書に通知 Worker の cron "${cron}" の記載がありません`,
    );
  }
});

test('design doc tracks the analysis rate limits', () => {
  const { shared, byok } = ANALYSIS_RATE;
  const sharedDesc = `1分${shared.perMinute}回・1日${shared.perDay}回`;
  const byokDesc = `1分${byok.perMinute}回・1日${byok.perDay}回`;
  assert.ok(
    designDoc.includes(sharedDesc),
    `設計書に共有キーの上限 ${sharedDesc} の記載がありません`,
  );
  assert.ok(
    designDoc.includes(byokDesc),
    `設計書に BYOK の上限 ${byokDesc} の記載がありません`,
  );
});
