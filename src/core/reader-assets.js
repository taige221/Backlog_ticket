// Fixed, self-hosted assets. Document contents never decide which scripts to load.
export const cMapRoute = /^\/reader\/cmaps\/[a-zA-Z0-9_-]+\.bcmap$/;
export const readerAssets = {
  '/reader/pdf.mjs': 'node_modules/pdfjs-dist/build/pdf.min.mjs',
  '/reader/pdf.worker.mjs': 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  '/reader/excel.js': 'web/excel-worker.js',
  '/reader/xlsx.js': 'node_modules/@e965/xlsx/dist/xlsx.full.min.js',
  '/reader/fflate.js': 'node_modules/fflate/umd/index.js',
};
