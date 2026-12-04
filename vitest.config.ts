import { defineConfig } from 'vitest/config';

// Each PGlite cold start takes ~4s here; the default 5s/10s limits flake under parallel files.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } });
