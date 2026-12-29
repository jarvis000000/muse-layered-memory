/**
 * Client-side batch caps, mirroring the server request schemas.
 * Selection UIs can hold more items than one action call accepts
 * (scan hits cap at 3000 vs delete-lines 500 / whitelist-add
 * 1000; backups list at 1000 vs delete-backups names 500), so
 * batch mutations chunk sequentially instead of sending one
 * oversized request the schema rejects wholesale.
 */
export const DELETE_LINES_BATCH_MAX = 500;
export const WHITELIST_ADD_BATCH_MAX = 1000;
export const DELETE_BACKUPS_BATCH_MAX = 500;

export function chunkArray<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const step = Math.max(1, Math.floor(size) || 1);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += step) {
    chunks.push(items.slice(i, i + step));
  }
  return chunks;
}
