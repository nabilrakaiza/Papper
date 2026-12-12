// "Gabung meja": move one open order's lines onto another so a group spread
// over two tables pays one bill. The database does the move in one
// transaction (merge_orders) and refuses anything it cannot merge cleanly —
// a split already being paid, a different discount or tax, a correction.
import { useState } from "react";
import { View, Text, Modal, TouchableOpacity, ScrollView, ActivityIndicator } from "react-native";
import { Order } from "../types/order";
import { isSplit } from "../lib/splitBill";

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
  const [target, setTarget] = useState<Order | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const candidates = source
    ? orders.filter(
        (o) => o.id !== source.id && o.status === "unpaid" && o.reopenSeq === 0 && !isSplit(o)
      )
    : [];

  const close = () => {
    setTarget(null);
    setError(null);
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
      <View className="flex-1 bg-black/40 items-center justify-center px-6">
        <View className="w-full bg-white rounded-3xl px-5 py-5 max-h-[80%]">
          <Text className="text-lg font-black text-gray-900">Gabung meja</Text>

          {!target ? (
            <>
              <Text className="text-xs font-bold text-gray-400 mt-1 mb-3">
                Pindahkan semua menu {source ? describe(source) : ""} ke pesanan:
              </Text>
              <ScrollView className="mb-3">
                {candidates.map((o) => (
                  <TouchableOpacity
                    key={o.id}
                    onPress={() => setTarget(o)}
                    className="bg-gray-50 rounded-xl px-3 py-3 mb-1.5"
                  >
                    <Text className="text-sm font-extrabold text-gray-700">{describe(o)}</Text>
                  </TouchableOpacity>
                ))}
                {candidates.length === 0 && (
                  <Text className="text-sm font-bold text-gray-300 text-center my-4">
                    Tidak ada pesanan lain yang bisa digabung.
                  </Text>
                )}
              </ScrollView>
              <TouchableOpacity onPress={close} className="bg-gray-100 rounded-2xl py-3 items-center">
                <Text className="text-sm font-extrabold text-gray-500">Batal</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text className="text-sm font-bold text-gray-500 mt-2 leading-5">
                Semua menu {source ? describe(source) : ""} pindah ke {describe(target)}, lalu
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
