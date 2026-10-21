import express from 'express';
import { Bonjour } from 'bonjour-service';
import { PDFDocument } from 'pdf-lib';
import { mkdir, writeFile, readFile, unlink, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { getCapabilities, scan } from './escl.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Optional local config (git-ignored). See .env.example
if (existsSync('.env')) process.loadEnvFile('.env');
const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';
const PAGES_DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'pages');
await mkdir(PAGES_DIR, { recursive: true });

const app = express();
app.use(express.json());

// ---- LAN-only guard: reject anything that isn't loopback or a private address ----
function isPrivate(ip) {
  ip = ip.replace(/^::ffff:/, '');
  if (ip === '::1' || ip === '127.0.0.1') return true;
  if (/^fe80:/i.test(ip) || /^f[cd]/i.test(ip)) return true; // IPv6 link-local / ULA
  const p = ip.split('.').map(Number);
  if (p.length !== 4) return false;
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254);
}
app.use((req, res, next) => {
  if (isPrivate(req.socket.remoteAddress || '')) return next();
  res.status(403).send('Local network access only');
});

// ---- Scanner discovery (mDNS) + manually added scanners ----
const scanners = new Map(); // id -> {id,name,host,port,root}; host/port never leave the server
const scannerId = (host, port) => createHash('sha256').update(`${host}:${port}`).digest('hex').slice(0, 12);
const publicView = ({ id, name }) => ({ id, name });
const bonjour = new Bonjour();
function track(svc) {
  // Skip 169.254.x.x (self-assigned fallback): it's not on our network, so it can't be reached.
  const host = (svc.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && !a.startsWith('169.254.'));
  if (!host) return;
  const id = scannerId(host, svc.port);
  scanners.set(id, { id, name: svc.name, host, port: svc.port, root: svc.txt?.rs || 'eSCL' });
}
// Plain-HTTP eSCL only (_uscan). HTTPS (_uscans) devices usually also advertise _uscan.
bonjour.find({ type: 'uscan' }, track);

function discover() {
  return new Promise((resolve) => {
    const b = bonjour.find({ type: 'uscan' }, track);
    setTimeout(() => { b.stop(); resolve(); }, 3000);
  });
}

// Probe every host on this machine's private /24 subnets for an eSCL endpoint.
// Catches scanners whose mDNS announcements don't reach us (routers/Wi-Fi often block multicast).
async function sweep() {
  const targets = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivate(a.address) || a.address.startsWith('169.254.')) continue;
      const base = a.address.split('.').slice(0, 3).join('.');
      for (let i = 1; i < 255; i++) for (const port of [80, 8080]) targets.push({ host: `${base}.${i}`, port });
    }
  }
  const queue = [...new Map(targets.map((t) => [`${t.host}:${t.port}`, t])).values()];
  const worker = async () => {
    for (let t; (t = queue.pop());) {
      const s = { id: scannerId(t.host, t.port), name: 'Scanner', host: t.host, port: t.port, root: 'eSCL' };
      if ([...scanners.values()].some((x) => x.host === t.host)) continue; // already known (any port)
      try {
        s.name = (await getCapabilities(s, 500)).name;
        scanners.set(s.id, s);
      } catch { /* not a scanner */ }
    }
  };
  await Promise.all(Array.from({ length: 200 }, worker));
}

app.get('/api/scanners', async (req, res) => {
  if (req.query.refresh) await Promise.all([discover(), sweep()]);
  // Drop printers that no longer answer so the list only shows usable ones.
  await Promise.all([...scanners.values()].map(async (sc) => {
    try { await getCapabilities(sc, 3000); } catch { scanners.delete(sc.id); }
  }));
  res.json([...scanners.values()].map(publicView));
});

app.post('/api/scanners', async (req, res) => {
  const ip = String(req.body.ip || '').trim();
  const port = Number(req.body.port) || 80;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !isPrivate(ip)) {
    return res.status(400).json({ error: 'Enter a private LAN IP address, check the address' });
  }
  const s = { id: scannerId(ip, port), name: 'Scanner', host: ip, port, root: 'eSCL' };
  try {
    s.name = (await getCapabilities(s)).name;
  } catch (e) {
    return res.status(502).json({ error: `No eSCL scanner found at that address (${e.message})` });
  }
  scanners.set(s.id, s);
  res.json(publicView(s));
});

app.get('/api/scanners/:id/capabilities', async (req, res) => {
  const s = scanners.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Unknown scanner' });
  try { res.json(await getCapabilities(s)); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// ---- Scanning ----
let busy = false;
app.post('/api/scan', async (req, res) => {
  const s = scanners.get(req.body.scanner);
  if (!s) return res.status(404).json({ error: 'Unknown scanner' });
  if (busy) return res.status(409).json({ error: 'A scan is already in progress' });
  busy = true;
  try {
    const dpi = Math.min(Math.max(Number(req.body.dpi) || 300, 75), 1200);
    const jpegs = await scan(s, {
      source: req.body.source, colorMode: req.body.colorMode, dpi, paper: req.body.paper,
    });
    const added = [];
    for (const buf of jpegs) {
      const id = `${Date.now()}-${randomUUID().slice(0, 6)}`;
      await writeFile(path.join(PAGES_DIR, `${id}.jpg`), buf);
      added.push(id);
    }
    res.json({ added });
  } catch (e) {
    res.status(502).json({ error: e.message });
  } finally { busy = false; }
});

// ---- Page storage / export ----
const safe = (id) => /^[\w-]+$/.test(id);

app.get('/api/pages', async (_req, res) => {
  const files = (await readdir(PAGES_DIR)).filter((f) => f.endsWith('.jpg')).sort();
  res.json(files.map((f) => f.slice(0, -4)));
});
app.get('/api/pages/:id.jpg', (req, res) => {
  if (!safe(req.params.id)) return res.sendStatus(400);
  res.sendFile(path.join(PAGES_DIR, `${req.params.id}.jpg`), (err) => err && res.sendStatus(404));
});
app.delete('/api/pages/:id', async (req, res) => {
  if (!safe(req.params.id)) return res.sendStatus(400);
  await unlink(path.join(PAGES_DIR, `${req.params.id}.jpg`)).catch(() => {});
  res.sendStatus(204);
});
app.get('/api/pdf', async (req, res) => {
  const ids = (req.query.ids ? String(req.query.ids).split(',') : (await readdir(PAGES_DIR))
    .filter((f) => f.endsWith('.jpg')).sort().map((f) => f.slice(0, -4))).filter(safe);
  if (!ids.length) return res.status(400).send('No pages');
  const pdf = await PDFDocument.create();
  for (const id of ids) {
    const img = await pdf.embedJpg(await readFile(path.join(PAGES_DIR, `${id}.jpg`)));
    const pg = pdf.addPage([img.width, img.height]);
    pg.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }
  res.type('application/pdf').attachment('scan.pdf').send(Buffer.from(await pdf.save()));
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, HOST, () => console.log('Scanner site running (LAN only)'));
