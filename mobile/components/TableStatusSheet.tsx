// "Meja": which tables take QR orders right now, with Buka / Tutup per table.
//
// A table's QR only takes orders while it is open (table_open_reason in
// 20261212100600_close_table_when_paid.sql): after Buka meja for 30 minutes,
// and for as long as it has an unpaid order. Paying the last bill closes it.
// So the waiter taps Buka when seating a group; tables close themselves.
//
// The same sheet, given `moveOrder`, picks the table an order belongs to:
// fixing a QR order placed from the wrong table, or linking an order the
// cashier typed in so that table can keep ordering by QR.
//
// "Alarm cek meja" swaps the list for TableCheckAlarmList, where the table check
// alarm is turned off or on per table.
//
// Tables are tiles grouped by area (TablePicker), with search and area chips.
// Tapping one selects it; the bar at the bottom then opens, closes or moves
// to it, so a mis-tap on a small tile changes nothing.
import { useEffect, useState } from "react";
import { View, Text, Modal, TouchableOpacity, ActivityIndicator } from "react-native";
import { X } from "lucide-react-native";
import { useTableRequests } from "../context/TableRequestContext";
import { Order } from "../types/order";
import { StaffTable, TABLE_OPEN_MINUTES } from "../types/tables";
import { tableDisplayName } from "../lib/tableAreas";
import TablePicker from "./TablePicker";
import TableCheckAlarmList from "./TableCheckAlarmList";

function clock(d: Date) {
  return d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
}

function statusText(t: StaffTable): { text: string; open: boolean } {
  const orders = t.unpaidOrderIds.length;
  if (t.openReason === "order") return { text: `Terbuka · ${orders || 1} pesanan belum dibayar`, open: true };
  if (t.openReason === "opened") {
    return { text: t.openUntil ? `Terbuka sampai ${clock(t.openUntil)}` : "Terbuka", open: true };
  }
  // Closed with Tutup meja while an order was still unpaid.
  if (orders > 0) return { text: `QR tertutup · ${orders} pesanan belum dibayar`, open: false };
  return { text: "Tertutup", open: false };
}

export default function TableStatusSheet({
  visible,
  moveOrder,
  onClose,
  onOpenQueue,
}: {
  visible: boolean;
  /** When set, the sheet picks a table for this order instead. */
  moveOrder?: Order | null;
  onClose: () => void;
  /** Opens the QR queue, where ordering and requests are switched on or off. */
  onOpenQueue?: () => void;
}) {
  const { tables, refetchTables, openTable, closeTable, moveOrderToTable } = useTableRequests();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [alarmList, setAlarmList] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setError(null);
      setSelectedId(null);
      setAlarmList(false);
      refetchTables();
    }
  }, [visible, refetchTables]);

  const run = async (action: () => Promise<{ error: string | null }>) => {
    setBusy(true);
    setError(null);
    const { error } = await action();
    setBusy(false);
    if (error) {
      setError(error);
      return false;
    }
    return true;
  };

  const moving = moveOrder ?? null;
  // Only against a database that has the alarm.
  const hasCheckAlarm = tables.some((t) => t.checkAlarm != null);
  const showAlarmList = alarmList && !moving;
  const selected = tables.find((t) => t.id === selectedId) ?? null;
  const status = selected ? statusText(selected) : null;
  const isCurrent = selected != null && moving?.tableId === selected.id;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 bg-black/40 items-center justify-center px-3">
        <View className="w-full max-w-2xl bg-gray-100 rounded-3xl px-4 py-5 max-h-[92%]">
          <View className="flex-row items-center justify-between mb-1">
            <Text className="text-lg font-black text-gray-900">
              {moving ? "Pindah meja" : showAlarmList ? "Alarm cek meja" : "Meja"}
            </Text>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <X size={20} color="#6b7280" />
            </TouchableOpacity>
          </View>

          {showAlarmList ? (
            <TableCheckAlarmList onBack={() => setAlarmList(false)} />
          ) : (
            <>
              <Text className="text-xs font-bold text-gray-500 mb-3">
                {moving
                  ? `Pilih meja untuk #${moving.dailyNumber ?? moving.id} · ${moving.customerName}. Meja itu ikut terbuka untuk pesan lewat QR.`
                  : `Pelanggan hanya bisa pesan lewat QR di meja yang terbuka. Buka meja saat tamu duduk; meja tertutup sendiri saat semua pesanannya lunas, atau ${TABLE_OPEN_MINUTES} menit setelah dibuka tanpa pesanan.`}
              </Text>

              {!!error && (
                <View className="bg-red-50 border border-red-100 rounded-2xl px-4 py-2 mb-2">
                  <Text className="text-xs font-bold text-red-500">{error}</Text>
                </View>
              )}

              {!moving && (
                <View className="flex-row flex-wrap gap-2 mb-2">
                  {onOpenQueue && (
                    <TouchableOpacity onPress={onOpenQueue} className="bg-blue-50 rounded-xl px-3 py-2">
                      <Text className="text-xs font-extrabold text-blue-600">Atur pesan QR & permintaan pelanggan</Text>
                    </TouchableOpacity>
                  )}
                  {hasCheckAlarm && (
                    <TouchableOpacity onPress={() => setAlarmList(true)} className="bg-blue-50 rounded-xl px-3 py-2">
                      <Text className="text-xs font-extrabold text-blue-600">Alarm cek meja</Text>
                    </TouchableOpacity>
                  )}
                </View>
              )}

              <TablePicker
                // A fresh search and chip each time the sheet opens.
                key={visible ? `open-${moving?.id ?? "meja"}` : "closed"}
                scroll
                tables={tables}
                selectedId={selectedId}
                currentId={moving?.tableId ?? null}
                onSelect={(t) => {
                  setError(null);
                  setSelectedId(t.id === selectedId ? null : t.id);
                }}
              />

              {selected && status && (
                <View className="bg-white rounded-2xl px-4 py-3 mt-2 flex-row items-center gap-3">
                  <View className="flex-1">
                    <Text className="text-base font-black text-gray-800" numberOfLines={1}>
                      {tableDisplayName(selected.label, selected.area)}
                    </Text>
                    <Text
                      numberOfLines={2}
                      className={`text-xs font-bold ${
                        isCurrent ? "text-blue-600" : status.open ? "text-green-600" : "text-gray-400"
                      }`}
                    >
                      {isCurrent ? "Meja pesanan ini sekarang" : status.text}
                    </Text>
                  </View>

                  {busy ? (
                    <ActivityIndicator color="#3a7bd5" />
                  ) : moving ? (
                    !isCurrent && (
                      <TouchableOpacity
                        onPress={async () => {
                          if (await run(() => moveOrderToTable(moving.id, selected.id))) onClose();
                        }}
                        className="bg-blue-500 rounded-xl px-4 py-2.5"
                      >
                        <Text className="text-xs font-extrabold text-white">Pindah ke sini</Text>
                      </TouchableOpacity>
                    )
                  ) : selected.openReason ? (
                    <TouchableOpacity
                      onPress={() => run(() => closeTable(selected.id))}
                      className="border-2 border-gray-200 rounded-xl px-4 py-2.5"
                    >
                      <Text className="text-xs font-extrabold text-gray-500">Tutup meja</Text>
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity
                      onPress={() => run(() => openTable(selected.id))}
                      className="bg-green-500 rounded-xl px-4 py-2.5"
                    >
                      <Text className="text-xs font-extrabold text-white">Buka meja</Text>
                    </TouchableOpacity>
                  )}
                </View>
              )}
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}
