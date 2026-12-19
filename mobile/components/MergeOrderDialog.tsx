// "Gabung meja": move one open order's lines onto another so a group spread
// over two tables pays one bill. The database does the move in one
// transaction (merge_orders) and refuses anything it cannot merge cleanly —
// a split already being paid, a different discount or tax, a correction.
//
// The orders it can merge into are grouped by their table's area, like every
// other table list, with a search by table code, name or order number.
import { useMemo, useState } from "react";
import { View, Text, Modal, TouchableOpacity, ScrollView, ActivityIndicator, TextInput } from "react-native";
import { Search, X } from "lucide-react-native";
import { Order } from "../types/order";
import { isSplit } from "../lib/splitBill";
import { useTableRequests } from "../context/TableRequestContext";
import { compareLabels, compareTables, groupByArea, searchKey } from "../lib/tableAreas";

// Lines not yet sent to the kitchen. merge_orders renumbers the source's
// rounds to come after the target's, so an unprinted round on the target stops
// being the newest one and a kitchen ticket (which prints only the newest
// round) can never include it; the source's own unprinted round is still
// printable, but only if someone remembers to.
const unprintedQty = (o: Order) =>
  o.items.filter((i) => !i.isSent && !i.isCancelled && i.quantity > 0).reduce((s, i) => s + i.quantity, 0);

const describe = (o: Order) => `#${o.dailyNumber ?? o.id} · ${o.customerName}${o.seat ? ` · ${o.seat}` : ""}`;

