import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Linking,
  Share,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import { ChevronLeft, MessageCircle, Share2, Star } from "lucide-react-native";
import { useAuth } from "../../../context/AuthContext";
import { supabase } from "../../../lib/supabase";
import ConfirmDialog from "@/components/ConfirmDialog";
import { parseBirthday } from "@/components/member/RegisterMemberSheet";
import { BENEFIT_LABEL } from "../../../lib/memberBenefits";
import {
  deletePromo,
  eraseMember,
  fetchMemberDirectory,
  fetchMemberHistory,
  fetchPromoExport,
  fetchPromos,
  formatPhone,
  promoCsv,
  saveMemberSettings,
  savePromo,
  updateMember,
  useMemberSettings,
  waLink,
} from "../../../lib/members";
import { todayJakarta } from "../../../lib/jakartaDate";
import type { MemberHistory, MemberListRow, MemberPromo, MemberSettings } from "../../../types/member";

type Filter = "active" | "expiring" | "expired" | "pending" | "consent" | null;

const FILTERS: { key: Filter; label: string }[] = [
  { key: null, label: "Semua" },
  { key: "active", label: "Aktif" },
  { key: "expiring", label: "Segera berakhir" },
  { key: "expired", label: "Berakhir" },
  { key: "pending", label: "Belum aktif" },
  { key: "consent", label: "Setuju promo" },
];

function rupiah(n: number): string {
  return "Rp " + Math.round(n).toLocaleString("id-ID");
}

function dateLabel(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Jakarta",
  });
}

/** "1990-12-31" → "31-12-1990", the way the birthday field takes it. */
function birthdayInput(iso: string | null): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}

const STATUS_STYLE: Record<MemberListRow["status"], { box: string; text: string; label: string }> = {
  active: { box: "bg-green-100", text: "text-green-700", label: "Aktif" },
  expired: { box: "bg-red-100", text: "text-red-600", label: "Berakhir" },
  pending: { box: "bg-amber-100", text: "text-amber-700", label: "Belum aktif" },
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View className="bg-white rounded-3xl px-5 py-4 mb-4">
      <Text className="text-sm font-extrabold text-gray-900 mb-3">{title}</Text>
      {children}
    </View>
  );
}

// ─── One member, expanded ────────────────────────────────────────────────────

