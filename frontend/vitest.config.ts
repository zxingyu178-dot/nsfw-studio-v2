/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: false,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
    // 全量并行（含移动端 Gradle 构建负载）偶发慢用例；放宽单测超时，避免负载导致的假失败。
    testTimeout: 30000,
    hookTimeout: 30000,
    // 限制并发，避免大量 JSDOM + 图片卡片用例互相抢主线程造成时序抖动。
    maxWorkers: 2,
    minWorkers: 2,
  },
})
