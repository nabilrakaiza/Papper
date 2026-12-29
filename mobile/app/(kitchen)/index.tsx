// The kitchen/bar monitor: every order the kitchen still owes food to, longest
// wait first, line by line. Tap a line when it goes out to the table; tap again
// to undo. Printing is unchanged — the waiter still prints the ticket and hands
// it over, and that print is what puts a line on this screen as "cooking".
//
// A printed line unserved for 20 minutes turns red and rings here and on the
// cashier tablet, every 3 minutes until it is served or muted on that device.
// A bell rings when a ticket is printed, and the monitor can also ring for what
// the cashier has to answer. Which of these sound here is set behind the bell
// in the header (hooks/useKitchenAlarms.ts).
//
// When the superadmin turns the kitchen system off (kitchen_settings.
// kitchen_enabled), this screen shows only "Sistem dapur dimatikan": no
// orders, no alarm. It comes back by itself within a minute of being turned on.
import { useEffect, useState } from "react";
import { View, Text, Modal, ScrollView, TouchableOpacity, ActivityIndicator, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Bell, BellOff, ChefHat, Footprints, HandPlatter, LogOut, PowerOff, QrCode, RefreshCw, ShoppingBag, UtensilsCrossed, X } from "lucide-react-native";
import { useOrders } from "../../context/OrderContext";
import { useAuth } from "../../context/AuthContext";
import { Order } from "../../types/order";
import {
  KitchenLine,
  alarmApplies,
  kitchenOwes,
  orderKitchenSummary,
  roundStateLabel,
} from "../../lib/kitchenStatus";
import { useAlarmSwitches } from "../../hooks/useAlarmSwitches";
import { useKitchenAlarms } from "../../hooks/useKitchenAlarms";
import { tableDisplayName } from "../../lib/tableAreas";
import { KitchenNotice, NOTICE_KINDS, TABLE_CALL_NAMES } from "../../types/tables";
import AlarmSettings from "../../components/AlarmSettings";
import KitchenLineRow from "../../components/KitchenLineRow";

const UNDO_MS = 8000;

function clock(d: Date | null) {
  if (!d) return "";
  return d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" });
}

/** Unpaid orders, plus paid takeaways the kitchen still owes. */
function onMonitor(o: Order) {
  if (o.status === "unpaid") return o.reopenSeq === 0;
  return alarmApplies(o) && kitchenOwes(o);
}

// In the colours the cashier's bars have for the same thing.
const NOTICE_LOOK = {
  order: { bar: "bg-orange-500", Icon: QrCode },
  call: { bar: "bg-violet-600", Icon: HandPlatter },
  check: { bar: "bg-teal-600", Icon: Footprints },
};
/** More than this would push the tickets off a phone's screen. */
const MAX_NOTICES = 3;

function noticeText(n: KitchenNotice, now: number) {
  const about =
    n.kind === "order"
      ? "pesanan meja baru"
      : n.kind === "call"
      ? TABLE_CALL_NAMES[n.callKind ?? "other"] ?? TABLE_CALL_NAMES.other
      : `cek meja, ${Math.max(0, Math.floor((now - n.since.getTime()) / 60_000))} mnt tanpa pesanan baru`;
  return `${tableDisplayName(n.label, n.area)}: ${about}`;
}

