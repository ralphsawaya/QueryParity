import { STATUS_LABELS, formatShell, type DisplayStatus, type Json, type ResultDetail, type SideOutcome } from '@queryparity/shared';
import type { Report, ReportEntry } from './report.ts';

/** Renders a report as one self-contained HTML file: no script, no external resource. */

function esc(value: unknown): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function date(value: string | null): string {
  if (!value) return 'n/a';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return esc(value);
  return esc(`${parsed.toISOString().slice(0, 19).replace('T', ' ')} UTC`);
}

function shell(value: Json, indent = 2): string {
  return esc(formatShell(value, { indent, inlineWidth: 80 }));
}

function badge(status: DisplayStatus): string {
  return `<span class="badge s-${status}">${esc(STATUS_LABELS[status])}</span>`;
}

function outcome(label: string, side: SideOutcome | undefined, unit: string): string {
  if (!side) return '';
  if (!side.ok) {
    const code = side.error?.codeName ?? (side.error?.code !== undefined ? `code ${side.error.code}` : '');
    return `<div><b>${label}</b>: ${side.timedOut ? 'timed out' : 'error'}${code ? ` (${esc(code)})` : ''} after ${side.durationMs} ms
      <div class="err">${esc(side.error?.message ?? '')}</div></div>`;
  }
  return `<div><b>${label}</b>: ${side.count ?? 0} ${unit}${side.capped ? ' (document limit reached)' : ''} in ${side.durationMs} ms</div>`;
}

function unit(detail: ResultDetail): string {
  if (detail.kind === 'count') return 'counted';
  return detail.kind === 'values' ? 'values' : 'documents';
}

function documents(title: string, items: Json[], total: number): string {
  if (total === 0) return '';
  const more = total > items.length ? `<p class="muted">${total - items.length} more not listed.</p>` : '';
  return `<h5>${esc(title)} (${total})</h5>${items.map((item) => `<pre>${shell(item)}</pre>`).join('')}${more}`;
}

function diff(detail: ResultDetail): string {
  const d = detail.diff;
  if (!d) return '';
  const parts: string[] = [];
  if (d.scalar) {
    parts.push(`<table class="grid"><tr><th>Source</th><th>Target</th></tr>
      <tr><td>${shell(d.scalar.source, 0)}</td><td>${shell(d.scalar.target, 0)}</td></tr></table>`);
  }
  if (d.orderDiffers) {
    parts.push(`<p>Result order differs from position ${(d.firstOrderDifference ?? 0) + 1}.</p>`);
  }
  if (d.changedCount > 0) {
    parts.push(`<h5>Documents with different content (${d.changedCount})</h5>`);
    for (const changed of d.changed) {
      const rows = changed.fields
        .map(
          (field) => `<tr><td class="mono">${esc(field.path || '(document)')}</td>
            <td class="mono">${field.source === undefined ? '<span class="muted">absent</span>' : shell(field.source, 0)}</td>
            <td class="mono">${field.target === undefined ? '<span class="muted">absent</span>' : shell(field.target, 0)}</td></tr>`,
        )
        .join('');
      const more =
        changed.fieldCount > changed.fields.length
          ? `<p class="muted">${changed.fieldCount - changed.fields.length} more fields not listed.</p>`
          : '';
      parts.push(`<table class="grid"><caption>_id: <span class="mono">${shell(changed.id, 0)}</span></caption>
        <tr><th>Field</th><th>Source</th><th>Target</th></tr>${rows}</table>${more}`);
    }
    if (d.changedCount > d.changed.length) {
      parts.push(`<p class="muted">${d.changedCount - d.changed.length} more documents not listed.</p>`);
    }
  }
  const noun = detail.kind === 'values' ? 'Values' : 'Documents';
  parts.push(documents(`${noun} only on the source`, d.onlyInSource, d.onlyInSourceCount));
  parts.push(documents(`${noun} only on the target`, d.onlyInTarget, d.onlyInTargetCount));
  return parts.join('');
}