function MemberDetail({
  member,
  isSuperadmin,
  onChanged,
}: {
  member: MemberListRow;
  isSuperadmin: boolean;
  onChanged: () => void;
}) {
  const [history, setHistory] = useState<MemberHistory | null>(null);
  const [error, setError] = useState("");
  const [birthday, setBirthday] = useState(birthdayInput(member.birthday));
  const [confirmErase, setConfirmErase] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchMemberHistory(member.id).then(({ data, error: e }) => {
      if (e) setError(e);
      else setHistory(data);
    });
  }, [member.id]);

  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError("");
    const e = await action();
    setBusy(false);
    if (e) setError(e);
    else onChanged();
  };

  // A cashier or admin may set a birthday that is missing; changing one that
  // is already there is the superadmin's call (the database enforces it).
  const canEditBirthday = isSuperadmin || !member.birthday;

  return (
    <View className="pt-3 mt-2 border-t border-gray-100">
      <View className="flex-row flex-wrap gap-2 mb-3">
        <TouchableOpacity
          onPress={() => Linking.openURL(waLink(member.phone))}
          className="flex-row items-center gap-1.5 bg-green-50 border-2 border-green-200 rounded-xl px-3 py-1.5"
        >
          <MessageCircle size={13} color="#16a34a" />
          <Text className="text-xs font-extrabold text-green-700">WhatsApp</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => run(() => updateMember({ memberId: member.id, consent: !member.promo_consent }))}
          disabled={busy}
          className="bg-gray-50 border-2 border-gray-200 rounded-xl px-3 py-1.5"
        >
          <Text className="text-xs font-extrabold text-gray-600">
            {member.promo_consent ? "Cabut persetujuan promo" : "Catat setuju promo"}
          </Text>
        </TouchableOpacity>
      </View>

      {canEditBirthday && (
        <View className="flex-row items-center gap-2 mb-3">
          <TextInput
            className="flex-1 bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900"
            placeholder="Tanggal lahir 31-12-1990"
            placeholderTextColor="#bbb"
            value={birthday}
            onChangeText={setBirthday}
          />
          <TouchableOpacity
            disabled={busy}
            onPress={() => {
              const parsed = parseBirthday(birthday);
              if (!parsed) return setError("Tulis tanggal lahir seperti 31-12-1990");
              run(() => updateMember({ memberId: member.id, birthday: parsed }));
            }}
            className="bg-gray-900 rounded-xl px-3 py-2"
          >
            <Text className="text-xs font-extrabold text-white">Simpan</Text>
          </TouchableOpacity>
        </View>
      )}

      {!history ? (
        !error && <ActivityIndicator size="small" color="#7c3aed" />
      ) : (
        <>
          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
            Membership
          </Text>
          {history.periods.length === 0 && (
            <Text className="text-xs font-bold text-gray-400 mb-2">Belum ada pembelian member yang lunas.</Text>
          )}
          {history.periods.map((p) => (
            <Text key={p.order_id} className="text-xs font-bold text-gray-600 mb-0.5">
              {dateLabel(p.starts_at)} – {dateLabel(p.ends_at)} · pesanan #{p.daily_number ?? p.order_id}
            </Text>
          ))}

          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mt-3 mb-1">
            Stempel ({history.stamps.length})
          </Text>
          {history.stamps.slice(0, 12).map((s) => (
            <Text key={s.order_id} className="text-xs font-bold text-gray-600 mb-0.5">
              {dateLabel(s.earned_at)} · {rupiah(s.order_total)} · #{s.daily_number ?? s.order_id}
            </Text>
          ))}

          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mt-3 mb-1">
            Benefit dipakai ({history.redemptions.length})
          </Text>
          {history.redemptions.map((r, idx) => (
            <Text key={idx} className="text-xs font-bold text-gray-600 mb-0.5">
              {dateLabel(r.created_at)} · {BENEFIT_LABEL[r.kind]} · {r.item_name} −{rupiah(r.amount)}
              {r.order_status === "unpaid" ? " (pesanan belum lunas)" : ""}
            </Text>
          ))}
        </>
      )}

      {isSuperadmin && (
        <TouchableOpacity onPress={() => setConfirmErase(true)} className="self-start mt-3">
          <Text className="text-xs font-extrabold text-red-500">Hapus data pribadi member…</Text>
        </TouchableOpacity>
      )}

      {!!error && <Text className="text-xs font-bold text-red-500 mt-2">{error}</Text>}

      <ConfirmDialog
        visible={confirmErase}
        title="Hapus data pribadi?"
        message={`Nama, nomor WhatsApp dan tanggal lahir ${member.name} dihapus permanen (permintaan sesuai UU PDP). Riwayat stempel dan benefit tetap ada tanpa identitas, jadi laporan tidak berubah. Tidak bisa dibatalkan.`}
        confirmLabel="Hapus"
        cancelLabel="Batal"
        onConfirm={() => {
          setConfirmErase(false);
          run(() => eraseMember(member.id));
        }}
        onCancel={() => setConfirmErase(false)}
      />
    </View>
  );
}

// ─── Promo of the month ──────────────────────────────────────────────────────

