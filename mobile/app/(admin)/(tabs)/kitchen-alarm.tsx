// Superadmin: the kitchen system switch, and the slow-line alarm on the
// kitchen/bar monitor and the cashier. The switch turns the whole kitchen
// system off "in case of anything" (monitor, alarms, served tracking; see
// supabase/migrations/20261219100000_kitchen_switch.sql). The alarm: on or
// off, and how many minutes a printed line may wait before it turns red and
// rings, separately for weekdays and weekends. And the table check alarm, which
// does not depend on the kitchen system: on or off, and after how many minutes
// without an order a table rings on the cashier. Reached from Profil and the
// superadmin's Ringkasan.
import { useEffect, useState } from "react";
import { View, Text, TextInput, TouchableOpacity, Switch, ScrollView, ActivityIndicator } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { ChevronLeft } from "lucide-react-native";
import ConfirmDialog from "../../../components/ConfirmDialog";
import { useAuth } from "../../../context/AuthContext";
import { useKitchenSettings } from "../../../hooks/useKitchenSettings";
import { isJakartaWeekend } from "../../../lib/kitchenStatus";

const MIN = 5;
const MAX = 120;
// Mirrors kitchen_settings.table_check_minutes.
const CHECK_MIN = 15;
const CHECK_MAX = 480;

const digits = (text: string) => text.replace(/[^0-9]/g, "").slice(0, 3);

