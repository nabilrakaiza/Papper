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
import { NonStockItem } from "../../types/stock";
import { nonStockCostPerPortion } from "../../lib/nonStock";

export type NonStockItemFields = {
  name: string;
  unit: string;
  pricePerUnit: number;
  portionsPerUnit: number;
};

type Props = {
  /** Open for a new item with `"new"`, for an existing one with the item. */
  target: NonStockItem | "new" | null;
  onSave: (fields: NonStockItemFields) => Promise<void>;
  onCancel: () => void;
};

const formatDigits = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

// Digits and one decimal point; a comma is the Indonesian decimal mark.
function sanitizeDecimal(text: string): string {
  const cleaned = text.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const [whole, ...rest] = cleaned.split(".");
  return rest.length > 0 ? `${whole}.${rest.join("")}` : whole;
}

/**
 * Create or edit a bahan non-stok. Superadmin only — the insert and update
 * policies refuse anyone else, and the screen only offers it to them.
 */
export default function NonStockItemDialog({ target, onSave, onCancel }: Props) {
  const existing = target && target !== "new" ? target : null;

  const [nameInput, setNameInput] = useState("");
  const [unitInput, setUnitInput] = useState("");
  const [priceInput, setPriceInput] = useState("");
  const [portionsInput, setPortionsInput] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!target) return;
    setNameInput(existing?.name ?? "");
    setUnitInput(existing?.unit ?? "");
    setPriceInput(existing ? String(existing.pricePerUnit) : "");
    setPortionsInput(existing ? String(existing.portionsPerUnit) : "");
    setError("");
    setSaving(false);
  }, [target, existing]);

  const unit = unitInput.trim();
  const price = parseInt(priceInput, 10);
  const portions = parseFloat(portionsInput);
  const preview =
    !isNaN(price) && price >= 0 && portions > 0 ? nonStockCostPerPortion(price, portions) : null;
  const unitChanged = !!existing && unit !== "" && unit !== existing.unit;

  const handleSave = async () => {
    const name = nameInput.trim();

    if (!name) {
      setError("Nama tidak boleh kosong.");
      return;
    }
    if (!unit) {
      setError("Satuan tidak boleh kosong.");
      return;
    }
    if (isNaN(price) || price < 0) {
      setError("Harga tidak valid.");
      return;
    }
    if (!(portions > 0)) {
      setError("Jumlah porsi per satuan harus lebih besar dari 0.");
      return;
    }

    setSaving(true);
    setError("");

    try {
      await onSave({ name, unit, pricePerUnit: price, portionsPerUnit: portions });
    } catch (e: any) {
      // 23505: the unique index on the name, compared case-insensitively.
      setError(
        e?.code === "23505"
          ? "Sudah ada bahan non-stok dengan nama itu."
          : "Gagal menyimpan bahan. Silakan coba lagi."
      );
      setSaving(false);
    }
  };

  return (
    <Modal visible={!!target} transparent animationType="fade" onRequestClose={onCancel}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1 bg-black/40 items-center justify-center px-8"
      >
        <View className="w-full max-h-[90%] bg-white rounded-3xl px-6 py-6 shadow-xl">
          <Text className="text-lg font-black text-gray-900 text-center mb-1">
            {existing ? "Ubah Bahan Non-stok" : "Bahan Non-stok Baru"}
          </Text>
          <Text className="text-xs font-bold text-gray-400 text-center mb-5">
            Bumbu, saus, minyak — tidak dihitung per porsi, tetapi masuk HPP
          </Text>

          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Nama
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900 mb-3"
              placeholder="cth. Kecap Manis"
              placeholderTextColor="#ccc"
              value={nameInput}
              onChangeText={setNameInput}
              editable={!saving}
            />

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Satuan beli
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900 mb-3"
              placeholder="cth. botol, kg, jerigen"
              placeholderTextColor="#ccc"
              autoCapitalize="none"
              value={unitInput}
              onChangeText={setUnitInput}
              editable={!saving}
            />

            {unitChanged && (
              <View className="bg-amber-50 border border-amber-100 rounded-xl px-3 py-2.5 mb-3">
                <Text className="text-xs font-bold text-amber-700 leading-5">
                  Satuan hanya diganti labelnya, tidak dikonversi. Sesuaikan harga dan porsi per{" "}
                  {unit} di bawah bila perlu.
                </Text>
              </View>
            )}

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Harga per {unit || "satuan"}
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900 mb-1"
              placeholder="cth. Rp 25.000"
              placeholderTextColor="#ccc"
              keyboardType="numeric"
              value={priceInput ? `Rp ${formatDigits(priceInput)}` : ""}
              onChangeText={(t) => setPriceInput(t.replace(/[^0-9]/g, ""))}
              editable={!saving}
            />
            <Text className="text-[10px] font-bold text-gray-400 mb-3">
              Diperbarui otomatis setiap kali pembelian dicatat.
            </Text>

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Kira-kira cukup untuk berapa porsi per {unit || "satuan"}?
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900 mb-3"
              placeholder="cth. 50"
              placeholderTextColor="#ccc"
              keyboardType="numeric"
              value={portionsInput}
              onChangeText={(t) => setPortionsInput(sanitizeDecimal(t))}
              editable={!saving}
            />

            <View className="bg-cyan-50 rounded-xl px-3 py-2.5 mb-1 flex-row justify-between">
              <Text className="text-xs font-bold text-gray-500">Perkiraan biaya per porsi</Text>
              <Text className="text-xs font-extrabold text-gray-800">
                {preview === null ? "—" : formatRupiah(preview)}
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
              className="flex-1 rounded-2xl py-3 items-center bg-blue-500"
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
