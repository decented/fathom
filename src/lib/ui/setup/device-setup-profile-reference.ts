/** Display/routing selector only. Every native command independently proves the
 * actual registry and protected context. Never turn malformed marked rows into
 * ordinary profiles, initial resume, or generic removal. */
export function deviceSetupReference(row: { id: string }): { profile: string; reservation: string; removing: boolean } | null {
  const descriptor = Object.getOwnPropertyDescriptor(row, 'deviceSetup');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string' || !/^[0-9a-f]{32}$/.test(row.id)) return null;
  const marker = descriptor.value;
  if (/^[0-9a-f]{32}$/.test(marker)) return Object.freeze({ profile: row.id, reservation: marker, removing: false });
  if (/^rm1:[0-9a-f]{32}$/.test(marker)) return Object.freeze({ profile: row.id, reservation: marker.slice(4), removing: true });
  return null;
}
