import { useState } from "react";
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator } from "react-native";
import { Search, UserPlus } from "lucide-react-native";
import { findMemberByPhone } from "../../lib/members";
import { RegisterMemberSheet } from "./RegisterMemberSheet";

type Props = {
  disabled?: boolean;
  onSelect: (member: { id: number; name: string }) => void;
};

/**
 * Find a member by WhatsApp number, or register them on the spot. Any format
 * works — 0812…, +62 812…, 812… — the number is normalised before looking.
 */
export function MemberLookup({ disabled, onSelect }: Props) {
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [registering, setRegistering] = useState(false);

  const search = async () => {
    if (!phone.trim()) return;
    setBusy(true);
    setMessage("");
    setNotFound(false);
    try {
      const { data, error } = await findMemberByPhone(phone);
      if (error) return setMessage(error);
      if (!data) {
        setNotFound(true);
        setMessage("Nomor belum terdaftar.");
        return;
      }
      setPhone("");
      onSelect(data);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View>
      <View className="flex-row gap-2">
        <TextInput
          className="flex-1 bg-white border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900"
          placeholder="No. WhatsApp member"
          placeholderTextColor="#bbb"
          keyboardType="phone-pad"
          value={phone}
          onChangeText={(t) => {
            setPhone(t);
            setNotFound(false);
            setMessage("");
          }}
          onSubmitEditing={search}
          editable={!disabled && !busy}
        />
        <TouchableOpacity
          onPress={search}
          disabled={disabled || busy || !phone.trim()}
          className={`rounded-xl px-3 items-center justify-center ${
            disabled || busy || !phone.trim() ? "bg-gray-200" : "bg-violet-600"
          }`}
        >
          {busy ? <ActivityIndicator size="small" color="white" /> : <Search size={16} color="white" />}
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setRegistering(true)}
          disabled={disabled}
          className="rounded-xl px-3 items-center justify-center border-2 border-violet-200 bg-violet-50"
        >
          <UserPlus size={16} color="#7c3aed" />
        </TouchableOpacity>
      </View>

      {!!message && (
        <View className="flex-row items-center gap-2 mt-2">
          <Text className={`text-xs font-bold ${notFound ? "text-gray-500" : "text-red-500"}`}>{message}</Text>
          {notFound && (
            <TouchableOpacity onPress={() => setRegistering(true)}>
              <Text className="text-xs font-extrabold text-violet-600">Daftarkan</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      <RegisterMemberSheet
        visible={registering}
        initialPhone={phone}
        onClose={() => setRegistering(false)}
        onRegistered={(member) => {
          setRegistering(false);
          setPhone("");
          setMessage("");
          setNotFound(false);
          onSelect(member);
        }}
      />
    </View>
  );
}
