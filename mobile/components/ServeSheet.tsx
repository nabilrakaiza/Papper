// The cashier's backup for the kitchen/bar monitor: every line of one order,
// round by round, each tappable to mark served or to undo it. The monitor is
// the normal way in; this is for when nobody was at it.
import { useState } from "react";
import { View, Text, Modal, TouchableOpacity, ScrollView } from "react-native";
import { Order } from "../types/order";
import { KitchenLine, orderKitchenSummary, roundStateLabel } from "../lib/kitchenStatus";
import KitchenLineRow from "./KitchenLineRow";

export default function ServeSheet({
  order,
  muted,
  onMute,
  onToggle,
  onClose,
}: {
  /** The live order from the list, so a change on another tablet shows here. */
  order: Order | null;
  muted: Set<string>;
  onMute: (keys: string[]) => void;
  onToggle: (order: Order, line: KitchenLine, served: boolean) => Promise<{ error: string | null }>;
  onClose: () => void;
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const summary = order ? orderKitchenSummary(order) : null;

  const toggle = async (line: KitchenLine) => {
    if (!order) return;
    setBusyKey(line.key);
    setError(null);
    const { error } = await onToggle(order, line, line.state !== "served");
    setBusyKey(null);
    if (error) setError(error);
  };

  return (
    <Modal visible={order != null} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 bg-black/40 justify-end">
        <View className="bg-white rounded-t-3xl px-5 pt-5 pb-8 max-h-[85%]">
          <Text className="text-lg font-black text-gray-900">
            Diantar · {order?.customerName}
          </Text>
          <Text className="text-xs font-bold text-gray-400 mt-0.5 mb-3">
            Ketuk menu yang sudah sampai di meja. Ketuk lagi untuk membatalkan.
          </Text>

          {error && (
            <View className="bg-red-50 rounded-xl px-3 py-2 mb-2">
              <Text className="text-xs font-bold text-red-500">{error}</Text>
            </View>
          )}

          <ScrollView>
            {summary?.rounds.map((r) => (
              <View key={r.printBatch} className="mb-3">
                <Text className="text-xs font-extrabold text-gray-500 mb-1.5">
                  {r.label} · {roundStateLabel(r)}
                </Text>
                {r.lines.map((l) => (
                  <KitchenLineRow
                    key={l.key}
                    line={l}
                    muted={muted.has(l.key)}
                    busy={busyKey === l.key}
                    onToggle={toggle}
                    onMute={(line) => onMute([line.key])}
                  />
                ))}
              </View>
            ))}
            {summary && summary.rounds.length === 0 && (
              <Text className="text-sm font-bold text-gray-300 text-center my-6">Tidak ada menu.</Text>
            )}
          </ScrollView>

          <TouchableOpacity onPress={onClose} className="bg-gray-100 rounded-2xl py-3 items-center mt-2">
            <Text className="text-sm font-extrabold text-gray-600">Selesai</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}
