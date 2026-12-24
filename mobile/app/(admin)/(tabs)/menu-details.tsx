// Admin and superadmin: the photo and description customers see for each menu
// on the table QR page. What is saved here shows there at once, with no
// website publish. Reached from HPP. See docs/architecture.md#table-qr-ordering.
import { useCallback, useMemo, useState } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  Modal,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Image } from "expo-image";
import { router, useFocusEffect } from "expo-router";
import { Camera, ChevronLeft, ImageOff, Search, X } from "lucide-react-native";
import { supabase } from "@/lib/supabase";
import { useAuth } from "../../../context/AuthContext";
import {
  DESCRIPTION_MAX,
  NOTHING_STORED,
  ownPhoto,
  ownText,
  photoOf,
  removePhoto,
  restorePhoto,
  saveDescription,
  savePhoto,
  StoredDetails,
  textOf,
} from "../../../lib/menuDetails";
import { pickMenuPhoto } from "../../../lib/menuPhoto";
import { PhotoError, PreparedPhoto } from "../../../lib/menuPhoto.types";

type MenuRow = { id: number; name: string; category: string; stored: StoredDetails };

type Filter = "all" | "no-photo" | "no-text";
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "Semua" },
  { key: "no-photo", label: "Belum ada foto" },
  { key: "no-text", label: "Belum ada deskripsi" },
];

/** What Simpan will do with the photo. Null: leave it. */
type PhotoChange = { kind: "new"; photo: PreparedPhoto } | { kind: "remove" } | { kind: "restore" } | null;

