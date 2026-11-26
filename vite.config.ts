import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const src = fileURLToPath(new URL('./src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: '~', replacement: src },
      // The CommonJS build, which Node loads too: its ES build does not run in Node.
      // src/Infrastructure/Shared/HarnessSelector/recurrence.ts reads it through `default`.
      { find: /^rrule$/, replacement: 'rrule/dist/es5/rrule.js' },
    ],
  },
  // Bundle every dependency, so the package installs with no dependency resolution.
  ssr: {
    noExternal: true,
  },
  build: {
    ssr: 'src/cli.ts',
    outDir: 'dist',
    emptyOutDir: true,
    target: 'node24',
    minify: false,
    rolldownOptions: {
      output: {
        entryFileNames: 'rippls.js',
        banner: '#!/usr/bin/env node',
      },
    },
  },
});
