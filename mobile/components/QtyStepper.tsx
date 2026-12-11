import { Text, TouchableOpacity, View } from "react-native";
import { Minus, Plus } from "lucide-react-native";

type Props = {
  value: number;
  onDecrement: () => void;
  onIncrement: () => void;
  /** Menu cards: show only + until the item is on the order. */
  hideWhenZero?: boolean;
  /** Dims − at this value (custom items stop at 1). */
  min?: number;
};

/**
 * The − n + control on the order pages. Each button is 44 × 44, the usual
 * minimum for a finger, with room around the number so a quick tap doesn't
 * land on the wrong one. + stays at the right edge whether or not − shows,
 * so the first tap on a menu card doesn't move it.
 */
export function QtyStepper({ value, onDecrement, onIncrement, hideWhenZero, min = 0 }: Props) {
  const showMinus = !(hideWhenZero && value <= 0);
  const atMin = value <= min;
  const button = "w-11 h-11 rounded-xl bg-white border-2 border-gray-200 items-center justify-center";

  return (
    <View className="flex-row items-center gap-2">
      {showMinus && (
        <>
          <TouchableOpacity
            onPress={onDecrement}
            disabled={atMin}
            accessibilityLabel="Kurangi"
            className={`${button} ${atMin ? "opacity-40" : ""}`}
          >
            <Minus size={18} color="#555" />
          </TouchableOpacity>
          <Text className="min-w-[40px] text-center text-base font-extrabold text-gray-900">{value}</Text>
        </>
      )}
      <TouchableOpacity onPress={onIncrement} accessibilityLabel="Tambah" className={button}>
        <Plus size={18} color="#555" />
      </TouchableOpacity>
    </View>
  );
}
