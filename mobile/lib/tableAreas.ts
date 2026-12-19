// Grouping, sorting and searching tables by area, for every table list in the
// app (Order Baru, the Meja sheet, Pindah meja, Gabung meja, Meja & QR).
// See docs/architecture.md#tables-and-areas.
import { NO_AREA_NAME, StaffTable } from "../types/tables";

/**
 * "J3-2" before "J3-10", "c1" next to "C1". Compares runs of digits as
 * numbers, by hand rather than with Intl, so it is the same on every device.
 */
export function compareLabels(a: string, b: string): number {
  const pa = a.toLowerCase().match(/\d+|\D+/g) ?? [];
  const pb = b.toLowerCase().match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const nx = /^\d/.test(x);
    const ny = /^\d/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

/**
 * Tables in their order within an area: the place the superadmin gave them
 * (tables.sort_order, J1-01 before DS-01 in Area Jurang), then the label for
 * a tie or a table with no place yet.
 */
export function compareTables(
  a: { label: string; sortOrder?: number | null },
  b: { label: string; sortOrder?: number | null }
): number {
  const sa = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
  const sb = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
  return sa - sb || compareLabels(a.label, b.label);
}

/** Letters and digits only, lower case: "J3", "j3-" and "J 3" all find "J3-02". */
export function searchKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Whether a table matches what the cashier typed: its code, or its area's name. */
export function matchesTableQuery(label: string, area: string | null, query: string): boolean {
  const key = searchKey(query);
  if (!key) return true;
  return searchKey(label).includes(key) || (area != null && searchKey(area).includes(key));
}

/** "Area Jurang · J3-02", or the label alone for a table in Lainnya. */
export function tableDisplayName(label: string, area: string | null | undefined): string {
  return area ? `${area} · ${label}` : label;
}

export type AreaGroup<T> = {
  /** The area's id, or null for Lainnya. */
  areaId: number | null;
  name: string;
  items: T[];
};

type Groupable = { areaId: number | null; area: string | null; areaSort?: number | null };

/**
 * Items grouped by area, areas in `areaOrder` (or the items' own areaSort),
 * Lainnya last, each group in the order `compare` gives.
 */
export function groupByArea<T extends Groupable>(
  items: T[],
  compare: (a: T, b: T) => number,
  areaOrder?: { id: number; sortOrder: number }[]
): AreaGroup<T>[] {
  const sortOf = new Map<number, number>();
  areaOrder?.forEach((a) => sortOf.set(a.id, a.sortOrder));

  const groups = new Map<number | null, AreaGroup<T> & { sort: number }>();
  for (const item of items) {
    const key = item.areaId ?? null;
    let g = groups.get(key);
    if (!g) {
      g = {
        areaId: key,
        name: key == null ? NO_AREA_NAME : item.area ?? NO_AREA_NAME,
        items: [],
        sort: key == null ? Number.POSITIVE_INFINITY : sortOf.get(key) ?? item.areaSort ?? Number.MAX_SAFE_INTEGER,
      };
      groups.set(key, g);
    }
    g.items.push(item);
  }

  return [...groups.values()]
    .sort((a, b) => a.sort - b.sort || compareLabels(a.name, b.name))
    .map(({ areaId, name, items: list }) => ({ areaId, name, items: [...list].sort(compare) }));
}

export type TableState = "order" | "opened" | "closed";

/**
 * A table at a glance: it has an unpaid order, it is open (Buka meja) with no
 * order yet, or it is empty. Whether its QR takes orders is `openReason`; a
 * table closed with Tutup meja can still have an unpaid order from before.
 */
export function tableState(t: StaffTable): TableState {
  if (t.unpaidOrderIds.length > 0 || t.openReason === "order") return "order";
  if (t.openReason === "opened") return "opened";
  return "closed";
}

/** In use: open for QR orders, or with an unpaid order on it. */
export const isTableOpen = (t: StaffTable) => tableState(t) !== "closed";

/** Most tables one bulk add makes; bulk_create_tables refuses more. */
export const BULK_MAX_TABLES = 100;

export type BulkPlan = {
  /** For bulk_create_tables. */
  from: number;
  to: number;
  pad: number;
  labels: string[];
};

/**
 * What Tambah banyak will make: prefix "J3-" with "01" to "05" is J3-01 ..
 * J3-05. A leading zero in either number pads every number to that width;
 * "1" to "10" is not padded. The same labels bulk_create_tables builds.
 * Returns an error message instead when the input can't be used.
 */
export function planBulkTables(prefix: string, fromText: string, toText: string): BulkPlan | { error: string } {
  const f = fromText.trim();
  const t = toText.trim();
  if (!/^\d{1,4}$/.test(f) || !/^\d{1,4}$/.test(t)) return { error: "Isi nomor awal dan akhir, mis. 01 dan 05." };
  const from = Number(f);
  const to = Number(t);
  if (to < from) return { error: "Nomor akhir harus sama atau lebih besar dari nomor awal." };
  if (to - from + 1 > BULK_MAX_TABLES) return { error: `Paling banyak ${BULK_MAX_TABLES} meja sekali tambah.` };
  const padded = (s: string) => s.length > 1 && s.startsWith("0");
  const pad = padded(f) || padded(t) ? Math.max(f.length, t.length) : 0;
  const cleanPrefix = prefix.replace(/^\s+/, "");
  const labels: string[] = [];
  for (let n = from; n <= to; n++) labels.push(cleanPrefix + String(n).padStart(pad, "0"));
  if (labels.some((l) => l.trim().length === 0 || l.length > 40)) {
    return { error: "Nama meja paling panjang 40 huruf." };
  }
  return { from, to, pad, labels };
}
