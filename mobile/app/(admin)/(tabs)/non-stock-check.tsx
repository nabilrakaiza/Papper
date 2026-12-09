import { useState, useCallback, useEffect } from "react";
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { ChevronLeft, ArrowUpRight, ArrowDownRight } from "lucide-react-native";
import { supabase } from "@/lib/supabase";
import {
  IsoDate,
  addMonths,
  endOfMonth,
  formatRange,
  startOfMonth,
  todayJakarta,
} from "@/lib/jakartaDate";
import { useAuth } from "../../../context/AuthContext";
import ConfirmDialog from "@/components/ConfirmDialog";

// The monthly check for bahan non-stok: what was actually spent on each item
// against what its estimated cost per portion says the portions sold used.
// Superadmin only, like Pemakaian Stok — tuning the estimate is theirs.
// Figures come from non_stock_usage_check; see docs/database.md#bahan-non-stok.

type CheckRow = {
  id: number;
  name: string;
  unit: string;
  is_active: boolean;
  price_per_unit: number;
  portions_per_unit: number;
  cost_per_portion: number;
  portions_sold: number;
  estimated_cost: number;
  purchases: number;
  quantity_bought: number;
  spend: number;
  suggested_portions_per_unit: number | null;
};

type CheckReport = {
  summary: { spend: number; estimated_cost: number };
  items: CheckRow[];
};

const PERIODS = ["Bulan Ini", "Bulan Lalu", "3 Bulan"] as const;
type Period = (typeof PERIODS)[number];

function getRange(period: Period): { from: IsoDate; to: IsoDate } {
  const today = todayJakarta();
  if (period === "Bulan Ini") return { from: startOfMonth(today), to: today };
  if (period === "Bulan Lalu") {
    const from = addMonths(today, -1);
    return { from, to: endOfMonth(from) };
  }
  return { from: addMonths(today, -2), to: today };
}

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

function formatNumber(n: number): string {
  return (Math.round(Number(n) * 10) / 10).toLocaleString("id-ID");
}

/** Spend against the estimate, worded for someone deciding what to change. */
function Verdict({ row }: { row: CheckRow }) {
  const spend = Number(row.spend);
  const estimated = Number(row.estimated_cost);

  if (spend === 0 && estimated === 0) {
    return <Text className="text-xs font-bold text-gray-400">Tidak dibeli dan tidak terpakai</Text>;
  }
  if (spend === 0) {
    return <Text className="text-xs font-bold text-gray-400">Tidak ada pembelian di periode ini</Text>;
  }
  if (estimated === 0) {
    return (
      <Text className="text-xs font-bold text-gray-400">
        Dibeli, tetapi tidak ada menu terjual yang memakainya
      </Text>
    );
  }

  const ratio = spend / estimated;
  const close = ratio >= 0.85 && ratio <= 1.15;
  const over = ratio > 1;
  const Icon = over ? ArrowUpRight : ArrowDownRight;

  return (
    <View className="flex-row items-center gap-1">
      {!close && <Icon size={13} color={over ? "#dc2626" : "#16a34a"} />}
      <Text
        className={`text-xs font-extrabold ${
          close ? "text-gray-600" : over ? "text-red-600" : "text-green-600"
        }`}
      >
        {close
          ? "Sesuai perkiraan"
          : over
          ? `Belanja ${Math.round((ratio - 1) * 100)}% di atas perkiraan`
          : `Belanja ${Math.round((1 - ratio) * 100)}% di bawah perkiraan`}
      </Text>
    </View>
  );
}

