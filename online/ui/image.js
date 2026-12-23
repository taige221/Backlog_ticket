// The Worker limits the complete data URL. Aim lower for typical screenshots,
// keeping a larger copy available when further reduction would blur small text.
const target = 92 * 1024;
const limit = 300 * 1024;

// Screens with repeated text and flat backgrounds often fit a WebP palette after
// merging near-identical shades. Limit the adjustment to 2/255 per RGB channel.
// Abort early for photos, leaving the canvas unchanged for regular encoding.
function paletteCopy(ctx, canvas) {
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = image;
  const colors = new Set();
  const pixels = new Uint32Array(data.buffer);
  for (let i = 0; i < data.length; i += 4) {
    for (let j = i; j < i + 3; j++) data[j] = (data[j] + 2) & ~3;
    colors.add(pixels[i / 4]);
    if (colors.size > 256) return;
  }
  ctx.putImageData(image, 0, 0);
  const encoded = canvas.toDataURL('image/webp', 1);
  if (encoded.startsWith('data:image/webp;')) return encoded;
}

export async function imageCopy(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024)
    throw new Error('请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 截图。');
  let bitmap, fallback;
  try {
    bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const max = Math.max(bitmap.width, bitmap.height);
    const first = Math.min(max, 1920);
    for (const side of [first, ...[1440, 1280, 1024, 768].filter(n => n < first)]) {
      if (side < 1024 && fallback) break;
      canvas.width = Math.max(1, Math.round(bitmap.width * side / max));
      canvas.height = Math.max(1, Math.round(bitmap.height * side / max));
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (side === first) {
        const palette = paletteCopy(ctx, canvas);
        if (palette && palette.length <= target) return { name: file.name, dataUrl: palette };
      }
      // Browsers without a WebP encoder may silently produce PNG instead.
      let dataUrl = canvas.toDataURL('image/webp', 0.75);
      if (!dataUrl.startsWith('data:image/webp;')) dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      if (!/^data:image\/(?:jpeg|webp);/.test(dataUrl)) continue;
      if (dataUrl.length <= target) return { name: file.name, dataUrl };
      if (!fallback && dataUrl.length <= limit) fallback = { name: file.name, dataUrl };
    }
  } catch {
    throw new Error('无法解码截图，请选择有效的图片。');
  } finally {
    bitmap?.close();
  }
  if (fallback) return fallback;
  throw new Error('截图缩小后仍过大，请裁剪后重试。');
}
