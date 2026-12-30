import { createServer } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { packedManifest } from './bundle.mjs';

async function listenLoopback(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

// An empty read-only registry for pull-request publish rehearsals. Every read
// is a 404 and every write is refused. It never proxies or handles credentials.
export function emptyRegistry() {
  return listenLoopback(createServer((request, response) => {
    request.resume();
    response.writeHead(['GET', 'HEAD'].includes(request.method) ? 404 : 405).end();
  }));
}

// A read-only npm registry fixture: real packuments and original tarballs for
// this bundle, public npm metadata for other dependencies. npm itself applies
// os/cpu selection. No accounts, publishing protocol or registry dependency.
export async function localRegistry(directory, plan) {
  const packages = new Map();
  for (const entry of plan.packages) packages.set(entry.name, { entry, manifest: await packedManifest(join(directory, entry.file)) });
  let origin;
  const server = createServer(async (request, response) => {
    try {
      if (!['GET', 'HEAD'].includes(request.method) || !request.url.startsWith('/') || request.url.startsWith('//')) { response.writeHead(405).end(); return; }
      const path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname).slice(1);
      for (const { entry } of packages.values()) {
        if (path === `${entry.name}/-/${entry.file}`) {
          response.writeHead(200, { 'content-type': 'application/octet-stream' });
          if (request.method === 'HEAD') response.end(); else createReadStream(join(directory, entry.file)).pipe(response);
          return;
        }
      }
      const item = packages.get(path) || packages.get(path.replace(`/${plan.version}`, ''));
      if (item) {
        const bytes = readFileSync(join(directory, item.entry.file));
        const manifest = { ...item.manifest, dist: { tarball: `${origin}/${item.entry.name}/-/${item.entry.file}`, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'), shasum: createHash('sha1').update(bytes).digest('hex') } };
        const body = path === item.entry.name ? { name: item.entry.name, 'dist-tags': { latest: plan.version, next: plan.version }, versions: { [plan.version]: manifest } } : manifest;
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)); return;
      }
      // Never forward local credentials or arbitrary redirect destinations.
      // Tarballs are binary: pass the bytes through untouched. The smoke installs
      // with replace-registry-host=never, so public tarballs normally go straight
      // to the public registry and only metadata comes through here.
      const tarball = path.includes('/-/');
      const upstream = await fetch('https://registry.npmjs.org' + request.url, { headers: tarball ? {} : { accept: 'application/vnd.npm.install-v1+json' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (bytes.byteLength > 64 * 1024 * 1024) throw new Error('Registry response exceeds limit');
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || (tarball ? 'application/octet-stream' : 'application/json') }).end(bytes);
    } catch { if (!response.headersSent) response.writeHead(502); response.end('Registry fixture could not serve dependency'); }
  });
  const registry = await listenLoopback(server);
  origin = registry.origin;
  return registry;
}
