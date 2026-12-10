/**
 * OCI サーバー（oci/server.js）が POST /api/push/test を配線していることの統合テスト（#135）。
 *
 * ルートが無いと handleStatic にフォールバックし、POST は 405 / 静的ファイルは 200 HTML に
 * なってしまう。apiEnv() が VAPID_PRIVATE_KEY を渡していないと 503 VAPID_NOT_CONFIGURED。
 * どちらも設定画面の「テスト通知を送る」を壊すので、実プロセスを起動して確認する。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'oci', 'server.js');
const START_TIMEOUT_MS = 15_000;

/** OS に空きポートを割り当ててもらい、すぐ解放する（起動直前まで使わない）。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
  });
}

/** oci/server.js を実プロセスとして起動し、listen 完了まで待つ。 */
async function startServer(t, env) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'receipt-oci-push-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      PUBLIC_ORIGIN: origin,
      REMINDERS_ENABLED: '0',
      SECURITY_HEADERS: '0',
      // ローカルの Push スタブは http://127.0.0.1。SSRF 対策で IP は明示許可した場合だけ通る。
      PUSH_ENDPOINT_ALLOWLIST: '127.0.0.1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => stopChild(child));

  let output = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not start in time\n${output}`));
    }, START_TIMEOUT_MS);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('listening on')) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (code ${code})\n${output}`));
    });
  });

  return { child, origin, output: () => output };
}

function base64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

/**
 * 送信まで到達する鍵一式を作る。
 * VAPID 秘密鍵は buildPkcs8 が扱える「生の 32byte」で、ES256 として妥当な鍵にする。
 */
async function vapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const { x, y } = jwk;
  const rawPublic = new Uint8Array(65);
  rawPublic[0] = 0x04;
  rawPublic.set(Buffer.from(x, 'base64url'), 1);
  rawPublic.set(Buffer.from(y, 'base64url'), 33);
  return { publicKey: base64url(rawPublic), privateKey: jwk.d };
}

/** RFC 8291 の購読鍵（65byte の非圧縮 P-256 公開鍵 + 16byte auth）。 */
async function subscriptionFor(endpoint) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    endpoint,
    keys: {
      p256dh: base64url(raw),
      auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}

/** 送信先のプッシュサービスを模す。外部ネットワークへは出ない。 */
async function pushStub(t) {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { endpoint: `http://127.0.0.1:${port}/push/test`, received };
}

async function postTest(origin, body, { ip = '203.0.113.10', contentType = 'application/json' } = {}) {
  const response = await fetch(`${origin}/api/push/test`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': contentType, 'CF-Connecting-IP': ip },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

test('OCI server exposes /api/push/test and sends one push when VAPID keys are configured', async (t) => {
  const keys = await vapidKeys();
  const stub = await pushStub(t);
  const { origin } = await startServer(t, {
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
  });

  const response = await postTest(origin, {
    subscription: await subscriptionFor(stub.endpoint),
    daysUntil: 1,
  });

  // ルートが無ければ handleStatic の 405（または 404）になる。鍵が渡っていなければ 503。
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(JSON.parse(response.text), { ok: true });
  assert.equal(stub.received.length, 1);
  assert.equal(stub.received[0].method, 'POST');
  assert.match(stub.received[0].headers.authorization, /^vapid t=/);

  // レスポンスに秘密鍵を漏らさない。
  assert.equal(response.text.includes(keys.privateKey), false);
});

test('OCI server answers /api/push/test with 400 for a broken subscription', async (t) => {
  const keys = await vapidKeys();
  const { origin } = await startServer(t, {
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
  });

  const response = await postTest(origin, {
    subscription: { endpoint: 'not-a-url', keys: { p256dh: 'x', auth: 'y' } },
  });

  assert.equal(response.status, 400, response.text);
  assert.equal(JSON.parse(response.text)?.error?.code, 'INVALID_SUBSCRIPTION');
  assert.equal(response.text.includes(keys.privateKey), false);
});

test('OCI server answers /api/push/test with 503 VAPID_NOT_CONFIGURED without VAPID keys', async (t) => {
  const stub = await pushStub(t);
  const { origin } = await startServer(t, { VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' });

  const response = await postTest(origin, {
    subscription: await subscriptionFor(stub.endpoint),
    daysUntil: 0,
  });

  assert.equal(response.status, 503, response.text);
  assert.equal(JSON.parse(response.text)?.error?.code, 'VAPID_NOT_CONFIGURED');
  // 鍵が無いので送信しない（送信待ちにもしない）。
  assert.equal(stub.received.length, 0);
});

test('OCI server never echoes the VAPID private key when only the public key is set', async (t) => {
  const keys = await vapidKeys();
  const stub = await pushStub(t);
  const { origin, output } = await startServer(t, {
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
  });

  for (const body of [
    { subscription: { endpoint: 'not-a-url', keys: { p256dh: 'x', auth: 'y' } } },
    { subscription: await subscriptionFor(stub.endpoint), daysUntil: 3 },
    { subscription: { endpoint: 'https://push.example.test/x', keys: { p256dh: '', auth: '' } } },
  ]) {
    const response = await postTest(origin, body);
    assert.equal(response.text.includes(keys.privateKey), false);
  }
  // サーバーログにも秘密鍵は出さない。
  assert.equal(output().includes(keys.privateKey), false);
});
