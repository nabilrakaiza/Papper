// The cashier's queue of QR table orders: Terima or Tolak, one request at a
// time. Accepting merges the request into an open order (the table's own, by
// default) or opens a new one, through accept_table_request, which does it in
// one transaction. The caller prints the kitchen ticket afterwards.
//
// Customer requests (the bill, cutlery, a waiter, ...) sit above them, since
// someone is waiting at the table: Terima, then Selesai.
//
// Either can be answered with a short message (ReplyBox) without accepting or
// rejecting it, and a rejection can carry a typed reason.
//
// Below everything, the orders nobody accepted within 10 minutes (Terlewat).
// They can no longer be accepted, only ticked off once someone has been to the
// table.
import { useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  TextInput,
  Modal,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Switch,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { X, QrCode, AlertTriangle, HandPlatter, Clock, MessageCircle } from "lucide-react-native";
import { useTableRequests } from "../context/TableRequestContext";
import { useOrders } from "../context/OrderContext";
import { Order } from "../types/order";
import { TableCall, TableRequest, TABLE_CALL_NAMES } from "../types/tables";
import ConfirmDialog from "./ConfirmDialog";
import ReplyBox, { CALL_REPLIES, ORDER_REPLIES, REPLY_MAX, SentReply } from "./ReplyBox";

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

const REJECT_REASONS = ["Menu habis", "Dapur penuh, silakan pesan ke kasir", "Pesanan tidak jelas"];

/**
 * Open orders this request could join, the table's own first. A correction is
 * left out — it settles money already taken, and accept refuses it anyway.
 */
function candidateOrders(orders: Order[], request: TableRequest, showAll: boolean): Order[] {
  const label = request.tableLabel.trim().toLowerCase();
  const open = orders.filter((o) => o.status === "unpaid" && o.reopenSeq === 0);
  const sameTable = (o: Order) => o.tableId === request.tableId || o.seat.trim().toLowerCase() === label;
  const matches = open
    .filter(sameTable)
    .sort((a, b) => Number(b.tableId === request.tableId) - Number(a.tableId === request.tableId));
  return showAll ? [...matches, ...open.filter((o) => !sameTable(o))] : matches;
}

function useMinutesSince(date: Date) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  return Math.max(0, Math.floor((now - date.getTime()) / 60000));
}

