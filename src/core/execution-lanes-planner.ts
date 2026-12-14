import { type CollisionDirection, type CollisionVerdict } from './contracts';

export interface LaneEdge {
  readonly issueA: string;
  readonly issueB: string;
  readonly verdict: CollisionVerdict;
  readonly direction: CollisionDirection;
  readonly entityKey: string;
}

export interface LaneStep {
  readonly step: number;
  readonly tickets: readonly string[];
}

export interface SuggestedLanesResult {
  readonly steps: readonly LaneStep[];
  readonly duplicateGroups: readonly (readonly string[])[];
  readonly cycles: readonly string[];
  readonly unconnected: readonly string[];
  readonly note: string;
}

/**
 * Builds deterministic suggested execution lanes from non-benign collisions.
 * Implements chapter 14.2: directed edges order earlier -> later, connected nodes
 * never share a step, duplicates are grouped, and cycles are flagged for humans.
 */
export function buildSuggestedLanes(
  ticketKeys: readonly string[],
  edges: readonly LaneEdge[],
): SuggestedLanesResult {
  const uniqueTickets = [...new Set(ticketKeys.map((k) => k.trim()).filter(Boolean))];
  const ticketSet = new Set(uniqueTickets);

  const nonBenign = edges.filter(
    (e) =>
      e.verdict !== 'benign_overlap' &&
      ticketSet.has(e.issueA) &&
      ticketSet.has(e.issueB) &&
      e.issueA !== e.issueB,
  );

  // 1. Group duplicate_work pairs via union-find.
  const parent = new Map<string, string>();
  for (const t of uniqueTickets) parent.set(t, t);
  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur) ?? cur;
    }
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(rb, ra);
    }
  };

  for (const e of nonBenign) {
    if (e.verdict === 'duplicate_work') {
      union(e.issueA, e.issueB);
    }
  }

  const dupBuckets = new Map<string, string[]>();
  for (const t of uniqueTickets) {
    const root = find(t);
    const list = dupBuckets.get(root) ?? [];
    list.push(t);
    dupBuckets.set(root, list);
  }
  const duplicateGroups = [...dupBuckets.values()].filter((g) => g.length > 1);

  // 2. Build directed and undirected adjacency among connected tickets.
  const connectedSet = new Set<string>();
  const directedOut = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const conflictAdj = new Map<string, Set<string>>();

  for (const t of uniqueTickets) {
    directedOut.set(t, new Set());
    inDegree.set(t, 0);
    conflictAdj.set(t, new Set());
  }

  for (const e of nonBenign) {
    connectedSet.add(e.issueA);
    connectedSet.add(e.issueB);
    conflictAdj.get(e.issueA)?.add(e.issueB);
    conflictAdj.get(e.issueB)?.add(e.issueA);

    if (e.direction === 'a_before_b') {
      const out = directedOut.get(e.issueA);
      if (out && !out.has(e.issueB)) {
        out.add(e.issueB);
        inDegree.set(e.issueB, (inDegree.get(e.issueB) ?? 0) + 1);
      }
    } else if (e.direction === 'b_before_a') {
      const out = directedOut.get(e.issueB);
      if (out && !out.has(e.issueA)) {
        out.add(e.issueA);
        inDegree.set(e.issueA, (inDegree.get(e.issueA) ?? 0) + 1);
      }
    }
  }

  const unconnected = uniqueTickets.filter((t) => !connectedSet.has(t));
  const connected = uniqueTickets.filter((t) => connectedSet.has(t));

  // 3. Kahn's topological layering for directed edges, keeping connected nodes apart.
  const stepOf = new Map<string, number>();
  const queue: string[] = connected.filter((t) => (inDegree.get(t) ?? 0) === 0);
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    visited.add(current);

    let minStep = stepOf.get(current) ?? 1;
    // Ensure current does not share a step with any already-placed neighbor.
    const neighbors = conflictAdj.get(current) ?? new Set<string>();
    const usedByNeighbors = new Set<number>();
    for (const nb of neighbors) {
      const nbStep = stepOf.get(nb);
      if (nbStep !== undefined) {
        usedByNeighbors.add(nbStep);
      }
    }
    while (usedByNeighbors.has(minStep)) {
      minStep += 1;
    }
    stepOf.set(current, minStep);

    for (const next of directedOut.get(current) ?? []) {
      const existingNextStep = stepOf.get(next) ?? 1;
      if (existingNextStep <= minStep) {
        stepOf.set(next, minStep + 1);
      }
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  const cycles = connected.filter((t) => !visited.has(t));

  // Place unconnected tickets in Step 1 (safe to run in parallel with step 1).
  for (const t of unconnected) {
    stepOf.set(t, 1);
  }

  const stepBuckets = new Map<number, string[]>();
  for (const [ticket, stepNum] of stepOf.entries()) {
    const list = stepBuckets.get(stepNum) ?? [];
    list.push(ticket);
    stepBuckets.set(stepNum, list);
  }

  const steps: LaneStep[] = [...stepBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([step, tickets]) => ({ step, tickets }));

  return {
    steps,
    duplicateGroups,
    cycles,
    unconnected,
    note: 'No known collision means no overlap was detected in checked fields; it does not guarantee tickets are safe.',
  };
}
