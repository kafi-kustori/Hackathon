// HTTP entry point: GET /health and POST /decide. Problem Statement §5.

import http from 'node:http';
import { createApp } from './app.js';
import { compileRuleset } from './compiler.js';
import { evaluateRules, referencedFacts } from './evaluator.js';
import { computeFacts, getFact } from './features.js';

const MAX_BODY_BYTES = 16 * 1024 * 1024;

const app = createApp({ compileRuleset, evaluateRules, referencedFacts, computeFacts, getFact });

function send(res, status, body) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

async function route(req, res) {
  const path = new URL(req.url, 'http://localhost').pathname;

  if (req.method === 'GET' && path === '/health') {
    send(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'POST' && path === '/decide') {
    const raw = await readBody(req);
    if (raw === null) {
      send(res, 400, { error: 'MALFORMED_JSON' });
      return;
    }
    const answer = await app.handle(raw);
    send(res, answer.status, answer.body);
    return;
  }
  send(res, 404, { error: 'NOT_FOUND' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch(() => send(res, 500, { error: 'INTERNAL_ERROR' }));
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, () => {
  console.log(`Night Watch listening on ${port}`);
});
