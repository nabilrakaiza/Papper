import { useState, useCallback, useMemo } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import {
  ChevronLeft,
  Search,
  X,
  Plus,
  Pencil,
  Trash2,
  RotateCcw,
  RefreshCw,
  ClipboardCheck,
} from "lucide-react-native";
import { supabase } from "@/lib/supabase";
import { isConnectionError, NO_CONNECTION } from "@/lib/errors";
import { nonStockCostPerPortion } from "@/lib/nonStock";
import { formatJakartaDateTime, todayJakarta } from "@/lib/jakartaDate";
import { NonStockItem } from "@/types/stock";
import { useAuth } from "../../../context/AuthContext";
import ConfirmDialog from "@/components/ConfirmDialog";
import NonStockItemDialog, { NonStockItemFields } from "@/components/stock/NonStockItemDialog";
import NonStockPurchaseDialog, { NonStockPurchase } from "@/components/stock/NonStockPurchaseDialog";

// Bahan non-stok: seasoning, sauces, oil — ingredients that count in HPP at an
// estimated cost per portion but are never counted out of stock. Reached from
// the Stok tab. Admins record purchases; a superadmin also creates, edits and
// removes items, mirroring the Stok tab. See docs/database.md#bahan-non-stok.

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

function formatNumber(n: number): string {
  return (Math.round(n * 100) / 100).toLocaleString("id-ID");
}

