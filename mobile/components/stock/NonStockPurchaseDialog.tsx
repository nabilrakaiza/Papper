import { useEffect, useState } from "react";
import {
  View,
  Text,
  Modal,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Platform,
  KeyboardAvoidingView,
  ScrollView,
} from "react-native";
import DayPicker from "../DayPicker";
import { IsoDate, todayJakarta } from "../../lib/jakartaDate";
import { NonStockItem } from "../../types/stock";

export type NonStockPurchase = {
  quantity: number;
  pricePerUnit: number;
  /** The Jakarta day it was bought on. */
  day: IsoDate;
};

type Props = {
  item: NonStockItem | null;
  onSave: (purchase: NonStockPurchase) => Promise<void>;
  onCancel: () => void;
};

const formatDigits = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

function sanitizeDecimal(text: string): string {
  const cleaned = text.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const [whole, ...rest] = cleaned.split(".");
  return rest.length > 0 ? `${whole}.${rest.join("")}` : whole;
}

/**
 * Records one purchase of a bahan non-stok, through record_non_stock_purchase.
 * Admin and superadmin. It becomes an `expenses` row, so it shows on
 * Pembelian like a restock; nothing is added to any quantity, because these
 * items have none.
 */
export default function NonStockPurchaseDialog({ item, onSave, onCancel }: Props) {
  const [quantityInput, setQuantityInput] = useState("");
  const [priceInput, setPriceInput] = useState("");
  const [day, setDay] = useState<IsoDate>(todayJakarta());
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!item) return;
    setQuantityInput("1");
    setPriceInput(item.pricePerUnit > 0 ? String(item.pricePerUnit) : "");
    setDay(todayJakarta());
    setError("");
    setSaving(false);
  }, [item]);

  const quantity = parseFloat(quantityInput);
  const price = parseInt(priceInput, 10);
  const total = quantity > 0 && price > 0 ? quantity * price : null;

  const handleSave = async () => {
    if (!(quantity > 0)) {
      setError("Jumlah harus lebih besar dari 0.");
      return;
    }
    if (!(price > 0)) {
      setError("Harga harus lebih besar dari 0.");
      return;
    }

    setSaving(true);
    setError("");

    try {
      await onSave({ quantity, pricePerUnit: price, day });
    } catch {
      setError("Gagal mencatat pembelian. Silakan coba lagi.");
      setSaving(false);
    }
  };

  return (
    <Modal visible={!!item} transparent animationType="fade" onRequestClose={onCancel}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        // px-5 rather than the usual px-8: the day picker needs the width on a phone.
        className="flex-1 bg-black/40 items-center justify-center px-5"
      >
        <View className="w-full max-h-[90%] bg-white rounded-3xl px-6 py-6 shadow-xl">
          <Text className="text-lg font-black text-gray-900 text-center mb-1">Catat Pembelian</Text>
          <Text className="text-xs font-bold text-gray-400 text-center mb-5">{item?.name}</Text>

          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Jumlah ({item?.unit})
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900 mb-3"
              keyboardType="numeric"
              value={quantityInput}
              onChangeText={(t) => setQuantityInput(sanitizeDecimal(t))}
              editable={!saving}
            />

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Harga per {item?.unit}
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900 mb-3"
              placeholder="cth. Rp 25.000"
              placeholderTextColor="#ccc"
              keyboardType="numeric"
              value={priceInput ? `Rp ${formatDigits(priceInput)}` : ""}
              onChangeText={(t) => setPriceInput(t.replace(/[^0-9]/g, ""))}
              editable={!saving}
            />

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Tanggal beli
            </Text>
            <View className="bg-gray-50 rounded-2xl p-2 mb-3">
              <DayPicker value={day} onChange={setDay} />
            </View>

            <View className="bg-cyan-50 rounded-xl px-3 py-2.5 flex-row justify-between">
              <Text className="text-xs font-bold text-gray-500">Total</Text>
              <Text className="text-xs font-extrabold text-gray-800">
                {total === null ? "-" : formatRupiah(total)}
              </Text>
            </View>
          </ScrollView>

          {error !== "" && (
            <Text className="text-xs font-bold text-red-500 text-center mt-2">{error}</Text>
          )}

          <View className="flex-row gap-3 mt-3">
            <TouchableOpacity
              onPress={onCancel}
              disabled={saving}
              className="flex-1 border-2 border-gray-100 rounded-2xl py-3 items-center"
            >
              <Text className="text-sm font-bold text-gray-400">Batal</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={handleSave}
              disabled={saving}
              className="flex-1 rounded-2xl py-3 items-center bg-green-400"
            >
              {saving ? (
                <ActivityIndicator size="small" color="white" />
              ) : (
                <Text className="text-sm font-extrabold text-white">Simpan</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