function Editor({ menu, onClose, onSaved }: { menu: MenuRow; onClose: () => void; onSaved: () => void }) {
  const [change, setChange] = useState<PhotoChange>(null);
  const savedText = textOf(menu.id, menu.stored);
  const [text, setText] = useState(savedText);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const own = ownPhoto(menu.id);
  const shown =
    change?.kind === "new"
      ? change.photo.preview
      : change?.kind === "remove"
      ? null
      : change?.kind === "restore"
      ? own?.large ?? null
      : photoOf(menu.id, menu.stored)?.large ?? null;
  // Only once it was changed: the photo that came with the page.
  const canRestore = own !== null && change?.kind !== "restore" && (menu.stored.photo !== null || change !== null);
  const textChanged = text.trim() !== savedText;
  const dirty = change !== null || textChanged;

  const choose = async () => {
    setError(null);
    try {
      const photo = await pickMenuPhoto();
      if (photo) setChange({ kind: "new", photo });
    } catch (e) {
      setError(e instanceof PhotoError ? e.message : "Foto tidak bisa dibuka. Silakan coba lagi.");
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      if (change) {
        const result =
          change.kind === "new"
            ? await savePhoto(menu.id, change.photo)
            : change.kind === "remove"
            ? await removePhoto(menu.id)
            : await restorePhoto(menu.id);
        if (result.error) return setError(result.error);
        // Saved: a retry for the text below must not upload it again.
        setChange(null);
      }
      if (textChanged) {
        const result = await saveDescription(menu.id, text);
        if (result.error) {
          return setError(change ? `Foto sudah tersimpan, deskripsi belum. ${result.error}` : result.error);
        }
      }
      onSaved();
    } catch (e) {
      console.error("Failed to save menu details:", e);
      setError("Terjadi kesalahan. Periksa koneksi Anda.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} className="flex-1">
        <View className="flex-1 bg-black/40 items-center justify-center px-4">
          <View className="w-full max-w-md bg-white rounded-3xl px-5 py-5 shadow-xl" style={{ maxHeight: "92%" }}>
            <View className="flex-row items-center justify-between gap-3 mb-3">
              <Text className="flex-1 text-lg font-black text-gray-900">{menu.name}</Text>
              <TouchableOpacity onPress={onClose} disabled={saving} hitSlop={8} accessibilityLabel="Tutup">
                <X size={22} color="#6b7280" />
              </TouchableOpacity>
            </View>

            <ScrollView keyboardShouldPersistTaps="handled">
              <View
                className="self-center w-full bg-gray-100 rounded-2xl overflow-hidden items-center justify-center"
                style={{ aspectRatio: 1, maxWidth: 300 }}
              >
                {shown ? (
                  <Image source={shown} style={{ width: "100%", height: "100%" }} contentFit="cover" />
                ) : (
                  <View className="items-center gap-2">
                    <ImageOff size={32} color="#9ca3af" />
                    <Text className="text-xs font-bold text-gray-400">Tanpa foto</Text>
                  </View>
                )}
              </View>
              {change?.kind === "new" && (
                <Text className="text-xs font-bold text-blue-600 text-center mt-2">
                  Beginilah foto akan terlihat. Ketuk Simpan untuk memakainya.
                </Text>
              )}

              <View className="flex-row gap-2 mt-3">
                <TouchableOpacity
                  onPress={choose}
                  disabled={saving}
                  className="flex-[2] flex-row items-center justify-center gap-2 bg-blue-50 rounded-xl py-3"
                >
                  <Camera size={16} color="#1d4ed8" />
                  <Text className="text-sm font-extrabold text-blue-700">{shown ? "Ganti foto" : "Pilih foto"}</Text>
                </TouchableOpacity>
                {shown && (
                  <TouchableOpacity
                    onPress={() => setChange({ kind: "remove" })}
                    disabled={saving}
                    className="flex-1 items-center justify-center border-2 border-red-100 rounded-xl py-3"
                  >
                    <Text className="text-sm font-extrabold text-red-500">Hapus foto</Text>
                  </TouchableOpacity>
                )}
              </View>
              <View className="flex-row flex-wrap gap-x-4">
                {canRestore && (
                  <TouchableOpacity onPress={() => setChange({ kind: "restore" })} disabled={saving} className="py-2">
                    <Text className="text-xs font-extrabold text-blue-500">Pakai foto awal</Text>
                  </TouchableOpacity>
                )}
                {change !== null && (
                  <TouchableOpacity onPress={() => setChange(null)} disabled={saving} className="py-2">
                    <Text className="text-xs font-extrabold text-gray-500">Batalkan perubahan foto</Text>
                  </TouchableOpacity>
                )}
              </View>

              <View className="flex-row items-center justify-between mt-3 mb-1">
                <Text className="text-xs font-extrabold text-gray-500">Deskripsi</Text>
                <Text className="text-xs font-bold text-gray-400">
                  {text.length}/{DESCRIPTION_MAX}
                </Text>
              </View>
              <TextInput
                value={text}
                onChangeText={setText}
                editable={!saving}
                multiline
                maxLength={DESCRIPTION_MAX}
                placeholder="Isi dan rasanya, dalam satu atau dua kalimat"
                placeholderTextColor="#9ca3af"
                textAlignVertical="top"
                className="bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2.5 text-sm font-bold text-gray-900"
                style={{ minHeight: 96 }}
              />
              {ownText(menu.id) !== "" && text.trim() !== ownText(menu.id) && (
                <TouchableOpacity onPress={() => setText(ownText(menu.id))} disabled={saving} className="py-2 self-start">
                  <Text className="text-xs font-extrabold text-blue-500">Pakai deskripsi awal</Text>
                </TouchableOpacity>
              )}

              {error && (
                <View className="mt-3 bg-red-50 rounded-xl px-3 py-2">
                  <Text className="text-xs font-bold text-red-600">{error}</Text>
                </View>
              )}
            </ScrollView>

            <View className="flex-row gap-3 mt-4">
              <TouchableOpacity
                onPress={onClose}
                disabled={saving}
                className="flex-1 border-2 border-gray-100 rounded-2xl py-3 items-center"
              >
                <Text className="text-sm font-extrabold text-gray-500">Batal</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={save}
                disabled={saving || !dirty}
                className={`flex-[2] bg-green-500 rounded-2xl py-3 items-center ${saving || !dirty ? "opacity-40" : ""}`}
              >
                {saving ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text className="text-sm font-extrabold text-white">Simpan</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

export default function MenuDetailsScreen() {
  const { profile } = useAuth();
  const allowed = profile?.role === "admin" || profile?.role === "superadmin";

  const [menus, setMenus] = useState<MenuRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<MenuRow | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const [menuResult, detailResult] = await Promise.all([
        supabase.from("menus").select("id, name, category").eq("is_active", true).order("name"),
        supabase.from("menu_details").select("menu_id, description, photo"),
      ]);
      // Both or neither: without the details, a photo set earlier would look
      // missing, and saving over it would be a mistake.
      if (menuResult.error || detailResult.error) {
        console.error("Failed to fetch menu details:", (menuResult.error ?? detailResult.error)?.message);
        setError("Gagal memuat menu. Periksa koneksi Anda.");
        return;
      }
      const stored = new Map((detailResult.data ?? []).map((d) => [d.menu_id as number, d as StoredDetails]));
      setMenus(
        (menuResult.data ?? []).map((m) => ({
          id: m.id,
          name: m.name,
          category: m.category,
          stored: stored.get(m.id) ?? NOTHING_STORED,
        }))
      );
      setError(null);
    } catch (e) {
      console.error("Failed to fetch menu details:", e);
      setError("Gagal memuat menu. Periksa koneksi Anda.");
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) fetchData();
    }, [allowed, fetchData])
  );

  const filtered = useMemo(() => {
    const typed = search.trim().toLowerCase();
    return menus.filter(
      (m) =>
        (m.name.toLowerCase().includes(typed) || m.category.toLowerCase().includes(typed)) &&
        (filter === "all" ||
          (filter === "no-photo" ? !photoOf(m.id, m.stored) : textOf(m.id, m.stored) === ""))
    );
  }, [menus, search, filter]);

  if (!allowed) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100 items-center justify-center">
        <Text className="text-sm font-bold text-gray-400">Halaman ini khusus admin.</Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <View className="w-full self-center flex-1" style={{ maxWidth: 720 }}>
        <View className="flex-row items-center gap-2 px-5 pt-4 pb-1">
          <TouchableOpacity
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/(admin)/(tabs)/cogs"))}
            hitSlop={8}
            accessibilityLabel="Kembali"
          >
            <ChevronLeft size={24} color="#111" />
          </TouchableOpacity>
          <Text className="text-2xl font-black text-gray-900">Foto & deskripsi</Text>
        </View>
        <Text className="text-xs font-bold text-gray-500 px-5 pb-3">
          Yang dilihat pelanggan di halaman QR meja. Ketuk menu untuk mengubahnya.
        </Text>

        {(error || notice) && (
          <TouchableOpacity
            onPress={() => {
              if (error) fetchData();
              setNotice(null);
            }}
            className={`mx-4 mb-2 rounded-2xl px-4 py-3 ${error ? "bg-red-50" : "bg-green-50"}`}
          >
            <Text className={`text-xs font-bold ${error ? "text-red-600" : "text-green-700"}`}>
              {error ? `${error} Ketuk untuk mencoba lagi.` : notice}
            </Text>
          </TouchableOpacity>
        )}

        <View className="px-4 mb-2">
          <View className="flex-row items-center bg-white border-2 border-gray-100 rounded-2xl px-3 gap-2">
            <Search size={16} color="#9ca3af" />
            <TextInput
              className="flex-1 py-2.5 font-bold text-sm text-gray-900"
              placeholder="Cari menu"
              value={search}
              onChangeText={setSearch}
              placeholderTextColor="#9ca3af"
            />
            {search.length > 0 && (
              <TouchableOpacity onPress={() => setSearch("")} accessibilityLabel="Hapus pencarian">
                <X size={16} color="#9ca3af" />
              </TouchableOpacity>
            )}
          </View>
        </View>

        <View className="flex-row flex-wrap gap-2 px-4 mb-3">
          {FILTERS.map((f) => (
            <TouchableOpacity
              key={f.key}
              onPress={() => setFilter(f.key)}
              className={`px-3 py-2 rounded-xl ${filter === f.key ? "bg-blue-500" : "bg-white"}`}
            >
              <Text className={`text-xs font-extrabold ${filter === f.key ? "text-white" : "text-gray-500"}`}>
                {f.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {loading ? (
          <View className="flex-1 items-center justify-center">
            <ActivityIndicator size="large" color="#3a7bd5" />
          </View>
        ) : (
          <FlatList
            data={filtered}
            keyExtractor={(m) => String(m.id)}
            initialNumToRender={12}
            windowSize={7}
            contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 }}
            renderItem={({ item }) => {
              const photo = photoOf(item.id, item.stored);
              const about = textOf(item.id, item.stored);
              return (
                <TouchableOpacity
                  onPress={() => {
                    setNotice(null);
                    setEditing(item);
                  }}
                  className="flex-row items-center gap-3 bg-white rounded-2xl p-3 mb-2"
                >
                  {photo ? (
                    <Image source={photo.small} style={{ width: 60, height: 60, borderRadius: 12 }} contentFit="cover" />
                  ) : (
                    <View className="w-[60px] h-[60px] rounded-xl bg-gray-100 items-center justify-center">
                      <ImageOff size={20} color="#9ca3af" />
                    </View>
                  )}
                  <View className="flex-1">
                    <Text className="text-sm font-black text-gray-900">{item.name}</Text>
                    <Text className="text-[11px] font-bold text-gray-400">{item.category}</Text>
                    <Text
                      numberOfLines={2}
                      className={`text-xs font-bold mt-0.5 ${about ? "text-gray-500" : "text-amber-700"}`}
                    >
                      {about || "Belum ada deskripsi"}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            }}
            ListEmptyComponent={
              error ? null : (
                <View className="items-center mt-16">
                  <Text className="text-gray-400 font-bold text-sm">
                    {menus.length === 0 ? "Belum ada menu." : "Tidak ada menu yang cocok."}
                  </Text>
                </View>
              )
            }
          />
        )}
      </View>

      {editing && (
        <Editor
          key={editing.id}
          menu={editing}
          onClose={() => {
            setEditing(null);
            // The photo may be saved while the text was not.
            fetchData();
          }}
          onSaved={() => {
            setEditing(null);
            setNotice(`${editing.name} tersimpan. Pelanggan melihatnya saat membuka atau memuat ulang halaman QR.`);
            fetchData();
          }}
        />
      )}
    </SafeAreaView>
  );
}