export default function KitchenAlarmScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";
  const { settings, save, saveKitchenEnabled, saveTableCheck } = useKitchenSettings();
  const [confirmOff, setConfirmOff] = useState(false);
  const [switching, setSwitching] = useState(false);
  const kitchenOn = settings?.kitchenEnabled ?? true;

  const setKitchen = async (on: boolean) => {
    setError(null);
    setNotice(null);
    setSwitching(true);
    const { error } = await saveKitchenEnabled(on);
    setSwitching(false);
    if (error) {
      setError(error);
      return;
    }
    setNotice(
      on
        ? "Sistem dapur menyala. Layar dapur dan kasir ikut berubah dalam 1 menit."
        : "Sistem dapur dimatikan. Layar dapur dan kasir ikut berubah dalam 1 menit."
    );
  };

  const [enabled, setEnabled] = useState(true);
  const [weekday, setWeekday] = useState("");
  const [weekend, setWeekend] = useState("");
  const [checkEnabled, setCheckEnabled] = useState(true);
  const [checkMinutes, setCheckMinutes] = useState("");
  const [savingCheck, setSavingCheck] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Fill the form once the saved values arrive; later refreshes leave what
  // the superadmin is typing alone.
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    if (!settings || filled) return;
    setEnabled(settings.alarmEnabled);
    setWeekday(String(settings.weekdayMinutes));
    setWeekend(String(settings.weekendMinutes));
    if (settings.tableCheck) {
      setCheckEnabled(settings.tableCheck.enabled);
      setCheckMinutes(String(settings.tableCheck.minutes));
    }
    setFilled(true);
  }, [settings, filled]);

  if (!isSuperadmin) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100 items-center justify-center">
        <Text className="text-sm font-bold text-gray-400">Halaman ini khusus superadmin.</Text>
      </SafeAreaView>
    );
  }

  const submit = async (nextEnabled: boolean = enabled) => {
    setError(null);
    setNotice(null);
    const wd = parseInt(weekday, 10);
    const we = parseInt(weekend, 10);
    if (![wd, we].every((n) => Number.isInteger(n) && n >= MIN && n <= MAX)) {
      setError(`Isi menit antara ${MIN} dan ${MAX}.`);
      return;
    }
    setSaving(true);
    const { error } = await save({ alarmEnabled: nextEnabled, weekdayMinutes: wd, weekendMinutes: we });
    setSaving(false);
    if (error) {
      setError(error);
      return;
    }
    setNotice("Tersimpan. Tablet lain ikut berubah dalam 1 menit.");
  };

  const submitCheck = async (nextEnabled: boolean = checkEnabled) => {
    setError(null);
    setNotice(null);
    const minutes = parseInt(checkMinutes, 10);
    if (!Number.isInteger(minutes) || minutes < CHECK_MIN || minutes > CHECK_MAX) {
      setError(`Alarm cek meja: isi menit antara ${CHECK_MIN} dan ${CHECK_MAX}.`);
      return;
    }
    setSavingCheck(true);
    const { error } = await saveTableCheck({ enabled: nextEnabled, minutes });
    setSavingCheck(false);
    if (error) {
      setError(error);
      // The switch must show what is really in force.
      setCheckEnabled(settings?.tableCheck?.enabled ?? true);
      return;
    }
    setCheckEnabled(nextEnabled);
    setNotice("Tersimpan. Tablet kasir ikut berubah dalam 1 menit.");
  };

  const field = (label: string, value: string, onChange: (v: string) => void, today: boolean) => (
    <View className="flex-row items-center justify-between mt-3">
      <Text className={`text-sm font-bold ${enabled ? "text-gray-700" : "text-gray-400"}`}>
        {label}
        {today ? <Text className="text-xs font-bold text-blue-500">  · hari ini</Text> : null}
      </Text>
      <View className="flex-row items-center gap-2">
        <TextInput
          value={value}
          onChangeText={(t) => onChange(digits(t))}
          editable={enabled && !saving}
          keyboardType="number-pad"
          maxLength={3}
          className={`rounded-xl px-3 py-2 text-sm font-bold w-16 text-center ${
            enabled ? "bg-white text-gray-800" : "bg-gray-100 text-gray-400"
          }`}
        />
        <Text className="text-sm font-bold text-gray-500">menit</Text>
      </View>
    </View>
  );

  const weekendToday = isJakartaWeekend();
  const wd = parseInt(weekday, 10);
  const we = parseInt(weekend, 10);

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <View className="flex-row items-center gap-2 px-5 pt-4 pb-3">
        <TouchableOpacity onPress={() => router.back()}>
          <ChevronLeft size={24} color="#111" />
        </TouchableOpacity>
        <Text className="text-2xl font-black text-gray-900">Alarm dapur</Text>
      </View>

      {!settings ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#3a7bd5" />
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 60, maxWidth: 560, width: "100%", alignSelf: "center" }}>
          {(error || notice) && (
            <View className={`mb-3 rounded-2xl px-4 py-3 ${error ? "bg-red-50" : "bg-green-50"}`}>
              <Text className={`text-xs font-bold ${error ? "text-red-500" : "text-green-600"}`}>{error ?? notice}</Text>
            </View>
          )}

          <View className={`rounded-2xl px-4 py-4 mb-3 ${kitchenOn ? "bg-white" : "bg-red-50"}`}>
            <View className="flex-row items-center justify-between">
              <Text className="text-base font-black text-gray-800 flex-1 pr-3">Sistem dapur</Text>
              {switching ? (
                <ActivityIndicator size="small" color="#3a7bd5" />
              ) : (
                <Switch
                  value={kitchenOn}
                  onValueChange={(v) => {
                    if (v) setKitchen(true);
                    else setConfirmOff(true);
                  }}
                />
              )}
            </View>
            <Text className={`text-sm font-extrabold mt-1 ${kitchenOn ? "text-green-600" : "text-red-600"}`}>
              {kitchenOn ? "Menyala" : "Dimatikan"}
            </Text>
            <Text className="text-[11px] font-bold text-gray-500 mt-1 leading-4">
              {kitchenOn
                ? "Layar dapur & bar menandai menu yang sudah diantar, kasir melihat status tiap ronde, dan pelanggan melihat \"Sedang dibuat\" di halaman QR."
                : "Layar dapur menampilkan \"Sistem dapur dimatikan\", tidak ada alarm pesanan lama, dan kasir bekerja seperti dulu: cetak tiket dapur seperti biasa. Pelanggan melihat \"Diterima\" untuk tiap menu."}
            </Text>
          </View>

          {!kitchenOn && (
            <Text className="text-xs font-extrabold text-red-600 mb-2 px-1">
              Sistem dapur mati, jadi alarm pesanan lama tidak berbunyi apa pun pengaturannya.
            </Text>
          )}
          <View className={`bg-yellow-100 rounded-2xl px-4 py-4 ${kitchenOn ? "" : "opacity-50"}`}>
            <View className="flex-row items-center justify-between">
              <Text className="text-sm font-extrabold text-gray-700 flex-1 pr-3">Alarm pesanan lama</Text>
              <Switch
                value={enabled}
                disabled={saving}
                onValueChange={(v) => {
                  setEnabled(v);
                  submit(v);
                }}
              />
            </View>
            <Text className="text-[11px] font-bold text-gray-500 mt-1 leading-4">
              {enabled
                ? "Menu yang sudah dicetak tapi belum diantar berubah kuning di separuh waktu, lalu merah dan berbunyi saat waktunya habis, di layar dapur dan kasir."
                : "Mati: tidak ada hitungan menit, warna, atau bunyi untuk menu yang menunggu."}
            </Text>

            {field("Senin – Jumat", weekday, setWeekday, !weekendToday)}
            {field("Sabtu – Minggu", weekend, setWeekend, weekendToday)}

            {enabled && Number.isInteger(wd) && Number.isInteger(we) && (
              <Text className="text-[11px] font-bold text-gray-500 mt-3">
                Kuning di menit {Math.floor(wd / 2)} / {Math.floor(we / 2)}, merah dan bunyi di menit {wd} / {we}.
              </Text>
            )}

            <TouchableOpacity
              onPress={() => submit()}
              disabled={saving || !enabled}
              className={`rounded-xl py-3 items-center mt-4 ${saving || !enabled ? "bg-gray-300" : "bg-blue-500"}`}
            >
              {saving ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <Text className="text-sm font-extrabold text-white">Simpan</Text>
              )}
            </TouchableOpacity>
          </View>

          {settings.tableCheck && (
            <View className="bg-white rounded-2xl px-4 py-4 mt-3">
              <View className="flex-row items-center justify-between">
                <Text className="text-sm font-extrabold text-gray-700 flex-1 pr-3">Alarm cek meja</Text>
                <Switch value={checkEnabled} disabled={savingCheck} onValueChange={(v) => submitCheck(v)} />
              </View>
              <Text className="text-[11px] font-bold text-gray-500 mt-1 leading-4">
                {checkEnabled
                  ? "Kasir diingatkan untuk mendatangi meja yang belum bayar dan sudah lama tidak memesan. Tidak ikut mati bersama sistem dapur. Kasir bisa mematikannya untuk meja tertentu di Meja, Alarm cek meja."
                  : "Mati: tidak ada pengingat untuk meja yang lama tidak memesan."}
              </Text>
              <View className="flex-row items-center justify-between mt-3">
                <Text className={`text-sm font-bold flex-1 pr-3 ${checkEnabled ? "text-gray-700" : "text-gray-400"}`}>
                  Sejak pesanan terakhir
                </Text>
                <View className="flex-row items-center gap-2">
                  <TextInput
                    value={checkMinutes}
                    onChangeText={(t) => setCheckMinutes(digits(t))}
                    editable={checkEnabled && !savingCheck}
                    keyboardType="number-pad"
                    maxLength={3}
                    className={`rounded-xl px-3 py-2 text-sm font-bold w-16 text-center bg-gray-100 ${
                      checkEnabled ? "text-gray-800" : "text-gray-400"
                    }`}
                  />
                  <Text className="text-sm font-bold text-gray-500">menit</Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={() => submitCheck()}
                disabled={savingCheck || !checkEnabled}
                className={`rounded-xl py-3 items-center mt-4 ${savingCheck || !checkEnabled ? "bg-gray-300" : "bg-blue-500"}`}
              >
                {savingCheck ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text className="text-sm font-extrabold text-white">Simpan</Text>
                )}
              </TouchableOpacity>
            </View>
          )}
        </ScrollView>
      )}

      <ConfirmDialog
        visible={confirmOff}
        destructive
        title="Matikan sistem dapur?"
        message="Layar dapur & bar berhenti menampilkan pesanan dan tidak ada alarm pesanan lama di tablet mana pun. Kasir tetap mencetak tiket dapur seperti biasa. Bisa dinyalakan lagi kapan saja dari sini."
        confirmLabel="Matikan"
        onCancel={() => setConfirmOff(false)}
        onConfirm={() => {
          setConfirmOff(false);
          setKitchen(false);
        }}
      />
    </SafeAreaView>
  );
}
