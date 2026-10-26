/**
 * Chrome Web Store extension installer for Sandbox Mode — no developer
 * account required. Downloads the CRX from Google's update service (the same
 * endpoint Chrome itself uses) and unpacks it into a plain extension folder
 * that `--load-extension` accepts.
 *
 * Pure Node: fetch with manual redirects, CRX2/CRX3 header stripping, and a
 * minimal ZIP reader (central directory + zlib.inflateRaw) — no dependencies.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

/** A realistic modern Chrome version — Google rejects requests from ancient ones. */
const PROD_VERSION = '140.0.0.0';

export function extensionIdFrom(input: string): string | null {
  const s = input.trim();
  if (/^[a-p]{32}$/i.test(s)) {
    return s.toLowerCase();
  }
  // https://chromewebstore.google.com/detail/<name>/<id>  or  .../detail/<id>
  const m = s.match(/\/detail\/(?:[^/?#]+\/)?([a-p]{32})(?:[/?#]|$)/i) ?? s.match(/\b([a-p]{32})\b/i);
  return m ? m[1].toLowerCase() : null;
}

function crxUrl(id: string): string {
  const x = encodeURIComponent(`id=${id}&installsource=ondemand&uc`);
  return `https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx2,crx3&prodversion=${PROD_VERSION}&prodchannel=stable&os=win&arch=x64&x=${x}`;
}

async function fetchFollowingRedirects(url: string, maxHops = 6): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetch(current, { redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (loc) {
        current = new URL(loc, current).href;
        continue;
      }
    }
    if (!res.ok) {
      throw new Error(`Web Store download failed (HTTP ${res.status}). The extension may not exist or may not be downloadable.`);
    }
    return res;
  }
  throw new Error('Too many redirects downloading the CRX.');
}

/** Strip the CRX container, returning the raw ZIP payload. */
function crxToZip(buf: Buffer): Buffer {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'Cr24') {
    throw new Error('Downloaded file is not a CRX (the extension may not be publicly downloadable).');
  }
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    return buf.subarray(12 + headerLen);
  }
  if (version === 2) {
    const pubkeyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    return buf.subarray(16 + pubkeyLen + sigLen);
  }
  throw new Error(`Unsupported CRX version ${version}.`);
}

/** Minimal ZIP extractor (central directory based; deflate + stored entries). */
export function unzipTo(zip: Buffer, dest: string): string[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_558); i--) {
    if (zip.readUInt32LE(i) === 0x0605_4b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error('Invalid ZIP payload (no end-of-central-directory record).');
  }
  const count = zip.readUInt16LE(eocd + 10);
  let ptr = zip.readUInt32LE(eocd + 16);
  const written: string[] = [];
  for (let n = 0; n < count; n++) {
    if (ptr + 46 > zip.length || zip.readUInt32LE(ptr) !== 0x0201_4b50) {
      throw new Error('Invalid ZIP central directory.');
    }
    const method = zip.readUInt16LE(ptr + 10);
    const compSize = zip.readUInt32LE(ptr + 20);
    const nameLen = zip.readUInt16LE(ptr + 28);
    const extraLen = zip.readUInt16LE(ptr + 30);
    const commentLen = zip.readUInt16LE(ptr + 32);
    const localOff = zip.readUInt32LE(ptr + 42);
    const name = zip.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) {
      continue;
    }
    if (zip.readUInt32LE(localOff) !== 0x0403_4b50) {
      throw new Error(`Invalid ZIP local header for ${name}.`);
    }
    const lNameLen = zip.readUInt16LE(localOff + 26);
    const lExtraLen = zip.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = zip.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    // sanitize: no absolute paths / traversal
    const rel = path.normalize(name).replace(/^(\.\.(?:[\\/]|$))+/, '');
    if (!rel || rel.startsWith('..')) {
      continue;
    }
    const out = path.join(dest, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
    written.push(rel);
  }
  return written;
}

export interface InstalledExtension {
  id: string;
  dir: string;
  name: string;
  version: string;
  files: number;
}

/**
 * Download and unpack a Web Store extension into `<destRoot>/<id>`.
 * Refuses to re-download if the folder already has a manifest.
 */
export async function installWebStoreExtension(input: string, destRoot: string): Promise<InstalledExtension> {
  const id = extensionIdFrom(input);
  if (!id) {
    throw new Error('Not a Chrome Web Store URL or 32-character extension ID.');
  }
  const dir = path.join(destRoot, id);
  const manifestPath = path.join(dir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const m = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
    return { id, dir, name: m.name ?? id, version: m.version ?? '0', files: -1 };
  }
  fs.mkdirSync(dir, { recursive: true });

  const res = await fetchFollowingRedirects(crxUrl(id));
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = crxToZip(buf);
  const files = unzipTo(zip, dir);
  if (!fs.existsSync(manifestPath)) {
    throw new Error('CRX unpacked but no manifest.json found — not a loadable extension.');
  }
  const m = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  return { id, dir, name: m.name ?? id, version: m.version ?? '0', files: files.length };
}
