// "Notifikasi saat layar terkunci" on the cashier's Profil: whether this tablet
// rings while locked, and a real push to try it with. The test goes the whole
// way round (database, Expo, Google, tablet), so hearing it means it works.
import { useState } from "react";
import { View, Text, TouchableOpacity, ActivityIndicator } from "react-native";
import { BellRing, BellOff } from "lucide-react-native";
import { usePushStatus } from "../hooks/usePush";
import { allowPush, registerPush, requestTestPush } from "../lib/push";

const TEXT = {
  ready: "Aktif. Pesanan meja, permintaan, dan cek meja berbunyi walau layar terkunci, kecuali yang dimatikan di bawah.",
  denied: "Belum diizinkan. Tablet ini diam kalau layarnya terkunci atau Papper ditutup.",
  unavailable: "Belum aktif di tablet ini. Biarkan Papper terbuka di layar supaya alarm berbunyi.",
};

export default function PushSettings() {
  const status = usePushStatus();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (status === "off") return null;
  const ready = status === "ready";

  const press = async () => {
    setBusy(true);
    setMessage(null);
    try {
      if (ready) {
        const { error } = await requestTestPush();
        setMessage(
          error ?? "Kunci layar sekarang. Bunyinya datang dalam 1 sampai 2 menit, dengan volume alarm tablet."
        );
      } else if (status === "denied") {
        await allowPush();
      } else {
        await registerPush(true);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="w-full bg-white rounded-2xl px-4 py-4 mb-3">
      <View className="flex-row items-center gap-2">
        {ready ? <BellRing size={16} color="#16a34a" /> : <BellOff size={16} color="#d97706" />}
        <Text className="text-sm font-extrabold text-gray-700">Notifikasi saat layar terkunci</Text>
      </View>
      <Text className={`text-[11px] font-bold mt-1 ${ready ? "text-gray-400" : "text-amber-700"}`}>
        {TEXT[status]}
      </Text>
      <TouchableOpacity onPress={press} disabled={busy} className="py-2.5 mt-1 self-start">
        {busy ? (
          <ActivityIndicator size="small" color="#3a7bd5" />
        ) : (
          <Text className="text-sm font-extrabold text-blue-600">
            {ready ? "Coba notifikasi" : status === "denied" ? "Izinkan" : "Coba lagi"}
          </Text>
        )}
      </TouchableOpacity>
      {message && <Text className="text-[11px] font-bold text-gray-500">{message}</Text>}
    </View>
  );
}