function PromoEditor() {
  const thisMonth = todayJakarta().slice(0, 7) + "-01";
  const [promos, setPromos] = useState<MemberPromo[]>([]);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    const { data, error } = await fetchPromos();
    if (error || !data) return setMessage(error ?? "Gagal memuat promo.");
    setPromos(data);
    const current = data.find((p) => p.month === thisMonth);
    setTitle(current?.title ?? "");
    setDescription(current?.description ?? "");
  }, [thisMonth]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    if (!title.trim()) return setMessage("Judul promo wajib diisi");
    const e = await savePromo(thisMonth, title, description);
    setMessage(e ?? "Tersimpan. Kasir melihatnya di panel member.");
    if (!e) load();
  };

  const current = promos.find((p) => p.month === thisMonth);
  const monthName = new Date(thisMonth + "T00:00:00Z").toLocaleDateString("id-ID", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

  return (
    <Section title={`Promo member — ${monthName}`}>
      <TextInput
        className="bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900 mb-2"
        placeholder="Judul, mis. Diskon 20% semua pastry"
        placeholderTextColor="#bbb"
        value={title}
        onChangeText={setTitle}
      />
      <TextInput
        className="bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900 mb-2"
        placeholder="Keterangan dan syarat (opsional)"
        placeholderTextColor="#bbb"
        value={description}
        onChangeText={setDescription}
        multiline
      />
      <View className="flex-row gap-2">
        <TouchableOpacity onPress={save} className="bg-violet-600 rounded-xl px-4 py-2">
          <Text className="text-xs font-extrabold text-white">Simpan promo</Text>
        </TouchableOpacity>
        {current && (
          <TouchableOpacity
            onPress={async () => {
              const e = await deletePromo(current.id);
              setMessage(e ?? "Promo bulan ini dihapus.");
              if (!e) load();
            }}
            className="border-2 border-gray-200 rounded-xl px-4 py-2"
          >
            <Text className="text-xs font-extrabold text-gray-500">Hapus</Text>
          </TouchableOpacity>
        )}
      </View>
      {!!message && <Text className="text-xs font-bold text-gray-500 mt-2">{message}</Text>}
      {promos.filter((p) => p.month !== thisMonth).length > 0 && (
        <View className="mt-3">
          <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">
            Sebelumnya
          </Text>
          {promos
            .filter((p) => p.month !== thisMonth)
            .slice(0, 6)
            .map((p) => (
              <Text key={p.id} className="text-xs font-bold text-gray-500 mb-0.5">
                {p.month.slice(0, 7)} · {p.title}
              </Text>
            ))}
        </View>
      )}
    </Section>
  );
}

// ─── Settings (superadmin) ───────────────────────────────────────────────────

