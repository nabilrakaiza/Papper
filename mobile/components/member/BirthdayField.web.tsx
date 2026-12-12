import { Text, TouchableOpacity, View } from "react-native";
import { Calendar, X } from "lucide-react-native";
import { BIRTHDAY_MIN, isValidBirthday, showBirthday, todayIso } from "./birthday";

type Props = {
  /** "YYYY-MM-DD", or null when not set. */
  value: string | null;
  onChange: (value: string | null) => void;
};

/**
 * The web build's birthday field (the native date picker has no web version).
 * The field looks like the app's version and shows DD-MM-YYYY; an invisible
 * <input type="date"> laid over it opens the browser's own calendar.
 */
export function BirthdayField({ value, onChange }: Props) {
  return (
    <View className="mb-4">
      <View className="flex-row items-center gap-2">
        <View className="flex-1 flex-row items-center gap-2 bg-gray-50 border-2 border-gray-100 rounded-xl px-4 py-3">
          <Calendar size={16} color={value ? "#111827" : "#bbb"} />
          <Text className={`font-bold text-sm ${value ? "text-gray-900" : "text-gray-300"}`}>
            {value ? showBirthday(value) : "Pilih tanggal"}
          </Text>
          <input
            type="date"
            aria-label="Tanggal lahir"
            value={value ?? ""}
            min={BIRTHDAY_MIN}
            max={todayIso()}
            onChange={(e) => {
              const v = e.target.value;
              if (!v) onChange(null);
              else if (isValidBirthday(v)) onChange(v);
            }}
            onClick={(e) => {
              try {
                (e.currentTarget as HTMLInputElement & { showPicker?: () => void }).showPicker?.();
              } catch {
                // Older browsers: the click itself focuses the input.
              }
            }}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              opacity: 0,
              cursor: "pointer",
              border: "none",
            }}
          />
        </View>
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
    </View>
  );
}
