import assert from 'node:assert/strict';
import { test } from 'node:test';
import { imageCopy } from '../ui/image.js';

const file = new File([new Uint8Array([1, 2, 3])], 'テスト.png', { type: 'image/png' });
const encoded = (type, size) => 'data:image/' + type + ';base64,' + 'A'.repeat(size);

function fixture(t, encode, { width = 1440, height = 900, data } = {}) {
  const draws = [];
  const context = {
    fillRect() {},
    drawImage(bitmap, x, y, w, h) { draws.push([w, h]); },
    getImageData() { return { data: data?.slice() ?? new Uint8ClampedArray([27, 63, 254, 255]) }; },
    putImageData(image) { this.pixels = image.data; },
  };
  const canvas = {
    getContext: () => context,
    toDataURL(type, quality) { return encode(type, quality, canvas.width); },
  };
  const close = t.mock.fn();
  globalThis.document = { createElement: () => canvas };
  globalThis.createImageBitmap = t.mock.fn(async () => ({ width, height, close }));
  t.after(() => {
    delete globalThis.document;
    delete globalThis.createImageBitmap;
  });
  return { draws, context, close };
}

test('an AI copy preserves the screenshot name and size, adjusts RGB by at most two, and leaves the input intact', async t => {
  const data = Uint8ClampedArray.from({ length: 256 * 4 }, (_, i) => i % 4 === 3 ? 255 : i >> 2);
  const expected = data.slice();
  const codec = t.mock.fn(() => encoded('webp', 48000));
  const { draws, context, close } = fixture(t, codec, { data });
  assert.deepEqual(await imageCopy(file), { name: file.name, dataUrl: encoded('webp', 48000) });
  assert.deepEqual(draws, [[1440, 900]]);
  assert.deepEqual(codec.mock.calls[0].arguments, ['image/webp', 1, 1440]);
  assert.ok(context.pixels.every((v, i) => Math.abs(v - data[i]) <= 2));
  assert.deepEqual(data, expected);
  assert.deepEqual(await file.bytes(), new Uint8Array([1, 2, 3]));
  assert.equal(close.mock.callCount(), 1);
});

test('color-rich images bypass palette encoding and resize until the smaller target is met', async t => {
  const data = new Uint8ClampedArray(257 * 4);
  for (let i = 0; i < 257; i++) data.set([(i % 64) * 4, (i >> 6) * 4, 0, 255], i * 4);
  const { context, draws } = fixture(t, (type, q, width) =>
    encoded('webp', width > 1280 ? 120000 : 80000), { data, width: 3840, height: 2160 });
  assert.equal((await imageCopy(file)).dataUrl, encoded('webp', 80000));
  assert.equal(context.pixels, undefined);
  assert.deepEqual(draws, [[1920, 1080], [1440, 810], [1280, 720]]);
});

test('unsupported WebP encoders may return PNG, so use JPEG without enlarging a small image', async t => {
  const { draws } = fixture(t, type => type === 'image/webp' ? encoded('png', 32) : encoded('jpeg', 20),
    { width: 560, height: 260 });
  assert.deepEqual(await imageCopy(file), { name: file.name, dataUrl: encoded('jpeg', 20) });
  assert.deepEqual(draws, [[560, 260]]);
});

test('the soft size target does not reject legible copies within the Worker limit', async t => {
  const { draws } = fixture(t, (type, q, width) => encoded('webp', width * 100));
  assert.equal((await imageCopy(file)).dataUrl, encoded('webp', 144000));
  assert.deepEqual(draws.at(-1), [1024, 640]);
});

test('reject invalid originals before decoding and oversized data URLs before requesting AI', async t => {
  const { close } = fixture(t, () => encoded('webp', 300 * 1024));
  await assert.rejects(imageCopy({ type: 'image/gif', size: 100 }), /请选择/);
  await assert.rejects(imageCopy({ type: 'image/png', size: 10 * 1024 * 1024 + 1 }), /请选择/);
  assert.equal(createImageBitmap.mock.callCount(), 0);
  await assert.rejects(imageCopy(file), /截图缩小后仍过大/);
  assert.equal(close.mock.callCount(), 1);
});