export default function NonStockCheckScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";

  const [period, setPeriod] = useState<Period>("Bulan Ini");
  const [report, setReport] = useState<CheckReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pendingApply, setPendingApply] = useState<CheckRow | null>(null);

  const fetchReport = useCallback(async () => {
    if (!isSuperadmin) return;
    setLoading(true);
    setError("");

    try {
      const { from, to } = getRange(period);
      const { data, error: rpcError } = await supabase.rpc("non_stock_usage_check", {
        p_from: from,
        p_to: to,
      });

      if (rpcError || !data) {
        console.error("non_stock_usage_check failed:", rpcError?.message);
        setError("Gagal memuat cek bahan non-stok.");
        setReport(null);
      } else {
        setReport(data as CheckReport);
      }
    } catch (e) {
      console.error("non_stock_usage_check failed:", e);
      setError("Gagal memuat cek bahan non-stok.");
      setReport(null);
    } finally {
      setLoading(false);
    }
  }, [period, isSuperadmin]);

  useEffect(() => {
    fetchReport();
  }, [fetchReport]);

  const applySuggestion = async (row: CheckRow) => {
    if (row.suggested_portions_per_unit === null) return;
    const { error: updateError } = await supabase
      .from("non_stock_items")
      .update({
        portions_per_unit: row.suggested_portions_per_unit,
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id);

    if (updateError) {
      console.error("Failed to apply suggestion:", updateError.message);
      setError("Gagal menyimpan perkiraan baru.");
      return;
    }
    fetchReport();
  };

  if (!isSuperadmin) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100">
        <View className="flex-row items-center gap-3 px-5 pt-4 pb-3">
          <TouchableOpacity onPress={() => router.back()}>
            <ChevronLeft size={24} color="#333" />
          </TouchableOpacity>
          <Text className="text-xl font-black text-gray-900">Cek Bahan Non-stok</Text>
        </View>
        <View className="flex-1 items-center justify-center px-8">
          <Text className="text-sm font-bold text-gray-400 text-center">
            Halaman ini hanya untuk superadmin.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  const { from, to } = getRange(period);
  const rows = report?.items ?? [];

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <View className="flex-row items-center gap-3 px-5 pt-4 pb-3">
        <TouchableOpacity onPress={() => router.back()}>
          <ChevronLeft size={24} color="#333" />
        </TouchableOpacity>
        <Text className="text-xl font-black text-gray-900">Cek Bahan Non-stok</Text>
      </View>

      <ScrollView
        contentContainerStyle={{
          padding: 16,
          paddingBottom: 40,
          width: "100%",
          maxWidth: 720,
          alignSelf: "center",
        }}
        showsVerticalScrollIndicator={false}
      >
        <View className="flex-row flex-wrap gap-2 mb-2">
          {PERIODS.map((p) => (
            <TouchableOpacity
              key={p}
              onPress={() => setPeriod(p)}
              className={`border-2 rounded-xl px-3 py-1.5 ${
                p === period ? "border-blue-500 bg-blue-50" : "border-gray-200 bg-white"
              }`}
            >
              <Text
                className={`text-xs font-extrabold ${
                  p === period ? "text-blue-600" : "text-gray-500"
                }`}
              >
                {p}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        <Text className="text-xs font-bold text-gray-400 mb-4 px-1">{formatRange(from, to)}</Text>

        <View className="bg-blue-100 rounded-3xl px-5 py-5 mb-4 gap-2">
          <View className="flex-row justify-between items-center">
            <Text className="text-xs font-extrabold text-blue-500">Belanja sebenarnya</Text>
            <Text className="text-lg font-black text-blue-700">
              {formatRupiah(Number(report?.summary.spend ?? 0))}
            </Text>
          </View>
          <View className="flex-row justify-between items-center">
            <Text className="text-xs font-extrabold text-blue-500">Perkiraan terpakai (HPP)</Text>
            <Text className="text-lg font-black text-blue-700">
              {formatRupiah(Number(report?.summary.estimated_cost ?? 0))}
            </Text>
          </View>
        </View>

        {loading && (
          <View className="py-10 items-center">
            <ActivityIndicator size="small" color="#3a7bd5" />
          </View>
        )}

        {!!error && (
          <View className="bg-red-50 border border-red-100 rounded-2xl px-4 py-3 mb-4">
            <Text className="text-xs font-bold text-red-500 text-center">{error}</Text>
          </View>
        )}

        {!loading && rows.length === 0 && !error && (
          <View className="py-10 items-center">
            <Text className="text-sm font-bold text-gray-400">Belum ada bahan non-stok.</Text>
          </View>
        )}

        {!loading &&
          rows.map((row) => {
            const suggestion = row.suggested_portions_per_unit;
            const differs =
              suggestion !== null &&
              Math.abs(Number(suggestion) - Number(row.portions_per_unit)) >= 0.1;

            return (
              <View key={row.id} className="bg-white rounded-2xl px-4 py-4 mb-3 shadow-sm">
                <View className="flex-row justify-between items-start mb-2">
                  <View className="flex-1 pr-3">
                    <Text className="text-sm font-black text-gray-900">
                      {row.name}
                      {!row.is_active ? " (nonaktif)" : ""}
                    </Text>
                    <Text className="text-xs font-bold text-gray-400 mt-0.5">
                      {formatRupiah(Number(row.cost_per_portion))}/porsi · ±{" "}
                      {formatNumber(row.portions_per_unit)} porsi/{row.unit}
                    </Text>
                  </View>
                  <Verdict row={row} />
                </View>

                <View className="bg-gray-50 rounded-xl px-3 py-2.5 gap-1.5">
                  <View className="flex-row justify-between">
                    <Text className="text-xs font-bold text-gray-500">
                      Dibeli {formatNumber(row.quantity_bought)} {row.unit} ({row.purchases}×)
                    </Text>
                    <Text className="text-xs font-extrabold text-gray-800">
                      {formatRupiah(Number(row.spend))}
                    </Text>
                  </View>
                  <View className="flex-row justify-between">
                    <Text className="text-xs font-bold text-gray-500">
                      Terjual {formatNumber(row.portions_sold)} porsi × perkiraan
                    </Text>
                    <Text className="text-xs font-extrabold text-gray-800">
                      {formatRupiah(Number(row.estimated_cost))}
                    </Text>
                  </View>
                </View>

                {differs && (
                  <View className="flex-row items-center justify-between mt-2">
                    <Text className="text-xs font-bold text-gray-500 flex-1 pr-2">
                      Menurut periode ini, 1 {row.unit} ≈ {formatNumber(Number(suggestion))} porsi
                    </Text>
                    <TouchableOpacity
                      onPress={() => setPendingApply(row)}
                      className="bg-blue-50 border border-blue-200 rounded-lg px-2.5 py-1.5"
                    >
                      <Text className="text-xs font-extrabold text-blue-600">Pakai</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            );
          })}

        {!loading && rows.length > 0 && (
          <Text className="text-[11px] font-bold text-gray-400 leading-4 mt-2 px-1">
            Perkiraan = porsi terjual (pesanan lunas, menu berdasarkan bahan) × biaya per porsi
            saat ini, sebelum tambahan HPP. Barang yang dibeli di akhir bulan biasanya terpakai
            bulan berikutnya, jadi satu bulan bisa tampak terlalu tinggi atau rendah; periode 3
            bulan lebih bisa dipercaya sebelum mengubah perkiraan.
          </Text>
        )}
      </ScrollView>

      <ConfirmDialog
        visible={!!pendingApply}
        title="Pakai perkiraan baru?"
        message={
          pendingApply
            ? `${pendingApply.name}: 1 ${pendingApply.unit} ≈ ${formatNumber(
                Number(pendingApply.suggested_portions_per_unit)
              )} porsi (sebelumnya ${formatNumber(pendingApply.portions_per_unit)}). HPP semua menu yang memakainya ikut berubah, termasuk laporan periode lampau.`
            : ""
        }
        confirmLabel="Pakai"
        onConfirm={() => {
          if (pendingApply) applySuggestion(pendingApply);
          setPendingApply(null);
        }}
        onCancel={() => setPendingApply(null)}
      />
    </SafeAreaView>
  );
}
