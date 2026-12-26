// The QR table-order queue, as the cashier sees it.
//
// Requests arrive from the customer's page through submit_table_order and sit
// in table_requests until a cashier accepts or rejects them. This context holds
// the pending ones, listens for new ones over realtime, and wraps the staff
// RPCs. It writes nothing directly — the cashier has no write grant on the
// queue; see docs/security.md#table-qr-ordering.
//
// Customer requests (table_calls: the bill, cutlery, a waiter, ...) arrive the
// same way and share the queue screen, but are not orders: accepted, then done.
//
// The cashier can answer either with one short message, before or after
// accepting (reply_table_*); the customer's page shows it.
//
// It also runs the cashier alarms (hooks/useCashierAlarms.ts), since it is
// mounted for every cashier screen, and registers the tablet for the push
// notifications that ring when the app is not in front (hooks/usePush.ts).
import { createContext, useContext, useEffect, useRef, useState, ReactNode, useCallback } from "react";
import { AppState } from "react-native";
import { supabase } from "../lib/supabase";
import { isConnectionError, NO_CONNECTION } from "../lib/errors";
import {
  CustomerReply,
  QrSettings,
  StaffTable,
  TableCall,
  TableCheck,
  TableRequest,
  REPLY_WINDOW_MINUTES,
  TABLE_REQUEST_TTL_MINUTES,
} from "../types/tables";
import { useOrders } from "./OrderContext";
import { useCashierAlarms } from "../hooks/useCashierAlarms";
import { usePushRegistration } from "../hooks/usePush";

export type AcceptResult =
  | { ok: true; orderId: number; printBatch: number }
  | { ok: false; error: string; shortage?: string };

