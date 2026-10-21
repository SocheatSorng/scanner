// Minimal eSCL (AirScan) client. Works with most Canon / HP / Epson / Brother network scanners.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Paper sizes in 1/300 inch
export const PAPER = {
  A4: { w: 2480, h: 3507 },
  Letter: { w: 2550, h: 3300 },
  Legal: { w: 2550, h: 4200 },
  A5: { w: 1748, h: 2480 },
};

export function baseUrl(s) {
  return `http://${s.host}:${s.port}/${s.root || 'eSCL'}`;
}

async function http(url, opts = {}, timeout = 120000) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
}

const tags = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<[a-z]*:?${tag}>([^<]*)</`, 'gi'))].map((m) => m[1].trim());

export async function getCapabilities(s, timeout = 8000) {
  const res = await http(`${baseUrl(s)}/ScannerCapabilities`, {}, timeout);
  if (!res.ok) throw new Error(`Scanner returned HTTP ${res.status}`);
  const xml = await res.text();
  const sources = [];
  if (/<[a-z]*:?Platen>/i.test(xml)) sources.push('Platen');
  if (/<[a-z]*:?Adf>/i.test(xml)) sources.push('Feeder');
  // 1-bit B&W can't be delivered as JPEG, so only offer modes that can; colour first.
  const modes = [...new Set(tags(xml, 'ColorMode'))].filter((m) => m !== 'BlackAndWhite1')
    .sort((a, b) => (b === 'RGB24') - (a === 'RGB24'));
  const dpis = [...new Set(tags(xml, 'XResolution').map(Number))].filter(Boolean).sort((a, b) => a - b);
  return {
    name: tags(xml, 'MakeAndModel')[0] || s.name,
    sources: sources.length ? sources : ['Platen'],
    colorModes: modes.length ? modes : ['RGB24', 'Grayscale8'],
    resolutions: dpis.length ? dpis : [150, 200, 300, 600],
  };
}

function settingsXml({ source, colorMode, dpi, paper }) {
  const p = PAPER[paper] || PAPER.A4;
  return `<?xml version="1.0" encoding="UTF-8"?>
<scan:ScanSettings xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03">
<pwg:Version>2.6</pwg:Version>
<pwg:ScanRegions><pwg:ScanRegion>
<pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits>
<pwg:XOffset>0</pwg:XOffset><pwg:YOffset>0</pwg:YOffset>
<pwg:Width>${p.w}</pwg:Width><pwg:Height>${p.h}</pwg:Height>
</pwg:ScanRegion></pwg:ScanRegions>
<pwg:InputSource>${source === 'Feeder' ? 'Feeder' : 'Platen'}</pwg:InputSource>
<scan:ColorMode>${colorMode || 'RGB24'}</scan:ColorMode>
<scan:XResolution>${dpi}</scan:XResolution><scan:YResolution>${dpi}</scan:YResolution>
<pwg:DocumentFormat>image/jpeg</pwg:DocumentFormat>
</scan:ScanSettings>`;
}

// Runs one scan job; returns an array of JPEG Buffers (one per page).
export async function scan(s, opts) {
  const base = baseUrl(s);
  let res;
  // 503 = busy; 409 = a previous job is still open on the scanner. Wait briefly (~20s) for it to clear.
  for (let i = 0; i < 14; i++) {
    res = await http(`${base}/ScanJobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: settingsXml(opts),
    }, 15000);
    if (res.status !== 503 && res.status !== 409) break;
    await sleep(1500);
  }
  if (res.status !== 201) {
    const body = (await res.text().catch(() => '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
    throw new Error(`Scanner rejected the job (HTTP ${res.status}${body ? ': ' + body : ''}). ${res.status === 409 ? 'It stayed busy or has an unsupported setting; try Color / 300 DPI.' : ''}`);
  }
  const loc = res.headers.get('location');
  if (!loc) throw new Error('Scanner did not return a job location');
  // Some devices return absolute URLs with the wrong host; always keep the path only.
  const path = new URL(loc, base).pathname.replace(/\/$/, '');
  const jobUrl = `http://${s.host}:${s.port}${path}`;

  const pages = [];
  const maxPages = 200; // keep asking until 404 so the scanner closes the job (Canon holds it otherwise)
  try {
    while (pages.length < maxPages) {
      let r = await http(`${jobUrl}/NextDocument`, {}, 180000);
      for (let i = 0; r.status === 503 && i < 20; i++) {
        await sleep(1000);
        r = await http(`${jobUrl}/NextDocument`, {}, 180000);
      }
      if (r.status === 404 || r.status === 410) break; // no more pages
      if (!r.ok) throw new Error(`Scan failed (HTTP ${r.status})`);
      pages.push(Buffer.from(await r.arrayBuffer()));
    }
  } finally {
    http(jobUrl, { method: 'DELETE' }, 5000).catch(() => {});
  }
  if (!pages.length) throw new Error('No pages scanned. Is a document on the glass / in the feeder?');
  return pages;
}
