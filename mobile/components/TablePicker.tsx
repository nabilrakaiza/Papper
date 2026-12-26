// The cashier's table picker: every active table, grouped by area in the
// café's order, as small tiles that say at a glance whether the table is
// empty, open (Buka meja) or has an order on it.
//
// At 48 tables a flat list is a long scroll, so there is a search by code
// (typing "J3" leaves J3-01 .. J3-05; an area's name works too), a chip per
// area, a "Dipakai" chip for the tables in use, and those tables repeated in a
// strip at the top. Area sections fold away with a tap on their header.
//
// Used by Order Baru's table step and the Meja sheet (Buka / Tutup meja, and
// Pindah meja for an order). See docs/architecture.md#tables-and-areas.
import { useMemo, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
} from "react-native";
import { BellOff, Search, X, ChevronDown, ChevronRight } from "lucide-react-native";
import { StaffTable } from "../types/tables";
import {
  compareTables,
  groupByArea,
  isTableOpen,
  matchesTableQuery,
  tableState,
} from "../lib/tableAreas";

type Chip = "all" | "open" | `area:${number | "none"}`;

const areaChip = (areaId: number | null): Chip => `area:${areaId ?? "none"}`;
// In the café's order within each area (tables.sort_order).
const byPlace = (a: StaffTable, b: StaffTable) => compareTables(a, b);

function TableTile({
  table,
  selected,
  current,
  onPress,
}: {
  table: StaffTable;
  selected: boolean;
  current: boolean;
  onPress: () => void;
}) {
  const state = tableState(table);
  const orders = table.unpaidOrderIds.length;
  const sub = current
    ? "Sekarang"
    : state === "order"
      ? orders > 0
        ? `${orders} pesanan`
        : "Terbuka"
      : state === "opened"
        ? "Dibuka"
        : "Kosong";

  const box = selected
    ? "bg-gray-900 border-gray-900"
    : state === "order"
      ? "bg-amber-50 border-amber-200"
      : state === "opened"
        ? "bg-green-50 border-green-200"
        : "bg-white border-gray-100";
  const subColor = selected
    ? "text-gray-300"
    : current
      ? "text-blue-600"
      : state === "order"
        ? "text-amber-700"
        : state === "opened"
          ? "text-green-700"
          : "text-gray-400";

  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.7}
      className={`w-[84px] px-1.5 py-2 rounded-xl border-2 items-center ${box} ${
        current && !selected ? "border-blue-400" : ""
      }`}
    >
      <Text
        numberOfLines={1}
        className={`font-extrabold text-sm ${selected ? "text-white" : "text-gray-900"}`}
      >
        {table.label}
      </Text>
      <Text numberOfLines={1} className={`text-[10px] font-bold ${subColor}`}>
        {sub}
      </Text>
      {/* The table check alarm is off here (Alarm cek meja). */}
      {table.checkAlarm === false && (
        <View className="absolute top-1 right-1">
          <BellOff size={10} color={selected ? "#d1d5db" : "#9ca3af"} />
        </View>
      )}
    </TouchableOpacity>
  );
}

