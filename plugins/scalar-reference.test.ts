import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { build, type InlineConfig } from 'vite';
import { scalarReferenceAsset } from './scalar-reference';

test('emits the server-only asset for clients with matching content fingerprints', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'scalar-reference-'));
  const bundle = path.join(root, 'standalone.js');
  try {
    await writeFile(path.join(root, 'client.js'), 'export const client = true;');
    await writeFile(
      path.join(root, 'server.js'),
      "import url from './standalone.js?url'; export default url;"
    );

    const buildAsset = async (content: string) => {
      await writeFile(bundle, content);
      const options = (ssr: boolean): InlineConfig => ({
        configFile: false,
        root,
        base: '/subpath/',
        logLevel: 'silent',
        plugins: [scalarReferenceAsset(bundle)],
        build: {
          write: false,
          assetsInlineLimit: 0,
          ssr: ssr ? path.join(root, 'server.js') : false,
          rollupOptions: {
            input: path.join(root, ssr ? 'server.js' : 'client.js'),
            output: { assetFileNames: 'assets/[name].[hash][extname]' }
          }
        }
      });

      const client = await build(options(false));
      const server = await build(options(true));
      assert(!Array.isArray(client) && 'output' in client);
      assert(!Array.isArray(server) && 'output' in server);
      const asset = client.output.find((item) => item.type === 'asset');
      const chunk = server.output.find((item) => item.type === 'chunk');
      assert(asset && chunk);
      assert.equal(Buffer.from(asset.source).toString(), content);
      assert(chunk.code.includes(`/subpath/${asset.fileName}`));
      return asset.fileName;
    };

    const first = await buildAsset('globalThis.scalar = 1;');
    const second = await buildAsset('globalThis.scalar = 2;');
    assert.notEqual(first, second);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
