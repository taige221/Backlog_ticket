export const maxScreenshotCount = 10;
export const maxScreenshotBytes = 10 * 1024 * 1024;
export const maxScreenshotTotal = 20 * 1024 * 1024;

// Shared by the two editors. Submission and ordinary file attachments have separate limits.
export function checkVisuals(files, pages) {
  checkScreenshots(files);
  if (!Number.isSafeInteger(pages) || pages < 0 || pages > 5) {
    throw new Error('文档识图最多 5 张，请减少图像或页数。');
  }
  if (pages + files.length > maxScreenshotCount) throw new Error('截图、原票图片和文档画面合计最多 10 张。');
}

export function checkScreenshots(files) {
  if (files.length > maxScreenshotCount) throw new Error('本次最多 10 张截图（含已选原票图片）。');
  if (files.some(file => !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxScreenshotBytes)) {
    throw new Error('单张截图不能为空或超过 10 MiB。');
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > maxScreenshotTotal) {
    throw new Error('截图合计不能超过 20 MiB（含已选原票图片）。');
  }
}
