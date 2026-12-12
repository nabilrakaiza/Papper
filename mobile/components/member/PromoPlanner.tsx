import { useCallback, useEffect, useMemo, useState } from "react";
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator } from "react-native";
import { CalendarClock, Lock, Megaphone, Plus, X } from "lucide-react-native";
import ConfirmDialog from "../ConfirmDialog";
import { supabase } from "../../lib/supabase";
import { createPromo, deletePromo, endPromo, fetchPromoLog, updatePromo } from "../../lib/members";
import {
  DISCOUNT_TYPES,
  PROMO_DAYS,
  discountLabel,
  limitsLabel,
  monthLabel,
  scopeLabel,
  windowLabel,
} from "../../lib/memberPromos";
import { addMonths, startOfMonth, todayJakarta, formatJakartaDateTime } from "../../lib/jakartaDate";
import type { MemberPromo, PromoDiscountType, PromoDraft } from "../../types/member";

type MenuRow = { id: number; name: string; category: string; price: number };

function rupiah(n: number): string {
  return "Rp " + Math.round(n).toLocaleString("id-ID");
}

/** The form's text state. Empty limit fields mean "no limit". */
type FormState = {
  id: number | null;
  month: string;
  title: string;
  description: string;
  type: PromoDiscountType;
  value: string;
  menuIds: number[];
  categories: string[];
  perMember: string;
  perOrder: string;
  minSpend: string;
  days: number[];
  timeFrom: string;
  timeTo: string;
};

function emptyForm(month: string): FormState {
  return {
    id: null,
    month,
    title: "",
    description: "",
    type: "percent",
    value: "",
    menuIds: [],
    categories: [],
    perMember: "",
    perOrder: "",
    minSpend: "",
    days: [],
    timeFrom: "",
    timeTo: "",
  };
}

function formFrom(p: MemberPromo): FormState {
  return {
    id: p.id,
    month: p.month,
    title: p.title,
    description: p.description ?? "",
    type: p.discount_type ?? "percent",
    value: p.discount_value != null ? String(p.discount_value) : "",
    menuIds: p.menu_ids,
    categories: p.categories,
    perMember: p.per_member_limit ? String(p.per_member_limit) : "",
    perOrder: p.per_order_limit ? String(p.per_order_limit) : "",
    minSpend: p.min_spend ? String(p.min_spend) : "",
    days: p.days ?? [],
    timeFrom: p.time_from ?? "",
    timeTo: p.time_to ?? "",
  };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/** Checks the form the way the database will, and turns it into a draft. */
function toDraft(f: FormState): { draft: PromoDraft | null; error: string | null } {
  const int = (v: string) => (v.trim() === "" ? null : parseInt(v, 10));
  const value = int(f.value);
  if (!f.title.trim()) return { draft: null, error: "Nama promo wajib diisi" };
  if (value === null || Number.isNaN(value)) return { draft: null, error: "Isi nilai diskonnya" };
  if ((f.type === "percent" || f.type === "bogo") && (value < 1 || value > 100)) {
    return { draft: null, error: "Persen diskon 1 sampai 100" };
  }
  if (f.type === "amount" && value < 1) return { draft: null, error: "Potongan minimal Rp 1" };
  if (f.menuIds.length + f.categories.length === 0) {
    return { draft: null, error: "Pilih kategori atau menu yang ikut promo" };
  }
  const limits = [int(f.perMember), int(f.perOrder), int(f.minSpend)];
  if (limits.some((l) => l !== null && (Number.isNaN(l) || l < 1))) {
    return { draft: null, error: "Batas harus angka 1 atau lebih, atau dikosongkan" };
  }
  const from = f.timeFrom.trim();
  const to = f.timeTo.trim();
  if ((from === "") !== (to === "")) return { draft: null, error: "Isi jam mulai dan jam selesai, atau kosongkan keduanya" };
  if (from && (!TIME_RE.test(from) || !TIME_RE.test(to))) return { draft: null, error: "Tulis jam seperti 14:00" };
  if (from && from >= to) return { draft: null, error: "Jam selesai harus setelah jam mulai" };

  return {
    error: null,
    draft: {
      month: f.month,
      title: f.title,
      description: f.description || null,
      discount_type: f.type,
      discount_value: value,
      menu_ids: f.menuIds,
      categories: f.categories,
      per_member_limit: limits[0],
      per_order_limit: limits[1],
      min_spend: limits[2],
      days: f.days.length === 0 || f.days.length === 7 ? null : [...f.days].sort((a, b) => a - b),
      time_from: from || null,
      time_to: to || null,
    },
  };
}

function Chip({ label, on, onPress, disabled }: { label: string; on: boolean; onPress: () => void; disabled?: boolean }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      className={`rounded-xl px-3 py-1.5 border-2 ${on ? "bg-violet-600 border-violet-600" : "bg-white border-gray-200"}`}
    >
      <Text className={`text-xs font-extrabold ${on ? "text-white" : "text-gray-600"}`}>{label}</Text>
    </TouchableOpacity>
  );
}