type TableRequestContextType = {
  /** Pending requests younger than the expiry, oldest first. */
  requests: TableRequest[];
  /** Expired orders nobody accepted or ticked off yet ("Terlewat"), oldest first. */
  missed: TableRequest[];
  markMissedChecked: (requestId: number) => Promise<{ error: string | null }>;
  settings: QrSettings | null;
  error: string | null;
  accept: (requestId: number, orderId: number | null, force?: boolean) => Promise<AcceptResult>;
  reject: (requestId: number, reason: string | null) => Promise<{ error: string | null }>;
  setEnabled: (enabled: boolean) => Promise<{ error: string | null }>;
  /** Customer requests nobody has finished yet, oldest first. */
  calls: TableCall[];
  setCallStatus: (callId: number, status: "accepted" | "done" | "rejected") => Promise<{ error: string | null }>;
  setCallsEnabled: (enabled: boolean) => Promise<{ error: string | null }>;
  /** Messages to the customer: about a waiting order, an accepted one, a request. */
  replyToRequest: (requestId: number, text: string) => Promise<{ error: string | null }>;
  replyToOrder: (orderId: number, text: string) => Promise<{ error: string | null }>;
  replyToCall: (callId: number, text: string) => Promise<{ error: string | null }>;
  /**
   * The orders a customer's phone is still following, by order id, with the
   * last reply sent to it. Only these can be answered.
   */
  orderReplies: Map<number, CustomerReply | null>;
  refetch: () => Promise<void>;
  /** Active tables and whether each takes QR orders ("Buka meja"). */
  tables: StaffTable[];
  refetchTables: () => Promise<void>;
  openTable: (tableId: number) => Promise<{ error: string | null }>;
  closeTable: (tableId: number) => Promise<{ error: string | null }>;
  /** Link an unpaid order to a table, or move it to another one. */
  moveOrderToTable: (orderId: number, tableId: number) => Promise<{ error: string | null }>;
  /** Tables with an unpaid bill and no new order for a while, longest first. */
  checks: TableCheck[];
  /** "Masih ada" (present) restarts the clock; "Sudah pergi" also closes the table. */
  answerCheck: (check: TableCheck, present: boolean) => Promise<{ error: string | null }>;
  /** Turn the table check alarm on or off for these tables. */
  setCheckAlarm: (tableIds: number[], enabled: boolean) => Promise<{ error: string | null }>;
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

// Mirrors expire_stale_table_calls: unanswered for 30 minutes, or accepted two
// hours ago (so at most two and a half since it was sent).
const CALL_PENDING_TTL_MS = 30 * 60_000;
const CALL_WINDOW_MS = 150 * 60_000;

// How long a missed order stays listed if nobody ticks it off. Long enough for
// the next shift to see it, short enough that yesterday's do not pile up.
const MISSED_WINDOW_MS = 6 * 60 * 60_000;

const REQUEST_JOINS =
  "tables(label, table_areas(name)), table_request_items(id, menu_id, name, price, quantity, note)";
// Every column, so a database without the newer ones still answers.
const REQUEST_SELECT = `*, ${REQUEST_JOINS}`;

/** Undefined when the database has no replies yet. */
function toReply(r: any): CustomerReply | null | undefined {
  if (r.reply === undefined) return undefined;
  return r.reply && r.replied_at ? { text: r.reply, at: new Date(r.replied_at) } : null;
}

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
    reply: toReply(r),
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

function toCall(c: any): TableCall {
  return {
    id: c.id,
    tableId: c.table_id,
    tableLabel: c.tables?.label ?? `Meja ${c.table_id}`,
    tableArea: c.tables?.table_areas?.name ?? null,
    kind: c.kind,
    note: c.note ?? null,
    status: c.status,
    tableWasOpen: c.table_was_open ?? true,
    createdAt: new Date(c.created_at),
    reply: toReply(c),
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

const REPLY_REASON_TEXT: Record<string, string> = {
  empty: "Tulis dulu pesannya.",
  not_found: "Pesanan atau permintaan ini tidak ditemukan.",
  not_pending: "Pesanan ini sudah ditangani. Kalau diterima, balas dari kartu pesanannya.",
  already_handled: "Permintaan ini sudah selesai atau ditolak.",
  order_not_open: "Pesanan ini sudah dibayar atau dibatalkan.",
  no_phone: "Tidak ada HP pelanggan yang masih mengikuti pesanan ini.",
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
    checkAlarm: t.check_alarm ?? null,
  };
}

/** One entry of tables_to_check(). */
function toTableCheck(c: any): TableCheck {
  return {
    key: c.key,
    label: c.label ?? "Tanpa meja",
    area: c.area ?? null,
    orderIds: c.order_ids ?? [],
    lastOrderAt: new Date(c.last_order_at),
    dueAt: new Date(c.due_at),
  };
}

export function TableRequestProvider({ children }: { children: ReactNode }) {
  const [requests, setRequests] = useState<TableRequest[]>([]);
  const [calls, setCalls] = useState<TableCall[]>([]);
  const [missed, setMissed] = useState<TableRequest[]>([]);
  const [orderReplies, setOrderReplies] = useState<Map<number, CustomerReply | null>>(new Map());
  // Ticked off on this tablet, for a database that cannot store it yet.
  const checkedHere = useRef<Set<number>>(new Set());
  const [settings, setSettings] = useState<QrSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const [tables, setTables] = useState<StaffTable[]>([]);
  const [checks, setChecks] = useState<TableCheck[]>([]);

  // Here rather than on the order list so the alarms keep ringing while the
  // cashier is on another tab or in the middle of a new order.
  const { orders } = useOrders();
  const { muted: mutedLines, muteLines, kitchenEnabled } = useCashierAlarms({
    requests,
    calls,
    checks,
    orders,
    queueOpen,
  });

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

  // Orders that ran out of time. Expiry is lazy in the database, so one past
  // the limit may still say 'pending'.
  const fetchMissed = useCallback(async () => {
    try {
      const now = Date.now();
      const { data, error } = await supabase
        .from("table_requests")
        .select(REQUEST_SELECT)
        .in("status", ["pending", "expired"])
        .gte("created_at", new Date(now - MISSED_WINDOW_MS).toISOString())
        .lt("created_at", new Date(now - TABLE_REQUEST_TTL_MINUTES * 60000).toISOString())
        .order("created_at", { ascending: true });
      if (error) {
        console.warn("Failed to fetch missed table orders:", error.message);
        return;
      }
      setMissed(
        ((data as any[]) ?? [])
          .filter((r) => !r.missed_checked_at && !checkedHere.current.has(r.id))
          .map(toRequest)
      );
    } catch (e) {
      console.warn("Failed to fetch missed table orders:", e);
    }
  }, []);

  // A failed fetch keeps what is on screen: the next one is a minute away, and
  // a dropped connection must not make a waiting customer disappear.
  const fetchCalls = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from("table_calls")
        .select("*, tables(label, table_areas(name))")
        .in("status", ["pending", "accepted"])
        .gte("created_at", new Date(Date.now() - CALL_WINDOW_MS).toISOString())
        .order("created_at", { ascending: true });
      if (error) {
        console.warn("Failed to fetch table calls:", error.message);
        return;
      }
      // The database expires unanswered ones lazily; drop them here on time.
      const oldestPending = Date.now() - CALL_PENDING_TTL_MS;
      setCalls(
        (data ?? []).map(toCall).filter((c) => c.status === "accepted" || c.createdAt.getTime() >= oldestPending)
      );
    } catch (e) {
      console.warn("Failed to fetch table calls:", e);
    }
  }, []);

  // The accepted orders a phone may still be showing, for the reply button on
  // their cards. An order can hold several rounds; the newest reply counts.
  const fetchOrderReplies = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from("table_requests")
        .select("*")
        .eq("status", "accepted")
        .gte("created_at", new Date(Date.now() - REPLY_WINDOW_MINUTES * 60000).toISOString());
      if (error) {
        console.warn("Failed to fetch accepted table orders:", error.message);
        return;
      }
      const next = new Map<number, CustomerReply | null>();
      ((data as any[]) ?? []).forEach((r) => {
        const reply = toReply(r);
        if (r.order_id == null || reply === undefined) return;
        const known = next.get(r.order_id);
        if (!known || (reply && reply.at > known.at)) next.set(r.order_id, reply ?? known ?? null);
      });
      setOrderReplies(next);
    } catch (e) {
      console.warn("Failed to fetch accepted table orders:", e);
    }
  }, []);

  const fetchSettings = useCallback(async () => {
    // Every column, so a database without calls_enabled still answers.
    const { data } = await supabase.from("qr_settings").select("*").maybeSingle();
    if (data) {
      setSettings({
        enabled: data.enabled,
        callsEnabled: data.calls_enabled ?? null,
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

  // The database decides which tables these are, on its own clock. A failed
  // fetch keeps the list, as with the calls.
  const fetchChecks = useCallback(async () => {
    try {
      const { data, error } = await supabase.rpc("tables_to_check");
      if (error) {
        console.warn("Failed to fetch tables to check:", error.message);
        return;
      }
      setChecks(((data as any[]) ?? []).map(toTableCheck));
    } catch (e) {
      console.warn("Failed to fetch tables to check:", e);
    }
  }, []);

  const fetchAll = useCallback(() => {
    fetchRequests();
    fetchMissed();
    fetchCalls();
    fetchOrderReplies();
    fetchSettings();
    fetchTables();
    fetchChecks();
  }, [fetchRequests, fetchMissed, fetchCalls, fetchOrderReplies, fetchSettings, fetchTables, fetchChecks]);

  usePushRegistration(fetchAll);

  useEffect(() => {
    fetchAll();

    const channel = supabase
      .channel("table-requests-channel")
      .on("postgres_changes", { event: "*", schema: "public", table: "table_requests" }, () => {
        fetchRequests();
        fetchMissed();
        fetchOrderReplies();
      })
      .subscribe();

    // A channel of its own: against a database without table_calls this one
    // fails to subscribe, and must not take the orders' channel with it.
    const callsChannel = supabase
      .channel("table-calls-channel")
      .on("postgres_changes", { event: "*", schema: "public", table: "table_calls" }, () => {
        fetchCalls();
      })
      .subscribe();

    // Requests age out without any event, and a device that missed a realtime
    // message (a dropped socket) should still catch up within a minute.
    const interval = setInterval(fetchAll, 60000);

    // Timers and the socket stop while the tablet is locked: catch up at once
    // rather than on the next minute.
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") fetchAll();
    });

    return () => {
      appState.remove();
      supabase.removeChannel(channel);
      supabase.removeChannel(callsChannel);
      clearInterval(interval);
    };
  }, [fetchAll, fetchRequests, fetchMissed, fetchCalls, fetchOrderReplies]);

  // The open state follows the orders too: an accepted request or a payment
  // opens or closes a table. So do the tables to check: a new round, a payment
  // or an answer on another tablet takes one off the list.
  useEffect(() => {
    fetchTables();
    fetchChecks();
  }, [orders, fetchTables, fetchChecks]);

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
          await Promise.all([fetchRequests(), fetchMissed()]);
          return { ok: false, error: "Pesanan meja sudah kedaluwarsa (lebih dari 10 menit). Lihat di bagian Terlewat." };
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

  const markMissedChecked = async (requestId: number) => {
    try {
      const { data, error } = await supabase.rpc("mark_missed_request_checked", { p_request_id: requestId });
      // PGRST202: a database without the function. Hide it on this tablet only.
      if (error && error.code !== "PGRST202") {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Pesanan terlewat belum ditandai.` };
        return { error: "Gagal menandai pesanan terlewat." };
      }
      if (!error && !data?.ok) {
        await fetchMissed();
        return { error: "Gagal menandai pesanan terlewat." };
      }
      checkedHere.current.add(requestId);
      setMissed((prev) => prev.filter((r) => r.id !== requestId));
      return { error: null };
    } catch (e) {
      console.error("Failed to mark a missed order:", e);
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

  const setCallStatus = async (callId: number, status: "accepted" | "done" | "rejected") => {
    try {
      const { data, error } = await supabase.rpc("set_table_call_status", { p_call_id: callId, p_status: status });
      if (error) {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Permintaan belum diperbarui.` };
        return { error: "Gagal memperbarui permintaan." };
      }
      await fetchCalls();
      if (!data?.ok) return { error: "Permintaan ini sudah ditangani di perangkat lain." };
      return { error: null };
    } catch (e) {
      console.error("Failed to update table call:", e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  const setCallsEnabled = async (enabled: boolean) => {
    const { error } = await supabase.rpc("set_table_calls_enabled", { p_enabled: enabled });
    if (error) {
      if (isConnectionError(error)) return { error: NO_CONNECTION };
      return { error: "Gagal mengubah permintaan pelanggan." };
    }
    await fetchSettings();
    return { error: null };
  };

  const sendReply = async (
    rpc: "reply_table_request" | "reply_table_order" | "reply_table_call",
    args: Record<string, unknown>,
    after: () => Promise<void>
  ): Promise<{ error: string | null }> => {
    try {
      const { data, error } = await supabase.rpc(rpc, args);
      if (error) {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Pesan belum terkirim.` };
        return { error: "Pesan gagal dikirim. Silakan coba lagi." };
      }
      await after();
      if (!data?.ok) return { error: REPLY_REASON_TEXT[data?.reason] ?? "Pesan gagal dikirim." };
      return { error: null };
    } catch (e) {
      console.error(`Failed to ${rpc}:`, e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  const replyToRequest = (requestId: number, text: string) =>
    sendReply("reply_table_request", { p_request_id: requestId, p_reply: text }, fetchRequests);
  const replyToOrder = (orderId: number, text: string) =>
    sendReply("reply_table_order", { p_order_id: orderId, p_reply: text }, fetchOrderReplies);
  const replyToCall = (callId: number, text: string) =>
    sendReply("reply_table_call", { p_call_id: callId, p_reply: text }, fetchCalls);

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

  const answerCheck = async (check: TableCheck, present: boolean) => {
    try {
      const { data, error } = await supabase.rpc("answer_table_check", {
        p_order_ids: check.orderIds,
        p_present: present,
      });
      if (error) {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Jawaban belum tersimpan.` };
        return { error: "Gagal menyimpan hasil cek meja." };
      }
      await fetchChecks();
      fetchTables();
      if (!data?.ok) return { error: "Pesanan meja ini sudah dibayar atau dibatalkan." };
      return { error: null };
    } catch (e) {
      console.error("Failed to answer a table check:", e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  const setCheckAlarm = async (tableIds: number[], enabled: boolean) => {
    try {
      const { error } = await supabase.rpc("set_tables_check_alarm", {
        p_table_ids: tableIds,
        p_enabled: enabled,
      });
      if (error) {
        if (isConnectionError(error)) return { error: `${NO_CONNECTION} Alarm belum diubah.` };
        return { error: "Gagal mengubah alarm cek meja." };
      }
      await Promise.all([fetchTables(), fetchChecks()]);
      return { error: null };
    } catch (e) {
      console.error("Failed to change the table check alarm:", e);
      return { error: "Terjadi kesalahan. Periksa koneksi Anda." };
    }
  };

  return (
    <TableRequestContext.Provider
      value={{
        requests,
        missed,
        markMissedChecked,
        settings,
        error,
        accept,
        reject,
        setEnabled,
        calls,
        setCallStatus,
        setCallsEnabled,
        replyToRequest,
        replyToOrder,
        replyToCall,
        orderReplies,
        refetch: fetchRequests,
        tables,
        refetchTables: fetchTables,
        openTable,
        closeTable,
        moveOrderToTable,
        checks,
        answerCheck,
        setCheckAlarm,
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