export default function KitchenMonitorScreen() {
  const { orders, loading, loaded, error, refetch, markItemsServed, setServedUnits } = useOrders();
  const { profile, signOut } = useAuth();
  const {
    muted,
    muteLines,
    kitchenEnabled,
    refetchKitchen,
    notices,
    dismissNotice,
    noticesAvailable,
    refetchNotices,
  } = useKitchenAlarms(orders, loaded, onMonitor);
  const { ready: switchesReady, on: alarmsOn } = useAlarmSwitches("kitchen");
  // Only the two that start switched on: the rest are off unless wanted.
  const kitchenSilent = switchesReady && !(alarmsOn.ticket && alarmsOn.late);
  const [alarmsOpen, setAlarmsOpen] = useState(false);
  const { width } = useWindowDimensions();

  // Re-render every 30 s so the waits move.
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // The line as it was before the tap (for undo) and how many units it sent.
  const [lastServed, setLastServed] = useState<{ order: Order; line: KitchenLine; units: number } | null>(null);
  const [showServed, setShowServed] = useState(false);

  useEffect(() => {
    if (!lastServed) return;
    const t = setTimeout(() => setLastServed(null), UNDO_MS);
    return () => clearTimeout(t);
  }, [lastServed]);

  const now = Date.now();
  const cards = orders
    .filter(onMonitor)
    .map((o) => ({ order: o, kitchen: orderKitchenSummary(o, now) }))
    .filter((c) => c.kitchen.totalQty > 0);

  // Food in the kitchen first, longest wait at the top; then tickets the
  // cashier has not printed yet; served orders only on request.
  const cooking = cards
    .filter((c) => c.kitchen.cookingQty > 0)
    .sort((a, b) => (b.kitchen.waitingMinutes ?? 0) - (a.kitchen.waitingMinutes ?? 0));
  const unprinted = cards.filter((c) => c.kitchen.cookingQty === 0 && c.kitchen.unprintedQty > 0);
  const served = cards.filter((c) => c.kitchen.cookingQty === 0 && c.kitchen.unprintedQty === 0);

  const waitingQty = cooking.reduce((s, c) => s + c.kitchen.cookingQty, 0);
  const columns = width >= 1100 ? 3 : width >= 700 ? 2 : 1;
  const narrow = width < 480;

  const toggle = async (order: Order, line: KitchenLine) => {
    const serving = line.state !== "served";
    setBusyKey(line.key);
    setActionError(null);
    const { error } = await markItemsServed(order.id, line.itemIds, serving);
    setBusyKey(null);
    if (error) {
      setActionError(error);
      return;
    }
    setLastServed(serving ? { order, line, units: line.quantity - line.servedQty } : null);
  };

  // One more unit of a multi-unit line.
  const serveOne = async (order: Order, line: KitchenLine) => {
    setBusyKey(line.key);
    setActionError(null);
    const { error } = await setServedUnits(order.id, line.itemIds, line.servedQty + 1);
    setBusyKey(null);
    if (error) {
      setActionError(error);
      return;
    }
    setLastServed({ order, line, units: 1 });
  };

  // Puts the line back to how many were out before the tap, so undoing a +1
  // leaves the units sent earlier where they were.
  const undo = async () => {
    if (!lastServed) return;
    const { order, line } = lastServed;
    setLastServed(null);
    const { error } = await setServedUnits(order.id, line.itemIds, line.servedQty);
    if (error) setActionError(error);
  };

  const renderCard = ({ order, kitchen }: (typeof cards)[number]) => (
    <View
      key={order.id}
      style={{ width: `${100 / columns}%`, padding: 6 }}
    >
      <View
        className={`bg-white rounded-2xl px-4 py-3 ${
          kitchen.overdue ? "border-4 border-red-500" : "border border-gray-100"
        }`}
      >
        <View className={`flex-row items-center justify-between mb-2 ${narrow ? "gap-2" : ""}`}>
          <View className="flex-row items-center gap-2 flex-1">
            <Text className="text-xl font-black text-gray-900">#{order.dailyNumber ?? order.id}</Text>
            {order.isDineIn ? (
              <UtensilsCrossed size={16} color="#3a7bd5" />
            ) : (
              <ShoppingBag size={16} color="#f97316" />
            )}
            <Text numberOfLines={1} className="text-base font-extrabold text-gray-700 flex-1">
              {order.seat || order.customerName}
              {order.seat && order.customerName && order.customerName !== order.seat
                ? ` · ${order.customerName}`
                : ""}
            </Text>
          </View>
          <Text className="text-sm font-extrabold text-gray-500">{kitchen.label}</Text>
        </View>

        {kitchen.rounds.map((r) => (
          <View key={r.printBatch} className="mb-1">
            <Text className="text-xs font-extrabold text-gray-400 mb-1">
              {r.label} · {roundStateLabel(r)}
              {r.lines[0]?.sentAt ? ` · dicetak ${clock(r.lines[0].sentAt)}` : ""}
            </Text>
            {r.lines.map((l) => (
              <KitchenLineRow
                key={l.key}
                line={l}
                // The large rows are for a tablet across the kitchen; on a
                // phone they wrapped every dish name onto two or three lines.
                large={!narrow}
                muted={muted.has(l.key)}
                busy={busyKey === l.key}
                onToggle={(line) => toggle(order, line)}
                onServeOne={(line) => serveOne(order, line)}
                onMute={(line) => muteLines([line.key])}
              />
            ))}
          </View>
        ))}
      </View>
    </View>
  );

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      {/* On a phone the title and the buttons do not fit on one line,
          and without room to shrink the row ran past the right edge, taking
          the log-out button off screen. The title block now gives way. */}
      <View className={`flex-row items-center justify-between pt-4 pb-3 gap-2 ${narrow ? "px-3" : "px-5"}`}>
        <View className="flex-row items-center gap-2 flex-1 min-w-0">
          {/* Four buttons beside it leave a phone room for the words only. */}
          {!narrow && <ChefHat size={26} color="#f97316" />}
          <View className="flex-1 min-w-0">
            <Text numberOfLines={1} className={`${narrow ? "text-lg" : "text-2xl"} font-black text-gray-900`}>
              Dapur & Bar
            </Text>
            <Text numberOfLines={1} className="text-xs font-bold text-gray-400">
              {!kitchenEnabled
                ? "Dimatikan oleh superadmin"
                : waitingQty > 0
                ? `${waitingQty} menu sedang dibuat`
                : "Semua menu sudah diantar"}
              {profile?.name ? ` · ${profile.name}` : ""}
            </Text>
          </View>
        </View>
        <View className={`flex-row items-center ${narrow ? "gap-1" : "gap-2"}`}>
          {kitchenEnabled && (
            <TouchableOpacity
              onPress={() => setShowServed((v) => !v)}
              className={`${narrow ? "px-2" : "px-3"} py-2 rounded-xl ${showServed ? "bg-green-100" : "bg-white"}`}
            >
              <Text className={`text-xs font-extrabold ${showServed ? "text-green-700" : "text-gray-500"}`}>
                Tersaji ({served.length})
              </Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            onPress={() => {
              refetch();
              refetchKitchen();
              refetchNotices();
            }}
            className="w-10 h-10 bg-white rounded-xl items-center justify-center"
          >
            <RefreshCw size={16} color="#374151" />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setAlarmsOpen(true)}
            accessibilityLabel="Atur bunyi alarm"
            className={`w-10 h-10 rounded-xl items-center justify-center ${kitchenSilent ? "bg-amber-100" : "bg-white"}`}
          >
            {kitchenSilent ? <BellOff size={16} color="#b45309" /> : <Bell size={16} color="#374151" />}
          </TouchableOpacity>
          <TouchableOpacity onPress={signOut} className="w-10 h-10 bg-white rounded-xl items-center justify-center">
            <LogOut size={16} color="#ef4444" />
          </TouchableOpacity>
        </View>
      </View>

      {(error || actionError) && (
        <View className="mx-4 mb-2 bg-red-50 border border-red-100 rounded-2xl px-4 py-3">
          <Text className="text-sm font-bold text-red-500">{error || actionError}</Text>
        </View>
      )}

      {lastServed && (
        <View className="mx-4 mb-2 bg-green-50 border border-green-100 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3">
          <Text className="text-sm font-bold text-green-700 flex-1">
            {lastServed.units}x {lastServed.line.name} · #
            {lastServed.order.dailyNumber ?? lastServed.order.id} ditandai sudah diantar.
          </Text>
          <TouchableOpacity onPress={undo}>
            <Text className="text-sm font-extrabold text-green-700">Batalkan</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* For the cashier to answer: each goes when they have, or with the cross. */}
      {notices.slice(0, MAX_NOTICES).map((n) => {
        const { bar, Icon } = NOTICE_LOOK[n.kind];
        return (
          <View key={n.key} className={`mx-4 mb-2 rounded-2xl px-4 py-3 flex-row items-center gap-3 ${bar}`}>
            <Icon size={18} color="#ffffff" />
            <Text numberOfLines={2} className="text-sm font-extrabold text-white flex-1">
              {noticeText(n, now)}
            </Text>
            <TouchableOpacity onPress={() => dismissNotice(n.key)} hitSlop={12} accessibilityLabel="Tutup pesan">
              <X size={18} color="#ffffff" />
            </TouchableOpacity>
          </View>
        );
      })}
      {notices.length > MAX_NOTICES && (
        <Text className="mx-6 mb-2 text-xs font-extrabold text-gray-500">
          +{notices.length - MAX_NOTICES} lagi menunggu kasir
        </Text>
      )}

      <Modal visible={alarmsOpen} transparent animationType="fade" onRequestClose={() => setAlarmsOpen(false)}>
        <View className="flex-1 bg-black/40 items-center justify-center px-3">
          <View className="w-full max-w-xl bg-gray-100 rounded-3xl px-4 pt-5 pb-2 max-h-[92%]">
            <View className="flex-row items-center justify-between mb-3">
              <Text className="text-lg font-black text-gray-900">Alarm</Text>
              <TouchableOpacity onPress={() => setAlarmsOpen(false)} hitSlop={10} accessibilityLabel="Tutup">
                <X size={20} color="#6b7280" />
              </TouchableOpacity>
            </View>
            <ScrollView style={{ flexGrow: 0 }} showsVerticalScrollIndicator={false}>
              <AlarmSettings role="kitchen" unavailable={noticesAvailable ? [] : NOTICE_KINDS} />
            </ScrollView>
          </View>
        </View>
      </Modal>

      {!kitchenEnabled ? (
        <View className="flex-1 items-center justify-center px-8">
          <View className="bg-white rounded-3xl px-8 py-10 items-center w-full" style={{ maxWidth: 520 }}>
            <PowerOff size={narrow ? 48 : 64} color="#9ca3af" />
            <Text className={`${narrow ? "text-2xl" : "text-3xl"} font-black text-gray-900 text-center mt-5`}>
              Sistem dapur dimatikan
            </Text>
            <Text className="text-base font-bold text-gray-500 text-center mt-3 leading-6">
              Superadmin sedang mematikan layar dapur. Tidak ada alarm. Pakai tiket cetak dari kasir seperti biasa.
            </Text>
            <Text className="text-sm font-bold text-gray-400 text-center mt-4">
              Layar ini kembali sendiri dalam 1 menit setelah dinyalakan lagi.
            </Text>
          </View>
        </View>
      ) : loading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#f97316" />
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 40 }}>
          {cooking.length === 0 && unprinted.length === 0 && !showServed && (
            <View className="items-center mt-24">
              <Text className="text-gray-300 font-bold text-base">Tidak ada pesanan yang sedang dibuat.</Text>
            </View>
          )}

          <View className="flex-row flex-wrap">{cooking.map(renderCard)}</View>

          {unprinted.length > 0 && (
            <>
              <Text className="text-xs font-extrabold text-gray-400 mx-2 mt-4 mb-1">
                Belum dicetak kasir
              </Text>
              <View className="flex-row flex-wrap opacity-60">{unprinted.map(renderCard)}</View>
            </>
          )}

          {showServed && served.length > 0 && (
            <>
              <Text className="text-xs font-extrabold text-gray-400 mx-2 mt-4 mb-1">
                Sudah tersaji · menunggu bayar
              </Text>
              <View className="flex-row flex-wrap">{served.map(renderCard)}</View>
            </>
          )}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}
