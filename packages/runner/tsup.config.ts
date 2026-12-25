import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/cli.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  // The protocol is private to this repo, so it ships inside the bundle.
  noExternal: ['@plio/protocol'],
  banner: { js: '#!/usr/bin/env node' },
});
