import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  base: './', // стенд живёт в поддомене, но относительные пути безопаснее при любом размещении
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
