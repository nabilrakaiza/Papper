// The QR table-order queue, as the cashier sees it.
//
// Requests arrive from the customer's page through submit_table_order and sit
// in table_requests until a cashier accepts or rejects them. This context holds
// the pending ones, listens for new ones over realtime, and wraps the staff
// RPCs. It writes nothing directly — the cashier has no write grant on the
// queue; see docs/security.md#table-qr-ordering.
//
// It also runs the cashier alarms (hooks/useCashierAlarms.ts), since it is
// mounted for every cashier screen.
import { createContext, useContext, useEffect, useState, ReactNode, useCallback } from "react";
import { supabase } from "../lib/supabase";
import { isConnectionError, NO_CONNECTION } from "../lib/errors";
import { QrSettings, StaffTable, TableRequest, TABLE_REQUEST_TTL_MINUTES } from "../types/tables";
import { useOrders } from "./OrderContext";
import { useCashierAlarms } from "../hooks/useCashierAlarms";

export type AcceptResult =
  | { ok: true; orderId: number; printBatch: number }
  | { ok: false; error: string; shortage?: string };

type TableRequestContextType = {
  /** Pending requests younger than the expiry, oldest first. */
  requests: TableRequest[];
  settings: QrSettings | null;
  error: string | null;
  accept: (requestId: number, orderId: number | null, force?: boolean) => Promise<AcceptResult>;
  reject: (requestId: number, reason: string | null) => Promise<{ error: string | null }>;
  setEnabled: (enabled: boolean) => Promise<{ error: string | null }>;
  refetch: () => Promise<void>;
  /** Active tables and whether each takes QR orders ("Buka meja"). */
  tables: StaffTable[];
  refetchTables: () => Promise<void>;
  openTable: (tableId: number) => Promise<{ error: string | null }>;
  closeTable: (tableId: number) => Promise<{ error: string | null }>;
  /** Link an unpaid order to a table, or move it to another one. */
  moveOrderToTable: (orderId: number, tableId: number) => Promise<{ error: string | null }>;
  /** Whether the queue is on screen — what counts as "someone looked at it". */
  queueOpen: boolean;
  setQueueOpen: (open: boolean) => void;
  /** Slow kitchen lines silenced on this device, by lineKey(). */
  mutedLines: Set<string>;
  muteLines: (keys: string[]) => void;
  /** The superadmin's kitchen system switch (kitchen_settings.kitchen_enabled). */
  kitchenEnabled: boolean;
};

const TableRequestContext = createContext<TableRequestContextType>({} as TableRequestContextType);

const REQUEST_SELECT =
  "id, table_id, customer_name, status, created_at, table_was_open, tables(label, table_areas(name)), table_request_items(id, menu_id, name, price, quantity, note)";

function toRequest(r: any): TableRequest {
  return {
    id: r.id,
    tableId: r.table_id,
    tableLabel: r.tables?.label ?? `Meja ${r.table_id}`,
    tableArea: r.tables?.table_areas?.name ?? null,
    customerName: r.customer_name ?? null,
    // Older rows, from before the column, were all from open tables.
    tableWasOpen: r.table_was_open ?? true,
    status: r.status,
    createdAt: new Date(r.created_at),
    items: (r.table_request_items ?? [])
      .map((i: any) => ({
        id: i.id,
        menuId: i.menu_id,
        name: i.name,
        price: i.price,
        quantity: i.quantity,
        note: i.note ?? null,
      }))
      .sort((a: { id: number }, b: { id: number }) => a.id - b.id),
  };
}

const REASON_TEXT: Record<string, string> = {
  not_found: "Pesanan meja ini tidak ditemukan.",
  not_pending: "Pesanan meja ini sudah ditangani di perangkat lain.",
  order_not_open: "Pesanan tujuan sudah tidak terbuka. Pilih pesanan lain atau buat baru.",
  order_in_correction: "Pesanan tujuan sedang dikoreksi. Pilih pesanan lain atau buat baru.",
  payer_paid: "Pelanggan 1 di pesanan tujuan sudah membayar. Pilih pesanan lain atau buat baru.",
  table_not_found: "Meja tidak ditemukan atau sudah tidak aktif.",
};

