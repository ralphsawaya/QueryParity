import { formatScalar, formatShell, type Json, type ParamMeta, type PatternDetail, type PatternRisk, type RunScope, type ValueSetRow } from '@queryparity/shared';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { createColumnHelper, tableFeatures, useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorText, type ValueSetQuery } from './api.ts';
import { ValueInspector } from './Dialogs.tsx';
import { useDebounced } from './live.ts';
import { RelationDiagram } from './RelationDiagram.tsx';
import type { ResultTarget } from './ResultPanel.tsx';
import { Button, cx, formatCount, formatDateTime, Notice, plural, RiskFlag, Select, severityTextClass, StatusBadge, Toggle } from './ui.tsx';
import { ParamChip, paramChipLabel, ShapeView, ValueCell } from './value.tsx';

export interface TestActions {
  /** Why a comparison cannot be started right now, if it cannot. */
  blocked: string | null;
  start: (scope: RunScope) => void;
  openResult: (target: ResultTarget) => void;
}

// ---------------------------------------------------------------------------
// Value sets
// ---------------------------------------------------------------------------

const features = tableFeatures({});
const helper = createColumnHelper<typeof features, ValueSetRow>();

const ROW_HEIGHT = 36;
const MAX_VISIBLE_ROWS = 12;

interface SortState {
  key: string;
  descending: boolean;
}

