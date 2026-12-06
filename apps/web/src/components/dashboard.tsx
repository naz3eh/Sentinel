'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { hashscanTopicUrl, type ReadTopicEventsResult } from '@sentinel/shared/mirror';
import { config } from '@/lib/config';
import { loadErrorMessage, loadTopicEvents, READ_LIMIT, type DataSource } from '@/lib/events';
import { BooksBody } from './books';
import { DecisionsBody } from './decisions';
import { DiscoverBody } from './discover';
import { Badge, Button, Panel, ViewRaw } from './ui';

const POLL_MS = 15_000;

function useTopic(source: DataSource) {
  const [data, setData] = useState<ReadTopicEventsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await loadTopicEvents(source);
      setData(result);
      setError(null);
      setUpdatedAt(new Date().toISOString().slice(11, 19));
    } catch (err) {
      setError(loadErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [source]);

  useEffect(() => {
    // Fetch on mount, then poll the mirror (live data only) while the tab is visible.
    const first = setTimeout(() => void load(), 0);
    const timer =
      source === 'live'
        ? setInterval(() => {
            if (document.visibilityState === 'visible') void load();
          }, POLL_MS)
        : undefined;
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  }, [load, source]);

  return { data, loading, error, updatedAt, reload: load };
}

function SourceStrip({
  source,
  data,
  loading,
  error,
  updatedAt,
  reload,
}: ReturnType<typeof useTopic> & { source: DataSource }) {
  const invalid = data?.invalid ?? [];
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-200 bg-white px-5 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-600">
        {source === 'fixtures' ? (
          <Badge tone="amber">Example data</Badge>
        ) : (
          <Badge tone="green">Live</Badge>
        )}
        <span>
          {source === 'fixtures' ? 'Fixture events, not on-chain' : 'Hedera mirror node, HCS topic'}{' '}
          <a
            className="font-mono text-[13px] text-indigo-600 hover:text-indigo-800"
            href={hashscanTopicUrl(config.network, config.topicId)}
            target="_blank"
            rel="noreferrer"
          >
            {config.topicId} ↗
          </a>
        </span>
        {data ? (
          <span className="tabular-nums">
            · {data.events.length} event{data.events.length === 1 ? '' : 's'}
            {data.events.length >= READ_LIMIT ? ` (latest ${READ_LIMIT})` : ''}
          </span>
        ) : null}
        {invalid.length ? (
          <span className="flex items-center gap-2">
            · {invalid.length} unreadable message{invalid.length === 1 ? '' : 's'} skipped
            <ViewRaw data={invalid} label="view raw" />
          </span>
        ) : null}
        {error && data ? <span className="text-red-700">· Last refresh failed: {error}</span> : null}
      </div>
      <div className="flex items-center gap-3">
        {updatedAt ? <span className="text-xs text-zinc-400 tabular-nums">Updated {updatedAt} UTC</span> : null}
        <Button onClick={() => void reload()} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
    </div>
  );
}

export function Dashboard() {
  const params = useSearchParams();
  const source: DataSource =
    config.fixturesAllowed && params.get('fixtures') === '1' ? 'fixtures' : 'live';
  const topic = useTopic(source);
  const events = topic.data?.events ?? null;

  return (
    <div className="space-y-6">
      {source === 'fixtures' ? (
        <div
          role="status"
          className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-3 text-sm font-medium text-amber-900"
        >
          EXAMPLE DATA. These events are fixtures for testing and screenshots. None of them are on
          Hedera. Remove <span className="font-mono">?fixtures=1</span> for live data.
        </div>
      ) : null}

      <Panel
        id="discover"
        eyebrow="Discover"
        title="Find Sentinel and try a check"
        description="Look the service up by its name, then run a pre-trade check on HBAR ↔ USDC."
      >
        <DiscoverBody />
      </Panel>

      <SourceStrip source={source} {...topic} />

      <Panel
        id="decisions"
        eyebrow="Decisions"
        title="What the treasury agent decided"
        description="Every check the agent acted on, newest first, read from Hedera Consensus Service. Refusals never move funds."
      >
        <DecisionsBody events={events} loading={topic.loading} error={topic.error} />
      </Panel>

      <Panel
        id="books"
        eyebrow="Books"
        title="Sales, costs and results"
        description="Outside sales, paid inputs and fees, each in its own units. Team and test traffic is kept apart and never counts as revenue."
      >
        <BooksBody events={events} loading={topic.loading} error={topic.error} />
      </Panel>
    </div>
  );
}
