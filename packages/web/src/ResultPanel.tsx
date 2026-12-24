import type { ChangedDocument, FieldDiff, Json, ResultDetail, ResultDiff, SideOutcome } from '@queryparity/shared';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { api, errorText } from './api.ts';
import { Button, cx, Dialog, formatCount, formatDateTime, formatDuration, Notice, plural, StatusBadge } from './ui.tsx';
import { ShellBlock, ShellInline } from './value.tsx';

/** What a result is shown for: fixed when the panel opens, so the heading stays put. */
export interface ResultTarget {
  resultId: number;
  namespace: string;
  operation: string;
}

function SideCard(props: { role: 'source' | 'target'; version: string; outcome: SideOutcome | undefined; kind: ResultDetail['kind'] }) {
  const { outcome } = props;
  const source = props.role === 'source';
  const noun = props.kind === 'values' ? 'distinct value' : 'document';
  return (
    <div className={cx('rounded-lg border-l-4 bg-surface px-3.5 py-3 ring-1 ring-line', source ? 'border-l-source' : 'border-l-target')}>
      <div className="flex items-baseline justify-between gap-2">
        <span className={cx('eyebrow', source ? 'text-source' : 'text-target')}>{source ? 'Source' : 'Target'}</span>
        <span className="display num text-[15px]">{props.version}</span>
      </div>
      {!outcome ? (
        <p className="mt-1.5 text-[13px] text-ink-3">Not run</p>
      ) : outcome.ok ? (
        <p className="mt-1.5 text-[13px] text-ink-2">
          <strong className="num font-semibold text-ink">
            {props.kind === 'count' ? `count ${formatCount(outcome.count ?? 0)}` : plural(outcome.count ?? 0, noun)}
          </strong>
          {outcome.capped && ' (limit reached)'} in {formatDuration(outcome.durationMs)}
        </p>
      ) : (
        <div className="mt-1.5 text-[13px]">
          <p className="font-semibold text-error">
            {outcome.timedOut ? 'Timed out' : 'Failed'} after {formatDuration(outcome.durationMs)}
          </p>
          {outcome.error && (
            <p className="mt-0.5 break-words text-ink-2">
              {outcome.error.codeName && <span className="mono">{outcome.error.codeName}: </span>}
              {outcome.error.message}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Section(props: { title: string; count?: number; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <details open={props.defaultOpen ?? true} className="group rounded-lg border border-line bg-surface">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 [&::-webkit-details-marker]:hidden">
        <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0 text-ink-3 transition-transform group-open:rotate-90" aria-hidden>
          <path d="M3 1.5L7 5L3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <h3 className="text-[13.5px] font-semibold">{props.title}</h3>
        {props.count !== undefined && <span className="num rounded bg-sunk px-1.5 text-[12px] font-semibold text-ink-2">{formatCount(props.count)}</span>}
      </summary>
      <div className="border-t border-line-2 px-3.5 py-3">{props.children}</div>
    </details>
  );
}

function DiffValue({ value, role }: { value: Json | undefined; role: 'source' | 'target' }) {
  if (value === undefined) return <span className="text-[12.5px] italic text-ink-3">field absent</span>;
  return (
    <div className={cx('rounded px-1.5 py-1', role === 'source' ? 'bg-source-soft' : 'bg-target-soft')}>
      <ShellBlock value={value} inlineWidth={38} />
    </div>
  );
}

function FieldTable({ fields, fieldCount }: { fields: FieldDiff[]; fieldCount: number }) {
  return (
    <>
      <table className="w-full table-fixed border-collapse text-left">
        <thead>
          <tr className="text-[11.5px] text-ink-3">
            <th className="w-[28%] pb-1 pr-2 font-semibold">Field</th>
            <th className="w-[36%] pb-1 pr-2 font-semibold text-source">Source</th>
            <th className="w-[36%] pb-1 font-semibold text-target">Target</th>
          </tr>
        </thead>
        <tbody>
          {fields.map((field) => (
            <tr key={field.path} className="border-t border-line-2 align-top">
              <td className="mono break-all py-1.5 pr-2 font-semibold">{field.path || '(whole value)'}</td>
              <td className="py-1.5 pr-2">
                <DiffValue value={field.source} role="source" />
              </td>
              <td className="py-1.5">
                <DiffValue value={field.target} role="target" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {fieldCount > fields.length && (
        <p className="mt-2 text-[12.5px] text-ink-3">{plural(fieldCount - fields.length, 'more differing field')} not listed.</p>
      )}
    </>
  );
}

function ChangedList({ changed, total }: { changed: ChangedDocument[]; total: number }) {
  return (
    <div className="space-y-4">
      {changed.map((document, index) => (
        <div key={index}>
          {document.id !== null && (
            <p className="mb-1.5 text-[12.5px] text-ink-2">
              <span className="font-semibold text-ink">_id</span> <ShellInline value={document.id} />
            </p>
          )}
          <FieldTable fields={document.fields} fieldCount={document.fieldCount} />
        </div>
      ))}
      {total > changed.length && (
        <p className="text-[12.5px] text-ink-3">{plural(total - changed.length, 'more differing document')} not listed.</p>
      )}
    </div>
  );
}

function DocumentList({ documents, total, role }: { documents: Json[]; total: number; role: 'source' | 'target' }) {
  const [shown, setShown] = useState(5);
  return (
    <div className="space-y-2">
      {documents.slice(0, shown).map((document, index) => (
        <div key={index} className={cx('scroll-thin max-h-72 overflow-auto rounded-md px-2.5 py-2', role === 'source' ? 'bg-source-soft' : 'bg-target-soft')}>
          <ShellBlock value={document} inlineWidth={64} />
        </div>
      ))}
      {documents.length > shown && (
        <Button size="sm" onClick={() => setShown(documents.length)}>
          Show {formatCount(documents.length - shown)} more
        </Button>
      )}
      {total > documents.length && shown >= documents.length && (
        <p className="text-[12.5px] text-ink-3">
          {formatCount(total - documents.length)} more not kept. Run the query yourself to see them all.
        </p>
      )}
    </div>
  );
}

function DiffView({ diff, kind }: { diff: ResultDiff; kind: ResultDetail['kind'] }) {
  const noun = kind === 'values' ? 'Values' : 'Documents';
  return (
    <div className="space-y-3">
      {diff.scalar && (
        <Section title="Counts">
          <FieldTable fields={[{ path: 'count', kind: 'changed', source: diff.scalar.source, target: diff.scalar.target }]} fieldCount={1} />
        </Section>
      )}
      {diff.orderDiffers && (
        <Notice tone="warning">
          The order differs from position {formatCount((diff.firstOrderDifference ?? 0) + 1)} onwards.
        </Notice>
      )}
      {diff.changedCount > 0 && (
        <Section title={kind === 'values' ? 'Values that differ' : 'Documents with different content'} count={diff.changedCount}>
          <ChangedList changed={diff.changed} total={diff.changedCount} />
        </Section>
      )}
      {diff.onlyInSourceCount > 0 && (
        <Section title={`${noun} returned only by the source`} count={diff.onlyInSourceCount}>
          <DocumentList documents={diff.onlyInSource} total={diff.onlyInSourceCount} role="source" />
        </Section>
      )}
      {diff.onlyInTargetCount > 0 && (
        <Section title={`${noun} returned only by the target`} count={diff.onlyInTargetCount}>
          <DocumentList documents={diff.onlyInTarget} total={diff.onlyInTargetCount} role="target" />
        </Section>
      )}
    </div>
  );
}

export function ResultPanel(props: { target: ResultTarget | null; onClose: () => void }) {
  const { target } = props;
  const result = useQuery({
    queryKey: ['result', target?.resultId],
    queryFn: () => api.result(target?.resultId as number),
    enabled: target !== null,
  });
  const data = result.data;
  const detail = data?.detail;
  const copyCommand = () => {
    if (detail?.command) void navigator.clipboard?.writeText(JSON.stringify(detail.command, null, 2));
  };

  return (
    <Dialog
      open={target !== null}
      onClose={props.onClose}
      title={target ? `${target.operation} on ${target.namespace}` : ''}
      layout="side"
      width={760}
    >
      {result.isError ? (
        <Notice tone="error">{errorText(result.error)}</Notice>
      ) : !data || !detail ? (
        <p className="text-ink-3">Loading…</p>
      ) : (
        <div className="space-y-4">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusBadge status={detail.status} />
              <span className="text-[12.5px] text-ink-3">Tested {formatDateTime(data.executedAt)}</span>
            </div>
            <p className="mt-2 text-[14.5px] leading-snug">{detail.reason}</p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <SideCard role="source" version={data.sourceVersion} outcome={detail.source} kind={detail.kind} />
            <SideCard role="target" version={data.targetVersion} outcome={detail.target} kind={detail.kind} />
          </div>

          {detail.notes.length > 0 && (
            <ul className="space-y-1.5">
              {detail.notes.map((note, index) => (
                <li key={index} className="flex gap-2 text-[13px] text-ink-2">
                  <span aria-hidden className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-ink-3" />
                  {note}
                </li>
              ))}
            </ul>
          )}

          {detail.diff && <DiffView diff={detail.diff} kind={detail.kind} />}

          {detail.command !== null && (
            <Section title="Command sent to both clusters" defaultOpen={detail.status !== 'mismatch'}>
              <p className="mb-2 text-[12.5px] text-ink-3">
                {detail.kind === 'documents' && (detail.ordered ? 'The query defines an order, so order was compared. ' : 'The query defines no order, so order was ignored. ')}
                Read-only.
              </p>
              <div className="scroll-thin max-h-96 overflow-auto rounded-md bg-sunk px-3 py-2.5">
                <ShellBlock value={detail.command} />
              </div>
              <Button size="sm" className="mt-2" onClick={copyCommand}>
                Copy as Extended JSON
              </Button>
            </Section>
          )}
        </div>
      )}
    </Dialog>
  );
}