/** One row of staff_tables(), as the app uses it. */
export function toStaffTable(t: any): StaffTable {
  return {
    id: t.id,
    label: t.label,
    areaId: t.area_id ?? null,
    area: t.area ?? null,
    areaSort: t.area_sort ?? null,
    sortOrder: t.sort_order ?? null,
    openReason: t.open_reason ?? null,
    openUntil: t.open_until ? new Date(t.open_until) : null,
    unpaidOrderIds: t.unpaid_order_ids ?? [],
  };
}

export function TableRequestProvider({ children }: { children: ReactNode }) {
  const [requests, setRequests] = useState<TableRequest[]>([]);
  const [settings, setSettings] = useState<QrSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const [tables, setTables] = useState<StaffTable[]>([]);

  // Here rather than on the order list so the alarms keep ringing while the
  // cashier is on another tab or in the middle of a new order.
  const { orders } = useOrders();
  const { muted: mutedLines, muteLines, kitchenEnabled } = useCashierAlarms({ requests, orders, queueOpen });

  const fetchRequests = useCallback(async () => {
    try {
      // The database expires anything older lazily, so filter here too rather
      // than show a request the accept would refuse.
      const since = new Date(Date.now() - TABLE_REQUEST_TTL_MINUTES * 60000).toISOString();
      const { data, error } = await supabase
        .from("table_requests")
        .select(REQUEST_SELECT)
        .eq("status", "pending")
        .gte("created_at", since)
        .order("created_at", { ascending: true });

      if (error) {
        setError("Gagal memuat pesanan meja.");
        return;
      }
      setRequests((data ?? []).map(toRequest));
      setError(null);
    } catch (e) {
      console.error("Failed to fetch table requests:", e);
      setError("Gagal memuat pesanan meja.");
    }
  }, []);

  const fetchSettings = useCallback(async () => {
    const { data } = await supabase
      .from("qr_settings")
      .select("enabled, opens_at, closes_at")
      .maybeSingle();
    if (data) {
      setSettings({
        enabled: data.enabled,
        opensAt: String(data.opens_at).slice(0, 5),
        closesAt: String(data.closes_at).slice(0, 5),
      });
    }
  }, []);

  // Whether a table is open depends on the clock (Buka meja runs out after 30
  // minutes) as much as on events, so this polls with the
  // queue rather than listening for changes.
  const fetchTables = useCallback(async () => {
    try {
      const { data, error } = await supabase.rpc("staff_tables");
      if (error) {
        console.error("Failed to fetch tables:", error);
        return;
      }
      setTables(((data as any[]) ?? []).map(toStaffTable));
    } catch (e) {
      console.error("Failed to fetch tables:", e);
    }
  }, []);

  useEffect(() => {
    fetchRequests();
    fetchSettings();
    fetchTables();

    const channel = supabase
      .channel("table-requests-channel")
      .on("postgres_changes", { event: "*", schema: "public", table: "table_requests" }, () => {
        fetchRequests();
      })
      .subscribe();

    // Requests age out without any event, and a device that missed a realtime
    // message (a dropped socket) should still catch up within a minute.
    const interval = setInterval(() => {
      fetchRequests();
      fetchSettings();
      fetchTables();
    }, 60000);

    return () => {
      supabase.removeChannel(channel);
      clearInterval(interval);
    };
  }, [fetchRequests, fetchSettings, fetchTables]);

  // The open state follows the orders too: an accepted request or a payment
  // opens or closes a table.
  useEffect(() => {
    fetchTables();
  }, [orders, fetchTables]);

  const accept = async (requestId: number, orderId: number | null, force = false): Promise<AcceptResult> => {
    try {
      const { data, error } = await supabase.rpc("accept_table_request", {
        p_request_id: requestId,
        p_order_id: orderId,
        p_force: force,
      });

      if (error) {
        if (isConnectionError(error)) {
          return { ok: false, error: `${NO_CONNECTION} Pesanan meja belum diterima.` };
        }
        // Stock ran out between the check and the deduction; nothing was saved.
        if (error.message.includes("Insufficient stock")) {
          return { ok: false, error: "", shortage: "Satu atau lebih bahan habis. Tetap terima?" };
        }
        return { ok: false, error: "Gagal menerima pesanan meja. Silakan coba lagi." };
      }

      if (!data?.ok) {
        if (data?.reason === "shortage") {
          const names = (data.shortages ?? []).map((s: any) => s.stock_name).join(", ");
          return { ok: false, error: "", shortage: `Stok menipis: ${names}. Tetap terima?` };
        }
        if (data?.reason === "not_pending" && data?.status === "expired") {
          await fetchRequests();
          return { ok: false, error: "Pesanan meja sudah kedaluwarsa (lebih dari 10 menit)." };
        }
        await fetchRequests();
        return { ok: false, error: REASON_TEXT[data?.reason] ?? "Gagal menerima pesanan meja." };
      }

      await fetchRequests();
      fetchTables();
      return { ok: true, orderId: data.order_id, printBatch: data.print_batch };
    } catch (e) {
      console.error("Failed to accept table request:", e);
      // Not "failed": the accept may have landed. The queue and the order list
      // will both say so after a refresh.
      return { ok: false, error: "Tidak yakin pesanan meja diterima. Periksa daftar pesanan sebelum mencoba lagi." };
    }
  };

  const reject = async (requestId: number, reason: string | null) => {
    try {
      const { data, error } = await supabase.rpc("reject_table_request", {
        p_request_id: requestId,
        p_reason: reason,
      });
      if (error) {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Pesanan meja belum ditolak.` };
        return { error: "Gagal menolak pesanan meja." };
      }
      await fetchRequests();
      if (!data?.ok) return { error: REASON_TEXT[data?.reason] ?? "Gagal menolak pesanan meja." };
      return { error: null };
    } catch (e) {
      console.error("Failed to reject table request:", e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  const setEnabled = async (enabled: boolean) => {
    const { error } = await supabase.rpc("set_qr_ordering_enabled", { p_enabled: enabled });
    if (error) {
      if (isConnectionError(error)) return { error: NO_CONNECTION };
      return { error: "Gagal mengubah status pesan lewat QR." };
    }
    await fetchSettings();
    return { error: null };
  };

  const tableAction = async (
    rpc: "open_table" | "close_table",
    tableId: number,
    failure: string
  ): Promise<{ error: string | null }> => {
    try {
      const { data, error } = await supabase.rpc(rpc, { p_table_id: tableId });
      if (error) {
        if (isConnectionError(error)) return { error: NO_CONNECTION };
        return { error: failure };
      }
      await fetchTables();
      if (!data?.ok) return { error: REASON_TEXT[data?.reason] ?? failure };
      return { error: null };
    } catch (e) {
      console.error(`Failed to ${rpc}:`, e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  const openTable = (tableId: number) => tableAction("open_table", tableId, "Gagal membuka meja.");
  const closeTable = (tableId: number) => tableAction("close_table", tableId, "Gagal menutup meja.");

  const moveOrderToTable = async (orderId: number, tableId: number) => {
    try {
      const { data, error } = await supabase.rpc("set_order_table", {
        p_order_id: orderId,
        p_table_id: tableId,
      });
      if (error) {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Pesanan belum dipindah.` };
        return { error: "Gagal memindahkan pesanan." };
      }
      await fetchTables();
      if (!data?.ok) return { error: REASON_TEXT[data?.reason] ?? "Gagal memindahkan pesanan." };
      return { error: null };
    } catch (e) {
      console.error("Failed to move order:", e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  return (
    <TableRequestContext.Provider
      value={{
        requests,
        settings,
        error,
        accept,
        reject,
        setEnabled,
        refetch: fetchRequests,
        tables,
        refetchTables: fetchTables,
        openTable,
        closeTable,
        moveOrderToTable,
        queueOpen,
        setQueueOpen,
        mutedLines,
        muteLines,
        kitchenEnabled,
      }}
    >
      {children}
    </TableRequestContext.Provider>
  );
}

export const useTableRequests = () => useContext(TableRequestContext);
