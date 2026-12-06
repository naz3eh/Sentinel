import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  transpilePackages: ['@sentinel/shared'],
  turbopack: {
    rules: {
      '*.css': {
        loaders: ['@tailwindcss/turbopack'],
        as: '*.css',
      },
      // @sentinel/shared is NodeNext TypeScript (`./x.js` imports of `./x.ts` files).
      '*.ts': {
        condition: { path: /packages\/shared\/src\// },
        loaders: [require.resolve('./loaders/shared-ts-ext.cjs')],
        as: '*.ts',
      },
    },
  },
};

export default nextConfig;
