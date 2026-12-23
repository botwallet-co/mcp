// Builds dist/index.cjs, the whole server in one file, and dist/THIRD-PARTY-NOTICES.txt:
//   node scripts/build.mjs [--watch]
//
// Every dependency goes into that file. Installing the package then installs
// nothing else, and runs the versions package-lock.json names, the ones that were
// tested. That is why they are all devDependencies. The code is not minified, so
// a stack trace can be read.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const options = {
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.cjs',
  bundle: true,
  platform: 'node',
  target: 'node18', // the oldest version in package.json "engines"
  format: 'cjs',
  metafile: true,
  logLevel: 'info',
};

if (process.argv.includes('--watch')) {
  await (await esbuild.context(options)).watch();
} else {
  fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
  const { metafile } = await esbuild.build(options);
  fs.writeFileSync(path.join(root, 'dist', 'THIRD-PARTY-NOTICES.txt'), notices(metafile.outputs['dist/index.cjs'].inputs));
}

/** The packages whose code is in the bundle, with their versions and licenses. */
function notices(inputs) {
  const licenses = new Map();
  for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
    const dir = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0];
    if (!dir || bytesInOutput === 0) continue;
    const { name, version, license } = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    const licenseFile = fs.readdirSync(path.join(root, dir)).find((f) => /^licen[cs]e(\.|$)/i.test(f));
    if (!licenseFile) throw new Error(`${name} ${version} has no license file to include`);
    const text = fs.readFileSync(path.join(root, dir, licenseFile), 'utf8').replaceAll('\r\n', '\n').trim();
    licenses.set(`${name} ${version} (${license})`, text);
  }
  const names = [...licenses.keys()].sort();
  return [
    `dist/index.cjs contains code from these packages:\n\n${names.join('\n')}\n`,
    ...names.map((name) => `${'='.repeat(80)}\n${name}\n\n${licenses.get(name)}\n`),
  ].join('\n');
}
