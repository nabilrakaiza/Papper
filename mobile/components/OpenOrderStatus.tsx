// How long an open order has been running and where its food is, read-only.
// Same labels, rounds and red mark as the cashier's order card, because both
// come from lib/kitchenStatus.ts.
import { View, Text } from "react-native";
import { orderKitchenSummary, roundStateLabel } from "../lib/kitchenStatus";
import { Order } from "../types/order";

/** 42 mnt, 1 j 32 mnt, 3 hari. */
export function durationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} mnt`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} j ${minutes % 60} mnt`;
  return `${Math.floor(minutes / (24 * 60))} hari`;
}

const TONES = {
  served: { bg: "bg-green-100", text: "text-green-700" },
  cooking: { bg: "bg-blue-100", text: "text-blue-700" },
  other: { bg: "bg-gray-200", text: "text-gray-600" },
};

function Chip({ label, bg, text }: { label: string; bg: string; text: string }) {
  return (
    <View className={`rounded-lg px-2 py-0.5 ${bg}`}>
      <Text className={`text-[11px] font-extrabold ${text}`}>{label}</Text>
    </View>
  );
}

export default function OpenOrderStatus({ order, kitchenOn }: { order: Order; kitchenOn: boolean }) {
  // Reopened to be corrected: it may be from last week, and nobody is waiting.
  if (order.reopenSeq > 0) {
    return (
      <View className="flex-row mt-2">
        <Chip label="Koreksi" bg="bg-orange-100" text="text-orange-700" />
      </View>
    );
  }

  const now = Date.now();
  const age = Math.max(0, Math.floor((now - order.createdAt.getTime()) / 60000));
  const kitchen = orderKitchenSummary(order, now, kitchenOn);
  const tone = kitchen.tone === "served" || kitchen.tone === "cooking" ? TONES[kitchen.tone] : TONES.other;
  const rounds = kitchen.rounds.filter((r) => (kitchenOn ? r.state !== "served" : r.state === "unprinted"));

  return (
    <View className="mt-2">
      <View className="flex-row flex-wrap items-center gap-2">
        <Chip label={kitchen.label} bg={tone.bg} text={tone.text} />
        <Text className="text-xs font-bold text-gray-500">{durationLabel(age)} sejak dipesan</Text>
      </View>
      {rounds.map((r) => (
        <Text
          key={r.printBatch}
          className={`text-xs font-extrabold mt-1 ${r.overdue ? "text-red-600" : "text-gray-600"}`}
        >
          {r.label} · {roundStateLabel(r, kitchenOn)}
          {kitchenOn && r.waitingMinutes != null ? ` · ${durationLabel(r.waitingMinutes)}` : ""}
        </Text>
      ))}
    </View>
  );
}