function Caption({ children }: { children: string }) {
  return (
    <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mt-3 mb-1.5">{children}</Text>
  );
}

function NumberField({
  value,
  onChange,
  placeholder,
  width = "w-28",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  width?: string;
}) {
  return (
    <TextInput
      className={`${width} bg-gray-50 border-2 border-gray-100 rounded-xl px-3 py-1.5 font-bold text-sm text-gray-900 text-right`}
      keyboardType="numeric"
      placeholder={placeholder}
      placeholderTextColor="#bbb"
      value={value}
      onChangeText={(t) => onChange(t.replace(/[^0-9]/g, ""))}
    />
  );
}

// ─── The form ────────────────────────────────────────────────────────────────

function PromoForm({
  initial,
  menu,
  months,
  thisMonth,
  onSaved,
  onCancel,
}: {
  initial: FormState;
  menu: MenuRow[];
  months: string[];
  thisMonth: string;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const [f, setF] = useState<FormState>(initial);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmNow, setConfirmNow] = useState(false);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setF((s) => ({ ...s, [key]: value }));
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const categories = useMemo(() => [...new Set(menu.map((m) => m.category))].sort(), [menu]);
  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return menu.filter((m) => m.name.toLowerCase().includes(q)).slice(0, 12);
  }, [menu, search]);
  const chosenMenus = f.menuIds.map((id) => menu.find((m) => m.id === id) ?? { id, name: `Menu #${id}`, category: "", price: 0 });

  const startsNow = f.month === thisMonth;

  const submit = async () => {
    const { draft, error: e } = toDraft(f);
    if (!draft) return setError(e ?? "");
    setBusy(true);
    setError("");
    const err = f.id ? await updatePromo(f.id, draft) : await createPromo(draft);
    setBusy(false);
    if (err) return setError(err);
    onSaved(startsNow ? "Promo disimpan dan langsung berjalan. Sekarang terkunci." : "Promo disimpan.");
  };

  const valueSuffix = f.type === "percent" || f.type === "bogo" ? "%" : "Rp";
  const valueHint =
    f.type === "percent"
      ? "Persen dari harga tiap item"
      : f.type === "amount"
        ? "Rupiah dari harga tiap item"
        : f.type === "price"
          ? "Harga jual tiap item selama promo"
          : "Diskon item kedua (100 = gratis)";

  return (
    <View className="bg-violet-50 border-2 border-violet-100 rounded-2xl p-4 mb-3">
      <Text className="text-sm font-black text-violet-900 mb-1">{f.id ? "Ubah promo" : "Promo baru"}</Text>

      <Caption>Bulan</Caption>
      <View className="flex-row flex-wrap gap-2">
        {months.map((m) => (
          <Chip key={m} label={monthLabel(m)} on={f.month === m} onPress={() => set("month", m)} />
        ))}
      </View>
      {startsNow && (
        <Text className="text-xs font-bold text-amber-700 mt-2">
          Promo bulan ini langsung berjalan begitu disimpan, dan sejak itu tidak bisa diubah lagi. Hanya bisa diakhiri
          lebih awal.
        </Text>
      )}

      <Caption>Nama dan keterangan</Caption>
      <TextInput
        className="bg-white border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900 mb-2"
        placeholder="Nama, mis. Happy hour pastry"
        placeholderTextColor="#bbb"
        value={f.title}
        maxLength={120}
        onChangeText={(t) => set("title", t)}
      />
      <TextInput
        className="bg-white border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900"
        placeholder="Keterangan untuk kasir (opsional)"
        placeholderTextColor="#bbb"
        value={f.description}
        onChangeText={(t) => set("description", t)}
        multiline
      />

      <Caption>Jenis diskon</Caption>
      <View className="flex-row flex-wrap gap-2">
        {DISCOUNT_TYPES.map((d) => (
          <Chip
            key={d.key}
            label={d.label}
            on={f.type === d.key}
            onPress={() => setF((s) => ({ ...s, type: d.key, value: d.key === "bogo" && !s.value ? "100" : s.value }))}
          />
        ))}
      </View>
      <View className="flex-row items-center gap-2 mt-2">
        <Text className="text-xs font-bold text-gray-600 flex-1">{valueHint}</Text>
        {valueSuffix === "Rp" && <Text className="text-xs font-extrabold text-gray-500">Rp</Text>}
        <NumberField value={f.value} onChange={(v) => set("value", v)} />
        {valueSuffix === "%" && <Text className="text-xs font-extrabold text-gray-500">%</Text>}
      </View>

      <Caption>Berlaku untuk kategori</Caption>
      <View className="flex-row flex-wrap gap-2">
        {categories.map((c) => (
          <Chip key={c} label={c} on={f.categories.includes(c)} onPress={() => set("categories", toggle(f.categories, c))} />
        ))}
      </View>

      <Caption>dan/atau menu tertentu</Caption>
      {chosenMenus.length > 0 && (
        <View className="flex-row flex-wrap gap-2 mb-2">
          {chosenMenus.map((m) => (
            <TouchableOpacity
              key={m.id}
              onPress={() => set("menuIds", f.menuIds.filter((x) => x !== m.id))}
              className="flex-row items-center gap-1 bg-violet-600 rounded-xl px-3 py-1.5"
            >
              <Text className="text-xs font-extrabold text-white">{m.name}</Text>
              <X size={12} color="white" />
            </TouchableOpacity>
          ))}
        </View>
      )}
      <TextInput
        className="bg-white border-2 border-gray-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900"
        placeholder="Cari menu untuk ditambahkan"
        placeholderTextColor="#bbb"
        value={search}
        onChangeText={setSearch}
      />
      {matches.length > 0 && (
        <View className="bg-white rounded-xl mt-1 px-2 py-1">
          {matches.map((m) => (
            <TouchableOpacity
              key={m.id}
              onPress={() => {
                set("menuIds", toggle(f.menuIds, m.id));
                setSearch("");
              }}
              className="py-1.5"
            >
              <Text className={`text-xs font-bold ${f.menuIds.includes(m.id) ? "text-violet-700" : "text-gray-700"}`}>
                {f.menuIds.includes(m.id) ? "✓ " : ""}
                {m.name} · {m.category} · {rupiah(m.price)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      <Caption>Batas (kosongkan bila tidak ada)</Caption>
      {[
        ["perMember", "Maks. dipakai per member dalam bulan ini"],
        ["perOrder", "Maks. dipakai per pesanan"],
        ["minSpend", "Minimal belanja pesanan (Rp, harga sebelum diskon)"],
      ].map(([key, label]) => (
        <View key={key} className="flex-row items-center justify-between mb-2">
          <Text className="text-xs font-bold text-gray-600 flex-1 pr-2">{label}</Text>
          <NumberField
            value={f[key as "perMember" | "perOrder" | "minSpend"]}
            onChange={(v) => set(key as "perMember" | "perOrder" | "minSpend", v)}
            placeholder="-"
          />
        </View>
      ))}
      <Text className="text-[11px] font-bold text-gray-400">
        Satu kali pakai = satu item didiskon (beli 1 gratis 1: satu pasang).
      </Text>

      <Caption>Hari (kosong = setiap hari)</Caption>
      <View className="flex-row flex-wrap gap-2">
        {PROMO_DAYS.map((d) => (
          <Chip key={d.day} label={d.label} on={f.days.includes(d.day)} onPress={() => set("days", toggle(f.days, d.day))} />
        ))}
      </View>
      <Caption>Jam (kosong = sepanjang hari)</Caption>
      <View className="flex-row items-center gap-2">
        <TextInput
          className="w-24 bg-white border-2 border-gray-100 rounded-xl px-3 py-1.5 font-bold text-sm text-gray-900 text-center"
          placeholder="14:00"
          placeholderTextColor="#bbb"
          value={f.timeFrom}
          maxLength={5}
          onChangeText={(t) => set("timeFrom", t.replace(/[^0-9:]/g, ""))}
        />
        <Text className="text-xs font-extrabold text-gray-500">sampai</Text>
        <TextInput
          className="w-24 bg-white border-2 border-gray-100 rounded-xl px-3 py-1.5 font-bold text-sm text-gray-900 text-center"
          placeholder="17:00"
          placeholderTextColor="#bbb"
          value={f.timeTo}
          maxLength={5}
          onChangeText={(t) => set("timeTo", t.replace(/[^0-9:]/g, ""))}
        />
        <Text className="text-[11px] font-bold text-gray-400 flex-1">WIB</Text>
      </View>

      {!!error && <Text className="text-xs font-bold text-red-500 mt-3">{error}</Text>}

      <View className="flex-row gap-2 mt-4">
        <TouchableOpacity
          disabled={busy}
          onPress={() => {
            const { error: e } = toDraft(f);
            if (e) return setError(e);
            if (startsNow) setConfirmNow(true);
            else submit();
          }}
          className="bg-violet-600 rounded-xl px-4 py-2"
        >
          <Text className="text-xs font-extrabold text-white">{busy ? "Menyimpan..." : "Simpan promo"}</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={onCancel} disabled={busy} className="border-2 border-gray-200 rounded-xl px-4 py-2">
          <Text className="text-xs font-extrabold text-gray-500">Batal</Text>
        </TouchableOpacity>
      </View>

      <ConfirmDialog
        visible={confirmNow}
        title="Mulai promo sekarang?"
        message={`"${f.title.trim()}" langsung berlaku di kasir untuk ${monthLabel(f.month)}. Setelah disimpan, promo ini terkunci: diskon, menu dan batasnya tidak bisa diubah, hanya bisa diakhiri lebih awal dengan alasan.`}
        confirmLabel="Simpan dan mulai"
        cancelLabel="Periksa lagi"
        onConfirm={() => {
          setConfirmNow(false);
          submit();
        }}
        onCancel={() => setConfirmNow(false)}
      />
    </View>
  );
}

// ─── One promo in the lists ──────────────────────────────────────────────────

const STATE_STYLE: Record<MemberPromo["state"], { box: string; text: string; label: string }> = {
  planned: { box: "bg-sky-100", text: "text-sky-700", label: "Direncanakan" },
  running: { box: "bg-green-100", text: "text-green-700", label: "Berjalan" },
  finished: { box: "bg-gray-100", text: "text-gray-500", label: "Selesai" },
  ended: { box: "bg-red-100", text: "text-red-600", label: "Diakhiri" },
};

function PromoCard({
  promo,
  isSuperadmin,
  onEdit,
  onChanged,
}: {
  promo: MemberPromo;
  isSuperadmin: boolean;
  onEdit: () => void;
  onChanged: (message: string) => void;
}) {
  const [ending, setEnding] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const st = STATE_STYLE[promo.state];

  const run = async (action: () => Promise<string | null>, done: string) => {
    setBusy(true);
    setError("");
    const e = await action();
    setBusy(false);
    if (e) setError(e);
    else onChanged(done);
  };

  return (
    <View className="py-3 border-b border-gray-50">
      <View className="flex-row items-start justify-between gap-2">
        <View className="flex-1">
          <Text className="text-sm font-extrabold text-gray-900">{promo.title}</Text>
          <Text className="text-[11px] font-bold text-gray-400">{monthLabel(promo.month)}</Text>
        </View>
        <View className="flex-row items-center gap-1.5">
          {promo.state !== "planned" && <Lock size={11} color="#9ca3af" />}
          <View className={`rounded-full px-2.5 py-0.5 ${promo.legacy ? "bg-amber-100" : st.box}`}>
            <Text className={`text-[11px] font-extrabold ${promo.legacy ? "text-amber-700" : st.text}`}>
              {promo.legacy ? `Teks lama · ${st.label}` : st.label}
            </Text>
          </View>
        </View>
      </View>

      {promo.legacy ? (
        <Text className="text-xs font-bold text-gray-500 mt-1">
          {promo.description || "Tanpa keterangan"} (promo teks dari sebelum promo beraturan, diterapkan manual)
        </Text>
      ) : (
        <>
          <Text className="text-xs font-extrabold text-violet-700 mt-1">
            {discountLabel(promo.discount_type!, promo.discount_value!)} · {scopeLabel(promo.categories, promo.menu_names)}
          </Text>
          <Text className="text-xs font-bold text-gray-500 mt-0.5">
            {[windowLabel(promo), ...limitsLabel(promo)].join(" · ")}
          </Text>
          {!!promo.description && <Text className="text-xs font-bold text-gray-400 mt-0.5">{promo.description}</Text>}
          {promo.state !== "planned" && (
            <Text className="text-xs font-extrabold text-gray-700 mt-1">
              Dipakai {promo.uses}x · {rupiah(promo.amount)} diberikan
              {promo.open_uses > 0 ? ` · ${promo.open_uses}x di pesanan yang belum lunas` : ""}
            </Text>
          )}
        </>
      )}

      {promo.state === "ended" && (
        <Text className="text-[11px] font-bold text-red-500 mt-1">
          Diakhiri {promo.ended_at ? formatJakartaDateTime(promo.ended_at) : ""}
          {promo.ended_by_name ? ` oleh ${promo.ended_by_name}` : ""}: {promo.end_reason}
        </Text>
      )}
      {promo.created_by_name && (
        <Text className="text-[10px] font-bold text-gray-300 mt-0.5">Dibuat oleh {promo.created_by_name}</Text>
      )}

      {isSuperadmin && promo.state === "planned" && (
        <View className="flex-row gap-3 mt-2">
          {!promo.legacy && (
            <TouchableOpacity onPress={onEdit} disabled={busy}>
              <Text className="text-xs font-extrabold text-violet-700">Ubah</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity onPress={() => setConfirmDelete(true)} disabled={busy}>
            <Text className="text-xs font-extrabold text-red-500">Hapus</Text>
          </TouchableOpacity>
        </View>
      )}

      {isSuperadmin && promo.state === "running" && !ending && (
        <TouchableOpacity onPress={() => setEnding(true)} className="self-start mt-2">
          <Text className="text-xs font-extrabold text-red-500">Akhiri lebih awal...</Text>
        </TouchableOpacity>
      )}
      {ending && (
        <View className="mt-2">
          <TextInput
            className="bg-gray-50 border-2 border-red-100 rounded-xl px-3 py-2 font-bold text-sm text-gray-900"
            placeholder="Alasan, mis. stok pastry habis"
            placeholderTextColor="#bbb"
            value={reason}
            maxLength={300}
            onChangeText={setReason}
          />
          <Text className="text-[11px] font-bold text-gray-400 mt-1">
            Promo berhenti di kasir saat ini juga. Diskon yang sudah terpasang di pesanan tetap. Tidak bisa dibatalkan.
          </Text>
          <View className="flex-row gap-2 mt-2">
            <TouchableOpacity
              disabled={busy || reason.trim().length < 3}
              onPress={() => run(() => endPromo(promo.id, reason), "Promo diakhiri.")}
              className={`rounded-xl px-4 py-2 ${reason.trim().length < 3 ? "bg-gray-300" : "bg-red-500"}`}
            >
              <Text className="text-xs font-extrabold text-white">Akhiri promo</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                setEnding(false);
                setReason("");
              }}
              className="border-2 border-gray-200 rounded-xl px-4 py-2"
            >
              <Text className="text-xs font-extrabold text-gray-500">Batal</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {!!error && <Text className="text-xs font-bold text-red-500 mt-2">{error}</Text>}

      <ConfirmDialog
        visible={confirmDelete}
        title="Hapus promo?"
        message={`"${promo.title}" untuk ${monthLabel(promo.month)} dihapus. Promo yang belum berjalan tidak meninggalkan riwayat.`}
        confirmLabel="Hapus"
        cancelLabel="Batal"
        destructive
        onConfirm={() => {
          setConfirmDelete(false);
          run(() => deletePromo(promo.id), "Promo dihapus.");
        }}
        onCancel={() => setConfirmDelete(false)}
      />
    </View>
  );
}

// ─── The planner ─────────────────────────────────────────────────────────────

/**
 * Member promos: the superadmin plans them a month or more ahead, the
 * database locks each one when its month starts, and everything that ran
 * stays as a read-only log with what it gave. Admins see the same lists
 * without the buttons. The rules are the database's
 * (20261212110000_member_promo_rules.sql); this screen only mirrors them.
 */
export function PromoPlanner({ isSuperadmin }: { isSuperadmin: boolean }) {
  const thisMonth = startOfMonth(todayJakarta());
  const months = useMemo(() => Array.from({ length: 6 }, (_, i) => addMonths(thisMonth, i)), [thisMonth]);
  const [promos, setPromos] = useState<MemberPromo[] | null>(null);
  const [menu, setMenu] = useState<MenuRow[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [message, setMessage] = useState("");
  const [showAllPast, setShowAllPast] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await fetchPromoLog();
    if (error || !data) {
      setMessage(error ?? "Gagal memuat promo.");
      setPromos([]);
      return;
    }
    setPromos(data);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Read here rather than from OrderContext, which only wraps the cashier screens.
  useEffect(() => {
    if (!isSuperadmin) return;
    let cancelled = false;
    supabase
      .from("menus")
      .select("id, name, category, price")
      .eq("is_active", true)
      .order("name")
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) console.error("Failed to load menus:", error.message);
        else setMenu((data ?? []) as MenuRow[]);
      });
    return () => {
      cancelled = true;
    };
  }, [isSuperadmin]);

  const running = (promos ?? []).filter((p) => p.state === "running");
  const planned = (promos ?? []).filter((p) => p.state === "planned").sort((a, b) => a.month.localeCompare(b.month));
  const past = (promos ?? []).filter((p) => p.state === "finished" || p.state === "ended");
  const shownPast = showAllPast ? past : past.slice(0, 8);

  const saved = (text: string) => {
    setForm(null);
    setMessage(text);
    load();
  };

  const list = (title: string, items: MemberPromo[], empty: string) => (
    <View className="mt-2">
      <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mt-2">{title}</Text>
      {items.length === 0 ? (
        <Text className="text-xs font-bold text-gray-400 py-2">{empty}</Text>
      ) : (
        items.map((p) => (
          <PromoCard
            key={p.id}
            promo={p}
            isSuperadmin={isSuperadmin}
            onEdit={() => {
              setMessage("");
              setForm(formFrom(p));
            }}
            onChanged={saved}
          />
        ))
      )}
    </View>
  );

  return (
    <View className="bg-white rounded-3xl px-5 py-4 mb-4">
      <View className="flex-row items-center justify-between mb-1">
        <View className="flex-row items-center gap-2">
          <Megaphone size={15} color="#7c3aed" />
          <Text className="text-sm font-extrabold text-gray-900">Promo member</Text>
        </View>
        {isSuperadmin && !form && (
          <TouchableOpacity
            onPress={() => {
              setMessage("");
              setForm(emptyForm(months[1]));
            }}
            className="flex-row items-center gap-1 bg-violet-600 rounded-xl px-3 py-1.5"
          >
            <Plus size={13} color="white" />
            <Text className="text-xs font-extrabold text-white">Promo baru</Text>
          </TouchableOpacity>
        )}
      </View>
      <View className="flex-row items-start gap-1.5 mb-2">
        <CalendarClock size={12} color="#9ca3af" style={{ marginTop: 2 }} />
        <Text className="text-[11px] font-bold text-gray-400 flex-1">
          Hanya untuk member aktif. Kasir memasangnya dengan tombol Promo di panel member. Promo bisa diubah sampai
          bulannya mulai, lalu terkunci{isSuperadmin ? " dan hanya bisa diakhiri lebih awal dengan alasan" : ""}.
          {isSuperadmin ? "" : " Hanya superadmin yang membuat dan mengakhiri promo."}
        </Text>
      </View>

      {form && (
        <PromoForm
          key={form.id ?? "new"}
          initial={form}
          menu={menu}
          months={months}
          thisMonth={thisMonth}
          onSaved={saved}
          onCancel={() => setForm(null)}
        />
      )}
      {!!message && <Text className="text-xs font-bold text-gray-500 mb-1">{message}</Text>}

      {!promos ? (
        <ActivityIndicator size="small" color="#7c3aed" />
      ) : (
        <View>
          {list(`Berjalan · ${monthLabel(thisMonth)}`, running, "Tidak ada promo bulan ini.")}
          {list("Direncanakan", planned, "Belum ada promo untuk bulan depan.")}
          {list("Riwayat", shownPast, "Belum ada riwayat promo.")}
          {past.length > shownPast.length && (
            <TouchableOpacity onPress={() => setShowAllPast(true)} className="self-start mt-2">
              <Text className="text-xs font-extrabold text-violet-700">Tampilkan semua ({past.length})</Text>
            </TouchableOpacity>
          )}
        </View>
      )}
    </View>
  );
}
