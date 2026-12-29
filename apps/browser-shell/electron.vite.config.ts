import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

function copyVendorSyncCorePlugin() {
  return {
    name: 'copy-vendor-sync-core',
    closeBundle() {
      const src = resolve(__dirname, 'src/main/flows/vendor/seller-sync-core.js');
      const dst = resolve(__dirname, 'out/main/flows/vendor/seller-sync-core.js');
      if (!existsSync(src)) {
        throw new Error(`Missing vendor script: ${src}`);
      }
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { force: true });

      const mktSrc = resolve(__dirname, 'src/main/flows/vendor/marketing');
      const mktDst = resolve(__dirname, 'out/main/flows/vendor/marketing');
      if (!existsSync(mktSrc)) {
        throw new Error(`Missing marketing vendor directory: ${mktSrc}`);
      }
      mkdirSync(dirname(mktDst), { recursive: true });
      cpSync(mktSrc, mktDst, { recursive: true, force: true });
    }
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@new-shopee-tools/shared-contracts'] }), copyVendorSyncCorePlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['@new-shopee-tools/shared-contracts'] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          'browser-tab': resolve(__dirname, 'src/preload/browser-tab.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    build: {
      outDir: resolve(__dirname, 'out/renderer'),
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html')
        }
      }
    }
  }
});
