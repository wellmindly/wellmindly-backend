/**
 * Checks every `website` URL in prisma/data/hotlines.json and prints a report.
 *
 *   npx ts-node scripts/check-hotline-links.ts          # report only
 *   npx ts-node scripts/check-hotline-links.ts --json   # machine-readable
 *
 * Network access only; no database, no new dependencies (Node fetch).
 * Exit code 1 if any link is DEAD, so it can run on a schedule.
 *
 * Status:
 *   OK          2xx/3xx at the final URL
 *   REDIRECTED  OK, but the final URL differs from the stored one (update it)
 *   UNVERIFIED  403/429 (bot blocking) - not evidence the site is down
 *   DEAD        DNS failure, connection error, timeout or 5xx on two tries in a row
 *               (also 404/410, which are reported as DEAD after two tries)
 *
 * Phone numbers are never touched by this script.
 */
import fs from 'fs';
import path from 'path';

const FILE = path.resolve(__dirname, '../prisma/data/hotlines.json');
const TIMEOUT_MS = 20000;
const UA = 'Mozilla/5.0 (compatible; WellmindlyLinkCheck/1.0)';

type Status = 'OK' | 'REDIRECTED' | 'UNVERIFIED' | 'DEAD';
interface Result {
  country: string;
  name: string;
  phone: string;
  url: string;
  status: Status;
  detail: string;
  finalUrl?: string;
}

async function probe(url: string): Promise<{ code: number; finalUrl: string } | { error: string }> {
  for (const method of ['HEAD', 'GET']) {
    try {
      const res = await fetch(url, {
        method,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': UA, accept: 'text/html,*/*' },
      });
      // Some servers reject HEAD; retry with GET.
      if (method === 'HEAD' && res.status >= 400) continue;
      return { code: res.status, finalUrl: res.url };
    } catch (e) {
      if (method === 'GET') {
        const err = e as { name?: string; message?: string; cause?: { code?: string } };
        return { error: err.cause?.code || err.name || err.message || 'error' };
      }
    }
  }
  return { error: 'error' };
}

async function check(url: string): Promise<Pick<Result, 'status' | 'detail' | 'finalUrl'>> {
  let last = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await probe(url);
    if ('error' in r) {
      last = r.error;
      continue;
    }
    if (r.code === 403 || r.code === 429) {
      return { status: 'UNVERIFIED', detail: String(r.code), finalUrl: r.finalUrl };
    }
    if (r.code < 400) {
      const same = r.finalUrl.replace(/\/$/, '') === url.replace(/\/$/, '');
      return { status: same ? 'OK' : 'REDIRECTED', detail: String(r.code), finalUrl: r.finalUrl };
    }
    last = String(r.code);
  }
  return { status: 'DEAD', detail: last };
}

async function main() {
  const json = process.argv.includes('--json');
  const list = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Array<Record<string, string>>;
  const todo = list.filter((h) => h.website && h.website.trim());
  const results: Result[] = new Array(todo.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < todo.length) {
        const i = next++;
        const h = todo[i];
        const url = h.website.trim();
        results[i] = {
          country: h.country,
          name: h.name,
          phone: h.phone || 'Online Support',
          url,
          ...(await check(url)),
        };
      }
    })
  );

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    const counts: Record<string, number> = {};
    for (const r of results) {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.status !== 'OK') {
        console.log(
          `${r.status.padEnd(10)} ${r.detail.padEnd(14)} [${r.country}] ${r.name} | ${r.url}` +
            (r.status === 'REDIRECTED' ? ` -> ${r.finalUrl}` : '') +
            (r.status === 'DEAD' && r.phone === 'Online Support' ? '  (NO PHONE)' : '')
        );
      }
    }
    console.log(`\nChecked ${results.length}:`, counts);
  }
  process.exit(results.some((r) => r.status === 'DEAD') ? 1 : 0);
}

main();
