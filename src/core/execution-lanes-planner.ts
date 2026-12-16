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
  readonly blockedPairs: readonly LaneEdge[];
  readonly blockedTickets: readonly string[];
  readonly cycles: readonly string[];
  readonly unconnected: readonly string[];
  readonly note: string;
}

function findCycleNodes(
  tickets: readonly string[],
  directedOut: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  let nextIndex = 0;
  const indexByTicket = new Map<string, number>();
  const lowLinkByTicket = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycleNodes = new Set<string>();

  const connect = (ticket: string): void => {
    indexByTicket.set(ticket, nextIndex);
    lowLinkByTicket.set(ticket, nextIndex);
    nextIndex += 1;
    stack.push(ticket);
    onStack.add(ticket);

    for (const next of directedOut.get(ticket) ?? []) {
      if (!indexByTicket.has(next)) {
        connect(next);
        lowLinkByTicket.set(
          ticket,
          Math.min(lowLinkByTicket.get(ticket)!, lowLinkByTicket.get(next)!),
        );
      } else if (onStack.has(next)) {
        lowLinkByTicket.set(
          ticket,
          Math.min(lowLinkByTicket.get(ticket)!, indexByTicket.get(next)!),
        );
      }
    }

    if (lowLinkByTicket.get(ticket) === indexByTicket.get(ticket)) {
      const component: string[] = [];
      let member: string | undefined;
      do {
        member = stack.pop();
        if (member !== undefined) {
          onStack.delete(member);
          component.push(member);
        }
      } while (member !== undefined && member !== ticket);
      if (component.length > 1) {
        for (const item of component) cycleNodes.add(item);
      }
    }
  };

  for (const ticket of tickets) {
    if (!indexByTicket.has(ticket)) connect(ticket);
  }
  return cycleNodes;
}

/**
 * Builds deterministic execution lanes from stored collision results.
 * Ordering dependencies become directed edges. Unresolved conflicts and
 * duplicate-work groups are surfaced for human resolution, not scheduled as
 * if a safe execution order had been established.
 */
