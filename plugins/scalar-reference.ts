import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

export const scalarReferenceAsset = (bundle: string): Plugin => ({
  name: 'scalar-reference-asset',
  apply: 'build',
  buildStart() {
    // The URL is imported only by a server route, so the client build must emit it.
    if (!this.environment.config.build.ssr) {
      this.emitFile({
        type: 'asset',
        name: path.basename(bundle),
        source: readFileSync(bundle)
      });
    }
  }
});