function entry(item: ReportEntry, withDiff: boolean): string {
  const { detail } = item;
  const parameters =
    item.parameters.length === 0
      ? ''
      : `<table class="grid"><tr><th>Parameter</th><th>Value</th></tr>${item.parameters
          .map((parameter) => `<tr><td class="mono">${esc(parameter.label)}</td><td class="mono">${shell(parameter.value, 0)}</td></tr>`)
          .join('')}</table>`;
  return `<article class="entry">
    <h4>${badge(detail.status)} <span class="mono">${esc(item.operation)}</span> on <span class="mono">${esc(item.namespace)}</span>
      <span class="muted">· seen ${item.occurrences}× in the log · tested ${date(item.executedAt)}</span></h4>
    <p>${esc(detail.reason)}</p>
    ${detail.notes.map((note) => `<p class="note">${esc(note)}</p>`).join('')}
    ${parameters}
    ${detail.command ? `<details><summary>Command sent to both clusters</summary><pre>${shell(detail.command)}</pre></details>` : ''}
    <div class="sides">${outcome('Source', detail.source, unit(detail))}${outcome('Target', detail.target, unit(detail))}</div>
    ${withDiff ? diff(detail) : ''}
  </article>`;
}

function section(title: string, group: { entries: ReportEntry[]; omitted: number }, withDiff: boolean): string {
  const total = group.entries.length + group.omitted;
  if (total === 0) return '';
  return `<section><h2>${esc(title)} (${total})</h2>
    ${group.entries.map((item) => entry(item, withDiff)).join('')}
    ${group.omitted > 0 ? `<p class="muted">${group.omitted} more are not listed in this report.</p>` : ''}</section>`;
}

/** Skipped queries are summarized by reason: there can be many and each says the same thing. */
function skippedSection(report: Report): string {
  const group = report.details.skipped;
  const total = group.entries.length + group.omitted + report.cancelled;
  if (total === 0) return '';
  const byReason = new Map<string, { count: number; namespaces: Set<string> }>();
  for (const item of group.entries) {
    const bucket = byReason.get(item.detail.reason) ?? { count: 0, namespaces: new Set<string>() };
    bucket.count += 1;
    bucket.namespaces.add(item.namespace);
    byReason.set(item.detail.reason, bucket);
  }
  const rows = [...byReason.entries()]
    .map(
      ([reason, bucket]) =>
        `<tr><td>${esc(reason)}</td><td class="num">${bucket.count}</td><td class="mono">${esc([...bucket.namespaces].slice(0, 8).join(', '))}${bucket.namespaces.size > 8 ? ', …' : ''}</td></tr>`,
    )
    .join('');
  const cancelled =
    report.cancelled > 0
      ? `<tr><td>The run was cancelled before reaching these queries.</td><td class="num">${report.cancelled}</td><td></td></tr>`
      : '';
  return `<section><h2>Skipped (${total})</h2>
    <table class="grid"><tr><th>Reason</th><th class="num">Value sets</th><th>Namespaces</th></tr>${rows}${cancelled}</table>
    ${group.omitted > 0 ? `<p class="muted">${group.omitted} more are not detailed in this report.</p>` : ''}</section>`;
}

