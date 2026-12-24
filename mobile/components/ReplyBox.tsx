// A short message from the cashier to the customer who sent an order or a
// request from the table QR page: one line of text, with quick replies that
// fill it in (tapping one does not send, so it can still be changed). The
// customer sees it on that page and answers with a new order or request; it is
// not a chat. See docs/architecture.md#table-qr-ordering.
import { useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Modal,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from "react-native";
import { Order } from "../types/order";
import { CustomerReply } from "../types/tables";

/** The database keeps this many characters of a reply or a rejection reason. */
export const REPLY_MAX = 120;

export const ORDER_REPLIES = ["Sekitar 10 menit lagi", "Sekitar 20 menit lagi", "Dapur sedang ramai, mohon ditunggu", "Silakan ke kasir, ya"];
export const CALL_REPLIES = ["Segera kami antar", "Sekitar 5 menit lagi", "Maaf, sedang habis", "Silakan ke kasir, ya"];

function clock(date: Date): string {
  return date.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" });
}

/** What the customer was last told, for whoever picks the tablet up next. */
export function SentReply({ reply }: { reply: CustomerReply }) {
  return (
    <View className="mt-3 bg-blue-50 rounded-xl px-3 py-2">
      <Text className="text-xs font-bold text-blue-800">
        <Text className="font-extrabold">Balasan {clock(reply.at)}: </Text>
        {reply.text}
      </Text>
    </View>
  );
}

export default function ReplyBox({
  quick,
  onSend,
  onDone,
}: {
  quick: string[];
  onSend: (text: string) => Promise<{ error: string | null }>;
  /** Called after it was sent, or when the cashier changes their mind. */
  onDone: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = text.trim().length > 0 && !sending;

  const send = async () => {
    if (!ready) return;
    setSending(true);
    setError(null);
    const result = await onSend(text.trim());
    setSending(false);
    if (result.error) setError(result.error);
    else onDone();
  };

  return (
    <View className="mt-3 bg-blue-50 border border-blue-100 rounded-2xl px-3 py-3">
      <Text className="text-xs font-extrabold text-blue-800 mb-2">Pesan ke pelanggan</Text>
      <View className="flex-row flex-wrap gap-2 mb-2">
        {quick.map((q) => (
          <TouchableOpacity
            key={q}
            onPress={() => setText(q.slice(0, REPLY_MAX))}
            className={`max-w-full px-3 py-2 rounded-xl border ${text === q ? "bg-blue-500 border-blue-500" : "bg-white border-blue-100"}`}
          >
            <Text className={`text-xs font-extrabold ${text === q ? "text-white" : "text-blue-700"}`}>{q}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <TextInput
        value={text}
        onChangeText={setText}
        maxLength={REPLY_MAX}
        placeholder="Tulis pesan singkat"
        placeholderTextColor="#9ca3af"
        returnKeyType="send"
        onSubmitEditing={send}
        className="bg-white border border-blue-100 rounded-xl px-3 py-2.5 text-sm font-bold text-gray-900"
      />
      {error && <Text className="text-xs font-bold text-red-500 mt-2">{error}</Text>}
      <View className="flex-row gap-2 mt-2">
        <TouchableOpacity onPress={onDone} className="flex-1 bg-white rounded-xl py-2.5 items-center">
          <Text className="text-sm font-extrabold text-gray-500">Batal</Text>
        </TouchableOpacity>
        <TouchableOpacity
          disabled={!ready}
          onPress={send}
          className={`flex-[2] bg-blue-500 rounded-xl py-2.5 items-center ${ready ? "" : "opacity-40"}`}
        >
          {sending ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Text className="text-sm font-extrabold text-white">Kirim ke pelanggan</Text>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}

/** The same box for an order already accepted, opened from its card. */
export function OrderReplySheet({
  order,
  reply,
  onSend,
  onClose,
}: {
  order: Order | null;
  reply: CustomerReply | null;
  onSend: (orderId: number, text: string) => Promise<{ error: string | null }>;
  onClose: () => void;
}) {
  return (
    <Modal visible={order !== null} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} className="flex-1">
        <View className="flex-1 bg-black/40 items-center justify-center px-6">
          <View className="w-full max-w-md bg-white rounded-3xl px-5 py-5 shadow-xl" style={{ maxHeight: "85%" }}>
            {order && (
              <ScrollView keyboardShouldPersistTaps="handled">
                <Text className="text-lg font-black text-gray-900">
                  {order.seat}
                  {order.customerName && order.customerName !== order.seat ? ` · ${order.customerName}` : ""}
                </Text>
                <Text className="text-xs font-bold text-gray-400 mt-0.5">
                  Muncul di HP pelanggan yang memesan lewat QR untuk pesanan ini.
                </Text>
                {reply && <SentReply reply={reply} />}
                <ReplyBox quick={ORDER_REPLIES} onSend={(text) => onSend(order.id, text)} onDone={onClose} />
              </ScrollView>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
