import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? (f === 'node_modules' || f === '__pycache__' ? [] : walk(p)) : [p]; });
const shipped = [...walk('src'), ...walk('server').filter((f) => !f.includes('/tests/')), ...walk('public'), ...(existsSync('dist') ? walk('dist') : []), '.env.example', 'server/.env.example'].filter(existsSync);

describe('secrets & logging hygiene', () => {
  it('no NVIDIA-style key literal in shipped source or dist', () => {
    for (const f of shipped) expect(readFileSync(f, 'utf8'), f).not.toMatch(/nvapi-[A-Za-z0-9_-]{20,}/);
  });
  it('server/.env is not part of the project tree', () => { expect(existsSync('server/.env')).toBe(false); });
  it('.env.example only has placeholders for secrets', () => {
    const t = readFileSync('server/.env.example', 'utf8'); expect(t).not.toMatch(/^\s*NVIDIA_API_KEY\s*=\s*\S+/m);
  });
  it('server never logs request headers, bodies or keys', () => {
    for (const f of walk('server/src')) for (const line of readFileSync(f, 'utf8').split('\n')) if (/console\.(log|error|warn|info|debug)/.test(line)) expect(line, `${f}: ${line}`).not.toMatch(/headers|apiKey|x-mm-key|body|Authorization/i);
  });
  it('the key is only ever put in the Authorization header of NVIDIA requests', () => {
    const t = readFileSync('server/src/providers/nvidia.ts', 'utf8');
    expect([...t.matchAll(/this\.apiKey/g)].length).toBeLessThanOrEqual(3); expect(t).toMatch(/Authorization: `Bearer \$\{this\.apiKey\}`/);
  });
  it('the extension may only talk to the local backend (no remote host permissions, no NVIDIA host from the browser)', () => {
    const m = JSON.parse(readFileSync('public/manifest.json', 'utf8')); expect(m.host_permissions.every((h: string) => /^http:\/\/(localhost|127\.0\.0\.1):8787\//.test(h))).toBe(true);
    for (const f of walk('src')) expect(readFileSync(f, 'utf8'), f).not.toMatch(/integrate\.api\.nvidia\.com/);
  });
});