const STYLE = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font: 14px/1.5 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: #17202b; margin: 0; background: #f3f5f7; }
  main { max-width: 1080px; margin: 0 auto; padding: 32px 28px 64px; background: #fff; }
  h1 { font-size: 26px; margin: 0 0 4px; letter-spacing: -0.01em; }
  h2 { font-size: 18px; margin: 36px 0 12px; padding-bottom: 6px; border-bottom: 2px solid #17202b; }
  h4 { font-size: 14px; margin: 0 0 6px; font-weight: 600; }
  h5 { font-size: 13px; margin: 14px 0 6px; }
  p { margin: 6px 0; }
  .muted { color: #5f6b7a; font-weight: 400; }
  .mono, pre { font-family: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; font-size: 12.5px; }
  pre { background: #f3f5f7; border: 1px solid #dde2e8; border-radius: 4px; padding: 8px 10px; margin: 6px 0; white-space: pre-wrap; word-break: break-word; }
  table { border-collapse: collapse; width: 100%; margin: 8px 0; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #dde2e8; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #5f6b7a; font-weight: 600; }
  caption { text-align: left; padding: 4px 0; font-weight: 600; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.mono { word-break: break-word; }
  .facts { display: grid; grid-template-columns: max-content 1fr; gap: 4px 18px; margin: 16px 0; }
  .facts dt { color: #5f6b7a; }
  .facts dd { margin: 0; }
  .versions { display: flex; align-items: center; gap: 14px; font-size: 20px; font-weight: 600; margin: 18px 0 6px; }
  .versions small { display: block; font-size: 12px; font-weight: 400; color: #5f6b7a; }
  .arrow { color: #5f6b7a; }
  .counts { display: grid; grid-template-columns: repeat(6, 1fr); gap: 8px; margin: 14px 0; }
  .count { border: 1px solid #dde2e8; border-top: 4px solid #9aa5b1; border-radius: 4px; padding: 8px 10px; }
  .count b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; }
  .count span { font-size: 12px; color: #5f6b7a; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 12px; font-weight: 600; border: 1px solid; }
  .s-match { color: #116240; border-color: #116240; background: #e7f5ee; } .count.s-match { border-top-color: #1a8a5a; }
  .s-mismatch { color: #a3201b; border-color: #a3201b; background: #fdecea; } .count.s-mismatch { border-top-color: #c9302a; }
  .s-inconclusive { color: #7a5200; border-color: #7a5200; background: #fdf3dc; } .count.s-inconclusive { border-top-color: #d49a13; }
  .s-error { color: #8a2c6b; border-color: #8a2c6b; background: #f9eaf4; } .count.s-error { border-top-color: #a8397f; }
  .s-skipped, .s-untested { color: #4a5563; border-color: #8893a0; background: #eef1f4; }
  .entry { border: 1px solid #dde2e8; border-radius: 6px; padding: 12px 14px; margin: 10px 0; break-inside: avoid; }
  .note { color: #5f6b7a; font-style: italic; }
  .err { color: #a3201b; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12.5px; }
  .sides { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 8px 0; }
  .warn { border-left: 4px solid #d49a13; background: #fdf3dc; padding: 8px 12px; margin: 10px 0; }
  .risk { border-left: 4px solid #c9302a; padding: 4px 12px; margin: 12px 0; }
  .risk.medium { border-left-color: #d49a13; } .risk.low { border-left-color: #8893a0; }
  details > summary { cursor: pointer; color: #2b5ea7; margin: 6px 0; }
  footer { margin-top: 40px; color: #5f6b7a; font-size: 12px; }
  @media print { body { background: #fff; } main { padding: 0; max-width: none; } details > summary { display: none; } details > pre { display: block; } }
`;

export function renderReportHtml(report: Report): string {
  const { counts } = report;
  const primary = report.versions[0];
  const warnings: string[] = [];
  if (report.versions.length === 0) {
    warnings.push('No query has been tested yet: this report only lists what was found in the log.');
  }
  if (report.versions.length > 1) {
    warnings.push(
      `Results come from ${report.versions.length} different cluster pairs (${report.versions
        .map((pair) => `${pair.source} → ${pair.target}: ${pair.results} results`)
        .join('; ')}). Run "Test all" once for a report on a single pair.`,
    );
  }
  if (primary && primary.source === primary.target) {
    warnings.push(`Source and target run the same version (${primary.source}).`);
  }
  if (counts.notTested > 0) warnings.push(`${counts.notTested} value sets have not been tested.`);

  const tiles = (
    [
      ['match', counts.match],
      ['mismatch', counts.mismatch],
      ['inconclusive', counts.inconclusive],
      ['error', counts.error],
      ['skipped', counts.skipped],
      ['untested', counts.notTested],
    ] as [DisplayStatus, number][]
  )
    .map(([status, value]) => `<div class="count s-${status}"><b>${value}</b><span>${esc(STATUS_LABELS[status])}</span></div>`)
    .join('');

  const risks =
    report.risks.length === 0
      ? ''
      : `<section><h2>Version risks</h2>
        <p class="muted">Patterns flagged by the rule sets that apply between the source and target versions.</p>
        ${report.risks
          .map(
            (risk) => `<div class="risk ${risk.severity}">
              <h4>${esc(risk.title)} <span class="muted">· rule set ${esc(risk.ruleSetVersion)} · ${esc(risk.severity)} · ${risk.patterns.length} patterns</span></h4>
              <p>${esc(risk.explanation)}</p>
              <table class="grid"><tr><th>Namespace</th><th>Operation</th><th class="num">Value sets affected</th></tr>
              ${risk.patterns
                .map(
                  (pattern) =>
                    `<tr><td class="mono">${esc(pattern.namespace)}</td><td class="mono">${esc(pattern.operation)}</td><td class="num">${pattern.valueSets}</td></tr>`,
                )
                .join('')}</table></div>`,
          )
          .join('')}</section>`;

  const patternRows = report.patterns
    .map(
      (pattern) => `<tr>
        <td class="mono">${esc(pattern.namespace)}</td><td class="mono">${esc(pattern.operation)}</td>
        <td class="num">${pattern.executions}</td><td class="num">${pattern.valueSets}</td>
        <td>${badge(pattern.status)}</td>
        <td class="num">${pattern.counts.match}</td><td class="num">${pattern.counts.mismatch}</td>
        <td class="num">${pattern.counts.inconclusive}</td><td class="num">${pattern.counts.error}</td>
        <td class="num">${pattern.counts.skipped}</td><td class="num">${pattern.notTested}</td>
        <td>${esc(pattern.risks.join('; '))}</td></tr>`,
    )
    .join('');

  const scope =
    report.scope.type === 'run'
      ? `Run #${report.scope.runId}: ${esc(report.scope.label)}${report.scope.state === 'cancelled' ? ' (cancelled)' : ''}`
      : 'Latest result of every value set';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QueryParity report: ${esc(report.log.name)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <h1>Query result comparison</h1>
  <p class="muted">QueryParity report · generated ${date(report.generatedAt)}</p>

  ${
    primary
      ? `<div class="versions">
          <div>MongoDB ${esc(primary.source)}<small>Source · ${esc(primary.sourceHosts.join(', '))}</small></div>
          <div class="arrow">→</div>
          <div>MongoDB ${esc(primary.target)}<small>Target · ${esc(primary.targetHosts.join(', '))}</small></div>
        </div>`
      : ''
  }
  ${warnings.map((warning) => `<div class="warn">${esc(warning)}</div>`).join('')}

  <dl class="facts">
    <dt>Log</dt><dd>${esc(report.log.name)} <span class="muted">(uploaded ${date(report.log.uploadedAt)})</span></dd>
    <dt>Log period</dt><dd>${date(report.log.firstEntry)} to ${date(report.log.lastEntry)}</dd>
    <dt>Scope</dt><dd>${scope}</dd>
    <dt>Tested</dt><dd>${date(report.tested.first)} to ${date(report.tested.last)}</dd>
    <dt>Value sets</dt><dd>${counts.total} in ${report.patternCounts.total} patterns</dd>
  </dl>

  <div class="counts">${tiles}</div>
  <p class="muted">Counts are value sets: one distinct combination of parameter values of a query pattern.</p>

  ${section('Mismatches', report.details.mismatch, true)}
  ${section('Errors', report.details.error, false)}
  ${section('Inconclusive', report.details.inconclusive, true)}
  ${risks}
  ${skippedSection(report)}

  <section><h2>Patterns (${report.patterns.length})</h2>
  <table class="grid">
    <tr><th>Namespace</th><th>Operation</th><th class="num">Executions</th><th class="num">Value sets</th><th>Status</th>
      <th class="num">Match</th><th class="num">Mismatch</th><th class="num">Inconcl.</th><th class="num">Error</th>
      <th class="num">Skipped</th><th class="num">Not tested</th><th>Version risks</th></tr>
    ${patternRows}
  </table></section>

  <footer>All comparisons are read-only: updates and deletes are replayed as a read of their filter, and pipelines that write are never executed.</footer>
</main>
</body>
</html>
`;
}
