import test from 'node:test';
import assert from 'node:assert/strict';
import { ImageProcessingError, processReceiptImage } from '../public/js/imageProcessor.js';

/**
 * imageProcessor.js は「利用者に見せてよいエラー」を ImageProcessingError で表す。
 * 以前は error.message.startsWith('画像') で判定していたため、文言を変えると
 * 分類が壊れた。ここでは型で分類されること（=文言に依存しないこと）を固定する。
 */

test('ImageProcessingError is an Error with the same message', () => {
  const error = new ImageProcessingError('画像ファイルを選択してください。');
  assert.ok(error instanceof Error);
  assert.ok(error instanceof ImageProcessingError);
  assert.equal(error.name, 'ImageProcessingError');
  assert.equal(error.message, '画像ファイルを選択してください。');
});

test('user-facing validation errors keep their message and type', async () => {
  const cases = [
    [null, '画像ファイルを選択してください。'],
    [{ type: 'application/pdf', size: 10 }, '画像ファイルを選択してください。'],
    [{ type: 'image/png', size: 21 * 1024 * 1024 }, '画像ファイルが大きすぎます。別の画像をお試しください。'],
  ];
  for (const [file, message] of cases) {
    await assert.rejects(
      () => processReceiptImage(file),
      (error) => {
        assert.ok(error instanceof ImageProcessingError, `${message} は ImageProcessingError`);
        assert.equal(error.message, message);
        return true;
      },
    );
  }
});

test('browser decode failures are wrapped, not passed through', async (t) => {
  // createImageBitmap を使わせない（Image 経路 = loadImageElement）ようにする。
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalImage = globalThis.Image;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  delete globalThis.createImageBitmap;
  URL.createObjectURL = () => 'blob:test';
  URL.revokeObjectURL = () => {};
  globalThis.Image = class {
    set src(value) {
      // onerror は代入後に登録されるので、次のマイクロタスクで発火させる。
      void value;
      queueMicrotask(() => this.onerror?.());
    }
  };

  t.after(() => {
    if (originalCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = originalCreateImageBitmap;
    globalThis.Image = originalImage;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  await assert.rejects(
    () => processReceiptImage({ type: 'image/png', size: 10 }),
    (error) => {
      assert.equal(error instanceof ImageProcessingError, false, '内部エラーは利用者向け型にしない');
      assert.equal(error.message, '画像を読み込めませんでした。（画像のデコードに失敗しました）');
      return true;
    },
  );
});