function SettingsEditor({ settings, onSaved }: { settings: MemberSettings; onSaved: () => void }) {
  const { session } = useAuth();
  // Read here rather than from OrderContext: that provider only wraps the
  // cashier screens, so on an admin screen its menu is undefined.
  const [menu, setMenu] = useState<{ id: number; name: string; category: string; price: number }[]>([]);
  useEffect(() => {
    let cancelled = false;
    supabase
      .from("menus")
      .select("id, name, category, price")
      .eq("is_active", true)
      .order("name")
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) console.error("Failed to load menus:", error.message);
        else setMenu(data ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const [draft, setDraft] = useState({
    reward_cap: String(settings.reward_cap),
    stamps_per_reward: String(settings.stamps_per_reward),
    stamp_min_total: String(settings.stamp_min_total),
    tumbler_discount: String(settings.tumbler_discount),
    birthday_window_days: String(settings.birthday_window_days),
  });
  const [menuId, setMenuId] = useState<number | null>(settings.membership_menu_id);
  const [pickMenu, setPickMenu] = useState(false);
  const [message, setMessage] = useState("");

  const field = (key: keyof typeof draft, label: string) => (
    <View className="flex-row items-center justify-between mb-2">
      <Text className="text-xs font-bold text-gray-600 flex-1 pr-2">{label}</Text>
      <TextInput
        className="w-28 bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-1.5 font-bold text-sm text-gray-900 text-right"
        keyboardType="numeric"
        value={draft[key]}
        onChangeText={(t) => setDraft((d) => ({ ...d, [key]: t.replace(/[^0-9]/g, "") }))}
      />
    </View>
  );

  const save = async () => {
    const n = (v: string) => parseInt(v, 10);
    const patch = {
      reward_cap: n(draft.reward_cap),
      stamps_per_reward: n(draft.stamps_per_reward),
      stamp_min_total: n(draft.stamp_min_total),
      tumbler_discount: n(draft.tumbler_discount),
      birthday_window_days: n(draft.birthday_window_days),
      membership_menu_id: menuId,
    };
    if (Object.values(patch).some((v) => typeof v === "number" && Number.isNaN(v))) {
      return setMessage("Semua angka wajib diisi");
    }
    if (patch.stamps_per_reward < 1) return setMessage("Stempel per reward minimal 1");
    const e = await saveMemberSettings(patch, session?.user.id);
    setMessage(e ?? "Pengaturan tersimpan.");
    if (!e) onSaved();
  };

  const chosen = menu.find((m) => m.id === menuId);

  return (
    <Section title="Pengaturan member (superadmin)">
      {field("reward_cap", "Batas reward & hadiah ulang tahun (Rp)")}
      {field("stamps_per_reward", "Stempel per reward")}
      {field("stamp_min_total", "Stempel jika total pesanan di atas (Rp)")}
      {field("tumbler_discount", "Diskon bawa tumbler (Rp)")}
      {field("birthday_window_days", "Periode ulang tahun (± hari)")}

      <View className="flex-row items-center justify-between mb-2">
        <Text className="text-xs font-bold text-gray-600 flex-1 pr-2">Menu “Member Baru”</Text>
        <TouchableOpacity onPress={() => setPickMenu((p) => !p)} className="border-2 border-gray-200 rounded-xl px-3 py-1.5">
          <Text className="text-xs font-extrabold text-gray-700">
            {chosen ? `${chosen.name} · ${rupiah(chosen.price)}` : menuId ? `Menu #${menuId}` : "Pilih menu"}
          </Text>
        </TouchableOpacity>
      </View>
      {pickMenu && (
        <View className="bg-gray-50 rounded-xl p-2 mb-2" style={{ maxHeight: 220 }}>
          <ScrollView nestedScrollEnabled>
            {menu.map((m) => (
              <TouchableOpacity
                key={m.id}
                onPress={() => {
                  setMenuId(m.id);
                  setPickMenu(false);
                }}
                className="py-1.5 px-2"
              >
                <Text className={`text-xs font-bold ${m.id === menuId ? "text-violet-700" : "text-gray-700"}`}>
                  {m.name} · {m.category} · {rupiah(m.price)}
                </Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
      )}

      <Text className="text-[11px] font-bold text-gray-400 mb-3">
        Tumbler & minuman paket: {settings.drink_categories.join(", ")}. Reward & ulang tahun:{" "}
        {settings.reward_categories.join(", ")}.
      </Text>

      <TouchableOpacity onPress={save} className="bg-gray-900 rounded-xl px-4 py-2 self-start">
        <Text className="text-xs font-extrabold text-white">Simpan pengaturan</Text>
      </TouchableOpacity>
      {!!message && <Text className="text-xs font-bold text-gray-500 mt-2">{message}</Text>}
    </Section>
  );
}

// ─── Screen ──────────────────────────────────────────────────────────────────

export default function MembersScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";
  const { settings, reload: reloadSettings } = useMemberSettings();

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>(null);
  const [rows, setRows] = useState<MemberListRow[] | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [exportMessage, setExportMessage] = useState("");

  const load = useCallback(async () => {
    const { data, error: e } = await fetchMemberDirectory(search, filter);
    if (e) {
      setError(e);
      setRows([]);
      return;
    }
    setError("");
    setRows(data);
  }, [search, filter]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  const exportConsenting = async () => {
    const { data, error: e } = await fetchPromoExport();
    if (e || !data) return setExportMessage(e ?? "Gagal mengekspor.");
    if (data.length === 0) return setExportMessage("Belum ada member yang setuju menerima promo.");
    await Share.share({ message: promoCsv(data), title: "member-promo.csv" }).catch(() => {});
    setExportMessage(`${data.length} member diekspor. Simpan hanya selama dibutuhkan.`);
  };

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <View className="flex-row items-center justify-between px-5 pt-4 pb-3">
        <TouchableOpacity onPress={() => router.back()}>
          <ChevronLeft size={24} color="#333" />
        </TouchableOpacity>
        <View className="flex-row items-center gap-2">
          <Star size={18} color="#7c3aed" />
          <Text className="text-xl font-black text-gray-900">Member</Text>
        </View>
        <View className="w-6" />
      </View>

      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: 80, width: "100%", maxWidth: 720, alignSelf: "center" }}
        keyboardShouldPersistTaps="handled"
      >
        {settings && settings.membership_menu_id == null && (
          <View className="bg-amber-50 border-2 border-amber-200 rounded-2xl px-4 py-3 mb-4">
            <Text className="text-xs font-bold text-amber-800">
              Menu “Member Baru” belum dipilih. Superadmin: buat menu Member Baru (resep: 1 tumbler), lalu pilih
              di Pengaturan member di bawah. Tanpa itu, pembelian member tidak mengaktifkan membership.
            </Text>
          </View>
        )}

        <TextInput
          className="bg-white border-2 border-gray-100 rounded-xl px-4 py-2.5 font-bold text-sm text-gray-900 mb-3"
          placeholder="Cari nama atau nomor"
          placeholderTextColor="#bbb"
          value={search}
          onChangeText={setSearch}
          onSubmitEditing={load}
          returnKeyType="search"
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} className="mb-3">
          <View className="flex-row gap-2">
            {FILTERS.map((f) => (
              <TouchableOpacity
                key={f.label}
                onPress={() => setFilter(f.key)}
                className={`rounded-xl px-3 py-1.5 border-2 ${
                  filter === f.key ? "bg-gray-900 border-gray-900" : "bg-white border-gray-100"
                }`}
              >
                <Text className={`text-xs font-extrabold ${filter === f.key ? "text-white" : "text-gray-600"}`}>
                  {f.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </ScrollView>

        <Section title={rows ? `${rows.length} member` : "Member"}>
          {!rows ? (
            <ActivityIndicator size="small" color="#7c3aed" />
          ) : rows.length === 0 ? (
            <Text className="text-xs font-bold text-gray-400">{error || "Tidak ada member."}</Text>
          ) : (
            rows.map((m) => {
              const st = STATUS_STYLE[m.status];
              return (
                <View key={m.id} className="py-2.5 border-b border-gray-50">
                  <TouchableOpacity onPress={() => setOpen(open === m.id ? null : m.id)} activeOpacity={0.7}>
                    <View className="flex-row items-center justify-between">
                      <View className="flex-1 pr-2">
                        <Text className="text-sm font-extrabold text-gray-900">{m.name}</Text>
                        <Text className="text-xs font-bold text-gray-400">
                          {formatPhone(m.phone)} · {m.stamps} stempel
                          {m.promo_consent ? " · promo ✓" : ""}
                        </Text>
                      </View>
                      <View className="items-end">
                        <View className={`rounded-full px-2.5 py-0.5 ${st.box}`}>
                          <Text className={`text-[11px] font-extrabold ${st.text}`}>{st.label}</Text>
                        </View>
                        {m.expires_at && (
                          <Text className="text-[11px] font-bold text-gray-400 mt-0.5">s/d {dateLabel(m.expires_at)}</Text>
                        )}
                      </View>
                    </View>
                  </TouchableOpacity>
                  {open === m.id && <MemberDetail member={m} isSuperadmin={isSuperadmin} onChanged={load} />}
                </View>
              );
            })
          )}
        </Section>

        <Section title="Pesan promo">
          <Text className="text-xs font-bold text-gray-500 mb-3">
            Ekspor nomor member yang setuju menerima promo (CSV), untuk daftar siaran WhatsApp Business atau dikirim
            satu per satu lewat tombol WhatsApp di tiap member. Member yang tidak setuju tidak ikut terekspor.
          </Text>
          <TouchableOpacity
            onPress={exportConsenting}
            className="flex-row items-center gap-2 bg-green-600 rounded-xl px-4 py-2 self-start"
          >
            <Share2 size={14} color="white" />
            <Text className="text-xs font-extrabold text-white">Ekspor member setuju promo</Text>
          </TouchableOpacity>
          {!!exportMessage && <Text className="text-xs font-bold text-gray-500 mt-2">{exportMessage}</Text>}
        </Section>

        <PromoEditor />

        {isSuperadmin && settings && <SettingsEditor settings={settings} onSaved={reloadSettings} />}
      </ScrollView>
    </SafeAreaView>
  );
}
