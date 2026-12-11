// "Meja": which tables take QR orders right now, with Buka / Tutup per table.
//
// A table's QR only takes orders while it is open (table_open_reason in
// 20261211100100_table_open_gate.sql): after Buka meja for 30 minutes, for as
// long as it has an unpaid order, and for 15 minutes after its last payment.
// So the waiter taps Buka when seating a group; most tables close themselves.
//
// The same sheet, given `moveOrder`, picks the table an order belongs to:
// fixing a QR order placed from the wrong table, or linking an order the
// cashier typed in so that table can keep ordering by QR.
import { useEffect, useState } from "react";
import { View, Text, Modal, ScrollView, TouchableOpacity, ActivityIndicator } from "react-native";
import { X, QrCode } from "lucide-react-native";
import { useTableRequests } from "../context/TableRequestContext";
import { Order } from "../types/order";
import { StaffTable, TABLE_OPEN_MINUTES } from "../types/tables";

function clock(d: Date) {
  return d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
}

function statusText(t: StaffTable): { text: string; open: boolean } {
  if (t.openReason === "order") return { text: "Terbuka · ada pesanan belum dibayar", open: true };
  if (t.openReason === "opened") {
    return { text: t.openUntil ? `Terbuka sampai ${clock(t.openUntil)}` : "Terbuka", open: true };
  }
  if (t.openReason === "paid") {
    return { text: t.openUntil ? `Sudah bayar · terbuka sampai ${clock(t.openUntil)}` : "Sudah bayar", open: true };
  }
  return { text: "Tertutup", open: false };
}

export default function TableStatusSheet({
  visible,
  moveOrder,
  onClose,
}: {
  visible: boolean;
  /** When set, the sheet picks a table for this order instead. */
  moveOrder?: Order | null;
  onClose: () => void;
}) {
  const { tables, refetchTables, openTable, closeTable, moveOrderToTable } = useTableRequests();
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setError(null);
      refetchTables();
    }
  }, [visible, refetchTables]);

  const run = async (tableId: number, action: () => Promise<{ error: string | null }>) => {
    setBusyId(tableId);
    setError(null);
    const { error } = await action();
    setBusyId(null);
    if (error) {
      setError(error);
      return false;
    }
    return true;
  };

  const moving = moveOrder ?? null;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 bg-black/40 items-center justify-center px-6">
        <View className="w-full max-w-md bg-gray-100 rounded-3xl px-5 py-5 max-h-[85%]">
          <View className="flex-row items-center justify-between mb-1">
            <Text className="text-lg font-black text-gray-900">
              {moving ? "Pindah meja" : "Meja"}
            </Text>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <X size={20} color="#6b7280" />
            </TouchableOpacity>
          </View>

          <Text className="text-xs font-bold text-gray-500 mb-3">
            {moving
              ? `Pilih meja untuk #${moving.dailyNumber ?? moving.id} · ${moving.customerName}. Meja itu ikut terbuka untuk pesan lewat QR.`
              : `Pelanggan hanya bisa pesan lewat QR di meja yang terbuka. Buka meja saat tamu duduk; meja tetap terbuka selama ada pesanan belum dibayar, dan tertutup sendiri ${TABLE_OPEN_MINUTES} menit setelah dibuka tanpa pesanan atau 15 menit setelah dibayar.`}
          </Text>

          {!!error && (
            <View className="bg-red-50 border border-red-100 rounded-2xl px-4 py-2 mb-2">
              <Text className="text-xs font-bold text-red-500">{error}</Text>
            </View>
          )}

          <ScrollView showsVerticalScrollIndicator={false}>
            {tables.length === 0 && (
              <Text className="text-sm font-bold text-gray-400 text-center my-8">
                Belum ada meja. Superadmin menambahkannya di Profil → Meja & QR pesanan.
              </Text>
            )}

            {tables.map((t) => {
              const status = statusText(t);
              const busy = busyId === t.id;
              const current = moving?.tableId === t.id;

              return (
                <View
                  key={t.id}
                  className={`bg-white rounded-2xl px-4 py-3 mb-2 flex-row items-center gap-3 ${
                    current ? "border-2 border-blue-300" : ""
                  }`}
                >
                  <QrCode size={16} color={status.open ? "#22c55e" : "#9ca3af"} />
                  <View className="flex-1">
                    <Text className="text-base font-black text-gray-800">{t.label}</Text>
                    <Text
                      className={`text-xs font-bold ${status.open ? "text-green-600" : "text-gray-400"}`}
                    >
                      {current ? "Meja pesanan ini sekarang" : status.text}
                    </Text>
                  </View>

                  {busy ? (
                    <ActivityIndicator color="#3a7bd5" />
                  ) : moving ? (
                    !current && (
                      <TouchableOpacity
                        onPress={async () => {
                          if (await run(t.id, () => moveOrderToTable(moving.id, t.id))) onClose();
                        }}
                        className="bg-blue-500 rounded-xl px-4 py-2"
                      >
                        <Text className="text-xs font-extrabold text-white">Pindah ke sini</Text>
                      </TouchableOpacity>
                    )
                  ) : status.open ? (
                    <TouchableOpacity
                      onPress={() => run(t.id, () => closeTable(t.id))}
                      className="border-2 border-gray-200 rounded-xl px-4 py-2"
                    >
                      <Text className="text-xs font-extrabold text-gray-500">Tutup</Text>
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity
                      onPress={() => run(t.id, () => openTable(t.id))}
                      className="bg-green-500 rounded-xl px-4 py-2"
                    >
                      <Text className="text-xs font-extrabold text-white">Buka</Text>
                    </TouchableOpacity>
                  )}
                </View>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
