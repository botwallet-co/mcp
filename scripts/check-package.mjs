// Installs the tarball `npm pack` made, as npx does, and talks to the server in it:
//   npm run build && npm pack && npm run test:package
// Passes when the install adds this one package, the server lists its tools, and
// creating a wallet gets as far as calling the API: by then it has made Key 1. The
// API is a closed port on this computer and the home folder an empty temporary one,
// so nothing is created. It also gives up the page that comes with a redirect, as
// paying an API does. Run it with the oldest and the newest Node the package
// supports: the unit tests don't run on all of them.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const { name, version, bin } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botwallet-mcp-'));

try {
  fs.copyFileSync(path.join(root, `botwallet-mcp-${version}.tgz`), path.join(dir, 'package.tgz'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{}'); // or npm may install into a folder above
  const install = spawnSync('npm install ./package.tgz --no-audit --no-fund', { cwd: dir, encoding: 'utf8', shell: true });
  assert.equal(install.status, 0, install.stderr);
  const { packages } = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '.package-lock.json'), 'utf8'));
  assert.deepEqual(Object.keys(packages), [`node_modules/${name}`], 'the install added other packages');

  const [server, tools, register] = await talk(path.join(dir, 'node_modules', name, Object.values(bin)[0]), [
    { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } } },
    { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'botwallet_register', arguments: { name: 'package check' } } },
  ]);
  assert.equal(server.serverInfo.version, version);
  assert.ok(tools.tools.some((t) => t.name === 'botwallet_pay'));
  assert.equal(JSON.parse(register.content[0].text).code, 'NETWORK_ERROR', register.content[0].text);
  await giveUpAnAnswer();
  console.log(`${name} ${version} installs alone and works on Node ${process.version}: ${tools.tools.length} tools`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Node's streams differ between versions. An error after cancel() has no one to catch it and ends this script. */
async function giveUpAnAnswer() {
  const outfile = path.join(dir, 'request.cjs');
  buildSync({ absWorkingDir: root, entryPoints: ['src/x402/request.ts'], outfile, bundle: true, platform: 'node' });
  const { sendRequest } = createRequire(outfile)(outfile);
  const api = http.createServer((_request, response) => response.writeHead(302, { location: '/' }).end('moved'));
  await once(api.listen(0, '127.0.0.1'), 'listening');
  const thisComputer = (_host, { all }, done) => (all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4));
  const answer = await sendRequest(`http://api.example:${api.address().port}/`,
    { method: 'GET', headers: new Headers(), signal: AbortSignal.timeout(5000) }, thisComputer);
  assert.equal(answer.status, 302);
  await answer.body.cancel();
  await wait(200);
  api.close();
}

/** Sends the requests over stdio and returns their results in order. */
async function talk(script, requests) {
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, BOTWALLET_API_URL: 'http://127.0.0.1:9' };
  for (const key of ['BOTWALLET_API_KEY', 'BW_API_KEY', 'BOTWALLET_WALLET', 'BOTWALLET_BASE_URL']) delete env[key];
  const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000 });
  requests.forEach((r, id) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...r })}\n`));
  const results = [];
  for await (const line of readline.createInterface({ input: child.stdout })) {
    const { id, result, error } = JSON.parse(line);
    assert.ok(result, `request ${id}: ${JSON.stringify(error)}`);
    results[id] = result;
    if (Object.keys(results).length === requests.length) break;
  }
  child.kill();
  assert.equal(Object.keys(results).length, requests.length, 'the server ended or gave no answer');
  return results;
}
