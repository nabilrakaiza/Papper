// "Bunyi alarm di tablet ini": every alarm of this role with its switch, and a
// button to hear it, to learn which is which and to check the media volume is
// up. On the cashier's Profil and behind the bell on the kitchen/bar monitor.
// The switches are this tablet's own (lib/alarmSwitches.ts), and off only means
// silent.
import { useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, Switch } from "react-native";
import { Volume2 } from "lucide-react-native";
import { Alarm, AlarmKind, loadAlarm, playAlarm, unloadAlarm } from "../lib/alarmSounds";
import { AlarmRole, alarmKinds, offForTodayOnly, setAlarmOn } from "../lib/alarmSwitches";
import { useAlarmSwitches } from "../hooks/useAlarmSwitches";
import { usePushStatus, usePushSwitchSync } from "../hooks/usePush";
import ConfirmDialog from "./ConfirmDialog";

const TEXT: Record<AlarmKind, { label: string; cashier: string; kitchen: string }> = {
  ticket: { label: "Tiket baru", cashier: "", kitchen: "Sekali, saat tiket dapur dicetak" },
  late: {
    label: "Pesanan terlambat",
    cashier: "Tiap 3 menit sampai diantar",
    kitchen: "Tiap 3 menit sampai diantar",
  },
  order: {
    label: "Pesanan meja baru",
    cashier: "Sampai antreannya dibuka",
    kitchen: "Sekali, dengan nama mejanya",
  },
  call: {
    label: "Permintaan pelanggan",
    cashier: "Sampai antreannya dibuka",
    kitchen: "Sekali, dengan nama mejanya",
  },
  check: {
    label: "Cek meja",
    cashier: "Meja belum bayar yang lama tidak memesan",
    kitchen: "Sekali, saat meja lama tidak memesan",
  },
};

const CONFIRM: Partial<Record<AlarmKind, { title: string; event: string }>> = {
  order: { title: "Matikan bunyi pesanan meja?", event: "ada pesanan baru" },
  call: { title: "Matikan bunyi permintaan pelanggan?", event: "ada permintaan pelanggan" },
};

export default function AlarmSettings({
  role,
  unavailable = [],
}: {
  role: AlarmRole;
  /** Alarms this database cannot give yet. */
  unavailable?: readonly AlarmKind[];
}) {
  const { ready, on, anyOff } = useAlarmSwitches(role);
  const push = usePushStatus();
  const sync = usePushSwitchSync();
  const [confirming, setConfirming] = useState<AlarmKind | null>(null);
  const alarms = useRef<Partial<Record<AlarmKind, Alarm | null>>>({});

  useEffect(() => {
    const loaded = alarms.current;
    return () => Object.values(loaded).forEach((a) => unloadAlarm(a ?? null));
  }, []);

  const play = (kind: AlarmKind) => {
    // Loaded on the first tap: most visits never play one.
    if (!alarms.current[kind]) alarms.current[kind] = loadAlarm(kind);
    playAlarm(alarms.current[kind] ?? null);
  };

  const change = (kind: AlarmKind, turnOn: boolean) => {
    if (!turnOn && offForTodayOnly(role, kind)) setConfirming(kind);
    else setAlarmOn(role, kind, turnOn);
  };

  const hint = (kind: AlarmKind) => {
    if (unavailable.includes(kind)) return "Belum tersedia";
    if (!ready || on[kind]) return TEXT[kind][role];
    return offForTodayOnly(role, kind) ? "Mati hari ini, besok menyala lagi sendiri" : "Mati";
  };

  const confirm = confirming ? CONFIRM[confirming] : undefined;

  return (
    <View className="w-full bg-white rounded-2xl px-4 py-4 mb-3">
      <Text className="text-sm font-extrabold text-gray-700">Bunyi alarm di tablet ini</Text>
      <Text className="text-[11px] font-bold text-gray-400 mt-0.5 mb-2">
        {role === "cashier"
          ? "Yang dimatikan hanya bunyinya. Pesanan dan meja yang menunggu tetap terlihat."
          : "Berbunyi selama Papper terbuka di layar. Pesanan meja, permintaan, dan cek meja tetap dijawab oleh kasir."}
        {" Tekan gambar speaker untuk mendengar bunyinya. Kalau tidak terdengar, naikkan volume media tablet."}
      </Text>
      {alarmKinds(role).map((kind) => {
        const missing = unavailable.includes(kind);
        const isOn = ready && !missing && on[kind] === true;
        const off = ready && !on[kind];
        return (
          <View key={kind} className="flex-row items-center py-2 gap-3">
            <TouchableOpacity
              onPress={() => play(kind)}
              hitSlop={6}
              accessibilityLabel={`Dengar bunyi ${TEXT[kind].label}`}
              className="w-9 h-9 rounded-xl bg-blue-50 items-center justify-center"
            >
              <Volume2 size={18} color="#3a7bd5" />
            </TouchableOpacity>
            <View className="flex-1">
              <Text className="text-sm font-bold text-gray-700">{TEXT[kind].label}</Text>
              <Text
                className={`text-[11px] font-bold ${off && role === "cashier" ? "text-amber-700" : "text-gray-400"}`}
              >
                {hint(kind)}
              </Text>
            </View>
            <Switch
              value={isOn}
              onValueChange={(turnOn) => change(kind, turnOn)}
              disabled={!ready || missing}
              accessibilityLabel={TEXT[kind].label}
              trackColor={{ false: "#d1d5db", true: "#86efac" }}
              thumbColor={isOn ? "#16a34a" : "#f3f4f6"}
            />
          </View>
        );
      })}

      {/* Only a cashier tablet is rung while locked. */}
      {role === "cashier" && push === "ready" && sync === "failed" && (
        <Text className="text-[11px] font-bold text-amber-700 mt-1">
          Belum tersimpan untuk layar terkunci. Dicoba lagi sendiri tiap menit.
        </Text>
      )}
      {role === "cashier" && push === "ready" && sync === "unsupported" && anyOff && (
        <Text className="text-[11px] font-bold text-amber-700 mt-1">
          Saat layar terkunci, tablet ini masih berbunyi untuk semuanya.
        </Text>
      )}

      <ConfirmDialog
        visible={confirm != null}
        title={confirm?.title ?? ""}
        message={`Tablet ini tidak akan berbunyi saat ${confirm?.event ?? ""}. Pastikan ada tablet lain yang aktif. Besok menyala lagi sendiri.`}
        confirmLabel="Matikan"
        destructive
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          if (confirming) setAlarmOn(role, confirming, false);
          setConfirming(null);
        }}
      />
    </View>
  );
}
