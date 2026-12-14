export function normalizeEntityName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s/:]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '');
}

export function resolveEntityAlias(
  rawEntity: string,
  aliases: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  const normalizedMap = new Map<string, string>();
  const entries: Iterable<readonly [string, string]> =
    aliases instanceof Map
      ? (aliases as ReadonlyMap<string, string>).entries()
      : Object.entries(aliases);

  for (const [k, v] of entries) {
    const nk = normalizeEntityName(k);
    const nv = normalizeEntityName(v);
    if (nk.length > 0 && nv.length > 0) {
      normalizedMap.set(nk, nv);
    }
  }

  let current = normalizeEntityName(rawEntity);
  const visited = new Set<string>();
  for (let hop = 0; hop < 5; hop++) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    const next = normalizedMap.get(current);
    if (!next || next === current) {
      break;
    }
    current = next;
  }

  return current;
}
