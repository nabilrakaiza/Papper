import { useState } from "react";
import { Platform, Text, TouchableOpacity, View } from "react-native";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { Calendar, X } from "lucide-react-native";
import { BIRTHDAY_MIN, dateFromIso, isoFromDate, pickerStart, showBirthday } from "./birthday";

type Props = {
  /** "YYYY-MM-DD", or null when not set. */
  value: string | null;
  onChange: (value: string | null) => void;
};

/**
 * An optional birthday, picked from the system date picker instead of typed.
 * Android opens its dialog; iOS shows a spinner under the field. The web
 * build uses BirthdayField.web.tsx.
 */
export function BirthdayField({ value, onChange }: Props) {
  // iOS only: the spinner is inline, so it needs a draft and a "Selesai".
  const [iosDraft, setIosDraft] = useState<Date | null>(null);

  const start = value ? dateFromIso(value) : pickerStart();
  const limits = { maximumDate: new Date(), minimumDate: dateFromIso(BIRTHDAY_MIN) };

  const open = () => {
    if (Platform.OS === "android") {
      DateTimePickerAndroid.open({
        value: start,
        mode: "date",
        ...limits,
        onChange: (event, date) => {
          if (event.type === "set" && date) onChange(isoFromDate(date));
        },
      });
    } else {
      setIosDraft(start);
    }
  };

  return (
    <View className="mb-4">
      <View className="flex-row items-center gap-2">
        <TouchableOpacity
          onPress={open}
          className="flex-1 flex-row items-center gap-2 bg-gray-50 border-2 border-gray-100 rounded-xl px-4 py-3"
        >
          <Calendar size={16} color={value ? "#111827" : "#bbb"} />
          <Text className={`font-bold text-sm ${value ? "text-gray-900" : "text-gray-300"}`}>
            {value ? showBirthday(value) : "Pilih tanggal"}
          </Text>
        </TouchableOpacity>
        {value && (
          <TouchableOpacity
            onPress={() => onChange(null)}
            accessibilityLabel="Hapus tanggal lahir"
            className="w-11 h-11 rounded-xl bg-gray-50 border-2 border-gray-100 items-center justify-center"
          >
            <X size={16} color="#9ca3af" />
          </TouchableOpacity>
        )}
      </View>

      {iosDraft && (
        <View className="mt-2 bg-gray-50 rounded-xl">
          <DateTimePicker
            value={iosDraft}
            mode="date"
            display="spinner"
            {...limits}
            onChange={(_, date) => date && setIosDraft(date)}
          />
          <TouchableOpacity
            onPress={() => {
              onChange(isoFromDate(iosDraft));
              setIosDraft(null);
            }}
            className="self-end px-4 py-2"
          >
            <Text className="text-sm font-extrabold text-violet-600">Selesai</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}