function NonStockCard({
  item,
  onPurchase,
  onEdit,
  onDelete,
  onRestore,
}: {
  item: NonStockItem;
  onPurchase?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onRestore?: () => void;
}) {
  return (
    <View
      className={`rounded-2xl px-4 py-4 mb-3 shadow-sm ${
        item.isActive ? "bg-yellow-100 shadow-yellow-300/30" : "bg-gray-200 opacity-70"
      }`}
    >
      <View className="flex-row items-center justify-between mb-3">
        <View className="flex-1 mr-2">
          <Text className="text-base font-black text-gray-900">{item.name}</Text>
          <Text className="text-[11px] font-bold text-gray-400">
            {item.lastPurchaseDate
              ? `Terakhir dibeli ${formatJakartaDateTime(item.lastPurchaseDate)}`
              : "Belum ada pembelian tercatat"}
          </Text>
        </View>
        <View className="flex-row items-center gap-2">
          {onEdit && (
            <TouchableOpacity
              onPress={onEdit}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              className="bg-white/80 rounded-lg p-1.5"
              accessibilityLabel="Ubah bahan"
            >
              <Pencil size={14} color="#78716c" />
            </TouchableOpacity>
          )}
          {onDelete && (
            <TouchableOpacity
              onPress={onDelete}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              className="bg-white/80 rounded-lg p-1.5"
              accessibilityLabel="Hapus bahan"
            >
              <Trash2 size={14} color="#ef4444" />
            </TouchableOpacity>
          )}
          {onRestore && (
            <TouchableOpacity
              onPress={onRestore}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              className="bg-white/80 rounded-lg p-1.5"
              accessibilityLabel="Pulihkan bahan"
            >
              <RotateCcw size={14} color="#22c55e" />
            </TouchableOpacity>
          )}
        </View>
      </View>

      <View className="bg-cyan-100 rounded-xl px-4 py-3 gap-2">
        <View className="flex-row justify-between">
          <Text className="text-xs font-bold text-gray-500">Harga</Text>
          <Text className="text-sm font-extrabold text-gray-800">
            {formatRupiah(item.pricePerUnit)} / {item.unit}
          </Text>
        </View>
        <View className="h-px bg-cyan-200" />
        <View className="flex-row justify-between">
          <Text className="text-xs font-bold text-gray-500">Cukup untuk</Text>
          <Text className="text-sm font-extrabold text-gray-800">
            ± {formatNumber(item.portionsPerUnit)} porsi / {item.unit}
          </Text>
        </View>
        <View className="h-px bg-cyan-200" />
        <View className="flex-row justify-between">
          <Text className="text-xs font-bold text-gray-500">Biaya per porsi</Text>
          <Text className="text-sm font-extrabold text-gray-800">
            {formatRupiah(nonStockCostPerPortion(item.pricePerUnit, item.portionsPerUnit))}
          </Text>
        </View>
      </View>

      {onPurchase && (
        <TouchableOpacity
          onPress={onPurchase}
          className="flex-row items-center justify-center gap-2 bg-white/80 rounded-xl py-2.5 mt-3"
        >
          <Plus size={14} color="#78716c" />
          <Text className="text-xs font-extrabold text-gray-600">Catat Pembelian</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

export default function NonStockScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";
  const isStaff = profile?.role === "admin" || isSuperadmin;

  const [items, setItems] = useState<NonStockItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<NonStockItem | "new" | null>(null);
  const [purchasing, setPurchasing] = useState<NonStockItem | null>(null);
  const [pendingRemove, setPendingRemove] = useState<{
    item: NonStockItem;
    dependentMenus: string[];
  } | null>(null);

  const fetchItems = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);

    try {
      const { data, error: fetchError } = await supabase
        .from("non_stock_items")
        .select("id, name, unit, price_per_unit, portions_per_unit, last_purchase_date, is_active")
        .order("name", { ascending: true });

      if (fetchError) {
        console.error("Failed to fetch non-stock items:", fetchError.message);
        setError("Gagal memuat bahan non-stok. Periksa koneksi Anda.");
        return;
      }

      setItems(
        (data ?? []).map((n) => ({
          id: n.id,
          name: n.name,
          unit: n.unit,
          pricePerUnit: n.price_per_unit,
          // numeric comes back as a number from PostgREST, but say so.
          portionsPerUnit: Number(n.portions_per_unit),
          lastPurchaseDate: n.last_purchase_date,
          isActive: n.is_active,
        }))
      );
      setError(null);
    } catch (e) {
      console.error("Failed to fetch non-stock items:", e);
      setError("Gagal memuat bahan non-stok. Periksa koneksi Anda.");
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      fetchItems(items.length > 0);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fetchItems])
  );

  const handleSaveItem = async (fields: NonStockItemFields) => {
    const row = {
      name: fields.name,
      unit: fields.unit,
      price_per_unit: fields.pricePerUnit,
      portions_per_unit: fields.portionsPerUnit,
    };

    const { error: saveError } =
      editing && editing !== "new"
        ? await supabase
            .from("non_stock_items")
            .update({ ...row, updated_at: new Date().toISOString() })
            .eq("id", editing.id)
        : await supabase.from("non_stock_items").insert(row);

    // Thrown so the dialog can stay open and say what went wrong.
    if (saveError) throw saveError;

    setEditing(null);
    fetchItems(true);
  };

  const handleSavePurchase = async (purchase: NonStockPurchase) => {
    if (!purchasing) return;

    // Today is left to the server's clock, as a restock is. An earlier day is
    // stamped at noon Jakarta time: the date is what was chosen, the hour is
    // only there to keep it well inside that day.
    const expenseDate =
      purchase.day === todayJakarta()
        ? null
        : new Date(`${purchase.day}T12:00:00+07:00`).toISOString();

    const { error: rpcError } = await supabase.rpc("record_non_stock_purchase", {
      p_item_id: purchasing.id,
      p_quantity: purchase.quantity,
      p_price_per_unit: purchase.pricePerUnit,
      p_expense_date: expenseDate,
    });

    if (rpcError) {
      console.error("Failed to record non-stock purchase:", rpcError.message);
      throw rpcError;
    }

    setPurchasing(null);
    fetchItems(true);
  };

  const setActive = async (item: NonStockItem, isActive: boolean) => {
    const { error: updateError } = await supabase
      .from("non_stock_items")
      .update({ is_active: isActive, updated_at: new Date().toISOString() })
      .eq("id", item.id);

    if (updateError) {
      console.error("Failed to change non-stock item:", updateError.message);
      setError(
        isActive
          ? "Gagal memulihkan bahan. Silakan coba lagi."
          : "Gagal menghapus bahan. Silakan coba lagi."
      );
      return;
    }

    fetchItems(true);
  };

  // The same check the Stok tab makes before removing an item: a check that
  // failed to run is not one that passed.
  const handleRequestRemove = async (item: NonStockItem) => {
    const { data, error: dependencyError } = await supabase
      .from("menu_non_stock_items")
      .select("menus!inner(name, is_active)")
      .eq("non_stock_item_id", item.id)
      .eq("menus.is_active", true);

    if (dependencyError) {
      console.error("Failed to check non-stock dependencies:", dependencyError.message);
      setError(
        isConnectionError(dependencyError)
          ? `${NO_CONNECTION} Bahan belum dihapus.`
          : "Tidak bisa memeriksa menu yang memakai bahan ini. Bahan belum dihapus."
      );
      return;
    }

    const dependentMenus = (data ?? []).map((row: any) => row.menus.name as string);
    if (dependentMenus.length === 0) {
      setActive(item, false);
      return;
    }
    setPendingRemove({ item, dependentMenus });
  };

  const matchesSearch = useCallback(
    (i: NonStockItem) => i.name.toLowerCase().includes(search.toLowerCase()),
    [search]
  );
  const active = useMemo(() => items.filter((i) => i.isActive && matchesSearch(i)), [items, matchesSearch]);
  const inactive = useMemo(
    () => (isSuperadmin ? items.filter((i) => !i.isActive && matchesSearch(i)) : []),
    [items, matchesSearch, isSuperadmin]
  );

  // RLS returns nothing to a cashier; say why instead of showing an empty list.
  if (!isStaff) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100">
        <View className="flex-row items-center gap-3 px-5 pt-4 pb-3">
          <TouchableOpacity onPress={() => router.back()}>
            <ChevronLeft size={24} color="#333" />
          </TouchableOpacity>
          <Text className="text-xl font-black text-gray-900">Bahan Non-stok</Text>
        </View>
        <View className="flex-1 items-center justify-center px-8">
          <Text className="text-sm font-bold text-gray-400 text-center">
            Halaman ini hanya untuk admin.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <View className="flex-row items-center justify-between px-5 pt-4 pb-3">
        <View className="flex-row items-center gap-3">
          <TouchableOpacity onPress={() => router.back()}>
            <ChevronLeft size={24} color="#333" />
          </TouchableOpacity>
          <Text className="text-xl font-black text-gray-900">Bahan Non-stok</Text>
        </View>

        {isSuperadmin && (
          <TouchableOpacity
            onPress={() => router.push("/(admin)/(tabs)/non-stock-check")}
            className="flex-row items-center gap-1.5 border-2 border-blue-200 bg-blue-50 rounded-xl px-3 py-1.5"
          >
            <ClipboardCheck size={14} color="#3a7bd5" />
            <Text className="text-xs font-extrabold text-blue-600">Cek Bulanan</Text>
          </TouchableOpacity>
        )}
      </View>

      <View className="px-4 mb-2">
        <View className="flex-row items-center bg-white border-2 border-gray-100 rounded-2xl px-3 gap-2">
          <Search size={16} color="#aaa" />
          <TextInput
            className="flex-1 py-2.5 font-bold text-sm text-gray-900"
            placeholder="Cari bahan..."
            value={search}
            onChangeText={setSearch}
            placeholderTextColor="#ccc"
          />
          {search.length > 0 && (
            <TouchableOpacity onPress={() => setSearch("")}>
              <X size={16} color="#aaa" />
            </TouchableOpacity>
          )}
        </View>
      </View>

      {error && (
        <View className="mx-4 mb-2 bg-red-50 border border-red-100 rounded-2xl px-4 py-3 flex-row items-center justify-between">
          <Text className="text-xs font-bold text-red-500 flex-1">{error}</Text>
          <TouchableOpacity onPress={() => fetchItems()}>
            <RefreshCw size={16} color="#ef4444" />
          </TouchableOpacity>
        </View>
      )}

      {loading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#3a7bd5" />
        </View>
      ) : (
        <FlatList
          data={active}
          keyExtractor={(i) => i.id.toString()}
          renderItem={({ item }) => (
            <NonStockCard
              item={item}
              onPurchase={() => setPurchasing(item)}
              onEdit={isSuperadmin ? () => setEditing(item) : undefined}
              onDelete={isSuperadmin ? () => handleRequestRemove(item) : undefined}
            />
          )}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 100 }}
          showsVerticalScrollIndicator={false}
          ListHeaderComponent={
            <View className="bg-blue-50 border border-blue-100 rounded-2xl px-4 py-3 mb-4">
              <Text className="text-xs font-bold text-blue-400 leading-5">
                Bumbu, saus, minyak dan bahan lain yang tidak dihitung per porsi. Stoknya tidak
                dilacak dan tidak dikurangi saat penjualan, tetapi biaya per porsinya masuk HPP
                menu yang memakainya. Pembeliannya tercatat di Pembelian.
              </Text>
            </View>
          }
          ListEmptyComponent={
            <View className="items-center mt-16">
              <Text className="text-gray-300 font-bold text-sm text-center leading-7">
                {search.length > 0
                  ? `Tidak ada hasil untuk "${search}"`
                  : isSuperadmin
                  ? `Belum ada bahan non-stok.\nKetuk "tambah bahan" untuk mulai.`
                  : "Belum ada bahan non-stok."}
              </Text>
            </View>
          }
          ListFooterComponent={
            inactive.length > 0 ? (
              <View className="mt-2">
                <Text className="text-xs font-extrabold text-gray-400 uppercase tracking-widest mb-2">
                  Nonaktif
                </Text>
                {inactive.map((item) => (
                  <NonStockCard key={item.id} item={item} onRestore={() => setActive(item, true)} />
                ))}
              </View>
            ) : null
          }
        />
      )}

      {!loading && isSuperadmin && (
        <View className="absolute bottom-0 left-0 right-0 bg-gray-100 pt-3 pb-3 px-4" style={{ elevation: 4 }}>
          <TouchableOpacity
            onPress={() => setEditing("new")}
            className="w-full bg-yellow-100 rounded-2xl py-4 items-center shadow shadow-yellow-400/20"
          >
            <Text className="text-sm font-extrabold text-gray-500">tambah bahan</Text>
          </TouchableOpacity>
        </View>
      )}

      <NonStockItemDialog target={editing} onSave={handleSaveItem} onCancel={() => setEditing(null)} />

      <NonStockPurchaseDialog
        item={purchasing}
        onSave={handleSavePurchase}
        onCancel={() => setPurchasing(null)}
      />

      <ConfirmDialog
        visible={!!pendingRemove}
        title="Bahan ini masih digunakan"
        message={
          pendingRemove
            ? `Menu berikut masih memakai "${pendingRemove.item.name}": ${pendingRemove.dependentMenus.join(", ")}. Biayanya tetap terhitung di HPP menu itu sampai dilepas dari resepnya. Tetap hapus dari daftar?`
            : ""
        }
        confirmLabel="Tetap Hapus"
        destructive
        onConfirm={() => {
          if (pendingRemove) setActive(pendingRemove.item, false);
          setPendingRemove(null);
        }}
        onCancel={() => setPendingRemove(null)}
      />
    </SafeAreaView>
  );
}
