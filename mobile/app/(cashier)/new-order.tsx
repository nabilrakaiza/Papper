import { useState, useCallback } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { ChevronLeft, ChevronRight, Plus, Minus } from "lucide-react-native";
import { useOrders } from "../../context/OrderContext";
import { useTableRequests } from "../../context/TableRequestContext";
import { CATEGORIES } from "../../data/menu";
import { DEFAULT_TAX_PCT, itemsSubtotal } from "../../lib/constants";
import { useMemberSettings } from "../../lib/members";
import { MemberLookup } from "@/components/member/MemberLookup";
import { RegisterMemberSheet } from "@/components/member/RegisterMemberSheet";
import { CustomItemDraft, MenuCategory, OrderItem } from "../../types/order";
import { CustomItemSheet, CustomItemList } from "../../components/CustomItemSheet";

type Place =
  | { kind: "table"; id: number; label: string }
  | { kind: "takeaway" }
  | { kind: "manual" };

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

export default function NewOrderScreen() {
  const { menu, addOrder, orders } = useOrders();
  // A fixed 240px review panel is most of a landscape phone's height, so cap it
  // against the current viewport instead.
  const { height: windowHeight } = useWindowDimensions();
  const summaryMaxHeight = Math.min(240, windowHeight * 0.35);

  const { tables, refetchTables } = useTableRequests();
  // Where the order goes, picked first: a table, takeaway, or a seat typed by
  // hand (a spot with no QR table, or before any tables are set up).
  const [place, setPlace] = useState<Place | null>(null);
  const [customerName, setCustomerName] = useState("");
  const [seat, setSeat] = useState("");
  const [isDineIn, setIsDineIn] = useState(true);
  const pickedTable = place?.kind === "table" ? tables.find((t) => t.id === place.id) ?? null : null;
  // What is saved. The name is optional: an order with none is known by its
  // table, as the cashier's card shows it.
  const finalSeat =
    place?.kind === "table" ? place.label : place?.kind === "takeaway" ? "Bawa pulang" : seat.trim();
  const finalName = customerName.trim() || finalSeat;
  const finalDineIn = place?.kind === "table" ? true : place?.kind === "takeaway" ? false : isDineIn;
  const [categoryIndex, setCategoryIndex] = useState(0);
  const [quantities, setQuantities] = useState<Record<number, number>>({});
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [step, setStep] = useState<"info" | "menu">("info");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [stockWarning, setStockWarning] = useState<string | null>(null);
  // Off-menu items live in their own list: `quantities` and `notes` are keyed by
  // menu id, and a custom item has none.
  const [customItems, setCustomItems] = useState<CustomItemDraft[]>([]);
  const [customSheetOpen, setCustomSheetOpen] = useState(false);
  // Optional: a member linked now is carried onto the order, so the payment
  // screen opens with their stamps and benefits already showing.
  const [member, setMember] = useState<{ id: number; name: string } | null>(null);
  const [registering, setRegistering] = useState(false);
  const { settings: memberSettings } = useMemberSettings();

  const currentCategory: MenuCategory = CATEGORIES[categoryIndex];
  const categoryItems = menu.filter(
    (m) => m.category === currentCategory && m.available
  );

  const selectedItems: OrderItem[] = [
    ...menu
      .filter((m) => (quantities[m.id] ?? 0) > 0)
      .map((m) => ({
        menuId: m.id,
        name: m.name,
        price: m.price,
        quantity: quantities[m.id],
        category: m.category,
        note: notes[m.id] || "",
        isSent: false,
        isCancelled: false,
        printBatch: 1,
      })),
    ...customItems.map((c) => ({
      menuId: null,
      name: c.name,
      price: c.price,
      quantity: c.quantity,
      note: c.note,
      isSent: false,
      isCancelled: false,
      printBatch: 1,
    })),
  ];

  const totalItems = selectedItems.reduce((sum, i) => sum + i.quantity, 0);
  const subtotal = itemsSubtotal(selectedItems);
  const sellsMembership =
    memberSettings?.membership_menu_id != null &&
    selectedItems.some((i) => i.menuId === memberSettings.membership_menu_id);

  const increment = useCallback((id: number) => {
    setQuantities((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
  }, []);

  const decrement = useCallback((id: number) => {
    setQuantities((prev) => {
      const current = prev[id] ?? 0;
      if (current <= 0) return prev;
      if (current - 1 === 0) {
        setNotes((prevNotes) => {
          const newNotes = { ...prevNotes };
          delete newNotes[id];
          return newNotes;
        });
      }
      return { ...prev, [id]: current - 1 };
    });
  }, []);

  const handleNoteChange = useCallback((id: number, text: string) => {
    setNotes((prev) => ({ ...prev, [id]: text }));
  }, []);

  const handleConfirm = async (force = false) => {
    if (selectedItems.length === 0) return;
    setSaving(true);
    setError("");

    try {
      const { error, stockWarning } = await addOrder(
        {
          customerName: finalName,
          seat: finalSeat,
          tableId: place?.kind === "table" ? place.id : null,
          items: selectedItems,
          discount: 0,
          // Not written by addOrder: the column's database default is the same
          // 10, and the cashier sets the real rate on the payment screen.
          tax: DEFAULT_TAX_PCT,
          status: "unpaid",
          isDineIn: finalDineIn,
          // A brand-new order has never been corrected. addOrder does not write
          // the column — it is the database default — but the type carries it
          // because every order that has been read back has one.
          reopenSeq: 0,
          memberId: member?.id ?? null,
        },
        force
      );

      if (stockWarning) {
        setStockWarning(stockWarning);
        setSaving(false);
        return;
      }

      if (error) {
        setError(error);
        setSaving(false);
        return;
      }

      setSaving(false);
      // The table is open now; the picker and the cards should say so.
      if (place?.kind === "table") refetchTables();
      router.back();
    } catch (err: any) {
      console.error("Unhandled crash during order:", err);
      setError(err.message || "Ada error terjadi.");
      setSaving(false);
    }
  };

  // Step 1: customer info
  if (step === "info") {
    return (
      <SafeAreaView className="flex-1 bg-gray-100">
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          className="flex-1"
        >
          <View className="flex-row items-center gap-3 px-5 pt-4 pb-3">
            <TouchableOpacity onPress={() => router.back()}>
              <ChevronLeft size={24} color="#333" />
            </TouchableOpacity>
            <Text className="text-xl font-black text-gray-900">Order Baru</Text>
          </View>

          {/* Scrollable: the card is taller than a landscape phone once the
              keyboard is up. */}
          <ScrollView
            contentContainerStyle={{
              paddingHorizontal: 20,
              paddingTop: 16,
              paddingBottom: 24,
            }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View className="w-full max-w-xl self-center bg-yellow-100 rounded-3xl px-5 py-6 shadow-sm">
              <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-2">
                Meja
              </Text>
              <View className="flex-row flex-wrap gap-2 mb-2">
                {tables.map((t) => {
                  const on = place?.kind === "table" && place.id === t.id;
                  const busy = t.unpaidOrderIds.length > 0;
                  return (
                    <TouchableOpacity
                      key={t.id}
                      onPress={() => setPlace({ kind: "table", id: t.id, label: t.label })}
                      className={`min-w-[84px] px-3 py-2.5 rounded-xl border-2 items-center ${
                        on ? "bg-gray-900 border-gray-900" : "bg-white border-gray-100"
                      }`}
                      activeOpacity={0.7}
                    >
                      <Text className={`font-extrabold text-sm ${on ? "text-white" : "text-gray-900"}`}>
                        {t.label}
                      </Text>
                      <Text
                        className={`text-[10px] font-bold ${
                          on ? "text-gray-300" : busy ? "text-amber-600" : t.openReason ? "text-green-600" : "text-gray-400"
                        }`}
                      >
                        {busy ? `${t.unpaidOrderIds.length} pesanan` : t.openReason ? "Dibuka" : "Kosong"}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
                <TouchableOpacity
                  onPress={() => setPlace({ kind: "takeaway" })}
                  className={`min-w-[84px] px-3 py-2.5 rounded-xl border-2 items-center ${
                    place?.kind === "takeaway" ? "bg-gray-900 border-gray-900" : "bg-white border-gray-100"
                  }`}
                  activeOpacity={0.7}
                >
                  <Text className={`font-extrabold text-sm ${place?.kind === "takeaway" ? "text-white" : "text-gray-900"}`}>
                    Bawa pulang
                  </Text>
                  <Text className="text-[10px] font-bold text-gray-400"> </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => setPlace({ kind: "manual" })}
                  className={`min-w-[84px] px-3 py-2.5 rounded-xl border-2 items-center ${
                    place?.kind === "manual" ? "bg-gray-900 border-gray-900" : "bg-white border-gray-100"
                  }`}
                  activeOpacity={0.7}
                >
                  <Text className={`font-extrabold text-sm ${place?.kind === "manual" ? "text-white" : "text-gray-900"}`}>
                    Tulis sendiri
                  </Text>
                  <Text className="text-[10px] font-bold text-gray-400"> </Text>
                </TouchableOpacity>
              </View>

              {/* A table that already has an order: adding to it keeps one
                  bill per group; a separate order still works (split later
                  with Gabung meja). */}
              {pickedTable && pickedTable.unpaidOrderIds.length > 0 && (
                <View className="bg-amber-50 border-2 border-amber-100 rounded-xl px-3 py-2.5 mb-2">
                  <Text className="text-xs font-bold text-amber-800">
                    {pickedTable.label} sudah ada pesanan. Tambah menu ke pesanan itu, atau lanjut untuk pesanan terpisah.
                  </Text>
                  <View className="flex-row flex-wrap gap-2 mt-2">
                    {pickedTable.unpaidOrderIds.map((id) => {
                      const o = orders.find((x) => x.id === id);
                      return (
                        <TouchableOpacity
                          key={id}
                          onPress={() => router.replace(`/(cashier)/order/${id}`)}
                          className="bg-amber-500 rounded-lg px-3 py-1.5"
                        >
                          <Text className="text-xs font-extrabold text-white">
                            Tambah ke #{o?.dailyNumber ?? id}
                            {o && o.customerName !== pickedTable.label ? ` · ${o.customerName}` : ""}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>
              )}

              {place?.kind === "manual" && (
                <>
                  <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1 mt-2">
                    Tempat Duduk
                  </Text>
                  <TextInput
                    className="w-full bg-white border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-2"
                    placeholder="cth. Teras"
                    value={seat}
                    onChangeText={setSeat}
                    placeholderTextColor="#ccc"
                    autoCapitalize="characters"
                  />
                  <View className="flex-row w-full gap-2 mb-2">
                    {[true, false].map((dine) => (
                      <TouchableOpacity
                        key={String(dine)}
                        className={`flex-1 py-3 rounded-xl border-2 items-center justify-center ${
                          isDineIn === dine ? "bg-gray-900 border-gray-900" : "bg-white border-gray-100"
                        }`}
                        onPress={() => setIsDineIn(dine)}
                        activeOpacity={0.7}
                      >
                        <Text className={`font-bold text-sm ${isDineIn === dine ? "text-white" : "text-gray-900"}`}>
                          {dine ? "Makan di Tempat" : "Bawa Pulang"}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </>
              )}

              <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1 mt-2">
                Nama Customer (opsional)
              </Text>
              <TextInput
                className="w-full bg-white border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-2"
                placeholder="cth. Bu Aliyah"
                value={customerName}
                onChangeText={setCustomerName}
                placeholderTextColor="#ccc"
              />

              {memberSettings && (
                <View className="mt-3 mb-2">
                  <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
                    Member (opsional)
                  </Text>
                  {member ? (
                    <View className="flex-row items-center justify-between bg-violet-50 border-2 border-violet-100 rounded-xl px-3 py-2.5">
                      <Text className="text-sm font-extrabold text-violet-800">{member.name}</Text>
                      <TouchableOpacity onPress={() => setMember(null)}>
                        <Text className="text-xs font-bold text-gray-400">Lepas</Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <MemberLookup
                      onSelect={(m) => {
                        setMember(m);
                        if (!customerName.trim()) setCustomerName(m.name);
                      }}
                    />
                  )}
                </View>
              )}

              {!!error && (
                <Text className="text-xs font-bold text-red-500 mb-2">{error}</Text>
              )}

              <TouchableOpacity
                onPress={() => {
                  if (!place) { setError("Pilih meja, Bawa pulang, atau Tulis sendiri"); return; }
                  if (place.kind === "manual" && !seat.trim()) { setError("Tempat duduk wajib diisi"); return; }
                  setError("");
                  setStep("menu");
                }}
                className="bg-green-500 rounded-2xl py-4 items-center mt-2 shadow shadow-green-600/30"
              >
                <Text className="text-sm font-extrabold text-white">
                  Pilih Menu
                </Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  // Step 2: menu selection
  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1"
      >
        <View className="bg-yellow-100 px-4 pt-4 pb-3">
          <View className="flex-row items-center justify-between mb-3">
            <TouchableOpacity onPress={() => setStep("info")}>
              <View className="border-2 border-gray-200 rounded-xl px-3 py-1.5">
                <Text className="text-sm font-bold text-gray-700">Menu Pesanan</Text>
              </View>
            </TouchableOpacity>
            <View className="flex-row items-center gap-2">
              <Text className="text-xs font-bold text-gray-400">
                {customerName.trim() ? `${finalSeat} · ${customerName.trim()}` : finalSeat}
              </Text>
              <TouchableOpacity
                onPress={() => setCustomSheetOpen(true)}
                className="border-2 border-green-500 bg-green-50 rounded-xl px-3 py-1.5"
              >
                <Text className="text-xs font-extrabold text-green-600">
                  + Item Kustom
                </Text>
              </TouchableOpacity>
            </View>
          </View>

          <View className="flex-row items-center gap-2">
            <TouchableOpacity
              onPress={() => setCategoryIndex((i) => Math.max(0, i - 1))}
              disabled={categoryIndex === 0}
            >
              <ChevronLeft size={22} color={categoryIndex === 0 ? "#ccc" : "#333"} />
            </TouchableOpacity>

            <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1">
              <View className="flex-row gap-2">
                {CATEGORIES.map((cat, idx) => (
                  <TouchableOpacity
                    key={cat}
                    onPress={() => setCategoryIndex(idx)}
                    className={`border-2 rounded-xl px-3 py-1.5 ${
                      idx === categoryIndex
                        ? "border-green-500 bg-green-50"
                        : "border-gray-200 bg-white"
                    }`}
                  >
                    <Text
                      className={`text-sm font-bold ${
                        idx === categoryIndex ? "text-green-600" : "text-gray-600"
                      }`}
                    >
                      {cat}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>

            <TouchableOpacity
              onPress={() =>
                setCategoryIndex((i) => Math.min(CATEGORIES.length - 1, i + 1))
              }
              disabled={categoryIndex === CATEGORIES.length - 1}
            >
              <ChevronRight
                size={22}
                color={categoryIndex === CATEGORIES.length - 1 ? "#ccc" : "#333"}
              />
            </TouchableOpacity>
          </View>
        </View>

        <ScrollView
          contentContainerStyle={{ padding: 16, paddingBottom: 160 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <CustomItemList
            items={customItems}
            onChangeQuantity={(uid, quantity) =>
              setCustomItems((prev) =>
                prev.map((c) => (c.uid === uid ? { ...c, quantity } : c))
              )
            }
            onRemove={(uid) =>
              setCustomItems((prev) => prev.filter((c) => c.uid !== uid))
            }
          />

          {categoryItems.map((item) => {
            const qty = quantities[item.id] ?? 0;
            return (
              <View
                key={item.id}
                className="bg-yellow-100 rounded-2xl px-4 py-4 mb-3 shadow-sm"
              >
                <View className="flex-row items-center justify-between">
                  <View className="flex-1">
                    <Text className="text-sm font-bold text-gray-900">{item.name}</Text>
                    <Text className="text-xs font-bold text-gray-400 mt-0.5">
                      {formatRupiah(item.price)}
                    </Text>
                  </View>

                  <View className="flex-row items-center gap-3">
                    {qty > 0 && (
                      <>
                        <TouchableOpacity onPress={() => decrement(item.id)}>
                          <Minus size={18} color="#555" />
                        </TouchableOpacity>
                        <Text className="text-sm font-extrabold text-gray-900 w-5 text-center">
                          {qty}
                        </Text>
                      </>
                    )}
                    <TouchableOpacity onPress={() => increment(item.id)}>
                      <Plus size={18} color="#555" />
                    </TouchableOpacity>
                  </View>
                </View>

                {qty > 0 && (
                  <View className="mt-3 pt-3 border-t border-yellow-200/50">
                    <TextInput
                      className="w-full bg-white/70 rounded-xl px-3 py-2 text-xs font-bold text-gray-800"
                      placeholder={`Catatan untuk ${item.name} (opsional)`}
                      placeholderTextColor="#9ca3af"
                      value={notes[item.id] || ""}
                      onChangeText={(text) => handleNoteChange(item.id, text)}
                    />
                  </View>
                )}
              </View>
            );
          })}
        </ScrollView>

        {totalItems > 0 && (
          <View className="absolute bottom-0 left-0 right-0">
            {/* Inside the bar, not above it. As a sibling in normal flow this
                banner rendered underneath the absolutely-positioned summary and
                was painted over — a failed confirm looked like nothing at all
                had happened. It can only be set here with items selected
                (handleConfirm returns early otherwise), so it belongs with the
                bar it reports on. */}
            {!!error && (
              <View className="mx-4 mb-2 bg-red-50 border border-red-100 rounded-2xl px-4 py-3">
                <Text className="text-xs font-bold text-red-500 text-center">{error}</Text>
              </View>
            )}

            {sellsMembership && !member && (
              <View className="mx-4 mb-2 bg-violet-50 border-2 border-violet-200 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3">
                <Text className="flex-1 text-xs font-bold text-violet-800">
                  Member Baru dipesan — daftarkan pelanggannya sekarang, atau nanti di layar pembayaran.
                </Text>
                <TouchableOpacity onPress={() => setRegistering(true)} className="bg-violet-600 rounded-xl px-3 py-2">
                  <Text className="text-xs font-extrabold text-white">Daftar</Text>
                </TouchableOpacity>
              </View>
            )}
            <View className="mx-4 mb-2 bg-green-400 rounded-3xl px-5 py-4 shadow-sm">
              {summaryOpen && (
                <View className="mb-3" style={{ maxHeight: summaryMaxHeight }}>
                  <ScrollView showsVerticalScrollIndicator={false}>
                    {selectedItems.map((item, idx) => (
                      <View key={`${item.menuId ?? "custom"}-${idx}`} className="mb-2">
                        <View className="flex-row justify-between mb-0.5">
                          <Text className="text-sm font-bold text-white flex-1 pr-2">
                            {item.quantity}x {item.name}
                          </Text>
                          <Text className="text-sm font-bold text-white">
                            {formatRupiah(item.price * item.quantity)}
                          </Text>
                        </View>
                        {!!item.note && (
                          <Text className="text-xs font-bold text-white/80 italic">
                            └ Catatan: {item.note}
                          </Text>
                        )}
                      </View>
                    ))}
                  </ScrollView>
                  <View className="h-px bg-white/30 my-2" />
                  <View className="flex-row justify-between">
                    <Text className="text-sm font-extrabold text-white">Total</Text>
                    <Text className="text-sm font-extrabold text-white">
                      {formatRupiah(subtotal)}
                    </Text>
                  </View>

                  <TouchableOpacity
                    onPress={() => handleConfirm(false)}
                    disabled={saving}
                    className="mt-3 bg-white rounded-xl py-3 items-center"
                  >
                    {saving ? (
                      <ActivityIndicator size="small" color="#22c55e" />
                    ) : (
                      <Text className="text-sm font-extrabold text-green-600">
                        Konfirmasi Pesanan
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              )}

              <TouchableOpacity
                onPress={() => setSummaryOpen((o) => !o)}
                disabled={saving}
                className="flex-row items-center gap-2"
              >
                <View className="border-2 border-white/60 rounded-xl px-3 py-1">
                  <Text className="text-sm font-extrabold text-white">
                    {totalItems} Item
                  </Text>
                </View>
                <Text className="text-white/70 text-xs font-bold">
                  {summaryOpen ? "▼ tekan untuk tutup" : "▲ tekan untuk review"}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        <CustomItemSheet
          visible={customSheetOpen}
          onAdd={(item) => setCustomItems((prev) => [...prev, item])}
          onClose={() => setCustomSheetOpen(false)}
        />

        <RegisterMemberSheet
          visible={registering}
          onClose={() => setRegistering(false)}
          onRegistered={(m) => {
            setRegistering(false);
            setMember(m);
          }}
        />

        {/* Stock Warning Modal */}
        {!!stockWarning && (
          <View className="absolute inset-0 bg-black/50 items-center justify-center px-6">
            <View className="bg-white rounded-3xl px-6 py-6 w-full shadow-xl">
              <Text className="text-base font-black text-gray-900 mb-2">
                ⚠️ Peringatan Stok - Stok bisa saja habis
              </Text>
              <Text className="text-sm font-bold text-gray-600 mb-5">
                {stockWarning}
              </Text>
              <View className="flex-row gap-3">
                <TouchableOpacity
                  onPress={() => setStockWarning(null)}
                  className="flex-1 border-2 border-gray-200 rounded-2xl py-3 items-center"
                >
                  <Text className="text-sm font-extrabold text-gray-600">Batal</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => {
                    setStockWarning(null);
                    handleConfirm(true);
                  }}
                  className="flex-1 bg-yellow-400 rounded-2xl py-3 items-center"
                >
                  <Text className="text-sm font-extrabold text-gray-900">
                    Lanjutkan saja
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}