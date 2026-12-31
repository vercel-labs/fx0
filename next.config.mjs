import { withBotId } from 'botid/next/config'

/** @type {import('next').NextConfig} */
const nextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  serverExternalPackages: ['libfx'],
  turbopack: {
    root: import.meta.dirname,
    // class-variance-authority still imports clsx; resolve it to cn so the bundle
    // carries one class-merging implementation.
    resolveAlias: { clsx: 'cn', 'tailwind-merge': 'cn' },
  },
  // The DESIGN.md catalog is read from disk when a new chat picks one.
  outputFileTracingIncludes: { '/api/prompt': ['./lib/design-md/*.md'] },
  // libfx runs with backend: 'native' and, on Vercel, ./durable/vercel.mjs;
  // omit source maps, the local durability backend, and the WASM fallback from traces.
  outputFileTracingExcludes: {
    '/**': [
      './node_modules/libfx/durable/*.map',
      './node_modules/libfx/durable/local.mjs',
      './node_modules/libfx/fx-term.wasm',
      './node_modules/libfx/fx-core.wasm',
      './node_modules/libfx/node-wasm.js',
      './node_modules/libfx/wasm-runtime.js',
      './node_modules/libfx/wasm-terminal.js',
      './node_modules/libfx/wasm-module.js',
    ],
  },
  env: {
    NEXT_PUBLIC_FX0_FREE_PROMPTS: process.env.FX0_FREE_PROMPTS === '1' ? '1' : '0',
  },
}

export default withBotId(nextConfig)