function SortHeader(props: { label: React.ReactNode; sortKey: string; sort: SortState; onSort: (key: string) => void; align?: 'right' }) {
  const active = props.sort.key === props.sortKey;
  return (
    <button
      type="button"
      onClick={() => props.onSort(props.sortKey)}
      aria-label={active ? `Sorted ${props.sort.descending ? 'descending' : 'ascending'}. Change the sort` : 'Sort by this column'}
      className={cx(
        'flex h-full w-full min-w-0 items-center gap-1 text-left text-[12px] font-semibold hover:text-ink',
        active ? 'text-ink' : 'text-ink-2',
        props.align === 'right' && 'flex-row-reverse',
      )}
    >
      <span className="min-w-0 truncate">{props.label}</span>
      <svg viewBox="0 0 8 10" className={cx('h-2.5 w-2 shrink-0', active ? 'opacity-100' : 'opacity-0')} aria-hidden>
        <path d={props.sort.descending ? 'M1 3.5L4 7L7 3.5' : 'M1 6.5L4 3L7 6.5'} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

function ValueSetTable(props: {
  pattern: PatternDetail;
  actions: TestActions;
  hovered: number | null;
  onHover: (index: number | null) => void;
}) {
  const { pattern, actions } = props;
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [risk, setRisk] = useState(false);
  const [sort, setSort] = useState<SortState>({ key: 'occurrences', descending: true });
  const [inspected, setInspected] = useState<{ label: string; value: Json } | null>(null);
  const debouncedSearch = useDebounced(search, 250);

  const query: ValueSetQuery = { search: debouncedSearch, status, risk, sort: sort.key, descending: sort.descending };
  const pages = useInfiniteQuery({
    queryKey: ['valueSets', pattern.id, query],
    queryFn: ({ pageParam }) => api.valueSets(pattern.id, query, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return next < last.total ? next : undefined;
    },
    placeholderData: keepPreviousData,
  });

  const data = useMemo(() => pages.data?.pages.flatMap((page) => page.items) ?? [], [pages.data]);
  const total = pages.data?.pages[0]?.total ?? 0;
  const riskTitles = useMemo(() => new Map(pattern.risks.map((item) => [`${item.ruleSetVersion}/${item.ruleId}`, item.title])), [pattern.risks]);

  const onSort = (key: string) =>
    setSort((current) => (current.key === key ? { key, descending: !current.descending } : { key, descending: key === 'occurrences' || key === 'lastSeen' }));

  const columns = useMemo(
    () =>
      helper.columns([
        helper.display({
          id: 'status',
          header: () => <SortHeader label="Result" sortKey="status" sort={sort} onSort={onSort} />,
          cell: ({ row }) => {
            const item = row.original;
            const flagged = item.riskRuleIds.length > 0;
            const flag = flagged && (
              <span title={`Flagged: ${item.riskRuleIds.map((id) => riskTitles.get(id) ?? id).join('; ')}`} className="flex">
                <RiskFlag severity={pattern.risks.find((entry) => item.riskRuleIds.includes(`${entry.ruleSetVersion}/${entry.ruleId}`))?.severity ?? 'medium'} />
              </span>
            );
            if (!item.replayable && item.status === 'untested') {
              return (
                <span className="flex items-center gap-1.5 text-[12.5px] text-ink-3" title={item.notReplayableReason ?? undefined}>
                  Not replayable
                </span>
              );
            }
            if (item.resultId === null) {
              return (
                <span className="flex items-center gap-1.5">
                  <StatusBadge status={item.status} />
                  {flag}
                </span>
              );
            }
            return (
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => actions.openResult({ resultId: item.resultId as number, namespace: pattern.namespace, operation: pattern.operation })}
                  className="rounded-[5px] hover:ring-2 hover:ring-line"
                  title="Show what each cluster returned"
                >
                  <StatusBadge status={item.status} />
                </button>
                {flag}
              </span>
            );
          },
        }),
        helper.accessor((row) => row.occurrences, {
          id: 'occurrences',
          header: () => <SortHeader label="Seen" sortKey="occurrences" sort={sort} onSort={onSort} align="right" />,
          cell: (info) => <span className="num block text-right">{formatCount(info.getValue())}×</span>,
        }),
        ...pattern.params.map((meta: ParamMeta, index: number) =>
          helper.accessor((row) => row.params[index] ?? null, {
            id: `p${index}`,
            header: () => (
              <SortHeader
                sortKey={`p${index}`}
                sort={sort}
                onSort={onSort}
                label={
                  <span className="flex min-w-0 items-center gap-1.5" title={meta.label}>
                    <ParamChip index={index} active={props.hovered === index} />
                    <span className="mono min-w-0 truncate font-medium">{meta.label}</span>
                  </span>
                }
              />
            ),
            cell: (info) => (
              <ValueCell value={info.getValue()} onInspect={(value) => setInspected({ label: `${paramChipLabel(index)}  ${meta.label}`, value })} />
            ),
          }),
        ),
        helper.display({
          id: 'lastSeen',
          header: () => <SortHeader label="Last seen" sortKey="lastSeen" sort={sort} onSort={onSort} />,
          cell: ({ row }) => <span className="block truncate text-[12.5px] text-ink-2">{formatDateTime(row.original.lastSeen)}</span>,
        }),
        helper.display({
          id: 'actions',
          header: () => <span className="sr-only">Actions</span>,
          cell: ({ row }) => {
            const item = row.original;
            if (!item.replayable) {
              return (
                <span className="block truncate text-[12px] text-ink-3" title={item.notReplayableReason ?? undefined}>
                  {item.notReplayableReason ?? 'Cannot be replayed'}
                </span>
              );
            }
            return (
              <Button
                size="sm"
                disabled={actions.blocked !== null}
                title={actions.blocked ?? undefined}
                onClick={() => actions.start({ type: 'valueSet', valueSetId: item.id })}
              >
                {item.status === 'untested' ? 'Test' : 'Test again'}
              </Button>
            );
          },
        }),
      ]),
    // `onSort` and `setInspected` are stable in effect; the listed values are what the cells read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pattern.params, pattern.risks, pattern.namespace, pattern.operation, sort, actions.blocked, props.hovered, riskTitles],
  );

  const table = useTable({ features, columns, data, getRowId: (row) => String(row.id) });
  const rows = table.getRowModel().rows;

  // Each parameter column is as wide as its values need, judged on the first rows: an ObjectId
  // gets room to be read whole, a small number does not waste space.
  const firstPage = pages.data?.pages[0]?.items;
  const paramWidths = useMemo(
    () =>
      pattern.params.map((meta, index) => {
        let longest = Math.min(meta.label.length + 5, 30);
        for (const row of (firstPage ?? []).slice(0, 60)) {
          const value = row.params[index];
          if (value === undefined) continue;
          const container = typeof value === 'object' && value !== null && formatScalar(value) === null;
          longest = Math.max(longest, formatShell(value).length + (container ? 5 : 0));
        }
        return Math.round(Math.min(Math.max(longest, 8), 40) * 7.6 + 14);
      }),
    [pattern.params, firstPage],
  );
  const template = useMemo(() => {
    const params = paramWidths.map((width) => `minmax(${width}px, 1fr)`).join(' ');
    return `146px 60px ${params} 164px 104px`.replace(/\s+/g, ' ');
  }, [paramWidths]);
  const columnCount = pattern.params.length + 4;
  const minWidth = 146 + 60 + paramWidths.reduce((sum, width) => sum + width, 0) + 164 + 104 + (columnCount - 1) * 12 + 24;

  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => rows[index]?.id ?? index,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();
  const lastIndex = items.length > 0 ? (items[items.length - 1]?.index ?? 0) : 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = pages;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && lastIndex >= rows.length - 40) void fetchNextPage();
  }, [lastIndex, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const bodyHeight = Math.min(Math.max(rows.length, 1), MAX_VISIBLE_ROWS) * ROW_HEIGHT;
  const filtered = debouncedSearch !== '' || status !== '' || risk;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="display mr-1 text-[14px]">Value sets</h3>
        <span className="num text-[13px] text-ink-2">
          {filtered ? `${formatCount(total)} of ${formatCount(pattern.valueSetCount)}` : formatCount(pattern.valueSetCount)}
          {pages.isFetching && !pages.isFetchingNextPage && <span className="text-ink-3"> · refreshing</span>}
        </span>
        <span className="flex-1" />
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search in values"
          aria-label="Search in the values of this pattern"
          className="h-8 w-56 rounded-md border border-line bg-surface px-2.5 text-[13px] placeholder:text-ink-3 hover:border-ink-3"
        />
        <Select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter value sets by result">
          <option value="">Any result</option>
          <option value="mismatch">Mismatch</option>
          <option value="error">Error</option>
          <option value="inconclusive">Inconclusive</option>
          <option value="skipped">Skipped</option>
          <option value="match">Match</option>
          <option value="untested">Not tested</option>
          <option value="not-replayable">Not replayable</option>
        </Select>
        {pattern.risks.length > 0 && (
          <Toggle checked={risk} onChange={setRisk}>
            Flagged only
          </Toggle>
        )}
      </div>

      {pages.isError && <Notice tone="error" className="mb-2">{errorText(pages.error)}</Notice>}

      <div ref={scroller} className="scroll-thin overflow-auto rounded-lg border border-line bg-surface" style={{ maxHeight: bodyHeight + ROW_HEIGHT + 2 }}>
        <div style={{ minWidth }}>
          <div role="row" className="sticky top-0 z-10 grid items-center gap-x-3 border-b border-line bg-sunk px-3" style={{ gridTemplateColumns: template, height: ROW_HEIGHT }}>
            {table.getHeaderGroups()[0]?.headers.map((header) => (
              <div
                key={header.id}
                role="columnheader"
                className="h-full min-w-0"
                onMouseEnter={() => header.id.startsWith('p') && props.onHover(Number(header.id.slice(1)))}
                onMouseLeave={() => header.id.startsWith('p') && props.onHover(null)}
              >
                <table.FlexRender header={header} />
              </div>
            ))}
          </div>
          {rows.length === 0 ? (
            <p className="px-3 py-2 text-[13px] text-ink-3" style={{ height: ROW_HEIGHT }}>
              {pages.isPending ? 'Loading…' : filtered ? 'No value set matches. Change the search or the result filter.' : 'No value set.'}
            </p>
          ) : (
            <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
              {items.map((item) => {
                const row = rows[item.index];
                if (!row) return null;
                return (
                  <div
                    key={row.id}
                    role="row"
                    className={cx(
                      'absolute left-0 grid w-full items-center gap-x-3 border-b border-line-2 px-3 hover:bg-[#f7f9fb]',
                      !row.original.replayable && 'text-ink-3',
                    )}
                    style={{ gridTemplateColumns: template, height: ROW_HEIGHT, transform: `translateY(${item.start}px)` }}
                  >
                    {row.getAllCells().map((cell) => (
                      <div key={cell.id} role="cell" className="min-w-0">
                        <table.FlexRender cell={cell} />
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {total > MAX_VISIBLE_ROWS && (
        <p className="mt-1.5 text-[12px] text-ink-3">
          {formatCount(rows.length)} of {formatCount(total)} loaded. Scroll the table for more.
        </p>
      )}
      <ValueInspector value={inspected} onClose={() => setInspected(null)} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Expanded pattern
// ---------------------------------------------------------------------------

function RiskNote({ risk, total }: { risk: PatternRisk; total: number }) {
  return (
    <div className="flex gap-2.5 rounded-lg border border-line bg-surface px-3.5 py-3">
      <RiskFlag severity={risk.severity} className="mt-0.5" />
      <div className="min-w-0">
        <p className="text-[13.5px] font-semibold">
          {risk.title}
          <span className={cx('ml-2 text-[12px] font-semibold', severityTextClass(risk.severity))}>
            {risk.severity} risk · changed in {risk.ruleSetVersion}
          </span>
        </p>
        <p className="mt-0.5 text-[13px] text-ink-2">{risk.explanation}</p>
        <p className="mt-1 text-[12.5px] text-ink-3">
          {risk.valueSets >= total ? 'Applies to every value set of this pattern.' : `Applies to ${plural(risk.valueSets, 'value set')} out of ${formatCount(total)}.`}
        </p>
      </div>
    </div>
  );
}

export function PatternPanel(props: { patternId: number; actions: TestActions }) {
  const pattern = useQuery({ queryKey: ['pattern', props.patternId], queryFn: () => api.pattern(props.patternId) });
  const [hovered, setHovered] = useState<number | null>(null);

  if (pattern.isError) {
    return (
      <div className="px-4 py-4">
        <Notice tone="error">{errorText(pattern.error)}</Notice>
      </div>
    );
  }
  const data = pattern.data;
  if (!data) return <div className="px-4 py-6 text-[13px] text-ink-3">Loading the pattern…</div>;

  const replayable = data.valueSetCount - data.notReplayableCount;
  return (
    <div className="space-y-4 border-t border-line-2 bg-[#f8fafc] px-4 pb-5 pt-4">
      {data.risks.length > 0 && (
        <div className="space-y-2">
          {data.risks.map((risk) => (
            <RiskNote key={`${risk.ruleSetVersion}/${risk.ruleId}`} risk={risk} total={data.valueSetCount} />
          ))}
        </div>
      )}

      <div className={cx('grid gap-4', data.relations.length > 0 && 'xl:grid-cols-[minmax(0,1fr)_minmax(0,auto)]')}>
        <section className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 className="display text-[14px]">Query shape</h3>
            <span className="text-[12.5px] text-ink-3">
              {data.params.length === 0
                ? 'Always run with the same values.'
                : data.params.length === 1
                  ? `1 value varies between executions, shown as ${paramChipLabel(0)}.`
                  : `${formatCount(data.params.length)} values vary between executions, shown as ${paramChipLabel(0)} to ${paramChipLabel(data.params.length - 1)}.`}
            </span>
            <span className="flex-1" />
            <Button
              size="sm"
              kind="primary"
              disabled={props.actions.blocked !== null || replayable === 0}
              title={props.actions.blocked ?? (replayable === 0 ? 'No value set of this pattern can be replayed' : undefined)}
              onClick={() => props.actions.start({ type: 'pattern', patternId: data.id })}
            >
              Test this pattern
              <span className="num font-normal opacity-70">{formatCount(replayable)}</span>
            </Button>
          </div>
          <div className="scroll-thin max-h-[420px] overflow-auto rounded-lg border border-line bg-surface px-3.5 py-3">
            {data.shape === null ? (
              <p className="text-[13px] text-ink-3">The query text was not recoverable from the log.</p>
            ) : (
              <ShapeView shape={data.shape} active={hovered} onHover={setHovered} />
            )}
          </div>
        </section>

        {data.relations.length > 0 && (
          <section className="min-w-0">
            <h3 className="display mb-2 text-[14px]">Collections read</h3>
            <div className="rounded-lg border border-line bg-surface px-3 py-3">
              <RelationDiagram primary={data.namespace} relations={data.relations} />
              <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ink-3">
                {(['$lookup', '$unionWith', '$graphLookup'] as const)
                  .filter((type) => data.relations.some((relation) => relation.type === type))
                  .map((type) => (
                    <span key={type} className="flex items-center gap-1.5">
                      <svg width="22" height="6" aria-hidden>
                        <path d="M0 3h22" stroke="#17202b" strokeWidth="1.4" strokeDasharray={type === '$lookup' ? undefined : type === '$unionWith' ? '5 4' : '1.5 4'} />
                      </svg>
                      <span className="mono">{type}</span>
                    </span>
                  ))}
              </p>
            </div>
          </section>
        )}
      </div>

      <ValueSetTable pattern={data} actions={props.actions} hovered={hovered} onHover={setHovered} />
    </div>
  );
}