export function buildSuggestedLanes(
  ticketKeys: readonly string[],
  edges: readonly LaneEdge[],
): SuggestedLanesResult {
  const uniqueTickets = [...new Set(ticketKeys.map((key) => key.trim()).filter(Boolean))];
  const ticketSet = new Set(uniqueTickets);
  const relevant = edges.filter(
    (edge) =>
      edge.verdict !== 'benign_overlap' &&
      ticketSet.has(edge.issueA) &&
      ticketSet.has(edge.issueB) &&
      edge.issueA !== edge.issueB,
  );

  // Duplicate-work pairs are grouped for consolidation, not scheduled twice.
  const parent = new Map<string, string>();
  for (const ticket of uniqueTickets) parent.set(ticket, ticket);
  const find = (ticket: string): string => {
    let current = ticket;
    while (parent.get(current) !== current) {
      current = parent.get(current) ?? current;
    }
    return current;
  };
  const union = (left: string, right: string) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };
  for (const edge of relevant) {
    if (edge.verdict === 'duplicate_work') union(edge.issueA, edge.issueB);
  }
  const duplicateBuckets = new Map<string, string[]>();
  for (const ticket of uniqueTickets) {
    const root = find(ticket);
    const group = duplicateBuckets.get(root) ?? [];
    group.push(ticket);
    duplicateBuckets.set(root, group);
  }
  const duplicateGroups = [...duplicateBuckets.values()].filter((group) => group.length > 1);

  // A conflict cannot be resolved by sequencing alone. Keep it out of the lanes.
  const blockedPairs = relevant.filter(
    (edge) => edge.verdict === 'conflict' ||
      (edge.verdict === 'ordering_dependency' && edge.direction === 'none'),
  );
  const blockedTicketSet = new Set<string>();
  for (const edge of blockedPairs) {
    blockedTicketSet.add(edge.issueA);
    blockedTicketSet.add(edge.issueB);
  }
  for (const group of duplicateGroups) {
    for (const ticket of group) blockedTicketSet.add(ticket);
  }

  const allOrderingEdges = relevant.filter(
    (edge) => edge.verdict === 'ordering_dependency' && edge.direction !== 'none',
  );
  // If a prerequisite is blocked, its dependent ticket must also stay out of the lanes.
  let propagated = true;
  while (propagated) {
    propagated = false;
    for (const edge of allOrderingEdges) {
      const prerequisite = edge.direction === 'a_before_b' ? edge.issueA : edge.issueB;
      const dependent = edge.direction === 'a_before_b' ? edge.issueB : edge.issueA;
      if (blockedTicketSet.has(prerequisite) && !blockedTicketSet.has(dependent)) {
        blockedTicketSet.add(dependent);
        propagated = true;
      }
    }
  }
  const orderingEdges = allOrderingEdges.filter(
    (edge) => !blockedTicketSet.has(edge.issueA) && !blockedTicketSet.has(edge.issueB),
  );
  const connectedSet = new Set<string>();
  const directedOut = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, Set<string>>();
  for (const ticket of uniqueTickets) {
    directedOut.set(ticket, new Set());
    inDegree.set(ticket, 0);
    adjacency.set(ticket, new Set());
  }

  for (const edge of orderingEdges) {
    connectedSet.add(edge.issueA);
    connectedSet.add(edge.issueB);
    adjacency.get(edge.issueA)?.add(edge.issueB);
    adjacency.get(edge.issueB)?.add(edge.issueA);

    const from = edge.direction === 'a_before_b' ? edge.issueA : edge.issueB;
    const to = edge.direction === 'a_before_b' ? edge.issueB : edge.issueA;
    const outgoing = directedOut.get(from);
    if (outgoing && !outgoing.has(to)) {
      outgoing.add(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  }

  const unconnected = uniqueTickets.filter(
    (ticket) => !connectedSet.has(ticket) && !blockedTicketSet.has(ticket),
  );
  const connected = uniqueTickets.filter((ticket) => connectedSet.has(ticket));

  // Kahn's topological layering. Connected tickets cannot share a step.
  const stepOf = new Map<string, number>();
  const queue = connected.filter((ticket) => (inDegree.get(ticket) ?? 0) === 0);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited.add(current);
    let step = stepOf.get(current) ?? 1;
    const usedNeighborSteps = new Set<number>();
    for (const neighbor of adjacency.get(current) ?? []) {
      const neighborStep = stepOf.get(neighbor);
      if (neighborStep !== undefined) usedNeighborSteps.add(neighborStep);
    }
    while (usedNeighborSteps.has(step)) step += 1;
    stepOf.set(current, step);

    for (const next of directedOut.get(current) ?? []) {
      const nextStep = stepOf.get(next) ?? 1;
      if (nextStep <= step) stepOf.set(next, step + 1);
      const nextDegree = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }

  const unprocessed = connected.filter((ticket) => !visited.has(ticket));
  const cycleNodes = findCycleNodes(connected, directedOut);
  const finalBlockedTicketSet = new Set(blockedTicketSet);
  for (const ticket of unprocessed) finalBlockedTicketSet.add(ticket);
  for (const ticket of unconnected) stepOf.set(ticket, 1);

  const stepBuckets = new Map<number, string[]>();
  for (const [ticket, step] of stepOf.entries()) {
    const group = stepBuckets.get(step) ?? [];
    group.push(ticket);
    stepBuckets.set(step, group);
  }
  const steps = [...stepBuckets.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([step, tickets]) => ({ step, tickets }));

  const blockedTickets = uniqueTickets.filter((ticket) => finalBlockedTicketSet.has(ticket));
  const cycles = uniqueTickets.filter((ticket) => cycleNodes.has(ticket));
  const note =
    blockedPairs.length > 0 || duplicateGroups.length > 0 || cycles.length > 0
      ? 'Conflicts, duplicate-work groups, and dependency cycles need human resolution and are not placed in execution steps.'
      : 'No known collision means no overlap was detected in checked fields; it does not guarantee tickets are safe.';

  return {
    steps,
    duplicateGroups,
    blockedPairs,
    blockedTickets,
    cycles,
    unconnected,
    note,
  };
}
