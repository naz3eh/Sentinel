import { Suspense } from 'react';
import { Dashboard } from '@/components/dashboard';
import { Skeleton } from '@/components/ui';
import { config } from '@/lib/config';

export default function Home() {
  const testnet = config.network === 'hedera:testnet';
  return (
    <main className="mx-auto w-full max-w-6xl px-8 pt-12 pb-20">
      <header className="mb-10 flex items-end justify-between gap-6">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight text-zinc-900">Sentinel</h1>
          <p className="mt-1.5 text-base text-zinc-500">
            Paid pre-trade checks for agents trading HBAR ↔ USDC on Hedera.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span
            className={
              testnet
                ? 'rounded-md bg-amber-50 px-2 py-1 font-medium text-amber-800 ring-1 ring-amber-600/25 ring-inset'
                : 'rounded-md bg-zinc-900 px-2 py-1 font-medium text-white'
            }
          >
            {testnet ? 'Testnet' : 'Mainnet'}
          </span>
          <span className="text-zinc-400">Read-only</span>
        </div>
      </header>
      <Suspense fallback={<Skeleton rows={6} />}>
        <Dashboard />
      </Suspense>
      <footer className="mt-12 text-xs text-zinc-400">
        Amounts are shown in each token&apos;s own units and never converted. Token IDs come from a
        pinned registry, never from symbols.
      </footer>
    </main>
  );
}
