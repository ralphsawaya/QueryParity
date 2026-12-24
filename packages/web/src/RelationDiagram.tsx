import type { CollectionRelation } from '@queryparity/shared';
import { useMemo } from 'react';

/**
 * Small map of the collections a pattern reads: the collection the query runs on at the left,
 * the collections it joins to its right, one edge per $lookup, $unionWith or $graphLookup.
 */

const NODE_W = 150;
const NODE_H = 34;
const COL_GAP = 196;
const ROW_GAP = 26;
const PAD = 8;

const EDGE_STYLE: Record<CollectionRelation['type'], { color: string; dash?: string }> = {
  $lookup: { color: '#17202b' },
  $unionWith: { color: '#17202b', dash: '5 4' },
  $graphLookup: { color: '#17202b', dash: '1.5 4' },
};

interface Node {
  namespace: string;
  depth: number;
  row: number;
}

function shortName(namespace: string, primaryDb: string): string {
  const dot = namespace.indexOf('.');
  if (dot === -1) return namespace;
  return namespace.slice(0, dot) === primaryDb ? namespace.slice(dot + 1) : namespace;
}

function edgeLabel(relation: CollectionRelation): string {
  if (relation.type === '$unionWith') return '$unionWith';
  if (relation.localField && relation.foreignField) {
    return `${relation.localField} → ${relation.foreignField}`;
  }
  return relation.as ? `as ${relation.as}` : relation.type;
}

export function RelationDiagram(props: { primary: string; relations: CollectionRelation[] }) {
  const layout = useMemo(() => {
    // Depth of each collection: how many joins away from the collection the query runs on.
    const depth = new Map<string, number>([[props.primary, 0]]);
    for (let pass = 0; pass < props.relations.length + 1; pass += 1) {
      let changed = false;
      for (const relation of props.relations) {
        const from = depth.get(relation.from);
        if (from === undefined || relation.to === relation.from) continue;
        if (!depth.has(relation.to)) {
          depth.set(relation.to, from + 1);
          changed = true;
        }
      }
      if (!changed) break;
    }
    for (const relation of props.relations) {
      if (!depth.has(relation.from)) depth.set(relation.from, 1);
      if (!depth.has(relation.to)) depth.set(relation.to, (depth.get(relation.from) ?? 0) + 1);
    }
    const columns = new Map<number, string[]>();
    for (const [namespace, level] of depth) {
      const column = columns.get(level);
      if (column) column.push(namespace);
      else columns.set(level, [namespace]);
    }
    const tallest = Math.max(...[...columns.values()].map((column) => column.length));
    // Room above the nodes for the labels of the first row, and for a loop when a collection joins itself.
    const top = props.relations.some((relation) => relation.from === relation.to) ? 34 : 14;
    const height = tallest * NODE_H + (tallest - 1) * ROW_GAP + PAD * 2 + top;
    const nodes = new Map<string, Node & { x: number; y: number }>();
    for (const [level, column] of columns) {
      const columnHeight = column.length * NODE_H + (column.length - 1) * ROW_GAP;
      column.forEach((namespace, row) => {
        nodes.set(namespace, {
          namespace,
          depth: level,
          row,
          x: PAD + level * (NODE_W + COL_GAP),
          y: top + (height - top - columnHeight) / 2 + row * (NODE_H + ROW_GAP),
        });
      });
    }
    const width = PAD * 2 + columns.size * NODE_W + (columns.size - 1) * COL_GAP;
    return { nodes, width, height };
  }, [props.primary, props.relations]);

  const primaryDb = props.primary.slice(0, Math.max(0, props.primary.indexOf('.')));
  const description = props.relations
    .map((relation) => `${shortName(relation.from, primaryDb)} ${relation.type} ${shortName(relation.to, primaryDb)}`)
    .join('; ');

  // Several stages between the same two collections are drawn as one edge with stacked labels.
  const edges = new Map<string, CollectionRelation[]>();
  for (const relation of props.relations) {
    const key = `${relation.from}\u0000${relation.to}`;
    const list = edges.get(key);
    if (list) list.push(relation);
    else edges.set(key, [relation]);
  }

  return (
    <div className="scroll-thin overflow-x-auto">
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={`Collections read by this pattern: ${description}`}
        className="block"
      >
        <defs>
          <marker id="qp-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0.5 0.8L7 4L0.5 7.2" fill="none" stroke="#17202b" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </marker>
        </defs>
        {[...edges.values()].map((group) => {
          const first = group[0] as CollectionRelation;
          const from = layout.nodes.get(first.from);
          const to = layout.nodes.get(first.to);
          if (!from || !to) return null;
          const selfJoin = first.from === first.to;
          const x1 = from.x + NODE_W;
          const y1 = from.y + NODE_H / 2;
          const x2 = to.x;
          const y2 = to.y + NODE_H / 2;
          const style = EDGE_STYLE[first.type];
          const path = selfJoin
            ? `M${from.x + NODE_W - 40} ${from.y} c 0 -16, 30 -16, 30 0`
            : `M${x1} ${y1} C ${x1 + 36} ${y1}, ${x1 + 14} ${y2}, ${x1 + 50} ${y2} L ${x2 - 2} ${y2}`;
          return (
            <g key={`${first.from}-${first.to}`}>
              <path d={path} fill="none" stroke={style.color} strokeWidth="1.4" strokeDasharray={style.dash} markerEnd="url(#qp-arrow)" />
              {group.map((relation, index) => (
                <text
                  key={index}
                  x={selfJoin ? from.x + NODE_W - 25 : x2 - 12}
                  y={(selfJoin ? from.y - 16 : y2 - 7) - (group.length - 1 - index) * 13}
                  textAnchor={selfJoin ? 'middle' : 'end'}
                  className="mono"
                  style={{ fontSize: 10.5, fill: '#4c5866', paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 4 }}
                >
                  <title>{edgeLabel(relation)}</title>
                  {edgeLabel(relation).length > 24 ? `${edgeLabel(relation).slice(0, 23)}…` : edgeLabel(relation)}
                </text>
              ))}
            </g>
          );
        })}
        {[...layout.nodes.values()].map((node) => {
          const primary = node.namespace === props.primary;
          const name = shortName(node.namespace, primaryDb);
          return (
            <g key={node.namespace}>
              <title>{node.namespace}</title>
              <rect
                x={node.x}
                y={node.y}
                width={NODE_W}
                height={NODE_H}
                rx={6}
                fill={primary ? '#17202b' : '#ffffff'}
                stroke={primary ? '#17202b' : '#aab4c1'}
                strokeWidth="1.2"
              />
              <text
                x={node.x + NODE_W / 2}
                y={node.y + NODE_H / 2 + 4}
                textAnchor="middle"
                className="mono"
                style={{ fontSize: 12, fontWeight: 600, fill: primary ? '#ffffff' : '#17202b' }}
              >
                {name.length > 18 ? `${name.slice(0, 17)}…` : name}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
