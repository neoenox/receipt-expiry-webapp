import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { SECURITY_HEADERS, CONTENT_SECURITY_POLICY } from '../oci/security-headers.js';

const ROOT = new URL('../', import.meta.url);
const HEADERS_FILE = new URL('public/_headers', ROOT);
const NGINX_FILE = new URL('oci/nginx.conf', ROOT);

/** Cloudflare Pages の _headers から `/*` ブロックのヘッダを取り出す。 */
export function parsePagesHeaders(text) {
  const headers = {};
  let inGlobalBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // インデントの無い行はパス指定（ブロックの開始）。
    if (!/^\s/.test(rawLine)) {
      inGlobalBlock = line === '/*';
      continue;
    }
    if (!inGlobalBlock) continue;
    const separator = line.indexOf(':');
    if (separator === -1) continue;
    headers[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return headers;
}

/** nginx.conf の `add_header Name "value" always;` を取り出す。 */
export function parseNginxHeaders(text) {
  const headers = {};
  for (const match of text.matchAll(/^\s*add_header\s+([A-Za-z0-9-]+)\s+"([^"]*)"\s+always\s*;/gm)) {
    headers[match[1]] = match[2];
  }
  return headers;
}

test('_headers と nginx.conf は oci/security-headers.js と同じヘッダを定義している', async () => {
  const pages = parsePagesHeaders(await fs.readFile(HEADERS_FILE, 'utf8'));
  const nginx = parseNginxHeaders(await fs.readFile(NGINX_FILE, 'utf8'));

  assert.deepEqual(pages, SECURITY_HEADERS, 'public/_headers が定義元とずれている');
  assert.deepEqual(nginx, SECURITY_HEADERS, 'oci/nginx.conf が定義元とずれている');
});

test('必須のセキュリティヘッダが揃っている', () => {
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.equal(SECURITY_HEADERS['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
  assert.match(SECURITY_HEADERS['Permissions-Policy'], /geolocation=\(\)/);
  assert.match(SECURITY_HEADERS['Permissions-Policy'], /microphone=\(\)/);
  assert.match(SECURITY_HEADERS['Permissions-Policy'], /camera=\(\)/);
});

test('CSP はアプリの要件を満たすディレクティブを含む', () => {
  const directives = new Map(
    CONTENT_SECURITY_POLICY.split('; ').map((directive) => {
      const [name, ...values] = directive.split(' ');
      return [name, values];
    }),
  );

  assert.deepEqual(directives.get('default-src'), ["'self'"]);
  assert.deepEqual(directives.get('base-uri'), ["'none'"]);
  assert.deepEqual(directives.get('object-src'), ["'none'"]);
  assert.deepEqual(directives.get('worker-src'), ["'self'"], 'Service Worker の登録に必要');

  // settings.js が adsbygoogle.js を動的挿入する。
  const scriptSrc = directives.get('script-src');
  assert.ok(scriptSrc.includes("'self'"));
  assert.ok(scriptSrc.includes('https://pagead2.googlesyndication.com'));

  // canvas.toDataURL / URL.createObjectURL のプレビューに必要。
  const imgSrc = directives.get('img-src');
  assert.ok(imgSrc.includes("'self'"));
  assert.ok(imgSrc.includes('data:'));
  assert.ok(imgSrc.includes('blob:'));

  assert.ok(directives.has('frame-src'), '広告 iframe の許可先が必要');
  assert.deepEqual(directives.get('connect-src'), ["'self'"]);
  assert.deepEqual(directives.get('frame-ancestors'), ["'none'"]);
});

test('CSP に危険な緩和（unsafe-eval / ワイルドカード）を入れない', () => {
  for (const name of ['script-src', 'style-src', 'default-src']) {
    const directive = CONTENT_SECURITY_POLICY.split('; ').find((value) => value.startsWith(`${name} `));
    if (!directive) continue;
    assert.ok(!directive.includes("'unsafe-eval'"), `${name} に 'unsafe-eval' を入れない`);
    assert.ok(!directive.includes("'unsafe-inline'"), `${name} に 'unsafe-inline' を入れない`);
    assert.ok(!/(^|\s)(\*|https?:)(\s|$)/.test(directive), `${name} にワイルドカード/スキーム全体を入れない`);
  }
});