export default function MergeOrderDialog({
  source,
  orders,
  onMerge,
  onClose,
}: {
  /** The order whose lines move. It disappears once merged. */
  source: Order | null;
  orders: Order[];
  onMerge: (source: Order, target: Order) => Promise<{ error: string | null }>;
  onClose: () => void;
}) {
  const { tables } = useTableRequests();
  const [target, setTarget] = useState<Order | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const candidates = useMemo(
    () =>
      source
        ? orders.filter(
            (o) => o.id !== source.id && o.status === "unpaid" && o.reopenSeq === 0 && !isSplit(o)
          )
        : [],
    [source, orders]
  );

  // Each order with its table, so the list can follow the café's areas. An
  // order on no table (typed seat, takeaway) goes under "Tanpa meja".
  const groups = useMemo(() => {
    const key = searchKey(query);
    const rows = candidates
      .map((o) => {
        const t = o.tableId != null ? tables.find((x) => x.id === o.tableId) : undefined;
        return {
          order: o,
          label: t?.label ?? o.seat ?? "",
          areaId: t ? t.areaId : null,
          area: t ? t.area : null,
          areaSort: t ? t.areaSort : null,
          sortOrder: t ? t.sortOrder : null,
          onTable: t != null,
        };
      })
      .filter(
        (r) =>
          !key ||
          searchKey(`${r.label} ${r.area ?? ""} ${r.order.customerName} ${r.order.dailyNumber ?? r.order.id}`).includes(key)
      );
    type Row = (typeof rows)[number];
    const byNumber = (a: Row, b: Row) => (a.order.dailyNumber ?? a.order.id) - (b.order.dailyNumber ?? b.order.id);
    // Tables in the café's order within each area; typed seats by name.
    const byPlace = (a: Row, b: Row) => compareTables(a, b) || byNumber(a, b);
    const byLabel = (a: Row, b: Row) => compareLabels(a.label, b.label) || byNumber(a, b);
    const onTables = groupByArea(rows.filter((r) => r.onTable), byPlace);
    const offTables = rows.filter((r) => !r.onTable).sort(byLabel);
    return offTables.length > 0
      ? [...onTables, { areaId: -1, name: "Tanpa meja", items: offTables }]
      : onTables;
  }, [candidates, tables, query]);

  // The target's area, next to its seat in the confirmation.
  const areaOf = (o: Order) =>
    o.tableId != null ? tables.find((x) => x.id === o.tableId)?.area ?? null : null;

  const close = () => {
    setTarget(null);
    setError(null);
    setQuery("");
    onClose();
  };

  const confirm = async () => {
    if (!source || !target) return;
    setSaving(true);
    setError(null);
    const { error } = await onMerge(source, target);
    setSaving(false);
    if (error) {
      setError(error);
      return;
    }
    close();
  };

  return (
    <Modal visible={source != null} transparent animationType="fade" onRequestClose={close}>
      <View className="flex-1 bg-black/40 items-center justify-center px-4">
        <View className="w-full max-w-xl bg-white rounded-3xl px-5 py-5 max-h-[85%]">
          <Text className="text-lg font-black text-gray-900">Gabung meja</Text>

          {!target ? (
            <>
              <Text className="text-xs font-bold text-gray-400 mt-1 mb-3">
                Pindahkan semua menu {source ? describe(source) : ""} ke pesanan:
              </Text>
              {candidates.length > 4 && (
                <View className="flex-row items-center bg-gray-50 rounded-xl px-3 mb-2">
                  <Search size={16} color="#9ca3af" />
                  <TextInput
                    value={query}
                    onChangeText={setQuery}
                    placeholder="Cari meja, nama, atau nomor"
                    placeholderTextColor="#bbb"
                    autoCorrect={false}
                    className="flex-1 py-2.5 px-2 text-sm font-bold text-gray-900"
                  />
                  {query.length > 0 && (
                    <TouchableOpacity onPress={() => setQuery("")} hitSlop={10}>
                      <X size={16} color="#9ca3af" />
                    </TouchableOpacity>
                  )}
                </View>
              )}
              <ScrollView className="mb-3" keyboardShouldPersistTaps="handled">
                {groups.map((g) => (
                  <View key={g.areaId ?? "none"} className="mb-2">
                    <Text className="text-[11px] font-extrabold text-gray-400 uppercase tracking-wider mb-1">
                      {g.name}
                    </Text>
                    {g.items.map(({ order: o }) => (
                      <TouchableOpacity
                        key={o.id}
                        onPress={() => setTarget(o)}
                        className="bg-gray-50 rounded-xl px-3 py-3 mb-1.5"
                      >
                        <Text className="text-sm font-extrabold text-gray-700">{describe(o)}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                ))}
                {candidates.length === 0 ? (
                  <Text className="text-sm font-bold text-gray-300 text-center my-4">
                    Tidak ada pesanan lain yang bisa digabung.
                  </Text>
                ) : (
                  groups.length === 0 && (
                    <Text className="text-sm font-bold text-gray-300 text-center my-4">
                      Tidak ada pesanan &quot;{query.trim()}&quot;.
                    </Text>
                  )
                )}
              </ScrollView>
              <TouchableOpacity onPress={close} className="bg-gray-100 rounded-2xl py-3 items-center">
                <Text className="text-sm font-extrabold text-gray-500">Batal</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text className="text-sm font-bold text-gray-500 mt-2 leading-5">
                Semua menu {source ? describe(source) : ""} pindah ke {describe(target)}
                {areaOf(target) ? ` (${areaOf(target)})` : ""}, lalu
                pesanan {source ? `#${source.dailyNumber ?? source.id}` : ""} dihapus. Status dapur,
                yang sudah diantar, dan stok ikut pindah. Tidak bisa dibatalkan.
              </Text>

              {source && unprintedQty(source) + unprintedQty(target) > 0 && (
                <View className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5 mt-3">
                  <Text className="text-xs font-extrabold text-amber-800">
                    {unprintedQty(source) + unprintedQty(target)} item belum dicetak ke dapur
                  </Text>
                  <Text className="text-xs font-bold text-amber-700 mt-1 leading-4">
                    Setelah digabung, sebagian item itu bisa tidak pernah tercetak. Sebaiknya
                    kembali dan cetak dulu tiket dapur kedua pesanan, baru gabungkan.
                  </Text>
                </View>
              )}

              {error && (
                <View className="bg-red-50 rounded-xl px-3 py-2 mt-3">
                  <Text className="text-xs font-bold text-red-500">{error}</Text>
                </View>
              )}

              <View className="flex-row gap-3 mt-5">
                <TouchableOpacity
                  onPress={() => setTarget(null)}
                  disabled={saving}
                  className="flex-1 bg-gray-100 rounded-2xl py-3 items-center"
                >
                  <Text className="text-sm font-extrabold text-gray-500">Kembali</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={confirm}
                  disabled={saving}
                  className="flex-1 bg-orange-400 rounded-2xl py-3 items-center"
                >
                  {saving ? (
                    <ActivityIndicator size="small" color="#ffffff" />
                  ) : (
                    <Text className="text-sm font-extrabold text-white">
                      {source && unprintedQty(source) + unprintedQty(target) > 0
                        ? "Tetap Gabungkan"
                        : "Gabungkan"}
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}
