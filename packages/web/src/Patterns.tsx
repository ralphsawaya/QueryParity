import { STATUS_LABELS, type Facets, type PatternFilters, type PatternSortKey, type PatternSummary } from '@queryparity/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { createColumnHelper, tableFeatures, useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef } from 'react';
import { api, errorText, type PatternQuery } from './api.ts';
import { PatternPanel, type TestActions } from './PatternPanel.tsx';
import { Button, cx, formatCount, Notice, plural, RiskFlag, Select, StatusBadge, StatusStrip, Toggle } from './ui.tsx';

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export interface FilterState {
  db: string;
  collection: string;
  operation: string;
  status: string;
  multiCollection: boolean;
  risk: boolean;
  search: string;
}

export const NO_FILTERS: FilterState = {
  db: '',
  collection: '',
  operation: '',
  status: '',
  multiCollection: false,
  risk: false,
  search: '',
};

export function toPatternFilters(state: FilterState): PatternFilters {
  const filters: PatternFilters = {};
  if (state.db) filters.db = state.db;
  if (state.collection) filters.collection = state.collection;
  if (state.operation) filters.operation = state.operation;
  if (state.status) filters.status = state.status;
  if (state.multiCollection) filters.multiCollection = true;
  if (state.risk) filters.risk = true;
  if (state.search.trim()) filters.search = state.search.trim();
  return filters;
}

interface FilterBarProps {
  facets: Facets | undefined;
  value: FilterState;
  onChange: (value: FilterState) => void;
  total: number | null;
  /** True when risk rules are being applied: both clusters are connected. */
  risksKnown: boolean;
}

