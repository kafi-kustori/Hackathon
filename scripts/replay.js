// Replay a Night file against a running service and compare every answer.
// Usage: node scripts/replay.js <baseUrl> [nightFile] [--repeat N]
// Each run uses a fresh session_id so it can be repeated against the same server.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const file = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : 'test/night0.json';
const night = JSON.parse(readFileSync(file, 'utf8'));
const sessionId = `${night.deliveries[0].event.session_id}-${Date.now().toString(36)}`;

const post = async (event) => {
  const t0 = Date.now();
  const res = await fetch(`${base}/decide`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...event, session_id: sessionId }),
  });
  return { status: res.status, body: await res.json(), ms: Date.now() - t0 };
};

const strip = (b) => { const { explanation, ...rest } = b || {}; return rest; };
let pass = 0; let fail = 0;
function check(d, got) {
  const ok = got.status === d.status && isDeepStrictEqual(strip(got.body), strip(d.body));
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} seq ${d.event.seq} ${d.event.type} ${got.ms}ms`);
  if (!ok) console.log('  expected', d.status, JSON.stringify(d.body), '\n  got     ', got.status, JSON.stringify(got.body));
}

const health = await fetch(`${base}/health`);
console.log('health', health.status, await health.text());

const deliveries = night.deliveries;
const waves = (night.waves || []).filter((w) => w.kind === 'ooo');
for (let i = 0; i < deliveries.length; i++) {
  const d = deliveries[i];
  if (d.wave !== 'ooo') { check(d, await post(d.event)); continue; }
  // collect the consecutive ooo group and send it in the wave's order, 50 ms apart
  const group = [];
  while (i < deliveries.length && deliveries[i].wave === 'ooo') group.push(deliveries[i++]);
  i--;
  const wave = waves.find((w) => w.order.every((s) => group.some((g) => g.event.seq === s)));
  const order = wave ? wave.order : group.map((g) => g.event.seq);
  const pending = [];
  for (const seq of order) {
    const g = group.find((x) => x.event.seq === seq);
    pending.push(post(g.event).then((got) => ({ g, got })));
    await new Promise((r) => setTimeout(r, 50));
  }
  for (const { g, got } of await Promise.all(pending)) check(g, got);
}
console.log(`\n${pass} pass, ${fail} fail (session ${sessionId})`);
process.exitCode = fail ? 1 : 0;
