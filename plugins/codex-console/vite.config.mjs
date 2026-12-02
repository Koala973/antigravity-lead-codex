import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import fs from 'node:fs';
import path from 'node:path';

function inlineLogoFavicon() {
  return {
    name: 'inline-logo-favicon',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        const svg = fs.readFileSync(path.resolve('assets/logo.svg'), 'utf8');
        const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
        return html.replace('href="../assets/logo.svg"', `href="${dataUri}"`);
      },
    },
  };
}

export default defineConfig({
  root: path.resolve('ui'),
  plugins: [inlineLogoFavicon(), viteSingleFile()],
  build: {
    outDir: path.resolve('dist'),
    emptyOutDir: true,
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
    rollupOptions: {
      input: path.resolve('ui/app.html'),
    },
  },
});
