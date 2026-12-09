// Emits /nexus-map.json - the Nexus Map (What's New > Map, Neil 12/09/2026) -
// on every build, read from the checkout the build was cut from (read.mjs).
// That is what makes the map "of this site": dev redraws after each merge,
// production on each release, a pull request's preview shows its own.
//
// `vite` dev serve answers the same address by reading the working tree, so a
// laptop sees the map of the code on that laptop.
//
// The map is a nicety: a reader that throws must never fail a release. The
// file is then simply not there and the tab says so; read.test.mjs runs the
// reader on the real repository in CI, which is where a break is caught.
import { resolve } from 'node:path';
import { readNexusMap } from './read.mjs';

export const NEXUS_MAP_FILE = 'nexus-map.json';

export function nexusMapPlugin({ root, buildId = 'dev', builtAt = new Date().toISOString() } = {}) {
  const repoRoot = resolve(root, '..');
  const branch = process.env.CF_PAGES_BRANCH || process.env.GITHUB_REF_NAME || '';
  const make = (at = builtAt) => `${JSON.stringify(readNexusMap({ repoRoot, buildId, builtAt: at, branch }))}\n`;
  return {
    name: 'nexus-map',
    generateBundle() {
      try {
        this.emitFile({ type: 'asset', fileName: NEXUS_MAP_FILE, source: make() });
      } catch (err) {
        this.warn(`The Nexus Map was not drawn for this build: ${err?.message || err}`);
      }
    },
    configureServer(server) {
      server.middlewares.use(`/${NEXUS_MAP_FILE}`, (_req, res) => {
        try {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(make(new Date().toISOString()));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err?.message || err) }));
        }
      });
    },
  };
}
