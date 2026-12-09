import { useState, useEffect, useCallback } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import { Calendar, ShoppingCart, TrendingUp, Trash2 } from "lucide-react-native";
import { supabase } from "@/lib/supabase"; // Make sure this path matches your project
import { useAuth } from "../../../context/AuthContext";
import ConfirmDialog from "@/components/ConfirmDialog";

// ─── Types ────────────────────────────────────────────────────────────────────

type ExpenseItem = {
  id: number;
  /**
   * The stock item bought. NULL means the expense is not a stock purchase —
   * nothing writes such a row today, but the column leaves room for manual
   * entries like rent or wages.
   */
  stock_id: number | null;
  /**
   * The bahan non-stok bought, via record_non_stock_purchase. Never set
   * together with stock_id.
   */
  non_stock_item_id?: number | null;
  /** The item's name *at purchase time*; it does not follow a rename. */
  name: string;
  quantity: number;
  price_per_unit: number;
  total_cost: number;
  expense_date: string;
  created_at: string;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
}

/**
 * True when an expense was entered on a later calendar day than the one it is
 * dated to — i.e. the date was chosen by whoever typed it in, not observed.
 *
 * Worth flagging because the list filters on expense_date, not created_at, so a
 * backdated row lands in an earlier week or month bucket than the day it was
 * actually recorded, and the comparison screen compares months. Usually that is
 * honest catch-up bookkeeping; it is also the shape that moves spending between
 * reporting periods, and nothing else on the screen tells the two apart.
 *
 * Compares calendar days rather than a millisecond delta. The old `> 24h` rule
 * sat exactly on the boundary for the commonest case: the picker starts at
 * `new Date()` and changes the day while keeping the time, so choosing
 * yesterday produced a difference of almost precisely 24h and flagged or not
 * depending on the seconds that had elapsed.
 */
function isBackdated(expenseDate: string, createdAt: string): boolean {
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

  return startOfDay(new Date(createdAt)) > startOfDay(new Date(expenseDate));
}

// Helper to get ISO date strings for our Supabase filters
function getDateRange(filter: string) {
  const now = new Date();
  let start = new Date();
  let end = new Date();

  if (filter === "This Week") {
    const day = now.getDay() || 7; // Get current day number, converting Sun. to 7
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (day - 1));
    start.setHours(0, 0, 0, 0);
    end = new Date(start);
    end.setDate(end.getDate() + 6);
    end.setHours(23, 59, 59, 999);
  } else if (filter === "This Month") {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
    start.setHours(0, 0, 0, 0);
    end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    end.setHours(23, 59, 59, 999);
  } else if (filter === "Last Month") {
    start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    start.setHours(0, 0, 0, 0);
    end = new Date(now.getFullYear(), now.getMonth(), 0);
    end.setHours(23, 59, 59, 999);
  }

  return { start: start.toISOString(), end: end.toISOString() };
}

const FILTER_OPTIONS = ["This Week", "This Month", "Last Month"];

// Display-only labels (Indonesian) — keep the underlying filter keys above
// unchanged since they're used for date-range logic.
const FILTER_LABELS: Record<string, string> = {
  "This Week": "Minggu Ini",
  "This Month": "Bulan Ini",
  "Last Month": "Bulan Lalu",
};

// ─── Sub-components ───────────────────────────────────────────────────────────

function SummaryCard({ expenses, filter }: { expenses: ExpenseItem[], filter: string }) {
  const total = expenses.reduce((s, p) => s + Number(p.total_cost), 0);
  const count = expenses.length;
  
  // Group expenses by item name to find the biggest expense drain
  const groupedByName = expenses.reduce((acc, item) => {
    acc[item.name] = (acc[item.name] || 0) + Number(item.total_cost);
    return acc;
  }, {} as Record<string, number>);

  // Sort to find the highest spending category
  const sortedExpenses = Object.entries(groupedByName).sort((a, b) => b[1] - a[1]);
  const topExpenseName = sortedExpenses.length > 0 ? sortedExpenses[0][0] : "Tidak ada";
  const topExpenseAmount = sortedExpenses.length > 0 ? sortedExpenses[0][1] : 0;

  return (
    <View className="bg-yellow-100 rounded-2xl px-4 py-4 mb-3 shadow-sm shadow-yellow-300/30">
      <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-3">
        Wawasan {FILTER_LABELS[filter] ?? filter}
      </Text>
      <View className="bg-cyan-100 rounded-xl px-4 py-3 gap-3">
        <View className="flex-row justify-between items-center">
          <Text className="text-xs font-bold text-gray-500">Total Pengeluaran</Text>
          <Text className="text-lg font-black text-gray-800">{formatRupiah(total)}</Text>
        </View>
        <View className="h-px bg-cyan-200" />

        {/* New Insight: Top Spending Item */}
        <View className="flex-row justify-between items-center">
          <View className="flex-row items-center gap-1.5">
            <TrendingUp size={14} color="#ef4444" />
            <Text className="text-xs font-bold text-gray-500">Pengeluaran Tertinggi</Text>
          </View>
          <View className="items-end">
            <Text className="text-sm font-extrabold text-gray-800">{topExpenseName}</Text>
            <Text className="text-[10px] font-bold text-gray-500">{formatRupiah(topExpenseAmount)}</Text>
          </View>
        </View>

        <View className="h-px bg-cyan-200" />
        <View className="flex-row justify-between">
          <Text className="text-xs font-bold text-gray-500">Transaksi Tercatat</Text>
          <Text className="text-sm font-extrabold text-gray-800">{count} item</Text>
        </View>
      </View>
    </View>
  );
}

