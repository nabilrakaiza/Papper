// "Alarm cek meja", inside the Meja sheet: pick tables, one by one or a whole
// area, and turn the table check alarm off or on for all of them at once. A
// table stays off until someone turns it back on here, whoever sits there next.
import { useState } from "react";
import { View, Text, TouchableOpacity, ScrollView, ActivityIndicator } from "react-native";
import { Bell, BellOff } from "lucide-react-native";
import { useTableRequests } from "../context/TableRequestContext";
import { compareTables, groupByArea } from "../lib/tableAreas";

export default function TableCheckAlarmList({ onBack }: { onBack: () => void }) {
  const { tables, setCheckAlarm } = useTableRequests();
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosen = tables.filter((t) => picked.has(t.id));
  const canTurnOff = chosen.some((t) => t.checkAlarm !== false);
  const canTurnOn = chosen.some((t) => t.checkAlarm === false);
  const offCount = tables.filter((t) => t.checkAlarm === false).length;

  const toggle = (ids: number[], on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
      return next;
    });

  const apply = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    const { error } = await setCheckAlarm(chosen.map((t) => t.id), enabled);
    setBusy(false);
    if (error) setError(error);
    else setPicked(new Set());
  };

  return (
    <View style={{ flexShrink: 1 }}>
      <TouchableOpacity onPress={onBack} className="self-start bg-blue-50 rounded-xl px-3 py-2 mb-2">
        <Text className="text-xs font-extrabold text-blue-600">Kembali ke daftar meja</Text>
      </TouchableOpacity>
      <Text className="text-xs font-bold text-gray-500 mb-3">
        Pilih meja, lalu matikan atau nyalakan alarmnya. Meja yang dimatikan tetap mati sampai dinyalakan lagi di sini.
        {offCount > 0 ? ` Sekarang ${offCount} meja mati.` : ""}
      </Text>

      {!!error && (
        <View className="bg-red-50 border border-red-100 rounded-2xl px-4 py-2 mb-2">
          <Text className="text-xs font-bold text-red-500">{error}</Text>
        </View>
      )}

      <ScrollView showsVerticalScrollIndicator={false}>
        {groupByArea(tables, compareTables).map((g) => {
          const ids = g.items.map((t) => t.id);
          const all = ids.every((id) => picked.has(id));
          return (
            <View key={g.areaId ?? "none"} className="mb-3">
              <View className="flex-row items-center justify-between mb-1.5">
                <Text className="text-xs font-extrabold text-gray-600 uppercase tracking-wider">{g.name}</Text>
                <TouchableOpacity onPress={() => toggle(ids, !all)} disabled={busy} hitSlop={8}>
                  <Text className="text-xs font-extrabold text-blue-600">{all ? "Batal pilih" : "Pilih semua"}</Text>
                </TouchableOpacity>
              </View>
              <View className="flex-row flex-wrap gap-2">
                {g.items.map((t) => {
                  const on = picked.has(t.id);
                  const off = t.checkAlarm === false;
                  return (
                    <TouchableOpacity
                      key={t.id}
                      onPress={() => toggle([t.id], !on)}
                      disabled={busy}
                      activeOpacity={0.7}
                      accessibilityLabel={`${t.label}, alarm ${off ? "mati" : "nyala"}`}
                      className={`w-[84px] px-1.5 py-2 rounded-xl border-2 items-center ${
                        on ? "bg-gray-900 border-gray-900" : off ? "bg-gray-200 border-gray-200" : "bg-white border-gray-100"
                      }`}
                    >
                      <Text numberOfLines={1} className={`font-extrabold text-sm ${on ? "text-white" : "text-gray-900"}`}>
                        {t.label}
                      </Text>
                      <View className="flex-row items-center gap-1">
                        {off ? (
                          <BellOff size={10} color={on ? "#d1d5db" : "#6b7280"} />
                        ) : (
                          <Bell size={10} color={on ? "#d1d5db" : "#0d9488"} />
                        )}
                        <Text
                          className={`text-[10px] font-bold ${on ? "text-gray-300" : off ? "text-gray-500" : "text-teal-700"}`}
                        >
                          {off ? "Mati" : "Nyala"}
                        </Text>
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          );
        })}
      </ScrollView>

      {chosen.length > 0 && (
        <View className="bg-white rounded-2xl px-4 py-3 mt-2 flex-row items-center gap-2">
          <Text className="flex-1 text-sm font-black text-gray-800">{chosen.length} meja dipilih</Text>
          {busy ? (
            <ActivityIndicator color="#3a7bd5" />
          ) : (
            <>
              {canTurnOff && (
                <TouchableOpacity onPress={() => apply(false)} className="bg-gray-900 rounded-xl px-4 py-2.5">
                  <Text className="text-xs font-extrabold text-white">Matikan</Text>
                </TouchableOpacity>
              )}
              {canTurnOn && (
                <TouchableOpacity onPress={() => apply(true)} className="bg-teal-600 rounded-xl px-4 py-2.5">
                  <Text className="text-xs font-extrabold text-white">Nyalakan</Text>
                </TouchableOpacity>
              )}
            </>
          )}
        </View>
      )}
    </View>
  );
}
