import { defineConfig } from 'eslint/config'
import tseslint from '@electron-toolkit/eslint-config-ts'
import eslintConfigPrettier from '@electron-toolkit/eslint-config-prettier'
import eslintPluginReact from 'eslint-plugin-react'
import eslintPluginReactHooks from 'eslint-plugin-react-hooks'
import eslintPluginReactRefresh from 'eslint-plugin-react-refresh'

export default defineConfig(
  // 冒烟测试的构建产物（rolldown 打包出的 CJS）不参与 lint
  {
    ignores: [
      '**/node_modules',
      '**/dist',
      '**/out',
      '**/.mcp-smoke',
      '**/.theme-smoke',
      '**/.image-smoke',
      '**/.question-smoke',
      '**/.compaction-smoke',
      '**/.subagent-smoke',
      '**/.browser-smoke',
      '**/.memory-smoke',
      '**/.terminal-smoke',
      '**/.skill-smoke'
    ]
  },
  tseslint.configs.recommended,
  eslintPluginReact.configs.flat.recommended,
  eslintPluginReact.configs.flat['jsx-runtime'],
  {
    settings: {
      react: {
        version: 'detect'
      }
    }
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': eslintPluginReactHooks,
      'react-refresh': eslintPluginReactRefresh
    },
    rules: {
      ...eslintPluginReactHooks.configs.recommended.rules,
      ...eslintPluginReactRefresh.configs.vite.rules
    }
  },
  {
    // shadcn/ui 生成的组件保持上游写法：其函数不显式标注返回类型，Button 还会与变体常量同文件导出
    files: ['src/renderer/src/components/ui/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      'react-refresh/only-export-components': 'off'
    }
  },
  {
    // Node 构建脚本是纯 JavaScript，无法标注 TypeScript 返回类型
    files: ['scripts/**/*.mjs'],
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off'
    }
  },
  eslintConfigPrettier
)