function ExpenseCard({ item, onDelete }: { item: ExpenseItem; onDelete?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const backdated = isBackdated(item.expense_date, item.created_at);

  return (
    <TouchableOpacity
      onPress={() => setExpanded((v) => !v)}
      activeOpacity={0.9}
      className="bg-white rounded-2xl px-4 py-4 mb-3 shadow-sm border border-gray-100"
    >
      {/* Header row */}
      <View className="flex-row items-center justify-between mb-3">
        <View className="flex-1 pr-2">
          <Text className="text-base font-black text-gray-900">{item.name}</Text>
          <View className="flex-row items-center gap-1 mt-0.5">
            <Calendar size={10} color="#9ca3af" />
            <Text className="text-[11px] font-bold text-gray-400">
              {formatDate(item.expense_date)}
            </Text>
            {backdated && (
              <View className="bg-orange-100 px-1.5 py-0.5 rounded-md ml-1">
                <Text className="text-[9px] font-extrabold text-orange-500">SUSULAN</Text>
              </View>
            )}
            {item.non_stock_item_id != null && (
              <View className="bg-blue-100 px-1.5 py-0.5 rounded-md ml-1">
                <Text className="text-[9px] font-extrabold text-blue-500">NON-STOK</Text>
              </View>
            )}
          </View>
        </View>
        <View className="items-end">
          <Text className="text-base font-black text-red-500">-{formatRupiah(item.total_cost)}</Text>
          <View className="bg-gray-100 px-2 py-0.5 rounded-lg mt-0.5">
            <Text className="text-[10px] font-extrabold text-gray-400">
              Jml: {item.quantity}
            </Text>
          </View>
        </View>
      </View>

      {/* Expanded details */}
      {expanded && (
        <View className="mt-1">
          <View className="bg-gray-50 rounded-xl px-4 py-3 gap-2 border border-gray-100">
            <View className="flex-row justify-between">
              <Text className="text-xs font-bold text-gray-500">Harga per Unit</Text>
              <Text className="text-sm font-extrabold text-gray-800">{formatRupiah(item.price_per_unit)}</Text>
            </View>
            <View className="h-px bg-gray-200" />
            <View className="flex-row justify-between">
              <Text className="text-xs font-bold text-gray-500">Tanggal Input Sistem</Text>
              <Text className="text-xs font-extrabold text-gray-700">{formatDate(item.created_at)}</Text>
            </View>
          </View>

          {onDelete && (
            <TouchableOpacity
              onPress={onDelete}
              className="flex-row items-center justify-center gap-2 bg-red-50 rounded-xl py-2.5 mt-2"
            >
              <Trash2 size={14} color="#ef4444" />
              <Text className="text-xs font-extrabold text-red-500">Hapus Entri Ini</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      <Text className="text-[10px] font-bold text-gray-400 text-center mt-2">
        {expanded ? "▲ sembunyikan detail" : "▼ tampilkan detail"}
      </Text>
    </TouchableOpacity>
  );
}

// ─── Main Screen ──────────────────────────────────────────────────────────────

export default function ExpensesScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";

  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeFilter, setActiveFilter] = useState("This Week");
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // `silent` reloads behind the list instead of replacing it with the spinner:
  // for the reloads nobody asked for (realtime, returning to the tab), where
  // blanking the screen reads as the page restarting.
  const fetchExpenses = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    const { start, end } = getDateRange(activeFilter);

    // try/finally so a thrown request (dropped connection mid-flight) can't skip
    // setLoading(false) and strand the spinner.
    try {
      // Fetch from the expenses table, filtered by our date range, sorted newest first
      const { data, error: fetchError } = await supabase
        .from("expenses")
        .select("*")
        .gte("expense_date", start)
        .lte("expense_date", end)
        .order("expense_date", { ascending: false });

      // A failure used to leave the previous filter's rows on screen with no
      // message, so they read as this filter's results — the worst outcome on a
      // screen people open specifically to confirm what was spent. Clear the
      // list and say so.
      if (fetchError) {
        console.error("Failed to fetch expenses:", fetchError.message);
        setExpenses([]);
        setError("Gagal memuat pengeluaran. Periksa koneksi Anda.");
        return;
      }

      setExpenses(data ?? []);
      setError(null);
    } catch (e) {
      console.error("Failed to fetch expenses:", e);
      setExpenses([]);
      setError("Gagal memuat pengeluaran. Periksa koneksi Anda.");
    } finally {
      setLoading(false);
    }
  }, [activeFilter]);

  // Refetch on filter change, and stay live afterwards.
  //
  // Tab screens stay mounted, so this effect alone only ever ran once: adding
  // stock on the Stock tab wrote an expense that this list never picked up,
  // making restocking look like it had failed to log a purchase. The Stock tab
  // already subscribes to its own table this way; expenses needs the same.
  useEffect(() => {
    fetchExpenses();

    const subscription = supabase
      .channel("expenses-channel")
      .on("postgres_changes", { event: "*", schema: "public", table: "expenses" }, () => {
        fetchExpenses(true);
      })
      .subscribe();

    return () => {
      supabase.removeChannel(subscription);
    };
  }, [fetchExpenses]);

  // Realtime covers the common case, but a dropped socket or a row written
  // while the app was backgrounded would leave the list stale, and this screen
  // is the one people check to confirm a purchase was recorded.
  useFocusEffect(
    useCallback(() => {
      fetchExpenses(true);
    }, [fetchExpenses])
  );

  const handleDeleteExpense = async () => {
    if (pendingDeleteId === null) return;
    const id = pendingDeleteId;
    setPendingDeleteId(null);

    const { error: deleteError } = await supabase.rpc("delete_expense_entry", { p_expense_id: id });

    // Silently ignoring this made a denied or failed delete look like the row
    // simply refused to go away.
    if (deleteError) {
      console.error("Failed to delete expense:", deleteError.message);
      setError("Gagal menghapus pengeluaran. Silakan coba lagi.");
      return;
    }

    setError(null);
    fetchExpenses();
  };

  return (
    <SafeAreaView className="flex-1 bg-gray-50">
      {/* Header */}
      <View className="px-5 pt-4 pb-3 flex-row items-center justify-between">
        <Text className="text-2xl font-black text-gray-900">Pengeluaran</Text>

        {isSuperadmin && (
          <TouchableOpacity
            onPress={() => router.push("/(admin)/(tabs)/comparison")}
            className="flex-row items-center gap-1.5 border-2 border-blue-200 bg-blue-50 rounded-xl px-3 py-1.5"
          >
            <TrendingUp size={14} color="#3a7bd5" />
            <Text className="text-xs font-extrabold text-blue-600">Perbandingan</Text>
          </TouchableOpacity>
        )}
      </View>

      {!!error && (
        <TouchableOpacity
          onPress={() => setError(null)}
          className="mx-4 mb-2 bg-red-50 border border-red-200 rounded-2xl px-4 py-3"
        >
          <Text className="text-xs font-bold text-red-600">{error}</Text>
        </TouchableOpacity>
      )}

      {/* Filter chips */}
      <View className="h-[50px] flex-none mb-2">
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 8, alignItems: 'center'}}
        >
          {FILTER_OPTIONS.map((f) => (
            <TouchableOpacity
              key={f}
              onPress={() => setActiveFilter(f)}
              className={`px-4 py-2.5 rounded-xl border ${
                activeFilter === f
                  ? "bg-gray-900 border-gray-900"
                  : "bg-white border-gray-200"
              }`}
            >
              <Text
                className={`text-xs font-extrabold ${
                  activeFilter === f ? "text-white" : "text-gray-500"
                }`}
              >
                {FILTER_LABELS[f] ?? f}
              </Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>

      {loading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#111827" />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24}}
          showsVerticalScrollIndicator={false}
        >
          {/* Advanced Summary card */}
          <SummaryCard expenses={expenses} filter={activeFilter} />

          {/* Empty state */}
          {expenses.length === 0 && (
            <View className="items-center mt-16">
              <ShoppingCart size={32} color="#d1d5db" />
              <Text className="text-gray-400 font-bold text-sm mt-3">
                Belum ada pengeluaran tercatat untuk {(FILTER_LABELS[activeFilter] ?? activeFilter).toLowerCase()}.
              </Text>
            </View>
          )}

          {/* List */}
          {expenses.map((item) => (
            <ExpenseCard
              key={item.id}
              item={item}
              onDelete={isSuperadmin ? () => setPendingDeleteId(item.id) : undefined}
            />
          ))}
        </ScrollView>
      )}

      <ConfirmDialog
        visible={pendingDeleteId !== null}
        title="Hapus entri pengeluaran ini?"
        message="Entri akan dihapus permanen dari catatan pengeluaran. Gunakan ini hanya untuk membetulkan entri yang salah, misalnya akibat salah ketik saat menambah stok."
        confirmLabel="Hapus"
        destructive
        onConfirm={handleDeleteExpense}
        onCancel={() => setPendingDeleteId(null)}
      />
    </SafeAreaView>
  );
}