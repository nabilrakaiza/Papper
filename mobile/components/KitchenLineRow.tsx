// One kitchen line — "2x Es Teh (less sugar)" — with its state, its wait, and
// the tap that marks it served. Shared by the kitchen/bar monitor and the
// cashier's "Diantar…" sheet so both read the same.
import { View, Text, TouchableOpacity } from "react-native";
import { Bell, BellOff, CircleCheck, Circle } from "lucide-react-native";
import { KitchenLine } from "../lib/kitchenStatus";

export default function KitchenLineRow({
  line,
  muted,
  busy,
  large = false,
  onToggle,
  onMute,
}: {
  line: KitchenLine;
  muted: boolean;
  busy?: boolean;
  /** Bigger text and targets, for the monitor across the kitchen. */
  large?: boolean;
  onToggle: (line: KitchenLine) => void;
  onMute: (line: KitchenLine) => void;
}) {
  const served = line.state === "served";
  const unprinted = line.state === "unprinted";

  const tone = served
    ? "bg-gray-50"
    : unprinted
    ? "bg-gray-50"
    : line.overdue
    ? "bg-red-50 border border-red-300"
    : line.warn
    ? "bg-yellow-50 border border-yellow-300"
    : "bg-white border border-gray-100";

  const nameColor = served || unprinted ? "text-gray-400" : line.overdue ? "text-red-700" : "text-gray-800";
  const text = large ? "text-lg" : "text-sm";

  return (
    <TouchableOpacity
      onPress={() => onToggle(line)}
      // An unprinted line has not reached the kitchen, so it cannot be served.
      disabled={unprinted || busy}
      className={`flex-row items-center rounded-xl px-3 ${large ? "py-3" : "py-2"} mb-1.5 ${tone} ${
        busy ? "opacity-50" : ""
      }`}
    >
      {served ? (
        <CircleCheck size={large ? 26 : 20} color="#22c55e" />
      ) : (
        <Circle size={large ? 26 : 20} color={unprinted ? "#d1d5db" : "#9ca3af"} />
      )}

      <View className="flex-1 ml-3">
        <Text className={`${text} font-extrabold ${nameColor} ${served ? "line-through" : ""}`}>
          {line.quantity}x {line.name}
        </Text>
        {!!line.note && (
          <Text className={`${large ? "text-sm" : "text-xs"} font-bold text-orange-600`}>{line.note}</Text>
        )}
        {unprinted && (
          <Text className="text-[11px] font-bold text-gray-400">Belum dicetak kasir</Text>
        )}
      </View>

      {line.state === "cooking" && line.sentAt && (
        <Text
          className={`${large ? "text-base" : "text-xs"} font-extrabold ml-2 ${
            line.overdue ? "text-red-600" : line.warn ? "text-yellow-600" : "text-gray-500"
          }`}
        >
          {line.minutes} mnt
        </Text>
      )}

      {line.state === "cooking" && line.overdue && (
        <TouchableOpacity onPress={() => onMute(line)} disabled={muted} className="pl-3 py-1">
          {muted ? <BellOff size={large ? 22 : 16} color="#9ca3af" /> : <Bell size={large ? 22 : 16} color="#ef4444" />}
        </TouchableOpacity>
      )}
    </TouchableOpacity>
  );
}