export default function TablePicker({
  tables,
  selectedId,
  currentId,
  onSelect,
  scroll = false,
}: {
  /** Active tables, from staff_tables(). */
  tables: StaffTable[];
  selectedId?: number | null;
  /** The table an order is on now (Pindah meja): outlined, "Sekarang". */
  currentId?: number | null;
  onSelect: (table: StaffTable) => void;
  /** Scroll the tiles under a fixed search bar (in a sheet); off inside a scrolling page. */
  scroll?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [pickedChip, setChip] = useState<Chip>("all");
  const [folded, setFolded] = useState<Set<string>>(new Set());

  const areas = useMemo(
    () =>
      groupByArea(tables, byPlace).map((g) => ({
        key: areaChip(g.areaId),
        name: g.name,
        total: g.items.length,
        inUse: g.items.filter(isTableOpen).length,
      })),
    [tables],
  );
  const inUse = useMemo(
    () =>
      groupByArea(tables.filter(isTableOpen), byPlace).flatMap((g) => g.items),
    [tables],
  );

  // A chip for an area that no longer has tables falls back to all.
  const chip: Chip =
    pickedChip.startsWith("area:") && !areas.some((a) => a.key === pickedChip)
      ? "all"
      : pickedChip;

  const searching = query.trim().length > 0;
  const groups = useMemo(() => {
    const shown = tables.filter(
      (t) =>
        matchesTableQuery(t.label, t.area, query) &&
        (chip === "all" ||
          (chip === "open" ? isTableOpen(t) : areaChip(t.areaId) === chip)),
    );
    return groupByArea(shown, byPlace);
  }, [tables, query, chip]);

  const toggleFold = (key: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const tile = (t: StaffTable, keyPrefix = "") => (
    <TableTile
      key={`${keyPrefix}${t.id}`}
      table={t}
      selected={selectedId === t.id}
      current={currentId === t.id}
      onPress={() => onSelect(t)}
    />
  );

  const showInUseStrip =
    chip === "all" &&
    !searching &&
    inUse.length > 0 &&
    inUse.length < tables.length;

  const body = (
    <View>
      {showInUseStrip && (
        <View className="mb-3">
          <Text className="text-[11px] font-extrabold text-amber-700 uppercase tracking-wider mb-1.5">
            Sedang dipakai · {inUse.length}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {inUse.map((t) => tile(t, "use-"))}
          </View>
        </View>
      )}

      {groups.map((g) => {
        const key = areaChip(g.areaId);
        // Searching or on one area's chip, nothing stays folded.
        const isFolded = !searching && chip === "all" && folded.has(key);
        const area = areas.find((a) => a.key === key);
        return (
          <View key={key} className="mb-3">
            <TouchableOpacity
              onPress={() => toggleFold(key)}
              disabled={searching || chip !== "all"}
              className="flex-row items-center gap-1 mb-1.5"
              hitSlop={6}
            >
              {chip === "all" && !searching ? (
                isFolded ? (
                  <ChevronRight size={14} color="#6b7280" />
                ) : (
                  <ChevronDown size={14} color="#6b7280" />
                )
              ) : null}
              <Text className="text-xs font-extrabold text-gray-600 uppercase tracking-wider">
                {g.name}
              </Text>
              <Text className="text-[11px] font-bold text-gray-400">
                {" "}
                · {area?.total ?? g.items.length} meja
                {area && area.inUse > 0 ? `, ${area.inUse} dipakai` : ""}
              </Text>
            </TouchableOpacity>
            {!isFolded && (
              <View className="flex-row flex-wrap gap-2">
                {g.items.map((t) => tile(t))}
              </View>
            )}
          </View>
        );
      })}

      {groups.length === 0 && (
        <Text className="text-sm font-bold text-gray-400 text-center my-6">
          {tables.length === 0
            ? "Belum ada meja. Superadmin menambahkannya di Profil → Meja & QR pesanan."
            : searching
              ? `Tidak ada meja "${query.trim()}".`
              : "Tidak ada meja yang sedang dipakai."}
        </Text>
      )}
    </View>
  );

  return (
    <View style={scroll ? { flexShrink: 1 } : undefined}>
      {tables.length > 0 && (
        <>
          <View className="flex-row items-center bg-white rounded-xl border-2 border-gray-100 px-3 mb-2">
            <Search size={16} color="#9ca3af" />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Cari kode meja, mis. J3"
              placeholderTextColor="#bbb"
              autoCapitalize="characters"
              autoCorrect={false}
              className="flex-1 py-2.5 px-2 text-sm font-bold text-gray-900"
            />
            {searching && (
              <TouchableOpacity onPress={() => setQuery("")} hitSlop={10}>
                <X size={16} color="#9ca3af" />
              </TouchableOpacity>
            )}
          </View>

          {/* A wrapper that keeps the chip row at its natural height: inside
              the sheet's shrinking column the scroll view alone is squashed. */}
          <View style={{ flexShrink: 0 }} className="mb-3">
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: 6, paddingRight: 8 }}
            >
              {(
                [
                  { key: "all", name: "Semua", badge: tables.length },
                  { key: "open", name: "Dipakai", badge: inUse.length },
                  // An area's badge: its tables in use.
                  ...areas.map((a) => ({
                    key: a.key,
                    name: a.name,
                    badge: a.inUse,
                  })),
                ] as { key: Chip; name: string; badge: number }[]
              ).map((c) => {
                const on = chip === c.key;
                return (
                  <TouchableOpacity
                    key={c.key}
                    onPress={() => setChip(c.key)}
                    className={`flex-row items-center gap-1.5 rounded-full px-3 py-1.5 border-2 ${
                      on
                        ? "bg-gray-900 border-gray-900"
                        : "bg-white border-gray-100"
                    }`}
                  >
                    <Text
                      className={`text-xs font-extrabold ${on ? "text-white" : "text-gray-700"}`}
                    >
                      {c.name}
                    </Text>
                    {c.badge > 0 && (
                      <Text
                        className={`text-[10px] font-extrabold ${
                          on
                            ? "text-gray-300"
                            : c.key === "all"
                              ? "text-gray-400"
                              : "text-amber-600"
                        }`}
                      >
                        {c.badge}
                      </Text>
                    )}
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        </>
      )}

      {scroll ? (
        <ScrollView
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {body}
        </ScrollView>
      ) : (
        body
      )}
    </View>
  );
}
