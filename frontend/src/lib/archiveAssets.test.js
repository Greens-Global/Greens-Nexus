// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The R2 archive's upload (12/28/2026): one Cloudflare 5xx ended the job with
// 461 of 594 files unsent. Run against a pretend wrangler.
const SCRIPT = resolve(__dirname, '../../scripts/archive-assets.sh');

function run(names, wrangler) {
  const dir = mkdtempSync(join(tmpdir(), 'arch-'));
  const assets = join(dir, 'assets');
  mkdirSync(assets);
  names.forEach(n => writeFileSync(join(assets, n), 'x'));
  const bin = join(dir, 'wrangler');
  writeFileSync(bin, `#!/usr/bin/env bash\nLOG="${dir}/log"\nkey="$4"\n${wrangler}\necho "$key $*" >> "$LOG"\n`);
  chmodSync(bin, 0o755);
  let code = 0, out;
  try {
    out = execFileSync('bash', [SCRIPT, assets], { encoding: 'utf8', env: { ...process.env, BUCKET: 'b', WRANGLER: bin, ARCHIVE_WAIT: '0', ARCHIVE_TRIES: '3' } });
  } catch (e) { code = e.status; out = `${e.stdout}`; }
  let log = '';
  try { log = readFileSync(join(dir, 'log'), 'utf8'); } catch { /* nothing went */ }
  return { code, out, log };
}

describe('archive-assets.sh', () => {
  it('tries a file again when Cloudflare fails once, and keeps its content type', () => {
    const { code, out, log } = run(['a.js', 'b.css', 'c d.woff2'], 'if [ "$key" = "b/assets/b.css" ] && [ ! -e "$LOG.once" ]; then touch "$LOG.once"; echo "520: error" >&2; exit 1; fi');
    expect(code).toBe(0);
    expect(out).toContain('archived 3 asset(s) to b');
    expect(log).toMatch(/b\/assets\/a\.js .*application\/javascript/);
    expect(log).toMatch(/b\/assets\/b\.css .*text\/css/);
    expect(log).toMatch(/b\/assets\/c d\.woff2 .*font\/woff2/);
  });

  it('a file that never goes is named, the rest still go, and the job fails', () => {
    const { code, out, log } = run(['a.js', 'b.js', 'c.js'], 'if [ "$key" = "b/assets/a.js" ]; then echo "error 503" >&2; exit 1; fi');
    expect(code).toBe(1);
    expect(out).toContain('::error::not archived after 3 tries: assets/a.js');
    expect(log).toContain('b/assets/b.js');
    expect(log).toContain('b/assets/c.js');
  });

  it('stops when nothing goes: Cloudflare is down, not busy', () => {
    const names = Array.from({ length: 40 }, (_, i) => `f${10 + i}.js`);
    const { code, out } = run(names, 'echo "error 503" >&2; exit 1');
    expect(code).toBe(1);
    expect(out.match(/not archived after/g).length).toBeLessThan(20);
  });

  it('nothing built is an error, never a quiet success', () => {
    expect(run([], '').code).toBe(1);
  });
});