function RequestCard({
  request,
  onAccepted,
  onError,
}: {
  request: TableRequest;
  onAccepted: (orderId: number) => void;
  onError: (message: string | null) => void;
}) {
  const { accept, reject, replyToRequest } = useTableRequests();
  const { orders, menu } = useOrders();
  const minutes = useMinutesSince(request.createdAt);

  const [showAll, setShowAll] = useState(false);
  const candidates = useMemo(() => candidateOrders(orders, request, showAll), [orders, request, showAll]);

  // undefined = not chosen yet (fall back to the table's own order), null = new.
  const [target, setTarget] = useState<number | null | undefined>(undefined);
  const defaultTarget = candidates.find((o) => o.tableId === request.tableId)?.id ?? candidates[0]?.id ?? null;
  const chosen = target === undefined ? defaultTarget : target;

  const [busy, setBusy] = useState(false);
  const [shortage, setShortage] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [replying, setReplying] = useState(false);

  const total = request.items.reduce((sum, i) => sum + i.price * i.quantity, 0);

  // A dish switched off since the customer sent this. Accepting is still the
  // cashier's call — maybe the last one is in the kitchen — but say so.
  const unavailable = new Set(menu.filter((m) => !m.available).map((m) => m.id));
  const missing = request.items.filter((i) => unavailable.has(i.menuId) || !menu.some((m) => m.id === i.menuId));

  // Asking about a dish that ran out is the usual reason to write, so those
  // come first: the ones switched off, or else whatever was ordered.
  const askAbout = [...new Set((missing.length > 0 ? missing : request.items).map((i) => i.name))].slice(0, 3);
  const quickReplies = [...askAbout.map((name) => `${name} habis, mau ganti apa?`), ...ORDER_REPLIES];

  const doAccept = async (force: boolean) => {
    setBusy(true);
    onError(null);
    const result = await accept(request.id, chosen, force);
    setBusy(false);
    if (result.ok) {
      onAccepted(result.orderId);
      return;
    }
    if (result.shortage) {
      setShortage(result.shortage);
      return;
    }
    onError(result.error);
  };

  const doReject = async (reason: string | null) => {
    setRejecting(false);
    setBusy(true);
    onError(null);
    const { error } = await reject(request.id, reason);
    setBusy(false);
    if (error) onError(error);
  };

  return (
    <View className="bg-white rounded-2xl px-4 py-4 mb-3 border border-orange-100">
      {/* Wraps on a phone: area, table and a long name do not fit beside the
          minutes on one line at 390 px. */}
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row flex-wrap items-center gap-x-2">
          <QrCode size={16} color="#f97316" />
          <Text className="text-base font-black text-gray-800">
            {request.tableArea && (
              <Text className="text-xs font-extrabold text-gray-400">{request.tableArea} · </Text>
            )}
            {request.tableLabel}
          </Text>
          {request.customerName && (
            <Text className="text-sm font-bold text-gray-500">· {request.customerName}</Text>
          )}
        </View>
        <Text className={`text-xs font-extrabold ${minutes >= 5 ? "text-red-500" : "text-gray-400"}`}>
          {minutes} mnt lalu
        </Text>
      </View>

      {!request.tableWasOpen && (
        <View className="mt-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
          <Text className="text-xs font-extrabold text-amber-800">Meja belum dibuka · cek dulu</Text>
          <Text className="text-[11px] font-bold text-amber-700 mt-0.5">
            Dikirim dari QR meja yang belum dibuka pelayan. Pastikan pelanggannya memang ada di meja ini
            sebelum menerima.
          </Text>
        </View>
      )}

      <View className="mt-3 gap-1.5">
        {request.items.map((item) => (
          <View key={item.id}>
            <View className="flex-row justify-between">
              <Text className="text-sm font-bold text-gray-700 flex-1">
                {item.quantity}× {item.name}
              </Text>
              <Text className="text-sm font-bold text-gray-500">{formatRupiah(item.price * item.quantity)}</Text>
            </View>
            {item.note && <Text className="text-xs font-bold text-orange-500 ml-5">Catatan: {item.note}</Text>}
          </View>
        ))}
      </View>

      <View className="flex-row justify-between mt-2 pt-2 border-t border-gray-100">
        <Text className="text-xs font-extrabold text-gray-400">Subtotal (sebelum pajak)</Text>
        <Text className="text-sm font-black text-gray-800">{formatRupiah(total)}</Text>
      </View>

      {missing.length > 0 && (
        <View className="flex-row items-center gap-2 mt-2 bg-amber-50 rounded-xl px-3 py-2">
          <AlertTriangle size={14} color="#d97706" />
          <Text className="text-xs font-bold text-amber-700 flex-1">
            Sedang tidak tersedia: {missing.map((i) => i.name).join(", ")}
          </Text>
        </View>
      )}

      {request.reply && !replying && <SentReply reply={request.reply} />}
      {request.reply !== undefined &&
        (replying ? (
          <ReplyBox
            quick={quickReplies}
            onSend={(text) => replyToRequest(request.id, text)}
            onDone={() => setReplying(false)}
          />
        ) : (
          <TouchableOpacity
            onPress={() => setReplying(true)}
            className="self-start flex-row items-center gap-1.5 mt-3 px-3 py-2 rounded-xl bg-blue-50"
          >
            <MessageCircle size={14} color="#1d4ed8" />
            <Text className="text-xs font-extrabold text-blue-700">Balas pelanggan</Text>
          </TouchableOpacity>
        ))}

      <Text className="text-[11px] font-extrabold text-gray-400 mt-3 mb-1.5">MASUKKAN KE</Text>
      <View className="flex-row flex-wrap gap-2">
        {candidates.map((o) => (
          <TouchableOpacity
            key={o.id}
            onPress={() => setTarget(o.id)}
            className={`max-w-full px-3 py-2 rounded-xl border ${chosen === o.id ? "bg-blue-500 border-blue-500" : "bg-white border-gray-200"}`}
          >
            <Text numberOfLines={1} className={`text-xs font-extrabold ${chosen === o.id ? "text-white" : "text-gray-600"}`}>
              #{o.dailyNumber ?? o.id} · {o.customerName} · {o.seat}
            </Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity
          onPress={() => setTarget(null)}
          className={`px-3 py-2 rounded-xl border ${chosen === null ? "bg-blue-500 border-blue-500" : "bg-white border-gray-200"}`}
        >
          <Text className={`text-xs font-extrabold ${chosen === null ? "text-white" : "text-gray-600"}`}>
            Pesanan baru
          </Text>
        </TouchableOpacity>
        {!showAll && (
          <TouchableOpacity onPress={() => setShowAll(true)} className="px-3 py-2">
            <Text className="text-xs font-extrabold text-blue-500">Pesanan lain…</Text>
          </TouchableOpacity>
        )}
      </View>

      {rejecting ? (
        <View className="mt-4 gap-2">
          {REJECT_REASONS.map((preset) => (
            <TouchableOpacity
              key={preset}
              onPress={() => doReject(preset)}
              className="bg-red-50 rounded-xl px-3 py-2.5"
            >
              <Text className="text-sm font-bold text-red-600">{preset}</Text>
            </TouchableOpacity>
          ))}
          <TextInput
            value={reason}
            onChangeText={setReason}
            maxLength={REPLY_MAX}
            placeholder="Atau tulis alasan lain untuk pelanggan"
            placeholderTextColor="#9ca3af"
            className="bg-white border border-red-200 rounded-xl px-3 py-2.5 text-sm font-bold text-gray-900"
          />
          {reason.trim().length > 0 && (
            <TouchableOpacity
              onPress={() => doReject(reason.trim())}
              className="bg-red-500 rounded-xl py-2.5 items-center"
            >
              <Text className="text-sm font-extrabold text-white">Tolak dengan alasan ini</Text>
            </TouchableOpacity>
          )}
          <View className="flex-row gap-2">
            <TouchableOpacity
              onPress={() => doReject(null)}
              className="flex-1 border-2 border-red-100 rounded-xl py-2.5 items-center"
            >
              <Text className="text-sm font-extrabold text-red-500">Tolak tanpa alasan</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setRejecting(false)} className="flex-1 bg-gray-100 rounded-xl py-2.5 items-center">
              <Text className="text-sm font-extrabold text-gray-500">Kembali</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : (
        <View className="flex-row gap-3 mt-4">
          <TouchableOpacity
            disabled={busy}
            onPress={() => setRejecting(true)}
            className={`flex-1 border-2 border-red-100 rounded-2xl py-3 items-center ${busy ? "opacity-40" : ""}`}
          >
            <Text className="text-sm font-extrabold text-red-500">Tolak</Text>
          </TouchableOpacity>
          <TouchableOpacity
            disabled={busy}
            onPress={() => doAccept(false)}
            className={`flex-[2] bg-green-500 rounded-2xl py-3 items-center ${busy ? "opacity-40" : ""}`}
          >
            {busy ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text className="text-sm font-extrabold text-white">Terima & cetak dapur</Text>
            )}
          </TouchableOpacity>
        </View>
      )}

      <ConfirmDialog
        visible={shortage !== null}
        title="Stok tidak cukup"
        message={shortage ?? ""}
        confirmLabel="Tetap terima"
        onCancel={() => setShortage(null)}
        onConfirm={() => {
          setShortage(null);
          doAccept(true);
        }}
      />
    </View>
  );
}

function CallCard({ call, onError }: { call: TableCall; onError: (message: string | null) => void }) {
  const { setCallStatus, replyToCall } = useTableRequests();
  const [replying, setReplying] = useState(false);
  const minutes = useMinutesSince(call.createdAt);
  const [busy, setBusy] = useState(false);
  const accepted = call.status === "accepted";

  const update = async (status: "accepted" | "done" | "rejected") => {
    setBusy(true);
    onError(null);
    const { error } = await setCallStatus(call.id, status);
    setBusy(false);
    if (error) onError(error);
  };

  return (
    <View
      className={`rounded-2xl px-4 py-4 mb-3 border ${accepted ? "bg-white border-gray-200" : "bg-violet-50 border-violet-300"}`}
    >
      <View className="flex-row items-start justify-between gap-2">
        <View className="flex-1">
          <Text className="text-base font-black text-gray-800">
            {call.tableArea && (
              <Text className="text-xs font-extrabold text-gray-400">{call.tableArea} · </Text>
            )}
            {call.tableLabel}
          </Text>
          <Text className="text-lg font-black text-violet-700 mt-0.5">{TABLE_CALL_NAMES[call.kind] ?? "Lainnya"}</Text>
          {call.note && <Text className="text-sm font-bold text-orange-500">{call.note}</Text>}
        </View>
        <Text className={`text-xs font-extrabold ${minutes >= 5 ? "text-red-500" : "text-gray-400"}`}>
          {minutes} mnt lalu
        </Text>
      </View>

      {!call.tableWasOpen && !accepted && (
        <Text className="text-xs font-bold text-amber-700 mt-2">
          Meja belum dibuka. Cek dulu apakah ada pelanggan di meja ini.
        </Text>
      )}

      {call.reply && !replying && <SentReply reply={call.reply} />}
      {call.reply !== undefined &&
        (replying ? (
          <ReplyBox
            quick={CALL_REPLIES}
            onSend={(text) => replyToCall(call.id, text)}
            onDone={() => setReplying(false)}
          />
        ) : (
          <TouchableOpacity
            onPress={() => setReplying(true)}
            className="self-start flex-row items-center gap-1.5 mt-3 px-3 py-2 rounded-xl bg-blue-50"
          >
            <MessageCircle size={14} color="#1d4ed8" />
            <Text className="text-xs font-extrabold text-blue-700">Balas pelanggan</Text>
          </TouchableOpacity>
        ))}

      <View className="flex-row items-center gap-3 mt-3">
        {accepted ? (
          <Text className="flex-1 text-xs font-extrabold text-green-600">Diterima, sedang ditangani</Text>
        ) : (
          <TouchableOpacity
            disabled={busy}
            onPress={() => update("rejected")}
            className={`flex-1 border-2 border-red-100 bg-white rounded-2xl py-3 items-center ${busy ? "opacity-40" : ""}`}
          >
            <Text className="text-sm font-extrabold text-red-500">Tolak</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          disabled={busy}
          onPress={() => update(accepted ? "done" : "accepted")}
          className={`${accepted ? "flex-1 bg-green-500" : "flex-[2] bg-violet-600"} rounded-2xl py-3 items-center ${busy ? "opacity-40" : ""}`}
        >
          {busy ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Text className="text-sm font-extrabold text-white">{accepted ? "Selesai" : "Terima"}</Text>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}

function MissedCard({ request, onError }: { request: TableRequest; onError: (message: string | null) => void }) {
  const { markMissedChecked } = useTableRequests();
  const [busy, setBusy] = useState(false);
  const sentAt = request.createdAt.toLocaleTimeString("id-ID", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jakarta",
  });

  const check = async () => {
    setBusy(true);
    onError(null);
    const { error } = await markMissedChecked(request.id);
    setBusy(false);
    if (error) onError(error);
  };

  return (
    <View className="bg-red-50 rounded-2xl px-4 py-4 mb-3 border border-red-200">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row flex-wrap items-center gap-x-2">
          <Text className="text-base font-black text-gray-800">
            {request.tableArea && (
              <Text className="text-xs font-extrabold text-gray-400">{request.tableArea} · </Text>
            )}
            {request.tableLabel}
          </Text>
          {request.customerName && (
            <Text className="text-sm font-bold text-gray-500">· {request.customerName}</Text>
          )}
        </View>
        <Text className="text-xs font-extrabold text-red-500">Dikirim {sentAt}</Text>
      </View>

      <View className="mt-2 gap-1">
        {request.items.map((item) => (
          <View key={item.id}>
            <Text className="text-sm font-bold text-gray-700">
              {item.quantity}× {item.name}
            </Text>
            {item.note && <Text className="text-xs font-bold text-orange-500 ml-5">Catatan: {item.note}</Text>}
          </View>
        ))}
      </View>

      {request.reply && <SentReply reply={request.reply} />}

      <TouchableOpacity
        disabled={busy}
        onPress={check}
        className={`mt-3 bg-white border-2 border-red-200 rounded-2xl py-3 items-center ${busy ? "opacity-40" : ""}`}
      >
        {busy ? (
          <ActivityIndicator size="small" color="#ef4444" />
        ) : (
          <Text className="text-sm font-extrabold text-red-600">Sudah dicek</Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

export default function TableRequestQueue({
  visible,
  onClose,
  onAccepted,
}: {
  visible: boolean;
  onClose: () => void;
  onAccepted: (orderId: number) => void;
}) {
  const { requests, missed, calls, settings, setEnabled, setCallsEnabled } = useTableRequests();
  const [error, setError] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);
  // Unanswered first; both halves keep oldest first.
  const sortedCalls = [...calls.filter((c) => c.status === "pending"), ...calls.filter((c) => c.status === "accepted")];

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 bg-gray-100 pt-10">
        <View className="flex-row items-center justify-between px-5 pb-3">
          <Text className="text-2xl font-black text-gray-900">Pesanan Meja</Text>
          <TouchableOpacity onPress={onClose} className="p-2">
            <X size={22} color="#555" />
          </TouchableOpacity>
        </View>

        {/* Pause: the cashier is the one who knows the kitchen is drowning. */}
        {settings && (
          <View className="mx-4 mb-3 bg-white rounded-2xl px-4 py-3 flex-row items-center justify-between">
            <View className="flex-1">
              <Text className="text-sm font-extrabold text-gray-700">
                Pesan lewat QR {settings.enabled ? "aktif" : "dijeda"}
              </Text>
              <Text className="text-[11px] font-bold text-gray-400">
                Jam buka {settings.opensAt}–{settings.closesAt}
              </Text>
            </View>
            <Switch
              value={settings.enabled}
              disabled={toggling}
              onValueChange={async (v) => {
                setToggling(true);
                const { error } = await setEnabled(v);
                setToggling(false);
                setError(error);
              }}
            />
          </View>
        )}

        {/* Null: the database has no customer requests yet. */}
        {settings?.callsEnabled != null && (
          <View className="mx-4 mb-3 bg-white rounded-2xl px-4 py-3 flex-row items-center justify-between">
            <View className="flex-1">
              <Text className="text-sm font-extrabold text-gray-700">
                Permintaan pelanggan {settings.callsEnabled ? "aktif" : "dimatikan"}
              </Text>
              <Text className="text-[11px] font-bold text-gray-400">
                Tombol minta bill, alat makan, atau pelayan di halaman QR
              </Text>
            </View>
            <Switch
              value={settings.callsEnabled}
              disabled={toggling}
              onValueChange={async (v) => {
                setToggling(true);
                const { error } = await setCallsEnabled(v);
                setToggling(false);
                setError(error);
              }}
            />
          </View>
        )}

        {error && (
          <View className="mx-4 mb-3 bg-red-50 border border-red-100 rounded-2xl px-4 py-3">
            <Text className="text-xs font-bold text-red-500">{error}</Text>
          </View>
        )}

        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} className="flex-1">
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 40 }}
          >
            {sortedCalls.length > 0 && (
              <View className="mb-2">
                <View className="flex-row items-center gap-2 mb-2 px-1">
                  <HandPlatter size={15} color="#7c3aed" />
                  <Text className="text-xs font-extrabold text-violet-700">PERMINTAAN PELANGGAN</Text>
                </View>
                {sortedCalls.map((c) => (
                  <CallCard key={c.id} call={c} onError={setError} />
                ))}
              </View>
            )}
            {requests.length === 0 && sortedCalls.length === 0 && missed.length === 0 && (
              <View className="items-center mt-24">
                <Text className="text-gray-300 font-bold text-sm">Tidak ada pesanan atau permintaan yang menunggu.</Text>
              </View>
            )}
            {requests.length > 0 && (sortedCalls.length > 0 || missed.length > 0) && (
              <View className="flex-row items-center gap-2 mb-2 px-1">
                <QrCode size={15} color="#f97316" />
                <Text className="text-xs font-extrabold text-orange-600">PESANAN MEJA</Text>
              </View>
            )}
            {requests.map((r) => (
              <RequestCard key={r.id} request={r} onAccepted={onAccepted} onError={setError} />
            ))}
            {missed.length > 0 && (
              <View className="mt-2">
                <View className="flex-row items-center gap-2 px-1">
                  <Clock size={15} color="#dc2626" />
                  <Text className="text-xs font-extrabold text-red-600">TERLEWAT</Text>
                </View>
                <Text className="text-xs font-bold text-gray-500 mt-1 mb-2 px-1">
                  Tidak diterima dalam 10 menit, jadi tidak masuk ke dapur. Datangi mejanya, lalu buat pesanannya di
                  kasir kalau masih mau.
                </Text>
                {missed.map((r) => (
                  <MissedCard key={r.id} request={r} onError={setError} />
                ))}
              </View>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}
