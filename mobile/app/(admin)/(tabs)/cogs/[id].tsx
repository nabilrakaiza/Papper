import { useState, useCallback, useMemo, useRef, useEffect, memo } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useLocalSearchParams, useFocusEffect, useNavigation } from "expo-router";
import { ChevronLeft, Plus, Trash2, Search, X } from "lucide-react-native";
import BottomSheet, {
  BottomSheetModal,
  BottomSheetTextInput,
  BottomSheetFlatList,
  BottomSheetBackdrop,
} from "@gorhom/bottom-sheet";
import { supabase } from "@/lib/supabase";
import { useAuth } from "../../../../context/AuthContext";
import { CATEGORIES } from "../../../../data/menu";
import { MenuCategory } from "../../../../types/order";
import ConfirmDialog from "@/components/ConfirmDialog";
import { nonStockCostPerPortion, nonStockLineCost } from "@/lib/nonStock";

type CogsMode = "ingredients" | "manual";

// BottomSheetTextInput exists to keep the sheet clear of the on-screen
// keyboard, which the web does not have -- and its blur handler calls
// TextInput.State.currentlyFocusedInput(), which react-native-web does not
// implement, so on the web every blur of a picker field threw.
const SheetTextInput = Platform.OS === "web" ? TextInput : BottomSheetTextInput;

type IngredientRow = {
  rowId: number; // positive = existing DB row (menu_ingredients.id); negative = new, not yet saved
  stockId: number;
  stockName: string;
  unit: string;
  quantity: number;
  // What the quantity field shows. Kept as typed, because rendering the parsed
  // number back dropped a trailing "." mid-entry and turned "1.5" into 15.
  quantityText: string;
  pricePerUnit: number;
};

// A bahan non-stok on this menu: costed per portion, never counted out of
// stock. See docs/database.md#bahan-non-stok.
type NonStockRow = {
  rowId: number; // positive = menu_non_stock_items.id; negative = new, not yet saved
  itemId: number;
  name: string;
  unit: string;
  portions: number;
  portionsText: string; // as typed, for the same reason as quantityText
  pricePerUnit: number;
  portionsPerUnit: number;
};

type StockOption = {
  id: number;
  name: string;
  unit: string;
  pricePerUnit: number;
  /** Set on a bahan non-stok option only. */
  portionsPerUnit?: number;
};

// Which list the picker sheet is showing.
type PickerKind = "stock" | "nonstock";

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

// Digits and one decimal point. A comma is read as the decimal mark, the way
// it is written in Indonesian, rather than dropped -- which made "1,5" 15.
function sanitizeQuantity(text: string): string {
  const cleaned = text.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const [whole, ...rest] = cleaned.split(".");
  return rest.length > 0 ? `${whole}.${rest.join("")}` : whole;
}

