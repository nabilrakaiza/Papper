// "Cek meja": the tables with an unpaid bill that have not ordered in a while,
// with the two answers. "Masih ada" restarts the clock. "Sudah pergi" stops the
// alarm and closes the table, and asks first: it cannot be undone from here.
// The bill stays unpaid either way. See docs/architecture.md#table-check.
import { useEffect, useState } from "react";
import { View, Text, Modal, TouchableOpacity, ScrollView, ActivityIndicator } from "react-native";
import { X } from "lucide-react-native";
import { useOrders } from "../context/OrderContext";
import { useTableRequests } from "../context/TableRequestContext";
import { TableCheck } from "../types/tables";
import { tableDisplayName } from "../lib/tableAreas";

/** "1j 32m", or "45m" under an hour. */
export function sinceLastOrder(check: TableCheck, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - check.lastOrderAt.getTime()) / 60_000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}j ${minutes % 60}m` : `${minutes}m`;
}

export default function TableCheckSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { checks, answerCheck } = useTableRequests();
  const { orders } = useOrders();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [leavingKey, setLeavingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setError(null);
    setLeavingKey(null);
  }, [visible]);

  const answer = async (check: TableCheck, present: boolean) => {
    setBusyKey(check.key);
    setError(null);
    const { error } = await answerCheck(check, present);
    setBusyKey(null);
    setLeavingKey(null);
    if (error) setError(error);
    // The last one answered: nothing left to look at.
    else if (checks.length <= 1) onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 bg-black/40 items-center justify-center px-3">
        <View className="w-full max-w-xl bg-gray-100 rounded-3xl px-4 py-5 max-h-[92%]">
          <View className="flex-row items-center justify-between mb-1">
            <Text className="text-lg font-black text-gray-900">Cek meja</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <X size={20} color="#6b7280" />
            </TouchableOpacity>
          </View>
          <Text className="text-xs font-bold text-gray-500 mb-3">
            Meja ini belum bayar dan sudah lama tidak memesan. Datangi mejanya, lalu pilih jawabannya.
          </Text>

          {!!error && (
            <View className="bg-red-50 border border-red-100 rounded-2xl px-4 py-2 mb-2">
              <Text className="text-xs font-bold text-red-500">{error}</Text>
            </View>
          )}

          <ScrollView style={{ flexGrow: 0 }} showsVerticalScrollIndicator={false}>
            {checks.length === 0 && (
              <Text className="text-sm font-bold text-gray-400 text-center my-6">Tidak ada meja yang perlu dicek.</Text>
            )}
            {checks.map((c) => {
              const bills = c.orderIds
                .map((id) => orders.find((o) => o.id === id))
                .filter((o) => o != null)
                .map((o) => `#${o.dailyNumber ?? o.id}${o.customerName && o.customerName !== o.seat ? ` ${o.customerName}` : ""}`)
                .join(", ");
              const busy = busyKey === c.key;
              return (
                <View key={c.key} className="bg-white rounded-2xl px-4 py-3 mb-2">
                  <Text className="text-base font-black text-gray-800">{tableDisplayName(c.label, c.area)}</Text>
                  <Text className="text-xs font-bold text-teal-700">{sinceLastOrder(c)} tanpa pesanan baru</Text>
                  {!!bills && <Text className="text-xs font-bold text-gray-400">Belum bayar: {bills}</Text>}

                  {busy ? (
                    <ActivityIndicator color="#0d9488" style={{ marginTop: 12 }} />
                  ) : leavingKey === c.key ? (
                    <View className="mt-3">
                      <Text className="text-xs font-bold text-gray-600 mb-2">
                        Tamunya sudah pergi?{" "}
                        {c.key.startsWith("table-") ? "Meja ditutup dan alarmnya berhenti." : "Alarmnya berhenti."} Tagihannya
                        tetap ada di daftar pesanan.
                      </Text>
                      <View className="flex-row gap-2">
                        <TouchableOpacity
                          onPress={() => setLeavingKey(null)}
                          className="flex-1 border-2 border-gray-200 rounded-xl py-2.5 items-center"
                        >
                          <Text className="text-xs font-extrabold text-gray-500">Batal</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => answer(c, false)}
                          className="flex-1 bg-red-500 rounded-xl py-2.5 items-center"
                        >
                          <Text className="text-xs font-extrabold text-white">Ya, sudah pergi</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  ) : (
                    <View className="flex-row gap-2 mt-3">
                      <TouchableOpacity
                        onPress={() => setLeavingKey(c.key)}
                        className="flex-1 border-2 border-gray-200 rounded-xl py-2.5 items-center"
                      >
                        <Text className="text-xs font-extrabold text-gray-600">Sudah pergi</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => answer(c, true)}
                        className="flex-1 bg-teal-600 rounded-xl py-2.5 items-center"
                      >
                        <Text className="text-xs font-extrabold text-white">Masih ada</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
