// "Coba suara alarm" on the cashier's Profil: play each alarm, to learn which
// is which and to check the tablet's media volume is up.
import { useEffect, useRef } from "react";
import { View, Text, TouchableOpacity } from "react-native";
import { Volume2 } from "lucide-react-native";
import { Alarm, AlarmKind, loadAlarm, playAlarm, unloadAlarm } from "../lib/alarmSounds";

const SOUNDS: { kind: AlarmKind; label: string }[] = [
  { kind: "order", label: "Pesanan meja baru" },
  { kind: "call", label: "Permintaan pelanggan" },
  { kind: "late", label: "Pesanan terlambat" },
  { kind: "check", label: "Cek meja" },
];

export default function AlarmSoundTest() {
  const alarms = useRef<Partial<Record<AlarmKind, Alarm | null>>>({});

  useEffect(() => {
    const loaded = alarms.current;
    return () => Object.values(loaded).forEach((a) => unloadAlarm(a ?? null));
  }, []);

  const play = (kind: AlarmKind) => {
    // Loaded on the first tap: most visits to Profil never play one.
    if (!alarms.current[kind]) alarms.current[kind] = loadAlarm(kind);
    playAlarm(alarms.current[kind] ?? null);
  };

  return (
    <View className="w-full bg-white rounded-2xl px-4 py-4 mb-3">
      <Text className="text-sm font-extrabold text-gray-700">Coba suara alarm</Text>
      <Text className="text-[11px] font-bold text-gray-400 mt-0.5 mb-2">
        Tiap kejadian punya suara sendiri. Kalau tidak terdengar, naikkan volume media tablet.
      </Text>
      {SOUNDS.map((s) => (
        <TouchableOpacity
          key={s.kind}
          onPress={() => play(s.kind)}
          className="flex-row items-center justify-between py-2.5"
        >
          <Text className="text-sm font-bold text-gray-700">{s.label}</Text>
          <Volume2 size={18} color="#3a7bd5" />
        </TouchableOpacity>
      ))}
    </View>
  );
}
