// Local test console: serves ui/index.html and proxies /api/* to the Night Watch service.
// Usage: node scripts/ui-server.js [uiPort=3001] [apiBase=http://localhost:3000]
// Not used in production; the graded service is src/server.js only.
import http from 'node:http';
import { readFile } from 'node:fs/promises';

const port = Number(process.argv[2] || 3001);
const api = (process.argv[3] || 'http://localhost:3000').replace(/\/$/, '');
const page = new URL('../ui/index.html', import.meta.url);
const night0 = new URL('../test/night0.json', import.meta.url);

http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(await readFile(page));
    }
    if (req.method === 'GET' && req.url === '/night0.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(await readFile(night0));
    }
    if (req.url.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const t0 = Date.now();
      const upstream = await fetch(api + req.url.slice(4), {
        method: req.method,
        headers: { 'content-type': 'application/json' },
        body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'x-upstream-ms': String(Date.now() - t0) });
      return res.end(text);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"NOT_FOUND"}');
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'UPSTREAM_UNREACHABLE', detail: String(err.message || err) }));
  }
}).listen(port, '127.0.0.1', () => console.log(`Night Watch test console: http://localhost:${port}  (API ${api})`));