export function FilterBar({ facets, value, onChange, total, risksKnown }: FilterBarProps) {
  const set = (patch: Partial<FilterState>) => onChange({ ...value, ...patch });
  const collections = useMemo(() => {
    const names = new Set<string>();
    for (const entry of facets?.collections ?? []) {
      if (!value.db || entry.db === value.db) names.add(entry.collection);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [facets, value.db]);
  const active = JSON.stringify(value) !== JSON.stringify(NO_FILTERS);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={value.db} onChange={(event) => set({ db: event.target.value, collection: '' })} aria-label="Filter by database">
        <option value="">All databases</option>
        {facets?.databases.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </Select>
      <Select
        value={value.collection}
        onChange={(event) => set({ collection: event.target.value })}
        aria-label="Filter by collection, joined collections included"
        title="Includes the patterns that reach the collection through $lookup, $unionWith or $graphLookup"
      >
        <option value="">All collections</option>
        {collections.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </Select>
      <Select value={value.operation} onChange={(event) => set({ operation: event.target.value })} aria-label="Filter by operation">
        <option value="">All operations</option>
        {facets?.operations.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </Select>
      <Select value={value.status} onChange={(event) => set({ status: event.target.value })} aria-label="Filter by test status">
        <option value="">Any status</option>
        {(['mismatch', 'error', 'inconclusive', 'skipped', 'match', 'untested'] as const).map((status) => (
          <option key={status} value={status}>
            {STATUS_LABELS[status]}
          </option>
        ))}
        <option value="not-replayable">Has queries not replayable</option>
      </Select>
      <Toggle checked={value.multiCollection} onChange={(multiCollection) => set({ multiCollection })}>
        Multi-collection
      </Toggle>
      {risksKnown && (
        <Toggle checked={value.risk} onChange={(risk) => set({ risk })}>
          Flagged by a risk rule
        </Toggle>
      )}
      <input
        type="search"
        value={value.search}
        onChange={(event) => set({ search: event.target.value })}
        placeholder="Search a field, stage or collection"
        aria-label="Search in the query shapes"
        className="h-8 min-w-48 flex-1 rounded-md border border-line bg-surface px-2.5 text-[13px] placeholder:text-ink-3 hover:border-ink-3"
        style={{ maxWidth: 320 }}
      />
      {active && (
        <Button kind="ghost" size="sm" onClick={() => onChange(NO_FILTERS)}>
          Clear filters
        </Button>
      )}
      <span className="num ml-auto text-[13px] text-ink-2" aria-live="polite">
        {total === null ? '' : plural(total, 'pattern')}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pattern table
// ---------------------------------------------------------------------------

export interface PatternSort {
  key: PatternSortKey;
  descending: boolean;
}

const features = tableFeatures({});
const helper = createColumnHelper<typeof features, PatternSummary>();

const ROW_HEIGHT = 54;
const GRID = '14px minmax(300px, 2.4fr) 108px 96px 96px minmax(230px, 1fr) 44px 64px';
const MIN_WIDTH = 1080;

const OPERATION_NOTE: Partial<Record<string, string>> = {
  update: 'Replayed as a read of the documents its filter selects',
  delete: 'Replayed as a read of the documents its filter selects',
  findAndModify: 'Replayed as a read of the document its filter and sort select',
};

function HeaderCell(props: { label: string; sortKey?: PatternSortKey; sort: PatternSort; onSort: (key: PatternSortKey) => void; align?: 'right' }) {
  if (!props.sortKey) return <span className="eyebrow text-ink-3">{props.label}</span>;
  const key = props.sortKey;
  const active = props.sort.key === key;
  return (
    <button
      type="button"
      onClick={() => props.onSort(key)}
      className={cx('eyebrow flex w-full items-center gap-1 hover:text-ink', active ? 'text-ink' : 'text-ink-3', props.align === 'right' && 'flex-row-reverse')}
      aria-label={`Sort by ${props.label.toLowerCase()}${active ? (props.sort.descending ? ', currently descending' : ', currently ascending') : ''}`}
    >
      {props.label}
      <svg viewBox="0 0 8 10" className={cx('h-2.5 w-2 shrink-0', active ? 'opacity-100' : 'opacity-0')} aria-hidden>
        <path d={props.sort.descending ? 'M1 3.5L4 7L7 3.5' : 'M1 6.5L4 3L7 6.5'} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

function shortNamespace(namespace: string, db: string): string {
  return namespace.startsWith(`${db}.`) ? namespace.slice(db.length + 1) : namespace;
}

interface PatternTableProps {
  uploadId: number;
  filters: PatternFilters;
  sort: PatternSort;
  onSort: (sort: PatternSort) => void;
  expanded: number | null;
  onExpand: (id: number | null) => void;
  actions: TestActions;
  onTotal: (total: number | null) => void;
  filtered: boolean;
  onClearFilters: () => void;
}

export function PatternTable(props: PatternTableProps) {
  const { uploadId, filters, sort, expanded, actions } = props;
  const query: PatternQuery = { filters, sort: sort.key, descending: sort.descending };
  const pages = useInfiniteQuery({
    queryKey: ['patterns', uploadId, query],
    queryFn: ({ pageParam }) => api.patterns(uploadId, query, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return next < last.total ? next : undefined;
    },
    placeholderData: keepPreviousData,
  });
  const data = useMemo(() => pages.data?.pages.flatMap((page) => page.items) ?? [], [pages.data]);
  const total = pages.data?.pages[0]?.total ?? null;
  const { onTotal } = props;
  useEffect(() => onTotal(total), [total, onTotal]);

  const onSort = (key: PatternSortKey) =>
    props.onSort(sort.key === key ? { key, descending: !sort.descending } : { key, descending: key !== 'namespace' && key !== 'operation' });

  const columns = useMemo(
    () =>
      helper.columns([
        helper.display({
          id: 'expand',
          header: () => <span className="sr-only">Expand</span>,
          cell: ({ row }) => (
            <svg viewBox="0 0 10 10" className={cx('h-2.5 w-2.5 text-ink-3 transition-transform', expanded === row.original.id && 'rotate-90 text-ink')} aria-hidden>
              <path d="M3 1.5L7 5L3 8.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ),
        }),
        helper.accessor('namespace', {
          header: () => <HeaderCell label="Namespace" sortKey="namespace" sort={sort} onSort={onSort} />,
          cell: ({ row }) => {
            const pattern = row.original;
            const joined = pattern.collections.slice(1);
            return (
              <span className="block min-w-0">
              <span className="flex min-w-0 items-center gap-2">
                <span className="mono min-w-0 shrink truncate text-[13px]" title={pattern.namespace}>
                  <span className="text-ink-3">{pattern.db}.</span>
                  <span className="font-semibold">{pattern.collection}</span>
                </span>
                {joined.length > 0 && (
                  <span className="flex min-w-0 shrink-[2] items-center gap-1" title={`Also reads ${joined.join(', ')}`}>
                    <svg viewBox="0 0 12 10" className="h-2.5 w-3 shrink-0 text-ink-3" aria-hidden>
                      <path d="M1 5h9M7 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {joined.slice(0, 2).map((name) => (
                      <span key={name} className="mono min-w-0 truncate rounded-[4px] border border-line bg-surface px-1.5 text-[11.5px] leading-[18px] text-ink-2">
                        {shortNamespace(name, pattern.db)}
                      </span>
                    ))}
                    {joined.length > 2 && <span className="num shrink-0 text-[11.5px] text-ink-3">+{joined.length - 2}</span>}
                  </span>
                )}
              </span>
              {pattern.preview && <span className="mono mt-0.5 block truncate text-[11.5px] text-ink-3">{pattern.preview}</span>}
              </span>
            );
          },
        }),
        helper.accessor('operation', {
          header: () => <HeaderCell label="Operation" sortKey="operation" sort={sort} onSort={onSort} />,
          cell: (info) => (
            <span className="mono text-[12.5px]" title={OPERATION_NOTE[info.getValue()]}>
              {info.getValue()}
            </span>
          ),
        }),
        helper.accessor('executions', {
          header: () => <HeaderCell label="Executions" sortKey="executions" sort={sort} onSort={onSort} align="right" />,
          cell: (info) => <span className="num block text-right">{formatCount(info.getValue())}</span>,
        }),
        helper.accessor('valueSetCount', {
          header: () => <HeaderCell label="Value sets" sortKey="valueSets" sort={sort} onSort={onSort} align="right" />,
          cell: ({ row }) => (
            <span
              className="num block text-right"
              title={row.original.notReplayableCount > 0 ? `${formatCount(row.original.notReplayableCount)} not replayable` : undefined}
            >
              {formatCount(row.original.valueSetCount)}
              {row.original.notReplayableCount > 0 && <span className="text-ink-3">*</span>}
            </span>
          ),
        }),
        helper.display({
          id: 'status',
          header: () => <HeaderCell label="Status" sortKey="status" sort={sort} onSort={onSort} />,
          cell: ({ row }) => {
            const pattern = row.original;
            return (
              <span className="flex items-center gap-2.5">
                <span className="w-[112px] shrink-0">
                  <StatusBadge status={pattern.status} />
                </span>
                {pattern.testedCount > 0 && (
                  <span className="min-w-0 flex-1">
                    <StatusStrip counts={pattern.statusCounts} total={pattern.valueSetCount} />
                    <span className="num mt-0.5 block truncate text-[11px] leading-none text-ink-3">
                      {formatCount(pattern.testedCount)} of {formatCount(pattern.valueSetCount)} tested
                    </span>
                  </span>
                )}
              </span>
            );
          },
        }),
        helper.display({
          id: 'risk',
          header: () => <HeaderCell label="Risk" sortKey="risk" sort={sort} onSort={onSort} />,
          cell: ({ row }) => {
            const risks = row.original.risks;
            const first = risks[0];
            if (!first) return null;
            return (
              <span className="flex items-center gap-1" title={risks.map((risk) => `${risk.title} (changed in ${risk.ruleSetVersion})`).join('\n')}>
                <RiskFlag severity={first.severity} />
                {risks.length > 1 && <span className="num text-[12px] text-ink-2">{risks.length}</span>}
              </span>
            );
          },
        }),
        helper.display({
          id: 'actions',
          header: () => <span className="sr-only">Actions</span>,
          cell: ({ row }) => {
            const pattern = row.original;
            const replayable = pattern.valueSetCount - pattern.notReplayableCount;
            return (
              <Button
                size="sm"
                disabled={actions.blocked !== null || replayable === 0}
                title={actions.blocked ?? (replayable === 0 ? 'No value set of this pattern can be replayed' : `Test the ${plural(replayable, 'value set')} of this pattern`)}
                onClick={(event) => {
                  event.stopPropagation();
                  actions.start({ type: 'pattern', patternId: pattern.id });
                }}
              >
                Test
              </Button>
            );
          },
        }),
      ]),
    // `onSort` only depends on `sort`, which is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sort, expanded, actions.blocked, actions.start],
  );

  const table = useTable({ features, columns, data, getRowId: (row) => String(row.id) });
  const rows = table.getRowModel().rows;

  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => rows[index]?.id ?? index,
    overscan: 8,
  });
  const items = virtualizer.getVirtualItems();
  const lastIndex = items.length > 0 ? (items[items.length - 1]?.index ?? 0) : 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = pages;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && lastIndex >= rows.length - 30) void fetchNextPage();
  }, [lastIndex, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  // Bring a pattern that was just opened to the top, so its detail is in view.
  const expandedIndex = expanded === null ? -1 : rows.findIndex((row) => row.original.id === expanded);
  const shownFor = useRef<number | null>(null);
  useEffect(() => {
    if (expanded === null) {
      shownFor.current = null;
      return;
    }
    if (expandedIndex === -1 || shownFor.current === expanded) return;
    shownFor.current = expanded;
    const frame = window.requestAnimationFrame(() => virtualizer.scrollToIndex(expandedIndex, { align: 'start' }));
    return () => window.cancelAnimationFrame(frame);
  }, [expanded, expandedIndex, virtualizer]);

  if (pages.isError) return <Notice tone="error">{errorText(pages.error)}</Notice>;

  return (
    <div ref={scroller} className="scroll-thin flex-1 overflow-auto rounded-xl border border-line bg-surface max-lg:h-[78vh] max-lg:flex-none lg:min-h-0">
      <div style={{ minWidth: MIN_WIDTH }}>
        <div role="row" className="sticky top-0 z-20 grid h-9 items-center gap-x-4 border-b border-line bg-surface px-4" style={{ gridTemplateColumns: GRID }}>
          {table.getHeaderGroups()[0]?.headers.map((header) => (
            <div key={header.id} role="columnheader" className="min-w-0">
              <table.FlexRender header={header} />
            </div>
          ))}
        </div>

        {rows.length === 0 ? (
          <div className="px-4 py-14 text-center">
            {pages.isPending ? (
              <p className="text-ink-3">Loading patterns…</p>
            ) : props.filtered ? (
              <>
                <p className="display text-[16px]">No pattern matches these filters</p>
                <p className="mt-1 text-[13.5px] text-ink-2">Loosen a filter, or clear them all to see every pattern of this log.</p>
                <Button className="mt-4" onClick={props.onClearFilters}>
                  Clear filters
                </Button>
              </>
            ) : (
              <>
                <p className="display text-[16px]">No application query in this log</p>
                <p className="mx-auto mt-1 max-w-xl text-[13.5px] text-ink-2">
                  Atlas only logs operations slower than the slow query threshold (100 ms by default). To capture every
                  query for a while, lower the threshold on the cluster with{' '}
                  <span className="mono rounded bg-sunk px-1">db.setProfilingLevel(0, {'{'} slowms: 0 {'}'})</span>, let
                  the application run, then download the log again.
                </p>
              </>
            )}
          </div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {items.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              const pattern = row.original;
              const open = expanded === pattern.id;
              return (
                <div
                  key={row.id}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className={cx('absolute left-0 w-full border-b border-line-2', open && 'z-10 border-b-line shadow-[0_1px_0_0_var(--color-line)]')}
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  <div
                    role="row"
                    tabIndex={0}
                    aria-expanded={open}
                    onClick={() => props.onExpand(open ? null : pattern.id)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        props.onExpand(open ? null : pattern.id);
                      }
                    }}
                    className={cx('grid cursor-pointer items-center gap-x-4 px-4 hover:bg-[#f7f9fb]', open && 'bg-[#f1f4f8] hover:bg-[#f1f4f8]')}
                    style={{ gridTemplateColumns: GRID, height: ROW_HEIGHT }}
                  >
                    {row.getAllCells().map((cell) => (
                      <div key={cell.id} role="cell" className="min-w-0">
                        <table.FlexRender cell={cell} />
                      </div>
                    ))}
                  </div>
                  {open && <PatternPanel patternId={pattern.id} actions={actions} />}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
