import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { cMapRoute, readerAssets } from '../src/core/reader-assets.js';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';

export const root = dirname(fileURLToPath(import.meta.url));

// The private Worker serves the public sign-in and checks access to all workbench assets.
// The Pages assets directory must never contain the desktop app, source tree or user files.
async function browserScript() {
  const result = await build({
    absWorkingDir: root, entryPoints: ['ui/app.js'], platform: 'browser', target: 'es2022',
    format: 'esm', bundle: true, minify: true, write: false, metafile: true,
  });
  for (const path of Object.keys(result.metafile.inputs)) {
    if (!/^(?:ai-limits\.js|ui\/[\w-]+\.js|\.\.\/web\/render-body\.js|\.\.\/src\/core\/[\w-]+\.js|\.\.\/node_modules\/markdown-it\/dist\/browser\/markdown-it\.esm\.min\.mjs)$/.test(path)) {
      throw new Error('Unexpected browser dependency: ' + path);
    }
  }
  return result.outputFiles[0].text;
}

export async function bundle() {
  const outputs = {};
  for (const [name, entry] of [['pages', 'pages.js'], ['worker', 'worker/index.js']]) {
    const result = await build({
      absWorkingDir: root, entryPoints: [entry], platform: 'browser', target: 'es2022', format: 'esm',
      bundle: true, write: false, metafile: true, minify: true, loader: { '.html': 'text', '.css': 'text', '.md': 'text' },
      plugins: [{
        name: 'protected-ui',
        setup(api) {
          api.onResolve({ filter: /^document-readers$/ }, () => ({ path: 'assets', namespace: 'readers' }));
          api.onLoad({ filter: /^assets$/, namespace: 'readers' }, async () => {
            const resources = {};
            for (const [route, file] of Object.entries(readerAssets)) {
              const source = await readFile(join(root, '..', file), 'utf8');
              const license = { '/reader/xlsx.js': '@e965/xlsx/dist', '/reader/fflate.js': 'fflate' }[route];
              const notice = license ? await readFile(join(root, '../node_modules', license, 'LICENSE'), 'utf8') : '';
              resources[route] = (notice ? '/*\n' + notice + '\n*/\n' : '') + source;
            }
            const maps = join(root, '../node_modules/pdfjs-dist/cmaps');
            resources['/reader/pdf.mjs'] += '\n/*\n' + await readFile(join(maps, 'LICENSE'), 'utf8') + '\n*/\n';
            for (const file of await readdir(maps)) {
              const path = '/reader/cmaps/' + file;
              if (cMapRoute.test(path)) resources[path] = await readFile(join(maps, file), 'base64');
            }
            return { contents: JSON.stringify(resources), loader: 'json' };
          });
          api.onLoad({ filter: /[/\\]ui[/\\]app\.js$/ }, async () =>
            ({ contents: await browserScript(), loader: 'text' }));
        },
      }],
    });
    for (const input of Object.keys(result.metafile.inputs)) {
      if (!/^(?:readers:assets|pages\.js|http\.js|ai-limits\.js|worker\/[\w-]+\.js|ui\/(?:app\.js\?text|style\.css|index\.html|login\.(?:css|html))|node_modules\/jose\/dist\/webapi\/.+\.js|\.\.\/src\/core\/[\w-]+\.js|\.\.\/src\/core\/(?:draft-review|screenshot-tools)\.css|\.\.\/src\/writing-rules\/(?:backlog-ticket|technical-writing)\.md)$/.test(input)) {
        throw new Error('Unexpected online dependency: ' + input);
      }
    }
    outputs[name] = result.outputFiles[0].text;
  }
  return outputs;
}

export async function emit(parent = join(root, 'dist')) {
  const { pages, worker } = await bundle();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'release-'));
  await mkdir(join(dir, 'pages', 'public'), { recursive: true });
  await mkdir(join(dir, 'worker', 'bundle'), { recursive: true });
  await Promise.all([
    writeFile(join(dir, 'worker', 'bundle', 'index.js'), worker),
    writeFile(join(dir, 'pages', 'public', '_worker.js'), pages),
    writeFile(join(dir, 'pages', 'public', '404.html'), 'Not found'),
  ]);
  return dir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(relative(process.cwd(), await emit()));
}
