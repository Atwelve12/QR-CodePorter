import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const resolvePath = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  // 相对路径，保证 GitHub Pages 子路径部署后资源可用
  base: './',
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: resolvePath('./index.html'),
        pc: resolvePath('./pc.html'),
        phone: resolvePath('./phone.html'),
      },
    },
  },
  server: {
    host: true,
    port: 5173,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'server/**/*.test.mjs'],
    reporters: ['default'],
  },
});
