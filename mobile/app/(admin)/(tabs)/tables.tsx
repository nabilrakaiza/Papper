// Meja & QR — superadmin only. Areas of the café and the tables in each: add
// areas, rename and reorder them; add tables one at a time or a numbered run
// at once ("J3-" 01–05); put the tables of an area in the café's order (up
// and down, the order every picker shows); rename, move between areas and
// retire tables; regenerate a table's QR when its sticker has been copied;
// set the hours QR ordering is open; print the stickers for one area or all
// of them (thermal printer on the tablet, an A4 sheet on web), each with its
// area's name.
//
// Anything that changes what a printed sticker does or says asks first: Ganti
// QR (the sticker stops working), Nonaktif (the table stops taking orders),
// renaming a table (the sticker shows the old name) and deleting an area.
//
// Every write is a superadmin-only RPC; the screen hides itself from anyone
// else, but the database is what refuses them. See
// docs/security.md#table-qr-ordering and docs/operations.md#setting-up-tables.
import { useCallback, useEffect, useMemo, useState } from "react";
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
import {
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Printer,
  RefreshCw,
  Pencil,
  Check,
  X,
  Trash2,
  QrCode,
  Search,
} from "lucide-react-native";
import { toString as qrToSvg } from "qrcode";
import { supabase } from "@/lib/supabase";
import { useAuth } from "../../../context/AuthContext";
import { DiningTableWithToken, NO_AREA_NAME, QrSettings, TableArea } from "../../../types/tables";
import { tableOrderUrl } from "../../../lib/tableQr";
import { printTableQrCodes, TableQrSticker } from "../../../lib/printer";
import {
  compareTables,
  groupByArea,
  matchesTableQuery,
  planBulkTables,
  searchKey,
} from "../../../lib/tableAreas";
import QrCodeView from "../../../components/QrCodeView";
import ConfirmDialog from "../../../components/ConfirmDialog";
import PrinterSelector from "../../../components/PrinterSelector";
import { isConnectionError, NO_CONNECTION } from "../../../lib/errors";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Web only: an A4 sheet of QR cards in a new window, then the print dialog. */
async function printSheetOnWeb(tables: TableQrSticker[]) {
  const cards = await Promise.all(
    tables.map(async (t) => {
      const svg = await qrToSvg(t.url, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
      const area = t.area ? `<div class="area">${escapeHtml(t.area)}</div>` : "";
      return `<div class="card">${area}<div class="label">${escapeHtml(t.label)}</div>${svg}<div class="hint">Pindai untuk memesan</div></div>`;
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
  .area { font-size: 10pt; font-weight: 700; color: #444; text-transform: uppercase; letter-spacing: 0.5pt; }
  .label { font-size: 16pt; font-weight: 800; margin-bottom: 2mm; }
  .hint { font-size: 9pt; color: #555; margin-top: 1mm; }
</style></head><body><div class="grid">${cards.join("")}</div>
<script>window.onload = () => { window.print(); };</script></body></html>`);
  w.document.close();
  return null;
}

function rpcError(error: any, fallback: string, duplicate = "Nama meja sudah dipakai.") {
  if (isConnectionError(error)) return NO_CONNECTION;
  if (error?.code === "23505") return duplicate;
  return fallback;
}

type RowConfirm = "regen" | "off" | "rename";

function TableRow({
  table,
  areas,
  isFirst,
  isLast,
  canMove,
  onMove,
  onChanged,
  onError,
  onPrint,
}: {
  table: DiningTableWithToken;
  areas: TableArea[];
  /** Its place in its area, for the up and down arrows. */
  isFirst: boolean;
  isLast: boolean;
  /** Off while searching: the list then skips tables, so a neighbour isn't the real one. */
  canMove: boolean;
  onMove: (dir: -1 | 1) => void;
  onChanged: () => void;
  onError: (msg: string | null) => void;
  onPrint: (t: DiningTableWithToken) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(table.label);
  const [pickingArea, setPickingArea] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [confirm, setConfirm] = useState<RowConfirm | null>(null);
  const [busy, setBusy] = useState(false);
  const url = tableOrderUrl(table.token);

  const run = async (fn: () => PromiseLike<{ error: any }>) => {
    setBusy(true);
    onError(null);
    const { error } = await fn();
    setBusy(false);
    if (error) {
      onError(rpcError(error, "Gagal menyimpan perubahan meja."));
      return false;
    }
    onChanged();
    return true;
  };

  const newLabel = label.trim();
  const saveLabel = () => {
    // Unchanged: nothing to ask or save.
    if (newLabel === table.label) {
      setLabel(table.label);
      setEditing(false);
      return;
    }
    if (!newLabel) {
      onError("Nama meja tidak boleh kosong.");
      return;
    }
    setConfirm("rename");
  };

  const dialog =
    confirm === "regen"
      ? {
          title: `Ganti QR ${table.label}?`,
          message:
            "Stiker QR yang sudah tercetak untuk meja ini langsung tidak berlaku dan harus dicetak ulang. Pesanan dari QR lama yang masih menunggu ditolak. Pakai ini jika QR tersebar ke orang yang tidak di meja.",
          confirmLabel: "Ganti QR",
          destructive: true,
          onConfirm: () => run(() => supabase.rpc("regenerate_table_token", { p_id: table.id })),
        }
      : confirm === "off"
        ? {
            title: `Nonaktifkan ${table.label}?`,
            message:
              "Pelanggan tidak bisa memesan dari QR meja ini, dan meja ini hilang dari daftar meja kasir. Bisa diaktifkan lagi kapan saja.",
            confirmLabel: "Nonaktifkan",
            destructive: true,
            onConfirm: () => run(() => supabase.rpc("update_table", { p_id: table.id, p_is_active: false })),
          }
        : confirm === "rename"
          ? {
              title: `Ganti nama ${table.label} jadi ${newLabel}?`,
              message: `Stiker QR yang sudah tercetak tetap berlaku, tapi masih bertuliskan ${table.label}. Cetak ulang stikernya agar namanya sama.`,
              confirmLabel: "Ganti nama",
              destructive: false,
              onConfirm: async () => {
                if (await run(() => supabase.rpc("update_table", { p_id: table.id, p_label: newLabel }))) setEditing(false);
              },
            }
          : null;

  return (
    <View className={`bg-white rounded-2xl px-4 py-3 mb-2 ${table.isActive ? "" : "opacity-60"}`}>
      <View className="flex-row items-center justify-between gap-3">
        {canMove && (
          <View className="gap-0.5 -ml-1">
            <TouchableOpacity
              disabled={isFirst || busy}
              onPress={() => onMove(-1)}
              hitSlop={6}
              accessibilityLabel={`Naikkan ${table.label}`}
              className={isFirst ? "opacity-20" : ""}
            >
              <ChevronUp size={16} color="#374151" />
            </TouchableOpacity>
            <TouchableOpacity
              disabled={isLast || busy}
              onPress={() => onMove(1)}
              hitSlop={6}
              accessibilityLabel={`Turunkan ${table.label}`}
              className={isLast ? "opacity-20" : ""}
            >
              <ChevronDown size={16} color="#374151" />
            </TouchableOpacity>
          </View>
        )}
        {editing ? (
          <View className="flex-row items-center gap-2 flex-1">
            <TextInput
              value={label}
              onChangeText={setLabel}
              maxLength={40}
              autoFocus
              className="flex-1 bg-gray-50 rounded-xl px-3 py-2 text-sm font-bold text-gray-800"
            />
            <TouchableOpacity disabled={busy} hitSlop={8} onPress={saveLabel}>
              <Check size={20} color="#22c55e" />
            </TouchableOpacity>
            <TouchableOpacity hitSlop={8} onPress={() => { setLabel(table.label); setEditing(false); }}>
              <X size={20} color="#9ca3af" />
            </TouchableOpacity>
          </View>
        ) : (
          <View className="flex-row items-center gap-2 flex-1">
            <Text className="text-base font-black text-gray-800">{table.label}</Text>
            <TouchableOpacity hitSlop={8} onPress={() => setEditing(true)}>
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
              // Turning a table off asks first; turning it back on doesn't.
              if (!v) setConfirm("off");
              else run(() => supabase.rpc("update_table", { p_id: table.id, p_is_active: true }));
            }}
          />
        </View>
      </View>

      <View className="flex-row flex-wrap items-center gap-2 mt-2">
        <TouchableOpacity
          onPress={() => setPickingArea((v) => !v)}
          className="flex-row items-center gap-1 bg-gray-50 rounded-lg px-2.5 py-1.5"
        >
          <Text className="text-[11px] font-extrabold text-gray-600">Area: {table.area ?? NO_AREA_NAME}</Text>
          {pickingArea ? <ChevronUp size={13} color="#6b7280" /> : <ChevronDown size={13} color="#6b7280" />}
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setShowQr((v) => !v)}
          className="flex-row items-center gap-1 bg-gray-50 rounded-lg px-2.5 py-1.5"
        >
          <QrCode size={13} color="#6b7280" />
          <Text className="text-[11px] font-extrabold text-gray-600">{showQr ? "Sembunyikan QR" : "QR"}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          disabled={!url || busy}
          onPress={() => onPrint(table)}
          className={`flex-row items-center gap-1 bg-blue-50 rounded-lg px-2.5 py-1.5 ${!url ? "opacity-40" : ""}`}
        >
          <Printer size={13} color="#3a7bd5" />
          <Text className="text-[11px] font-extrabold text-blue-600">Cetak QR</Text>
        </TouchableOpacity>
      </View>

      {pickingArea && (
        <View className="flex-row flex-wrap gap-1.5 mt-2">
          {[...areas.map((a) => ({ id: a.id as number | null, name: a.name })), { id: null, name: NO_AREA_NAME }].map(
            (a) => {
              const on = (table.areaId ?? null) === a.id;
              return (
                <TouchableOpacity
                  key={a.id ?? "none"}
                  disabled={busy || on}
                  onPress={async () => {
                    if (await run(() => supabase.rpc("set_table_area", { p_table_id: table.id, p_area_id: a.id }))) {
                      setPickingArea(false);
                    }
                  }}
                  className={`rounded-full px-3 py-1.5 border-2 ${
                    on ? "bg-gray-900 border-gray-900" : "bg-white border-gray-200"
                  }`}
                >
                  <Text className={`text-xs font-extrabold ${on ? "text-white" : "text-gray-700"}`}>{a.name}</Text>
                </TouchableOpacity>
              );
            }
          )}
        </View>
      )}

      {showQr && (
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
              disabled={busy}
              onPress={() => setConfirm("regen")}
              className="flex-row items-center gap-2 bg-red-50 rounded-xl px-3 py-2.5 self-start"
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
      )}

      <ConfirmDialog
        visible={dialog != null}
        destructive={dialog?.destructive ?? false}
        title={dialog?.title ?? ""}
        message={dialog?.message ?? ""}
        confirmLabel={dialog?.confirmLabel}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          dialog?.onConfirm();
        }}
      />
    </View>
  );
}

/** One area in the Area card: rename, move up or down, delete. */
function AreaRow({
  area,
  tableCount,
  isFirst,
  isLast,
  onMove,
  onChanged,
  onError,
  onDelete,
}: {
  area: TableArea;
  tableCount: number;
  isFirst: boolean;
  isLast: boolean;
  onMove: (dir: -1 | 1) => void;
  onChanged: () => void;
  onError: (msg: string | null) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(area.name);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    onError(null);
    const { error } = await supabase.rpc("rename_table_area", { p_id: area.id, p_name: name });
    setBusy(false);
    if (error) {
      onError(rpcError(error, "Gagal mengganti nama area.", "Nama area sudah dipakai."));
      return;
    }
    setEditing(false);
    onChanged();
  };

  return (
    <View className="flex-row items-center gap-2 bg-white rounded-xl px-3 py-2 mb-1.5">
      <View className="gap-0.5">
        <TouchableOpacity disabled={isFirst} onPress={() => onMove(-1)} hitSlop={6} className={isFirst ? "opacity-20" : ""}>
          <ChevronUp size={16} color="#374151" />
        </TouchableOpacity>
        <TouchableOpacity disabled={isLast} onPress={() => onMove(1)} hitSlop={6} className={isLast ? "opacity-20" : ""}>
          <ChevronDown size={16} color="#374151" />
        </TouchableOpacity>
      </View>
      {editing ? (
        <>
          <TextInput
            value={name}
            onChangeText={setName}
            maxLength={40}
            autoFocus
            className="flex-1 bg-gray-50 rounded-lg px-3 py-2 text-sm font-bold text-gray-800"
          />
          <TouchableOpacity disabled={busy} onPress={save} hitSlop={8}>
            <Check size={20} color="#22c55e" />
          </TouchableOpacity>
          <TouchableOpacity hitSlop={8} onPress={() => { setName(area.name); setEditing(false); }}>
            <X size={20} color="#9ca3af" />
          </TouchableOpacity>
        </>
      ) : (
        <>
          <View className="flex-1">
            <Text className="text-sm font-extrabold text-gray-800">{area.name}</Text>
            <Text className="text-[11px] font-bold text-gray-400">{tableCount} meja</Text>
          </View>
          <TouchableOpacity hitSlop={8} onPress={() => setEditing(true)}>
            <Pencil size={15} color="#eab308" />
          </TouchableOpacity>
          <TouchableOpacity hitSlop={8} onPress={onDelete}>
            <Trash2 size={15} color="#ef4444" />
          </TouchableOpacity>
        </>
      )}
    </View>
  );
}

type AddMode = "one" | "many";

export default function TablesScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";

  const [tables, setTables] = useState<DiningTableWithToken[]>([]);
  const [areas, setAreas] = useState<TableArea[]>([]);
  const [settings, setSettings] = useState<QrSettings | null>(null);
  const [opensAt, setOpensAt] = useState("");
  const [closesAt, setClosesAt] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [printTargets, setPrintTargets] = useState<TableQrSticker[] | null>(null);

  // Areas card
  const [newArea, setNewArea] = useState("");
  const [deleteArea, setDeleteArea] = useState<TableArea | null>(null);

  // Tambah meja card: which area, one table or a numbered run.
  const [addArea, setAddArea] = useState<number | null>(null);
  const [addMode, setAddMode] = useState<AddMode>("many");
  const [newLabel, setNewLabel] = useState("");
  const [bulkPrefix, setBulkPrefix] = useState("");
  const [bulkFrom, setBulkFrom] = useState("01");
  const [bulkTo, setBulkTo] = useState("");
  const [adding, setAdding] = useState(false);

  // The list
  const [query, setQuery] = useState("");
  const [openSections, setOpenSections] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const [{ data: list, error: listError }, { data: areaRows, error: areaError }, { data: s }] = await Promise.all([
        supabase.rpc("list_tables_with_tokens"),
        supabase.from("table_areas").select("id, name, sort_order").order("sort_order").order("name"),
        supabase.from("qr_settings").select("enabled, opens_at, closes_at").maybeSingle(),
      ]);
      if (listError || areaError) {
        const e = listError ?? areaError;
        setError(isConnectionError(e) ? NO_CONNECTION : "Gagal memuat daftar meja.");
        return;
      }
      setTables(
        (list ?? []).map((t: any) => ({
          id: t.id,
          label: t.label,
          token: t.token,
          isActive: t.is_active,
          createdAt: new Date(t.created_at),
          areaId: t.area_id ?? null,
          area: t.area ?? null,
          sortOrder: t.sort_order ?? null,
        }))
      );
      setAreas((areaRows ?? []).map((a: any) => ({ id: a.id, name: a.name, sortOrder: a.sort_order })));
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

  // An area that was deleted elsewhere falls back to Lainnya.
  const addAreaId = addArea != null && areas.some((a) => a.id === addArea) ? addArea : null;

  const bulkPlan = useMemo(() => planBulkTables(bulkPrefix, bulkFrom, bulkTo), [bulkPrefix, bulkFrom, bulkTo]);
  const existingKeys = useMemo(() => new Set(tables.map((t) => t.label.trim().toLowerCase())), [tables]);
  const bulkExisting = "labels" in bulkPlan ? bulkPlan.labels.filter((l) => existingKeys.has(l.trim().toLowerCase())) : [];

  const sections = useMemo(() => {
    const shown = tables.filter((t) => matchesTableQuery(t.label, t.area, query));
    const groups = groupByArea(shown, compareTables, areas);
    // Every area gets a section, even an empty one, so it can be printed and
    // filled; not while searching.
    if (!searchKey(query)) {
      for (const a of areas) {
        if (!groups.some((g) => g.areaId === a.id)) groups.push({ areaId: a.id, name: a.name, items: [] });
      }
      const order = new Map(areas.map((a) => [a.id, a.sortOrder]));
      groups.sort(
        (x, y) =>
          (x.areaId == null ? Infinity : order.get(x.areaId) ?? 0) - (y.areaId == null ? Infinity : order.get(y.areaId) ?? 0)
      );
    }
    return groups;
  }, [tables, areas, query]);

  const addAreaRow = async () => {
    if (!newArea.trim()) return;
    setError(null);
    setNotice(null);
    const { data, error } = await supabase.rpc("create_table_area", { p_name: newArea });
    if (error) {
      setError(rpcError(error, "Gagal menambah area.", "Nama area sudah dipakai."));
      return;
    }
    setNewArea("");
    if (data?.id) setAddArea(data.id);
    load();
  };

  const moveArea = async (index: number, dir: -1 | 1) => {
    const ids = areas.map((a) => a.id);
    const j = index + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    // Show the new order at once; the database confirms it on reload.
    setAreas(ids.map((id, i) => ({ ...areas.find((a) => a.id === id)!, sortOrder: i + 1 })));
    setError(null);
    const { error } = await supabase.rpc("reorder_table_areas", { p_ids: ids });
    if (error) setError(rpcError(error, "Gagal mengubah urutan area."));
    load();
  };

  // One place up or down within its area: swaps with its neighbour in the
  // list. The database renumbers the area and does the same swap.
  const moveTable = async (list: DiningTableWithToken[], index: number, dir: -1 | 1) => {
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    const a = list[index];
    const b = list[j];
    // Show the new order at once; the database confirms it on reload.
    const order = new Map(list.map((t, i) => [t.id, i + 1]));
    order.set(a.id, j + 1);
    order.set(b.id, index + 1);
    setTables((prev) => prev.map((t) => (order.has(t.id) ? { ...t, sortOrder: order.get(t.id)! } : t)));
    setError(null);
    setNotice(null);
    const { error } = await supabase.rpc("move_table_in_area", { p_table_id: a.id, p_direction: dir });
    if (error) setError(rpcError(error, "Gagal mengubah urutan meja."));
    load();
  };

  const confirmDeleteArea = async () => {
    const area = deleteArea;
    setDeleteArea(null);
    if (!area) return;
    setError(null);
    const { error } = await supabase.rpc("delete_table_area", { p_id: area.id });
    if (error) {
      setError(rpcError(error, "Gagal menghapus area."));
      return;
    }
    setNotice(`Area ${area.name} dihapus.`);
    load();
  };

  const addTables = async () => {
    setError(null);
    setNotice(null);
    if (addMode === "one") {
      if (!newLabel.trim()) return;
      setAdding(true);
      const { error } = await supabase.rpc("create_table", { p_label: newLabel, p_area_id: addAreaId });
      setAdding(false);
      if (error) {
        setError(rpcError(error, "Gagal menambah meja."));
        return;
      }
      setNotice(`${newLabel.trim()} ditambahkan.`);
      setNewLabel("");
      load();
      return;
    }

    if ("error" in bulkPlan) {
      setError(bulkPlan.error);
      return;
    }
    setAdding(true);
    const { data, error } = await supabase.rpc("bulk_create_tables", {
      p_area_id: addAreaId,
      p_prefix: bulkPrefix,
      p_from: bulkPlan.from,
      p_to: bulkPlan.to,
      p_pad: bulkPlan.pad,
    });
    setAdding(false);
    if (error) {
      setError(rpcError(error, "Gagal menambah meja."));
      return;
    }
    const created: string[] = data?.created ?? [];
    const skipped: string[] = data?.skipped ?? [];
    setNotice(
      `${created.length} meja ditambahkan.` +
        (skipped.length > 0 ? ` Dilewati karena sudah ada: ${skipped.join(", ")}.` : "")
    );
    setBulkTo("");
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

  // Stickers in area order, then the tables' order, as the list shows them.
  const printTables = async (targets: DiningTableWithToken[]) => {
    const items = groupByArea(targets, compareTables, areas)
      .flatMap((g) => g.items)
      .flatMap((t): TableQrSticker[] => {
        const url = tableOrderUrl(t.token);
        return url ? [{ label: t.label, area: t.area, url }] : [];
      });
    if (items.length === 0) {
      setError("Tidak ada QR untuk dicetak.");
      return;
    }
    setError(null);
    if (Platform.OS === "web") {
      const err = await printSheetOnWeb(items);
      if (err) setError(err);
      return;
    }
    // On the tablet: pick the printer, then print to it.
    setPrintTargets(items);
  };

  if (!isSuperadmin) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100 items-center justify-center">
        <Text className="text-sm font-bold text-gray-400">Halaman ini khusus superadmin.</Text>
      </SafeAreaView>
    );
  }

  const areaChoices: { id: number | null; name: string }[] = [
    ...areas.map((a) => ({ id: a.id as number | null, name: a.name })),
    { id: null, name: NO_AREA_NAME },
  ];
  const searching = searchKey(query).length > 0;
  const activeCount = tables.filter((t) => t.isActive).length;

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
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 60, width: "100%", maxWidth: 820, alignSelf: "center" }}
          keyboardShouldPersistTaps="handled"
        >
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

          {/* Areas, in the café's order */}
          <View className="bg-gray-200/60 rounded-2xl px-3 py-3 mb-4">
            <Text className="text-sm font-extrabold text-gray-700 mb-1 px-1">Area</Text>
            <Text className="text-[11px] font-bold text-gray-500 mb-2 px-1">
              Urutan area di sini adalah urutan di daftar meja kasir. Meja tanpa area masuk {NO_AREA_NAME}.
            </Text>
            {areas.map((a, i) => (
              <AreaRow
                key={a.id}
                area={a}
                tableCount={tables.filter((t) => t.areaId === a.id).length}
                isFirst={i === 0}
                isLast={i === areas.length - 1}
                onMove={(dir) => moveArea(i, dir)}
                onChanged={load}
                onError={setError}
                onDelete={() => setDeleteArea(a)}
              />
            ))}
            <View className="flex-row items-center gap-2 mt-1">
              <TextInput
                value={newArea}
                onChangeText={setNewArea}
                maxLength={40}
                placeholder="Nama area, mis. Area Jurang"
                className="flex-1 bg-white rounded-xl px-3 py-2.5 text-sm font-bold text-gray-800"
              />
              <TouchableOpacity onPress={addAreaRow} className="bg-green-500 rounded-xl px-4 py-2.5">
                <Text className="text-xs font-extrabold text-white">Tambah area</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* Add tables */}
          <View className="bg-white rounded-2xl px-4 py-4 mb-4">
            <Text className="text-sm font-extrabold text-gray-700 mb-2">Tambah meja</Text>

            <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">Ke area</Text>
            <View className="flex-row flex-wrap gap-1.5 mb-3">
              {areaChoices.map((a) => {
                const on = addAreaId === a.id;
                return (
                  <TouchableOpacity
                    key={a.id ?? "none"}
                    onPress={() => setAddArea(a.id)}
                    className={`rounded-full px-3 py-1.5 border-2 ${on ? "bg-gray-900 border-gray-900" : "bg-white border-gray-200"}`}
                  >
                    <Text className={`text-xs font-extrabold ${on ? "text-white" : "text-gray-700"}`}>{a.name}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View className="flex-row bg-gray-100 rounded-xl p-1 mb-3 self-start">
              {(
                [
                  { mode: "many", label: "Banyak sekaligus" },
                  { mode: "one", label: "Satu meja" },
                ] as const
              ).map((m) => (
                <TouchableOpacity
                  key={m.mode}
                  onPress={() => setAddMode(m.mode)}
                  className={`rounded-lg px-3 py-1.5 ${addMode === m.mode ? "bg-white" : ""}`}
                >
                  <Text className={`text-xs font-extrabold ${addMode === m.mode ? "text-gray-900" : "text-gray-500"}`}>
                    {m.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            {addMode === "one" ? (
              <View className="flex-row items-center gap-2">
                <TextInput
                  value={newLabel}
                  onChangeText={setNewLabel}
                  maxLength={40}
                  autoCapitalize="characters"
                  placeholder="Kode meja, mis. C1"
                  className="flex-1 bg-gray-50 rounded-xl px-3 py-3 text-sm font-bold text-gray-800"
                />
                <TouchableOpacity
                  disabled={adding}
                  onPress={addTables}
                  className="bg-green-500 rounded-xl px-4 py-3"
                >
                  <Text className="text-xs font-extrabold text-white">Tambah</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <>
                <View className="flex-row items-end gap-2">
                  <View className="flex-1">
                    <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">Awalan</Text>
                    <TextInput
                      value={bulkPrefix}
                      onChangeText={setBulkPrefix}
                      maxLength={36}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      placeholder="J3-"
                      className="bg-gray-50 rounded-xl px-3 py-3 text-sm font-bold text-gray-800"
                    />
                  </View>
                  <View className="w-20">
                    <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">Dari</Text>
                    <TextInput
                      value={bulkFrom}
                      onChangeText={setBulkFrom}
                      maxLength={4}
                      keyboardType="number-pad"
                      placeholder="01"
                      className="bg-gray-50 rounded-xl px-3 py-3 text-sm font-bold text-gray-800 text-center"
                    />
                  </View>
                  <View className="w-20">
                    <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-1">Sampai</Text>
                    <TextInput
                      value={bulkTo}
                      onChangeText={setBulkTo}
                      maxLength={4}
                      keyboardType="number-pad"
                      placeholder="05"
                      className="bg-gray-50 rounded-xl px-3 py-3 text-sm font-bold text-gray-800 text-center"
                    />
                  </View>
                </View>
                <Text className="text-[11px] font-bold text-gray-500 mt-2">
                  Angka nol di depan (01) dipakai untuk semua nomor: J3- 01 sampai 05 menjadi J3-01 … J3-05. Tanpa nol (1
                  sampai 3) menjadi C1, C2, C3. Kode yang sudah ada dilewati.
                </Text>
                {bulkTo.trim().length > 0 && (
                  <View className={`rounded-xl px-3 py-2.5 mt-2 ${"error" in bulkPlan ? "bg-red-50" : "bg-blue-50"}`}>
                    {"error" in bulkPlan ? (
                      <Text className="text-xs font-bold text-red-500">{bulkPlan.error}</Text>
                    ) : (
                      <>
                        <Text className="text-xs font-extrabold text-blue-800">
                          {bulkPlan.labels.length <= 6
                            ? bulkPlan.labels.join(", ")
                            : `${bulkPlan.labels.slice(0, 3).join(", ")} … ${bulkPlan.labels[bulkPlan.labels.length - 1]}`}
                        </Text>
                        <Text className="text-[11px] font-bold text-blue-700 mt-0.5">
                          {bulkPlan.labels.length - bulkExisting.length} meja baru ke{" "}
                          {areaChoices.find((a) => a.id === addAreaId)?.name ?? NO_AREA_NAME}
                          {bulkExisting.length > 0 ? `, ${bulkExisting.length} sudah ada (${bulkExisting.join(", ")})` : ""}
                        </Text>
                      </>
                    )}
                  </View>
                )}
                <TouchableOpacity
                  disabled={adding || "error" in bulkPlan || bulkPlan.labels.length === bulkExisting.length}
                  onPress={addTables}
                  className={`bg-green-500 rounded-xl py-3 items-center mt-3 ${
                    adding || "error" in bulkPlan || bulkPlan.labels.length === bulkExisting.length ? "opacity-40" : ""
                  }`}
                >
                  <Text className="text-sm font-extrabold text-white">
                    {"error" in bulkPlan
                      ? "Tambah meja"
                      : `Tambah ${bulkPlan.labels.length - bulkExisting.length} meja`}
                  </Text>
                </TouchableOpacity>
              </>
            )}
          </View>

          {activeCount > 0 && (
            <TouchableOpacity
              onPress={() => printTables(tables.filter((t) => t.isActive))}
              className="flex-row items-center justify-center gap-2 bg-blue-500 rounded-2xl py-3 mb-4"
            >
              <Printer size={16} color="#fff" />
              <Text className="text-sm font-extrabold text-white">
                Cetak QR semua area · {activeCount} meja{Platform.OS === "web" ? " (A4)" : ""}
              </Text>
            </TouchableOpacity>
          )}

          {tables.length > 0 && (
            <View className="flex-row items-center bg-white rounded-xl px-3 mb-3">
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
          )}

          {tables.length === 0 && (
            <Text className="text-center text-sm font-bold text-gray-300 mt-6">Belum ada meja.</Text>
          )}
          {searching && sections.length === 0 && (
            <Text className="text-center text-sm font-bold text-gray-300 mt-6">Tidak ada meja &quot;{query.trim()}&quot;.</Text>
          )}

          {sections.map((g) => {
            const key = String(g.areaId ?? "none");
            // Folded until opened, so 48 tables don't make one long page;
            // a search opens every section it found something in.
            const open = searching || openSections.has(key);
            const active = g.items.filter((t) => t.isActive);
            return (
              <View key={key} className="mb-3">
                <View className="flex-row items-center gap-2 bg-white rounded-2xl px-4 py-3">
                  <TouchableOpacity
                    className="flex-row items-center gap-2 flex-1"
                    disabled={searching}
                    onPress={() =>
                      setOpenSections((prev) => {
                        const next = new Set(prev);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      })
                    }
                  >
                    {open ? <ChevronDown size={18} color="#374151" /> : <ChevronRight size={18} color="#374151" />}
                    <View className="flex-1">
                      <Text className="text-base font-black text-gray-900">{g.name}</Text>
                      <Text className="text-[11px] font-bold text-gray-400" numberOfLines={1}>
                        {g.items.length === 0
                          ? "Belum ada meja"
                          : `${g.items.length} meja: ${g.items.map((t) => t.label).join(", ")}`}
                      </Text>
                    </View>
                  </TouchableOpacity>
                  {active.length > 0 && (
                    <TouchableOpacity
                      onPress={() => printTables(active)}
                      className="flex-row items-center gap-1 bg-blue-50 rounded-lg px-2.5 py-2"
                    >
                      <Printer size={14} color="#3a7bd5" />
                      <Text className="text-[11px] font-extrabold text-blue-600">Cetak QR area</Text>
                    </TouchableOpacity>
                  )}
                </View>
                {open && (
                  <View className="mt-2 pl-2">
                    {g.items.length > 1 && !searching && (
                      <Text className="text-[11px] font-bold text-gray-400 mb-1.5 px-1">
                        Urutan di sini adalah urutan meja di daftar kasir. Pindahkan dengan panah naik dan turun.
                      </Text>
                    )}
                    {g.items.map((t, i) => (
                      <TableRow
                        key={t.id}
                        table={t}
                        areas={areas}
                        isFirst={i === 0}
                        isLast={i === g.items.length - 1}
                        canMove={!searching && g.items.length > 1}
                        onMove={(dir) => moveTable(g.items, i, dir)}
                        onChanged={load}
                        onError={setError}
                        onPrint={(tt) => printTables([tt])}
                      />
                    ))}
                  </View>
                )}
              </View>
            );
          })}
        </ScrollView>
      )}

      <ConfirmDialog
        visible={deleteArea != null}
        destructive
        title={`Hapus area ${deleteArea?.name ?? ""}?`}
        message={
          tables.some((t) => t.areaId === deleteArea?.id)
            ? `${tables.filter((t) => t.areaId === deleteArea?.id).length} meja di area ini pindah ke ${NO_AREA_NAME}. Mejanya dan stiker QR-nya tetap berlaku.`
            : "Area ini belum punya meja."
        }
        confirmLabel="Hapus area"
        onCancel={() => setDeleteArea(null)}
        onConfirm={confirmDeleteArea}
      />

      <PrinterSelector
        visible={printTargets !== null}
        initialRole="cashier"
        onClose={() => setPrintTargets(null)}
        onConnected={async (_role, device) => {
          const items = printTargets ?? [];
          setPrintTargets(null);
          const { error } = await printTableQrCodes(device, items);
          if (error) setError(error);
          else setNotice(`${items.length} QR tercetak.`);
        }}
      />
    </SafeAreaView>
  );
}
