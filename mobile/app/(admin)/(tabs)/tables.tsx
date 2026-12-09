// Meja & QR — superadmin only. Add, rename and retire tables; regenerate a
// table's QR when its sticker has been copied; set the hours QR ordering is
// open; print the stickers (thermal printer on the tablet, an A4 sheet on web).
//
// Every write is a superadmin-only RPC; the screen hides itself from anyone
// else, but the database is what refuses them. See
// docs/security.md#table-qr-ordering.
import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  Switch,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { ChevronLeft, Printer, RefreshCw, Pencil, Check, X } from "lucide-react-native";
import { toString as qrToSvg } from "qrcode";
import { supabase } from "@/lib/supabase";
import { useAuth } from "../../../context/AuthContext";
import { DiningTableWithToken, QrSettings } from "../../../types/tables";
import { tableOrderUrl } from "../../../lib/tableQr";
import { printTableQrCodes } from "../../../lib/printer";
import QrCodeView from "../../../components/QrCodeView";
import ConfirmDialog from "../../../components/ConfirmDialog";
import PrinterSelector from "../../../components/PrinterSelector";
import { isConnectionError, NO_CONNECTION } from "../../../lib/errors";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Web only: an A4 sheet of QR cards in a new window, then the print dialog. */
async function printSheetOnWeb(tables: { label: string; url: string }[]) {
  const cards = await Promise.all(
    tables.map(async (t) => {
      const svg = await qrToSvg(t.url, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
      return `<div class="card"><div class="label">${escapeHtml(t.label)}</div>${svg}<div class="hint">Pindai untuk memesan</div></div>`;
    })
  );
  const w = window.open("", "_blank");
  if (!w) return "Jendela cetak diblokir browser. Izinkan pop-up untuk situs ini.";
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>QR Meja</title>
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: system-ui, sans-serif; margin: 0; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8mm; }
  .card { border: 1px dashed #999; border-radius: 4mm; padding: 5mm; text-align: center; break-inside: avoid; }
  .card svg { width: 45mm; height: 45mm; }
  .label { font-size: 16pt; font-weight: 800; margin-bottom: 2mm; }
  .hint { font-size: 9pt; color: #555; margin-top: 1mm; }
</style></head><body><div class="grid">${cards.join("")}</div>
<script>window.onload = () => { window.print(); };</script></body></html>`);
  w.document.close();
  return null;
}

function TableRow({
  table,
  onChanged,
  onError,
  onPrint,
}: {
  table: DiningTableWithToken;
  onChanged: () => void;
  onError: (msg: string | null) => void;
  onPrint: (t: DiningTableWithToken) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(table.label);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = tableOrderUrl(table.token);

  const run = async (fn: () => PromiseLike<{ error: any }>) => {
    setBusy(true);
    onError(null);
    const { error } = await fn();
    setBusy(false);
    if (error) {
      onError(
        isConnectionError(error)
          ? NO_CONNECTION
          : error.code === "23505"
          ? "Nama meja sudah dipakai."
          : "Gagal menyimpan perubahan meja."
      );
      return false;
    }
    onChanged();
    return true;
  };

  return (
    <View className={`bg-white rounded-2xl px-4 py-4 mb-3 ${table.isActive ? "" : "opacity-60"}`}>
      <View className="flex-row items-center justify-between gap-3">
        {editing ? (
          <View className="flex-row items-center gap-2 flex-1">
            <TextInput
              value={label}
              onChangeText={setLabel}
              maxLength={40}
              className="flex-1 bg-gray-50 rounded-xl px-3 py-2 text-sm font-bold text-gray-800"
            />
            <TouchableOpacity
              disabled={busy}
              onPress={async () => {
                if (await run(() => supabase.rpc("update_table", { p_id: table.id, p_label: label }))) setEditing(false);
              }}
            >
              <Check size={20} color="#22c55e" />
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setLabel(table.label); setEditing(false); }}>
              <X size={20} color="#9ca3af" />
            </TouchableOpacity>
          </View>
        ) : (
          <View className="flex-row items-center gap-2 flex-1">
            <Text className="text-base font-black text-gray-800">{table.label}</Text>
            <TouchableOpacity onPress={() => setEditing(true)}>
              <Pencil size={15} color="#eab308" />
            </TouchableOpacity>
          </View>
        )}
        <View className="flex-row items-center gap-2">
          <Text className="text-[11px] font-bold text-gray-400">{table.isActive ? "Aktif" : "Nonaktif"}</Text>
          <Switch
            value={table.isActive}
            disabled={busy}
            onValueChange={(v) => {
              run(() => supabase.rpc("update_table", { p_id: table.id, p_is_active: v }));
            }}
          />
        </View>
      </View>

      <View className="flex-row items-center gap-4 mt-3">
        {url ? (
          <QrCodeView value={url} size={120} />
        ) : (
          <View className="w-[120px] h-[120px] bg-gray-50 rounded-xl items-center justify-center px-2">
            <Text className="text-[10px] font-bold text-gray-400 text-center">
              EXPO_PUBLIC_QR_BASE_URL belum diatur
            </Text>
          </View>
        )}
        <View className="flex-1 gap-2">
          <TouchableOpacity
            disabled={!url || busy}
            onPress={() => onPrint(table)}
            className={`flex-row items-center gap-2 bg-blue-50 rounded-xl px-3 py-2.5 ${!url ? "opacity-40" : ""}`}
          >
            <Printer size={15} color="#3a7bd5" />
            <Text className="text-xs font-extrabold text-blue-600">Cetak QR</Text>
          </TouchableOpacity>
          <TouchableOpacity
            disabled={busy}
            onPress={() => setConfirmRegen(true)}
            className="flex-row items-center gap-2 bg-red-50 rounded-xl px-3 py-2.5"
          >
            <RefreshCw size={15} color="#ef4444" />
            <Text className="text-xs font-extrabold text-red-500">Ganti QR</Text>
          </TouchableOpacity>
          {url && (
            <Text selectable numberOfLines={2} className="text-[10px] font-bold text-gray-400">
              {url}
            </Text>
          )}
        </View>
      </View>

      <ConfirmDialog
        visible={confirmRegen}
        destructive
        title={`Ganti QR ${table.label}?`}
        message="QR lama langsung tidak berlaku dan pesanan meja ini yang masih menunggu ditolak. Pakai ini jika QR tersebar ke orang yang tidak di meja. Cetak dan tempel QR baru setelahnya."
        confirmLabel="Ganti QR"
        onCancel={() => setConfirmRegen(false)}
        onConfirm={() => {
          setConfirmRegen(false);
          run(() => supabase.rpc("regenerate_table_token", { p_id: table.id }));
        }}
      />
    </View>
  );
}

export default function TablesScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";

  const [tables, setTables] = useState<DiningTableWithToken[]>([]);
  const [settings, setSettings] = useState<QrSettings | null>(null);
  const [opensAt, setOpensAt] = useState("");
  const [closesAt, setClosesAt] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [printTargets, setPrintTargets] = useState<DiningTableWithToken[] | null>(null);

  const load = useCallback(async () => {
    try {
      const [{ data: list, error: listError }, { data: s }] = await Promise.all([
        supabase.rpc("list_tables_with_tokens"),
        supabase.from("qr_settings").select("enabled, opens_at, closes_at").maybeSingle(),
      ]);
      if (listError) {
        setError(isConnectionError(listError) ? NO_CONNECTION : "Gagal memuat daftar meja.");
        return;
      }
      setTables(
        (list ?? []).map((t: any) => ({
          id: t.id,
          label: t.label,
          token: t.token,
          isActive: t.is_active,
          createdAt: new Date(t.created_at),
        }))
      );
      if (s) {
        const next = {
          enabled: s.enabled,
          opensAt: String(s.opens_at).slice(0, 5),
          closesAt: String(s.closes_at).slice(0, 5),
        };
        setSettings(next);
        setOpensAt(next.opensAt);
        setClosesAt(next.closesAt);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isSuperadmin) load();
  }, [isSuperadmin, load]);

  const addTable = async () => {
    if (!newLabel.trim()) return;
    setError(null);
    const { error } = await supabase.rpc("create_table", { p_label: newLabel });
    if (error) {
      setError(error.code === "23505" ? "Nama meja sudah dipakai." : "Gagal menambah meja.");
      return;
    }
    setNewLabel("");
    load();
  };

  const saveSettings = async (patch: { enabled?: boolean }) => {
    setError(null);
    setNotice(null);
    if (!TIME_RE.test(opensAt) || !TIME_RE.test(closesAt)) {
      setError("Jam harus berformat JJ:MM, misalnya 10:00.");
      return;
    }
    const { error } = await supabase.rpc("update_qr_settings", {
      p_enabled: patch.enabled ?? null,
      p_opens_at: opensAt,
      p_closes_at: closesAt,
    });
    if (error) {
      setError("Gagal menyimpan jam pesan QR.");
      return;
    }
    setNotice("Tersimpan.");
    load();
  };

  const printTables = async (targets: DiningTableWithToken[]) => {
    const items = targets
      .map((t) => ({ label: t.label, url: tableOrderUrl(t.token) }))
      .filter((t): t is { label: string; url: string } => t.url != null);
    if (items.length === 0) return;
    if (Platform.OS === "web") {
      const err = await printSheetOnWeb(items);
      if (err) setError(err);
      return;
    }
    // On the tablet: pick the printer, then print to it.
    setPrintTargets(targets);
  };

  if (!isSuperadmin) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100 items-center justify-center">
        <Text className="text-sm font-bold text-gray-400">Halaman ini khusus superadmin.</Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <View className="flex-row items-center gap-2 px-5 pt-4 pb-3">
        <TouchableOpacity onPress={() => router.back()}>
          <ChevronLeft size={24} color="#111" />
        </TouchableOpacity>
        <Text className="text-2xl font-black text-gray-900">Meja & QR</Text>
      </View>

      {(error || notice) && (
        <View className={`mx-4 mb-2 rounded-2xl px-4 py-3 ${error ? "bg-red-50" : "bg-green-50"}`}>
          <Text className={`text-xs font-bold ${error ? "text-red-500" : "text-green-600"}`}>{error ?? notice}</Text>
        </View>
      )}

      {loading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#3a7bd5" />
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 60 }}>
          {settings && (
            <View className="bg-yellow-100 rounded-2xl px-4 py-4 mb-4">
              <View className="flex-row items-center justify-between">
                <Text className="text-sm font-extrabold text-gray-700">Pesan lewat QR</Text>
                <Switch value={settings.enabled} onValueChange={(v) => saveSettings({ enabled: v })} />
              </View>
              <Text className="text-[11px] font-bold text-gray-500 mt-1">
                Jam buka (WIB). Jam tutup lebih awal dari jam buka berarti lewat tengah malam; sama berarti 24 jam.
              </Text>
              <View className="flex-row items-center gap-2 mt-3">
                <TextInput
                  value={opensAt}
                  onChangeText={setOpensAt}
                  maxLength={5}
                  placeholder="10:00"
                  className="bg-white rounded-xl px-3 py-2 text-sm font-bold text-gray-800 w-20 text-center"
                />
                <Text className="text-sm font-bold text-gray-500">sampai</Text>
                <TextInput
                  value={closesAt}
                  onChangeText={setClosesAt}
                  maxLength={5}
                  placeholder="22:00"
                  className="bg-white rounded-xl px-3 py-2 text-sm font-bold text-gray-800 w-20 text-center"
                />
                <TouchableOpacity onPress={() => saveSettings({})} className="bg-blue-500 rounded-xl px-4 py-2 ml-auto">
                  <Text className="text-xs font-extrabold text-white">Simpan</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          <View className="flex-row items-center gap-2 mb-4">
            <TextInput
              value={newLabel}
              onChangeText={setNewLabel}
              maxLength={40}
              placeholder="Nama meja, mis. Meja 5"
              className="flex-1 bg-white rounded-xl px-3 py-3 text-sm font-bold text-gray-800"
            />
            <TouchableOpacity onPress={addTable} className="bg-green-500 rounded-xl px-4 py-3">
              <Text className="text-xs font-extrabold text-white">Tambah</Text>
            </TouchableOpacity>
          </View>

          {tables.some((t) => t.isActive) && (
            <TouchableOpacity
              onPress={() => printTables(tables.filter((t) => t.isActive))}
              className="flex-row items-center justify-center gap-2 bg-blue-500 rounded-2xl py-3 mb-4"
            >
              <Printer size={16} color="#fff" />
              <Text className="text-sm font-extrabold text-white">
                Cetak semua QR aktif{Platform.OS === "web" ? " (A4)" : ""}
              </Text>
            </TouchableOpacity>
          )}

          {tables.length === 0 && (
            <Text className="text-center text-sm font-bold text-gray-300 mt-10">Belum ada meja.</Text>
          )}
          {tables.map((t) => (
            <TableRow key={t.id} table={t} onChanged={load} onError={setError} onPrint={(tt) => printTables([tt])} />
          ))}
        </ScrollView>
      )}

      <PrinterSelector
        visible={printTargets !== null}
        initialRole="cashier"
        onClose={() => setPrintTargets(null)}
        onConnected={async (_role, device) => {
          const targets = printTargets ?? [];
          setPrintTargets(null);
          const items = targets
            .map((t) => ({ label: t.label, url: tableOrderUrl(t.token) }))
            .filter((t): t is { label: string; url: string } => t.url != null);
          const { error } = await printTableQrCodes(device, items);
          if (error) setError(error);
          else setNotice(`${items.length} QR tercetak.`);
        }}
      />
    </SafeAreaView>
  );
}
