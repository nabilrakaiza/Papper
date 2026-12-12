import { useEffect, useState } from "react";
import {
  View,
  Text,
  Modal,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  ActivityIndicator,
} from "react-native";
import { Check } from "lucide-react-native";
import { registerMember } from "../../lib/members";
import { BirthdayField } from "./BirthdayField";

type Props = {
  visible: boolean;
  /** Pre-filled from the lookup field, so the cashier does not type it twice. */
  initialPhone?: string;
  onRegistered: (member: { id: number; name: string }) => void;
  onClose: () => void;
};

/** "31-12-1990" or "31/12/1990" → "1990-12-31"; null when blank; undefined when unreadable. */
export function parseBirthday(input: string): string | null | undefined {
  const t = input.trim();
  if (!t) return null;
  const m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (!m) return undefined;
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return undefined;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * The short form at the till: name, WhatsApp number, birthday, the customer's
 * agreement to store that data (required) and consent to promotional messages
 * (optional). Registering does not make anyone a member yet: the membership
 * year starts when an order carrying "Member Baru" is paid.
 */
export function RegisterMemberSheet({ visible, initialPhone, onRegistered, onClose }: Props) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [birthday, setBirthday] = useState<string | null>(null);
  const [dataConsent, setDataConsent] = useState(false);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (visible) {
      setPhone(initialPhone ?? "");
      setName("");
      setBirthday(null);
      setDataConsent(false);
      setConsent(false);
      setError("");
    }
  }, [visible, initialPhone]);

  const handleSave = async () => {
    if (!name.trim()) return setError("Nama wajib diisi");
    if (!dataConsent) return setError("Centang persetujuan penyimpanan data dulu.");

    setSaving(true);
    setError("");
    try {
      const { memberId, error: saveError } = await registerMember({
        name: name.trim(),
        phone,
        birthday,
        dataConsent,
        consent,
      });
      if (saveError || memberId === null) {
        setError(saveError ?? "Gagal mendaftarkan member.");
        return;
      }
      onRegistered({ id: memberId, name: name.trim() });
    } finally {
      setSaving(false);
    }
  };

  const label = "text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1";
  const input =
    "w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-4";

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} className="flex-1">
        <View className="flex-1 bg-black/40 items-center justify-center px-6">
          <View className="w-full max-w-md bg-white rounded-3xl px-6 py-6 shadow-xl" style={{ maxHeight: "85%" }}>
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text className="text-lg font-black text-gray-900 mb-1">Daftar Member</Text>
              <Text className="text-xs font-bold text-gray-400 mb-5">
                Membership aktif setelah pesanan berisi “Member Baru” dibayar.
              </Text>

              <Text className={label}>Nama</Text>
              <TextInput
                className={input}
                placeholder="Nama pelanggan"
                placeholderTextColor="#ccc"
                value={name}
                onChangeText={setName}
              />

              <Text className={label}>Nomor WhatsApp</Text>
              <TextInput
                className={input}
                placeholder="0812-3456-7890"
                placeholderTextColor="#ccc"
                keyboardType="phone-pad"
                value={phone}
                onChangeText={setPhone}
              />

              <Text className={label}>Tanggal Lahir (opsional)</Text>
              <BirthdayField value={birthday} onChange={setBirthday} />
              <Text className="text-[11px] font-bold text-gray-400 -mt-3 mb-4">
                Untuk hadiah ulang tahun. Setelah tersimpan hanya superadmin yang bisa mengubahnya.
              </Text>

              {/* UU PDP: two separate boxes, both unticked by default, each saying what it is
                  for. Storing the data is required to join; promo messages stay optional. */}
              <ConsentBox
                checked={dataConsent}
                onToggle={() => setDataConsent((c) => !c)}
                text="Pelanggan setuju data nama, nomor WhatsApp dan tanggal lahir disimpan untuk keanggotaan member. Data tidak dibagikan ke pihak lain."
                tag="Wajib"
              />
              <ConsentBox
                checked={consent}
                onToggle={() => setConsent((c) => !c)}
                text="Pelanggan setuju menerima info promo member lewat WhatsApp. Bisa dibatalkan kapan saja."
                tag="Opsional"
              />

              {!!error && <Text className="text-xs font-bold text-red-500 mb-3">{error}</Text>}

              <View className="flex-row gap-3">
                <TouchableOpacity
                  onPress={onClose}
                  disabled={saving}
                  className="flex-1 border-2 border-gray-100 rounded-2xl py-3 items-center"
                >
                  <Text className="text-sm font-extrabold text-gray-500">Batal</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={handleSave}
                  disabled={saving || !dataConsent}
                  className={`flex-1 rounded-2xl py-3 items-center ${
                    saving || !dataConsent ? "bg-gray-300" : "bg-violet-600"
                  }`}
                >
                  {saving ? (
                    <ActivityIndicator size="small" color="white" />
                  ) : (
                    <Text className="text-sm font-extrabold text-white">Daftarkan</Text>
                  )}
                </TouchableOpacity>
              </View>
            </ScrollView>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function ConsentBox({
  checked,
  onToggle,
  text,
  tag,
}: {
  checked: boolean;
  onToggle: () => void;
  text: string;
  tag: string;
}) {
  return (
    <TouchableOpacity
      onPress={onToggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      className="flex-row items-start gap-3 bg-gray-50 rounded-xl px-3 py-3 mb-3"
    >
      <View
        className={`w-5 h-5 rounded-md border-2 items-center justify-center mt-0.5 ${
          checked ? "bg-green-500 border-green-500" : "border-gray-300 bg-white"
        }`}
      >
        {checked && <Check size={12} color="white" />}
      </View>
      <View className="flex-1">
        <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-0.5">{tag}</Text>
        <Text className="text-xs font-bold text-gray-600">{text}</Text>
      </View>
    </TouchableOpacity>
  );
}