// The categories a menu may be filed under: the fixed list, never free text,
// because a category the cashier screens do not know has no tab to show it in.
function CategoryPicker({
  value,
  onChange,
}: {
  value: MenuCategory;
  onChange: (category: MenuCategory) => void;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} className="mb-4">
      <View className="flex-row gap-2">
        {CATEGORIES.map((cat) => (
          <TouchableOpacity
            key={cat}
            onPress={() => onChange(cat)}
            className={`px-4 py-2 rounded-xl ${
              value === cat ? "bg-blue-500" : "bg-white border-2 border-gray-100"
            }`}
          >
            <Text
              className={`text-xs font-extrabold ${
                value === cat ? "text-white" : "text-gray-500"
              }`}
            >
              {cat}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    </ScrollView>
  );
}

const StockRow = memo(function StockRow({
  item,
  isAdded,
  isSelected,
  onPress,
}: {
  item: StockOption;
  isAdded: boolean;
  isSelected: boolean;
  onPress: (item: StockOption) => void;
}) {
  const handlePress = useCallback(() => onPress(item), [onPress, item]);

  return (
    <TouchableOpacity
      disabled={isAdded}
      onPress={handlePress}
      className={`flex-row items-center justify-between rounded-xl px-4 py-3 mb-2 ${
        isAdded
          ? "bg-gray-100"
          : isSelected
          ? "bg-blue-100 border-2 border-blue-300"
          : "bg-gray-50"
      }`}
    >
      <View>
        <Text className={`text-sm font-bold ${isAdded ? "text-gray-400" : "text-gray-800"}`}>
          {item.name}
        </Text>
        <Text className="text-[10px] font-bold text-gray-400">
          {item.portionsPerUnit === undefined
            ? `${item.unit} · ${formatRupiah(item.pricePerUnit)}/${item.unit}`
            : `${formatRupiah(nonStockCostPerPortion(item.pricePerUnit, item.portionsPerUnit))}/porsi · ${formatRupiah(item.pricePerUnit)}/${item.unit}`}
        </Text>
      </View>
      {isAdded && (
        <Text className="text-[10px] font-extrabold text-gray-400">Sudah ditambahkan</Text>
      )}
    </TouchableOpacity>
  );
});

export default function CogsEditScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const isNew = id === "new";
  const menuId = Number(id);
  const navigation = useNavigation();
  const { profile, session } = useAuth();
  const [pendingLeaveAction, setPendingLeaveAction] = useState<any>(null);
  const isSuperadmin = profile?.role === "superadmin";

  // New-menu creation fields (only used when isNew)
  const [newName, setNewName] = useState("");
  const [newPriceInput, setNewPriceInput] = useState("");
  const [newCategory, setNewCategory] = useState<MenuCategory>(CATEGORIES[0]);
  const [newCogsMode, setNewCogsMode] = useState<CogsMode>("ingredients");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [menuName, setMenuName] = useState("");
  const [sellingPrice, setSellingPrice] = useState(0);
  // Editable copies of the menu's own fields, superadmin only. The price is
  // kept as typed so the field can be cleared while retyping it.
  const [nameInput, setNameInput] = useState("");
  const [priceInput, setPriceInput] = useState("");
  const [category, setCategory] = useState<MenuCategory>(CATEGORIES[0]);

  const [cogsMode, setCogsMode] = useState<CogsMode>("ingredients");
  const [ingredients, setIngredients] = useState<IngredientRow[]>([]);
  const [manualCogsInput, setManualCogsInput] = useState("");
  const [deletedRowIds, setDeletedRowIds] = useState<number[]>([]);
  const [nonStockRows, setNonStockRows] = useState<NonStockRow[]>([]);
  const [deletedNonStockRowIds, setDeletedNonStockRowIds] = useState<number[]>([]);

  const [isDirty, setIsDirty] = useState(false);
  const [error, setError] = useState("");

  // Stock picker bottom sheet
  const pickerRef = useRef<BottomSheetModal>(null);
  const [pickerKind, setPickerKind] = useState<PickerKind>("stock");
  const [stockOptions, setStockOptions] = useState<StockOption[]>([]);
  const [nonStockOptions, setNonStockOptions] = useState<StockOption[]>([]);
  const [stockSearch, setStockSearch] = useState("");
  const [selectedStock, setSelectedStock] = useState<StockOption | null>(null);
  const [newQuantity, setNewQuantity] = useState("");

  // One full-height stop on the web: a mouse wheel scrolls the list but never
  // drags the sheet up, so at 55% the rows below that line could not be reached.
  const snapPoints = useMemo(() => (Platform.OS === "web" ? ["92%"] : ["55%", "92%"]), []);

  const fetchMenu = useCallback(async () => {
    if (isNew) return;
    setLoading(true);

    // try/finally: the ingredient mapping dereferences `i.stock`, which is null
    // when the embed fails rather than merely empty, so this can throw and skip
    // setLoading(false) entirely.
    try {
      const { data: menu, error: menuError } = await supabase
        .from("menus")
        .select("id, name, price, category, cogs_mode, manual_cogs")
        .eq("id", menuId)
        .single();

      const { data: ingredientData } = await supabase
        .from("menu_ingredients")
        .select("id, quantity, stock:stock_id(id, name, unit, price_per_unit)")
        .eq("menu_id", menuId);

      const { data: nonStockData } = await supabase
        .from("menu_non_stock_items")
        .select("id, portions, item:non_stock_item_id(id, name, unit, price_per_unit, portions_per_unit)")
        .eq("menu_id", menuId);

      // A failed load used to leave the form blank while still looking ready to
      // edit — and saving from there would write those blanks back over a real
      // menu. Say it failed instead.
      if (menuError || !menu) {
        console.error("Failed to load menu:", menuError?.message);
        setError("Gagal memuat menu. Periksa koneksi Anda, lalu buka ulang.");
        return;
      }

      setMenuName(menu.name);
      setSellingPrice(menu.price);
      setNameInput(menu.name);
      setPriceInput(String(menu.price));
      setCategory(menu.category as MenuCategory);
      setCogsMode((menu.cogs_mode ?? "ingredients") as CogsMode);
      setManualCogsInput(menu.manual_cogs != null ? menu.manual_cogs.toString() : "");

      setIngredients(
        (ingredientData ?? []).map((i) => ({
          rowId: i.id,
          stockId: (i.stock as any).id,
          stockName: (i.stock as any).name,
          unit: (i.stock as any).unit,
          quantity: i.quantity,
          quantityText: String(i.quantity),
          pricePerUnit: (i.stock as any).price_per_unit,
        }))
      );

      setNonStockRows(
        (nonStockData ?? []).map((n) => {
          const item = n.item as any;
          return {
            rowId: n.id,
            itemId: item.id,
            name: item.name,
            unit: item.unit,
            portions: Number(n.portions),
            portionsText: String(n.portions),
            pricePerUnit: item.price_per_unit,
            portionsPerUnit: Number(item.portions_per_unit),
          };
        })
      );

      setDeletedRowIds([]);
      setDeletedNonStockRowIds([]);
      setIsDirty(false);
      setError("");
    } catch (e) {
      console.error("Failed to load menu:", e);
      setError("Gagal memuat menu. Periksa koneksi Anda, lalu buka ulang.");
    } finally {
      setLoading(false);
    }
  }, [menuId, isNew]);

  useFocusEffect(
    useCallback(() => {
      fetchMenu();
    }, [fetchMenu])
  );

  // Warn on back navigation if there are unsaved changes.
  //
  // Two things this has to get right, both of which it previously did not:
  //
  //   * Confirming "Buang" re-dispatches the very action that was blocked, and
  //     isDirty is still true when it arrives, so the guard caught it a second
  //     time and re-opened the dialog — an unbreakable loop. bypassGuard lets
  //     exactly the confirmed action through. It is a ref, not state, because
  //     the dispatch happens before any re-render could publish a new value.
  //
  //   * Signing out is not a navigation worth arguing about. The root layout
  //     redirects to the login screen the moment the session clears, and that
  //     redirect removes this screen. Blocking it left the app signed out at
  //     Supabase but stranded on a logged-in screen, which only a restart fixed.
  const bypassGuard = useRef(false);

  useEffect(() => {
    const unsubscribe = navigation.addListener("beforeRemove", (e: any) => {
      if (!isDirty || bypassGuard.current || !session) return;

      e.preventDefault();
      setPendingLeaveAction(e.data.action);
    });

    return unsubscribe;
  }, [navigation, isDirty, session]);

  const handleDiscardAndLeave = () => {
    const action = pendingLeaveAction;
    setPendingLeaveAction(null);
    if (!action) return;

    bypassGuard.current = true;
    navigation.dispatch(action);
  };

  const fetchStockOptions = useCallback(async () => {
    const { data, error: fetchError } = await supabase
      .from("stock")
      .select("id, name, unit, price_per_unit")
      .order("name", { ascending: true });

    // An empty list here reads as "no stock items exist" rather than "the list
    // did not load", which is misleading on the screen where recipes are built.
    if (fetchError) {
      console.error("Failed to load stock options:", fetchError.message);
      setError("Gagal memuat daftar stok. Periksa koneksi Anda.");
      return;
    }

    setStockOptions(
      (data ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        unit: s.unit,
        pricePerUnit: s.price_per_unit,
      }))
    );
  }, []);

  // Active items only: a removed bahan non-stok should not be added to a
  // recipe, though one already on it keeps counting.
  const fetchNonStockOptions = useCallback(async () => {
    const { data, error: fetchError } = await supabase
      .from("non_stock_items")
      .select("id, name, unit, price_per_unit, portions_per_unit")
      .eq("is_active", true)
      .order("name", { ascending: true });

    if (fetchError) {
      console.error("Failed to load non-stock options:", fetchError.message);
      setError("Gagal memuat daftar bahan non-stok. Periksa koneksi Anda.");
      return;
    }

    setNonStockOptions(
      (data ?? []).map((n) => ({
        id: n.id,
        name: n.name,
        unit: n.unit,
        pricePerUnit: n.price_per_unit,
        portionsPerUnit: Number(n.portions_per_unit),
      }))
    );
  }, []);

  const openPicker = (kind: PickerKind) => {
    setPickerKind(kind);
    setStockSearch("");
    setSelectedStock(null);
    setNewQuantity("");
    setError("");
    if (kind === "stock") fetchStockOptions();
    else fetchNonStockOptions();
    pickerRef.current?.present();
  };

  const closePicker = () => {
    pickerRef.current?.dismiss();
  };

  const handleSelectStock = useCallback((item: StockOption) => {
    setSelectedStock(item);
    // A bahan non-stok is added by portions, and almost always one.
    setNewQuantity(item.portionsPerUnit === undefined ? "" : "1");
    setError("");
  }, []);

  const alreadyAddedIds = useMemo(
    () =>
      new Set(
        pickerKind === "stock"
          ? ingredients.map((i) => i.stockId)
          : nonStockRows.map((n) => n.itemId)
      ),
    [pickerKind, ingredients, nonStockRows]
  );

  const filteredStockOptions = useMemo(
    () =>
      (pickerKind === "stock" ? stockOptions : nonStockOptions).filter((s) =>
        s.name.toLowerCase().includes(stockSearch.toLowerCase())
      ),
    [pickerKind, stockOptions, nonStockOptions, stockSearch]
  );

  // Stock recipe plus bahan non-stok, before the ADDITIONAL_COGS_PERCENT the
  // HPP list adds -- the same raw figure sales_report_data starts from.
  const totalCogs = useMemo(
    () =>
      ingredients.reduce((sum, i) => sum + i.quantity * i.pricePerUnit, 0) +
      nonStockRows.reduce(
        (sum, n) => sum + nonStockLineCost(n.portions, n.pricePerUnit, n.portionsPerUnit),
        0
      ),
    [ingredients, nonStockRows]
  );

  // --- All handlers below are LOCAL ONLY — nothing hits Supabase until Save ---

  const handleSwitchMode = (mode: CogsMode) => {
    if (!isSuperadmin || mode === cogsMode) return;
    setCogsMode(mode);
    setIsDirty(true);
  };

  const handleQuantityChange = (rowId: number, text: string) => {
    const cleaned = sanitizeQuantity(text);
    const parsed = parseFloat(cleaned);

    setIngredients((prev) =>
      prev.map((i) =>
        i.rowId === rowId
          ? { ...i, quantityText: cleaned, quantity: isNaN(parsed) ? 0 : parsed }
          : i
      )
    );
    setIsDirty(true);
  };

  const handleRemove = (row: IngredientRow) => {
    if (row.rowId > 0) {
      // was an existing DB row — mark for deletion on save
      setDeletedRowIds((prev) => [...prev, row.rowId]);
    }
    setIngredients((prev) => prev.filter((i) => i.rowId !== row.rowId));
    setIsDirty(true);
  };

  const handlePortionsChange = (rowId: number, text: string) => {
    const cleaned = sanitizeQuantity(text);
    const parsed = parseFloat(cleaned);

    setNonStockRows((prev) =>
      prev.map((n) =>
        n.rowId === rowId
          ? { ...n, portionsText: cleaned, portions: isNaN(parsed) ? 0 : parsed }
          : n
      )
    );
    setIsDirty(true);
  };

  const handleRemoveNonStock = (row: NonStockRow) => {
    if (row.rowId > 0) {
      setDeletedNonStockRowIds((prev) => [...prev, row.rowId]);
    }
    setNonStockRows((prev) => prev.filter((n) => n.rowId !== row.rowId));
    setIsDirty(true);
  };

  const handleAddIngredient = () => {
    if (!selectedStock) return;

    const parsed = parseFloat(newQuantity);
    if (!parsed || parsed <= 0) {
      setError(
        selectedStock.portionsPerUnit === undefined
          ? "Jumlah harus lebih besar dari 0."
          : "Porsi harus lebih besar dari 0."
      );
      return;
    }

    if (selectedStock.portionsPerUnit !== undefined) {
      const option = selectedStock;
      setNonStockRows((prev) => [
        ...prev,
        {
          rowId: -Date.now(),
          itemId: option.id,
          name: option.name,
          unit: option.unit,
          portions: parsed,
          portionsText: parsed.toString(),
          pricePerUnit: option.pricePerUnit,
          portionsPerUnit: option.portionsPerUnit as number,
        },
      ]);
      setIsDirty(true);
      closePicker();
      return;
    }

    setIngredients((prev) => [
      ...prev,
      {
        rowId: -Date.now(), // temp negative id, replaced with real id after save+refetch
        stockId: selectedStock.id,
        stockName: selectedStock.name,
        unit: selectedStock.unit,
        quantity: parsed,
        quantityText: parsed.toString(),
        pricePerUnit: selectedStock.pricePerUnit,
      },
    ]);
    setIsDirty(true);
    closePicker();
  };

  const handleManualCogsChange = (text: string) => {
    const digitsOnly = text.replace(/[^0-9]/g, "");
    setManualCogsInput(digitsOnly);
    setIsDirty(true);
  };

  const handleNewPriceChange = (text: string) => {
    setNewPriceInput(text.replace(/[^0-9]/g, ""));
  };

  const handleNameChange = (text: string) => {
    setNameInput(text);
    setIsDirty(true);
  };

  const handlePriceChange = (text: string) => {
    setPriceInput(text.replace(/[^0-9]/g, ""));
    setIsDirty(true);
  };

  const handleCategoryChange = (cat: MenuCategory) => {
    if (cat === category) return;
    setCategory(cat);
    setIsDirty(true);
  };

  const handleCreateMenu = async () => {
    setCreateError("");

    const price = parseInt(newPriceInput, 10);
    if (!newName.trim()) {
      setCreateError("Nama menu tidak boleh kosong.");
      return;
    }
    if (!price || price <= 0) {
      setCreateError("Harga jual harus lebih besar dari 0.");
      return;
    }

    setCreating(true);

    const { data, error } = await supabase
      .from("menus")
      .insert({
        name: newName.trim(),
        price,
        category: newCategory,
        cogs_mode: newCogsMode,
      })
      .select("id")
      .single();

    if (error || !data) {
      setCreateError("Gagal membuat menu. Silakan coba lagi.");
      setCreating(false);
      return;
    }

    router.replace(`/(admin)/(tabs)/cogs/${data.id}`);
  };

  // --- Save: commits everything in one go ---

  const handleSave = async () => {
    setSaving(true);
    setError("");

    // Validate before touching the DB
    const price = parseInt(priceInput, 10);
    if (isSuperadmin) {
      if (!nameInput.trim()) {
        setError("Nama menu tidak boleh kosong.");
        setSaving(false);
        return;
      }
      if (!price || price <= 0) {
        setError("Harga jual harus lebih besar dari 0.");
        setSaving(false);
        return;
      }
    }

    if (cogsMode === "ingredients") {
      const invalid = ingredients.some((i) => !i.quantity || i.quantity <= 0);
      if (invalid) {
        setError("Semua jumlah bahan harus lebih besar dari 0.");
        setSaving(false);
        return;
      }
      if (nonStockRows.some((n) => !n.portions || n.portions <= 0)) {
        setError("Semua porsi bahan non-stok harus lebih besar dari 0.");
        setSaving(false);
        return;
      }
    } else {
      const value = manualCogsInput === "" ? null : parseFloat(manualCogsInput);
      if (value !== null && value < 0) {
        setError("HPP manual tidak boleh negatif.");
        setSaving(false);
        return;
      }
    }

    // 1. Delete removed ingredient rows
    if (deletedRowIds.length > 0) {
      const { error: delError } = await supabase
        .from("menu_ingredients")
        .delete()
        .in("id", deletedRowIds);
      if (delError) {
        setError("Gagal menghapus beberapa bahan.");
        setSaving(false);
        return;
      }
    }

    // 2. Insert new rows (rowId < 0), update existing rows (rowId > 0)
    const newRows = ingredients.filter((i) => i.rowId < 0);
    const existingRows = ingredients.filter((i) => i.rowId > 0);

    if (newRows.length > 0) {
      const { error: insertError } = await supabase.from("menu_ingredients").insert(
        newRows.map((r) => ({
          menu_id: menuId,
          stock_id: r.stockId,
          quantity: r.quantity,
        }))
      );
      if (insertError) {
        setError("Gagal menambahkan beberapa bahan.");
        setSaving(false);
        return;
      }
    }

    for (const row of existingRows) {
      const { error: updateError } = await supabase
        .from("menu_ingredients")
        .update({ quantity: row.quantity })
        .eq("id", row.rowId);
      if (updateError) {
        setError("Gagal memperbarui beberapa jumlah bahan.");
        setSaving(false);
        return;
      }
    }

    // 2b. The same for bahan non-stok links
    if (deletedNonStockRowIds.length > 0) {
      const { error: delError } = await supabase
        .from("menu_non_stock_items")
        .delete()
        .in("id", deletedNonStockRowIds);
      if (delError) {
        setError("Gagal menghapus beberapa bahan non-stok.");
        setSaving(false);
        return;
      }
    }

    const newNonStock = nonStockRows.filter((n) => n.rowId < 0);
    if (newNonStock.length > 0) {
      const { error: insertError } = await supabase.from("menu_non_stock_items").insert(
        newNonStock.map((n) => ({
          menu_id: menuId,
          non_stock_item_id: n.itemId,
          portions: n.portions,
        }))
      );
      if (insertError) {
        setError("Gagal menambahkan beberapa bahan non-stok.");
        setSaving(false);
        return;
      }
    }

    for (const row of nonStockRows.filter((n) => n.rowId > 0)) {
      const { error: updateError } = await supabase
        .from("menu_non_stock_items")
        .update({ portions: row.portions })
        .eq("id", row.rowId);
      if (updateError) {
        setError("Gagal memperbarui beberapa porsi bahan non-stok.");
        setSaving(false);
        return;
      }
    }

    // 3. Update menu-level fields — name, price, category and cost mode are
    // superadmin-only (RLS rejects this write from an admin account, so skip it
    // entirely rather than surface a confusing failure for an admin who only
    // touched ingredients). Orders already taken keep the name and price they
    // were rung up at: order_items holds its own copy of both.
    if (isSuperadmin) {
      const manualCogsValue = manualCogsInput === "" ? null : parseFloat(manualCogsInput);
      const { error: menuError } = await supabase
        .from("menus")
        .update({
          name: nameInput.trim(),
          price,
          category,
          cogs_mode: cogsMode,
          manual_cogs: manualCogsValue,
        })
        .eq("id", menuId);

      if (menuError) {
        setError("Gagal menyimpan perubahan menu.");
        setSaving(false);
        return;
      }
    }

    // 4. Refetch to get real row IDs for anything that was newly inserted, and reset dirty state
    await fetchMenu();
    setSaving(false);
  };

  if (loading) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100 items-center justify-center">
        <ActivityIndicator size="large" color="#3a7bd5" />
      </SafeAreaView>
    );
  }

  // The insert policy enforces this too — this is just so a plain admin who
  // reaches /cogs/new by URL is told why, rather than handed a form whose save
  // is always refused.
  if (isNew && !isSuperadmin) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100">
        <View className="flex-row items-center gap-3 px-5 pt-4 pb-3">
          <TouchableOpacity onPress={() => router.back()}>
            <ChevronLeft size={24} color="#333" />
          </TouchableOpacity>
          <Text className="text-xl font-black text-gray-900">Menu Baru</Text>
        </View>
        <View className="flex-1 items-center justify-center px-8">
          <Text className="text-sm font-bold text-gray-400 text-center">
            Halaman ini hanya untuk superadmin.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  if (isNew) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100">
        <View className="flex-row items-center justify-between px-5 pt-4 pb-3">
          <TouchableOpacity onPress={() => router.back()}>
            <ChevronLeft size={24} color="#333" />
          </TouchableOpacity>
          <Text className="text-xl font-black text-gray-900">Menu Baru</Text>
          <View className="w-6" />
        </View>

        <ScrollView
          contentContainerStyle={{ padding: 16, paddingBottom: 40 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
            Nama Menu
          </Text>
          <TextInput
            className="w-full bg-white border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-4"
            placeholder="cth. Nasi Goreng"
            placeholderTextColor="#ccc"
            value={newName}
            onChangeText={setNewName}
          />

          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
            Harga Jual
          </Text>
          <TextInput
            className="w-full bg-white border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-4"
            placeholder="cth. 25000"
            placeholderTextColor="#ccc"
            keyboardType="numeric"
            value={newPriceInput}
            onChangeText={handleNewPriceChange}
          />

          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
            Kategori
          </Text>
          <CategoryPicker value={newCategory} onChange={setNewCategory} />

          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
            Mode HPP Awal
          </Text>
          <View className="flex-row bg-gray-200 rounded-2xl p-1 mb-4">
            <TouchableOpacity
              onPress={() => setNewCogsMode("ingredients")}
              className={`flex-1 py-2.5 rounded-xl items-center ${
                newCogsMode === "ingredients" ? "bg-white" : ""
              }`}
            >
              <Text
                className={`text-xs font-extrabold ${
                  newCogsMode === "ingredients" ? "text-gray-900" : "text-gray-400"
                }`}
              >
                Berdasarkan Bahan
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setNewCogsMode("manual")}
              className={`flex-1 py-2.5 rounded-xl items-center ${
                newCogsMode === "manual" ? "bg-white" : ""
              }`}
            >
              <Text
                className={`text-xs font-extrabold ${
                  newCogsMode === "manual" ? "text-gray-900" : "text-gray-400"
                }`}
              >
                Manual
              </Text>
            </TouchableOpacity>
          </View>
          <Text className="text-xs font-bold text-gray-400 mb-4">
            Bahan dapat ditambahkan setelah menu dibuat.
          </Text>

          {createError !== "" && (
            <View className="mb-3 bg-red-50 border border-red-100 rounded-2xl px-4 py-3">
              <Text className="text-xs font-bold text-red-500 text-center">{createError}</Text>
            </View>
          )}

          <TouchableOpacity
            onPress={handleCreateMenu}
            disabled={creating}
            className={`w-full rounded-2xl py-4 items-center shadow ${
              creating ? "bg-gray-400 shadow-gray-400/30" : "bg-green-400 shadow-green-600/30"
            }`}
          >
            {creating ? (
              <ActivityIndicator size="small" color="white" />
            ) : (
              <Text className="text-sm font-extrabold text-white">Buat Menu</Text>
            )}
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      {/* Header */}
      <View className="flex-row items-center justify-between px-5 pt-4 pb-3">
        <TouchableOpacity onPress={() => router.back()}>
          <ChevronLeft size={24} color="#333" />
        </TouchableOpacity>
        <Text className="text-xl font-black text-gray-900">
          {isSuperadmin ? "Edit Menu" : "Edit HPP"}
        </Text>
        <View className="w-6" />
      </View>

      {isDirty && (
        <View className="mx-4 mb-2 bg-amber-50 border border-amber-100 rounded-2xl px-4 py-2.5">
          <Text className="text-xs font-bold text-amber-600 text-center">
            Anda memiliki perubahan yang belum disimpan.
          </Text>
        </View>
      )}

      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: 120 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {isSuperadmin ? (
          <View className="bg-white rounded-2xl px-4 pt-4 pb-1 mb-4">
            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Nama Menu
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-4"
              placeholder="cth. Nasi Goreng"
              placeholderTextColor="#ccc"
              value={nameInput}
              onChangeText={handleNameChange}
            />

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Harga Jual
            </Text>
            <TextInput
              className="w-full bg-gray-50 border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-sm text-gray-900 mb-1"
              placeholder="cth. 25000"
              placeholderTextColor="#ccc"
              keyboardType="numeric"
              value={priceInput}
              onChangeText={handlePriceChange}
            />
            <Text className="text-[10px] font-bold text-gray-400 mb-4">
              Pesanan yang sudah tercatat tetap memakai harga lamanya.
            </Text>

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
              Kategori
            </Text>
            <CategoryPicker value={category} onChange={handleCategoryChange} />
          </View>
        ) : (
          <View className="bg-white rounded-2xl px-4 py-3 mb-4">
            <Text className="text-lg font-black text-gray-900">{menuName}</Text>
            <Text className="text-xs font-bold text-gray-400 mt-1">
              Harga jual: {formatRupiah(sellingPrice)}
            </Text>
          </View>
        )}

        <View className={`flex-row bg-gray-200 rounded-2xl p-1 mb-4 ${!isSuperadmin ? "opacity-60" : ""}`}>
          <TouchableOpacity
            onPress={() => handleSwitchMode("ingredients")}
            disabled={!isSuperadmin}
            className={`flex-1 py-2.5 rounded-xl items-center ${
              cogsMode === "ingredients" ? "bg-white" : ""
            }`}
          >
            <Text
              className={`text-xs font-extrabold ${
                cogsMode === "ingredients" ? "text-gray-900" : "text-gray-400"
              }`}
            >
              Berdasarkan Bahan
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => handleSwitchMode("manual")}
            disabled={!isSuperadmin}
            className={`flex-1 py-2.5 rounded-xl items-center ${
              cogsMode === "manual" ? "bg-white" : ""
            }`}
          >
            <Text
              className={`text-xs font-extrabold ${
                cogsMode === "manual" ? "text-gray-900" : "text-gray-400"
              }`}
            >
              Manual
            </Text>
          </TouchableOpacity>
        </View>

        {!isSuperadmin && (
          <Text className="text-[10px] font-bold text-gray-400 text-center -mt-3 mb-4">
            Hanya superadmin yang dapat mengubah mode HPP.
          </Text>
        )}

        {error !== "" && (
          <View className="mb-3 bg-red-50 border border-red-100 rounded-2xl px-4 py-3">
            <Text className="text-xs font-bold text-red-500 text-center">{error}</Text>
          </View>
        )}

        {cogsMode === "ingredients" ? (
          <View className="bg-yellow-100 rounded-3xl px-4 pt-4 pb-5">
            <Text className="text-[10px] font-extrabold text-gray-500 uppercase tracking-widest mb-3">
              Bahan
            </Text>

            {ingredients.length === 0 ? (
              <Text className="text-xs font-bold text-gray-400 py-4 text-center">
                Belum ada bahan yang ditambahkan.
              </Text>
            ) : (
              ingredients.map((row) => (
                <View
                  key={row.rowId}
                  className="flex-row items-center justify-between bg-white/70 rounded-xl px-3 py-2.5 mb-2"
                >
                  <View className="flex-1 mr-2">
                    <Text className="text-sm font-bold text-gray-800">{row.stockName}</Text>
                    <Text className="text-[10px] font-bold text-gray-400">
                      {formatRupiah(row.pricePerUnit)} / {row.unit}
                    </Text>
                  </View>

                  <TextInput
                    className="bg-white border-2 border-gray-100 rounded-lg px-2 py-1.5 font-bold text-sm text-gray-900 w-16 text-center mr-2"
                    keyboardType="numeric"
                    value={row.quantityText}
                    onChangeText={(t) => handleQuantityChange(row.rowId, t)}
                  />

                  <Text className="text-xs font-bold text-gray-500 w-10">{row.unit}</Text>

                  <TouchableOpacity
                    onPress={() => handleRemove(row)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    className="ml-2"
                  >
                    <Trash2 size={16} color="#ef4444" />
                  </TouchableOpacity>
                </View>
              ))
            )}

            <TouchableOpacity
              onPress={() => openPicker("stock")}
              className="flex-row items-center justify-center gap-2 bg-white/80 rounded-xl py-3 mt-2"
            >
              <Plus size={16} color="#78716c" />
              <Text className="text-xs font-extrabold text-gray-600">Tambah Bahan</Text>
            </TouchableOpacity>

            <View className="h-px bg-yellow-200 my-4" />

            <Text className="text-[10px] font-extrabold text-gray-500 uppercase tracking-widest mb-1">
              Bahan Non-stok
            </Text>
            <Text className="text-[10px] font-bold text-gray-400 mb-3">
              Bumbu, saus, minyak: dihitung per porsi, stoknya tidak dikurangi.
            </Text>

            {nonStockRows.length === 0 ? (
              <Text className="text-xs font-bold text-gray-400 py-2 text-center">
                Belum ada bahan non-stok.
              </Text>
            ) : (
              nonStockRows.map((row) => (
                <View
                  key={row.rowId}
                  className="flex-row items-center justify-between bg-white/70 rounded-xl px-3 py-2.5 mb-2"
                >
                  <View className="flex-1 mr-2">
                    <Text className="text-sm font-bold text-gray-800">{row.name}</Text>
                    <Text className="text-[10px] font-bold text-gray-400">
                      {formatRupiah(nonStockCostPerPortion(row.pricePerUnit, row.portionsPerUnit))} / porsi
                    </Text>
                  </View>

                  <TextInput
                    className="bg-white border-2 border-gray-100 rounded-lg px-2 py-1.5 font-bold text-sm text-gray-900 w-16 text-center mr-2"
                    keyboardType="numeric"
                    value={row.portionsText}
                    onChangeText={(t) => handlePortionsChange(row.rowId, t)}
                  />

                  <Text className="text-xs font-bold text-gray-500 w-10">porsi</Text>

                  <TouchableOpacity
                    onPress={() => handleRemoveNonStock(row)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    className="ml-2"
                  >
                    <Trash2 size={16} color="#ef4444" />
                  </TouchableOpacity>
                </View>
              ))
            )}

            <TouchableOpacity
              onPress={() => openPicker("nonstock")}
              className="flex-row items-center justify-center gap-2 bg-white/80 rounded-xl py-3 mt-2"
            >
              <Plus size={16} color="#78716c" />
              <Text className="text-xs font-extrabold text-gray-600">Tambah Bahan Non-stok</Text>
            </TouchableOpacity>

            <View className="h-px bg-yellow-200 my-4" />

            <View className="flex-row justify-between">
              <Text className="text-sm font-bold text-gray-600">Total HPP</Text>
              <Text className="text-base font-black text-gray-900">
                {formatRupiah(totalCogs)}
              </Text>
            </View>
          </View>
        ) : (
          <View className="bg-yellow-100 rounded-3xl px-4 pt-4 pb-5">
            <Text className="text-[10px] font-extrabold text-gray-500 uppercase tracking-widest mb-3">
              HPP Manual
            </Text>
            <Text className="text-xs font-bold text-gray-500 mb-3">
              Tidak ada bahan yang dilacak untuk mode ini — masukkan jumlah HPP secara langsung.
            </Text>
            <TextInput
              className={`bg-white border-2 border-gray-100 rounded-xl px-4 py-3 font-bold text-base text-gray-900 ${
                !isSuperadmin ? "opacity-60" : ""
              }`}
              placeholder="cth. 12000"
              placeholderTextColor="#ccc"
              keyboardType="numeric"
              value={manualCogsInput}
              onChangeText={handleManualCogsChange}
              editable={isSuperadmin}
            />
          </View>
        )}
      </ScrollView>

      {/* Save button */}
      <View className="absolute bottom-0 left-0 right-0 bg-gray-100 pt-3 pb-6 px-4">
        <TouchableOpacity
          onPress={handleSave}
          disabled={!isDirty || saving}
          className={`w-full rounded-2xl py-4 items-center shadow ${
            !isDirty || saving ? "bg-gray-400 shadow-gray-400/30" : "bg-green-400 shadow-green-600/30"
          }`}
        >
          {saving ? (
            <ActivityIndicator size="small" color="white" />
          ) : (
            <Text className="text-sm font-extrabold text-white">Simpan Perubahan</Text>
          )}
        </TouchableOpacity>
      </View>

      {/* Stock picker bottom sheet */}
      <BottomSheetModal
        ref={pickerRef}
        snapPoints={snapPoints}
        // Left on, the list's own length becomes one more stop above 92% and
        // the content is laid out for that one: at 92% its last 8% sat below
        // the bottom of the screen.
        enableDynamicSizing={false}
        enablePanDownToClose
        keyboardBehavior="extend"
        keyboardBlurBehavior="restore"
        backdropComponent={(props) => (
          <BottomSheetBackdrop {...props} disappearsOnIndex={-1} appearsOnIndex={0} opacity={0.4} />
        )}
      >
        <View className="flex-row items-center justify-between px-5 pb-3">
          <Text className="text-lg font-black text-gray-900">
            {pickerKind === "stock" ? "Tambah Bahan" : "Tambah Bahan Non-stok"}
          </Text>
          <TouchableOpacity onPress={closePicker}>
            <X size={22} color="#333" />
          </TouchableOpacity>
        </View>

        <View className="px-4 mb-2">
          <View className="flex-row items-center bg-gray-50 border-2 border-gray-100 rounded-2xl px-3 gap-2">
            <Search size={16} color="#aaa" />
            <SheetTextInput
              className="flex-1 py-2.5 font-bold text-sm text-gray-900"
              placeholder={pickerKind === "stock" ? "Cari stok..." : "Cari bahan non-stok..."}
              value={stockSearch}
              onChangeText={setStockSearch}
              placeholderTextColor="#ccc"
            />
          </View>
        </View>

        {/* Above the list, not under it. The sheet's content runs past the
            bottom of the screen on the web, so a panel placed after the list
            was out of view the moment it appeared. */}
        {selectedStock && (
          <View className="px-4 pb-3 mb-2 border-b border-gray-100">
            <Text className="text-xs font-bold text-gray-500 mb-2">
              {selectedStock.portionsPerUnit === undefined
                ? `Jumlah (${selectedStock.unit}) untuk ${selectedStock.name}`
                : `Porsi ${selectedStock.name} per menu (biasanya 1)`}
            </Text>
            <View className="flex-row items-center gap-3">
              {/* Keyed by the ingredient so that picking another one remounts
                  the field and autoFocus puts the cursor back in it. */}
              <SheetTextInput
                key={selectedStock.id}
                autoFocus
                className="flex-1 bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 font-bold text-sm text-gray-900"
                placeholder={
                  selectedStock.portionsPerUnit === undefined ? `cth. 2 ${selectedStock.unit}` : "cth. 1"
                }
                placeholderTextColor="#ccc"
                keyboardType="numeric"
                returnKeyType="done"
                value={newQuantity}
                onChangeText={(t) => setNewQuantity(sanitizeQuantity(t))}
                onSubmitEditing={handleAddIngredient}
              />
              <TouchableOpacity
                onPress={handleAddIngredient}
                className="bg-green-400 rounded-xl px-5 py-3"
              >
                <Text className="text-sm font-extrabold text-white">Tambah</Text>
              </TouchableOpacity>
            </View>
            {error !== "" && (
              <Text className="text-xs font-bold text-red-500 mt-2">{error}</Text>
            )}
          </View>
        )}

        <BottomSheetFlatList<StockOption>
          data={filteredStockOptions}
          keyExtractor={(s: StockOption) => s.id.toString()}
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 16 }}
          renderItem={({ item }: { item: StockOption }) => (
            <StockRow
              item={item}
              isAdded={alreadyAddedIds.has(item.id)}
              isSelected={selectedStock?.id === item.id}
              onPress={handleSelectStock}
            />
          )}
          ListEmptyComponent={
            <Text className="text-xs font-bold text-gray-400 text-center mt-8">
              {pickerKind === "stock" ? "Tidak ada item stok ditemukan." : "Tidak ada bahan non-stok ditemukan."}
            </Text>
          }
        />
      </BottomSheetModal>

      {/* ConfirmDialog rather than Alert.alert: Alert's button callbacks are a
          no-op on React Native Web, so on the web build this prompt could never
          be answered — the screen simply refused to leave. */}
      <ConfirmDialog
        visible={pendingLeaveAction !== null}
        title="Buang perubahan?"
        message="Anda memiliki perubahan yang belum disimpan. Jika keluar sekarang, perubahan akan hilang."
        confirmLabel="Buang"
        cancelLabel="Lanjut edit"
        destructive
        onConfirm={handleDiscardAndLeave}
        onCancel={() => setPendingLeaveAction(null)}
      />
    </SafeAreaView>
  );
}