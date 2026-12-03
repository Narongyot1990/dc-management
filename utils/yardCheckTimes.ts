import type { YardCheck, YardCheckHistory } from '@/types';

function latestTime(values: (string | Date | undefined)[]): Date | null {
  let latest: Date | null = null;
  for (const value of values) {
    if (!value) continue;
    const at = new Date(value);
    if (Number.isFinite(at.getTime()) && (!latest || at > latest)) latest = at;
  }
  return latest;
}

export function lastYardSaveAt(records: YardCheck[]): Date | null {
  return latestTime(records.map(record =>
    latestTime([record.updatedAt, record.updated_at, ...(record.history ?? []).map(event => event.at)])
    ?? record.checked_at
  ));
}

export function lastYardEventAt(record: YardCheck, action: YardCheckHistory['action']): Date | null {
  return latestTime(record.history?.filter(event => event.action === action).map(event => event.at) ?? []);
}

export function yardDepartureAt(record: YardCheck): Date | null {
  return lastYardEventAt(record, 'out') ??
    latestTime([record.updated_at]) ??
    latestTime([record.updatedAt]) ??
    latestTime([record.checked_at]);
}
