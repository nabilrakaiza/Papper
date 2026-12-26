// Superadmin home: everything at a glance, each part a way into its screen.
//
//   Perlu perhatian   what wants doing now: QR orders waiting, empty stock,
//                     unpaid orders from earlier days, the kitchen switched off
//                     or its alarm silenced, the monthly non-stock check due
//   Penjualan         today's takings and orders (daily_sales_report, the
//                     cashier's own figures), plus orders still unpaid
//   Meja & QR         tables in use (staff_tables) and QR orders waiting
//   Stok              empty and low items (the Stok screen's rule: 5 or less)
//   Bahan non-stok    last month's check (non_stock_usage_check)
//   Dapur             kitchen system and alarm (kitchen_settings)
//   Promo member      this month's promo (member_promo_log)
//
// Read only: every query is one another screen already makes, so this page
// adds no database rule. Reloads on opening, every minute, and on pull.
// Big numbers and plain labels, for older eyes; one column on a phone, two on
// a tablet or the web.
import { useCallback, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect, Href } from "expo-router";
import {
  AlertTriangle,
  BarChart2,
  BookText,
  ChefHat,
  ChevronRight,
  CircleCheck,
  Leaf,
  Package,
  QrCode,
  RefreshCw,
  Star,
  TrendingDown,
  UserCircle,
} from "lucide-react-native";
import { supabase } from "../../../lib/supabase";
import { useAuth } from "../../../context/AuthContext";
import { useKitchenSettings } from "../../../hooks/useKitchenSettings";
import { isJakartaWeekend } from "../../../lib/kitchenStatus";
import { addMonths, endOfMonth, startOfMonth, todayJakarta } from "../../../lib/jakartaDate";
import { fetchPromoLog } from "../../../lib/members";
import { discountLabel, windowLabel } from "../../../lib/memberPromos";
import { isTableOpen } from "../../../lib/tableAreas";
import { MemberPromo } from "../../../types/member";
import { DailySalesReport } from "../../../types/owner";
import { TABLE_REQUEST_TTL_MINUTES } from "../../../types/tables";
import { toStaffTable } from "../../../context/TableRequestContext";

const ACCENT = "#3a7bd5";
/** Same as StockCard's default: 5 or fewer is "hampir habis". */
const LOW_STOCK = 5;
/** Spend within 15% of the estimate is "sesuai perkiraan", as on Cek Bulanan. */
const CHECK_TOLERANCE = 0.15;
/** The first days of a month, when last month's non-stock check is due. */
const CHECK_DUE_DAYS = 7;

const MONTHS = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
];
const DAYS = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];

function rupiah(n: number) {
  return "Rp " + Math.round(n).toLocaleString("id-ID");
}

function longDate(iso: string) {
  const [y, m, d] = iso.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${DAYS[day]}, ${d} ${MONTHS[m - 1]} ${y}`;
}

const monthName = (iso: string) => MONTHS[Number(iso.slice(5, 7)) - 1];

/** Midnight today in Jakarta, as an instant. */
function startOfTodayJakarta(): string {
  return new Date(`${todayJakarta()}T00:00:00+07:00`).toISOString();
}

type StockRow = { name: string; quantity: number; unit: string };
type CheckItem = { name: string; spend: number; estimated_cost: number; is_active: boolean };

type Summary = {
  sales: { collected: number; transactions: number } | null;
  unpaid: { total: number; earlier: number } | null;
  tables: { open: number; total: number } | null;
  waitingRequests: number | null;
  stock: { empty: StockRow[]; low: StockRow[] } | null;
  nonStock: { items: number; offEstimate: CheckItem[] } | null;
  promos: MemberPromo[] | null;
};

const EMPTY: Summary = {
  sales: null,
  unpaid: null,
  tables: null,
  waitingRequests: null,
  stock: null,
  nonStock: null,
  promos: null,
};

/** Each part loads on its own, so one failing query blanks only its card. */
async function loadSummary(): Promise<Summary> {
  const today = todayJakarta();
  const lastMonth = addMonths(startOfMonth(today), -1);
  const since = new Date(Date.now() - TABLE_REQUEST_TTL_MINUTES * 60_000).toISOString();

  const [sales, unpaid, tables, requests, stock, check, promos] = await Promise.all([
    supabase.rpc("daily_sales_report", { p_date: today }),
    supabase.from("orders").select("id, created_at").eq("status", "unpaid"),
    supabase.rpc("staff_tables"),
    supabase.from("table_requests").select("id").eq("status", "pending").gt("created_at", since),
    supabase.from("stock").select("name, quantity, unit").eq("is_active", true).order("quantity"),
    supabase.rpc("non_stock_usage_check", { p_from: lastMonth, p_to: endOfMonth(lastMonth) }),
    fetchPromoLog(),
  ]);

  const todayStart = startOfTodayJakarta();
  const checkItems = ((check.data as { items?: CheckItem[] } | null)?.items ?? []).filter((i) => i.is_active);

  return {
    sales: sales.error
      ? null
      : {
          collected: (sales.data as DailySalesReport).summary.collected,
          transactions: (sales.data as DailySalesReport).summary.transactions,
        },
    unpaid: unpaid.error
      ? null
      : { total: unpaid.data.length, earlier: unpaid.data.filter((o) => o.created_at < todayStart).length },
    tables: tables.error
      ? null
      : (() => {
          const list = ((tables.data as any[]) ?? []).map(toStaffTable);
          return { open: list.filter(isTableOpen).length, total: list.length };
        })(),
    waitingRequests: requests.error ? null : requests.data.length,
    stock: stock.error
      ? null
      : {
          empty: (stock.data as StockRow[]).filter((s) => s.quantity <= 0),
          low: (stock.data as StockRow[]).filter((s) => s.quantity > 0 && s.quantity <= LOW_STOCK),
        },
    nonStock: check.error
      ? null
      : {
          items: checkItems.length,
          offEstimate: checkItems.filter(
            (i) => i.estimated_cost > 0 && Math.abs(i.spend / i.estimated_cost - 1) > CHECK_TOLERANCE
          ),
        },
    promos: promos.error ? null : (promos.data ?? []).filter((p) => p.state === "running"),
  };
}

// ---------------------------------------------------------------------------

function Card({
  title,
  Icon,
  color,
  onPress,
  action,
  children,
  wide,
}: {
  title: string;
  Icon: typeof Package;
  color: string;
  onPress: () => void;
  action: string;
  children: React.ReactNode;
  wide: boolean;
}) {
  return (
    <View style={{ width: wide ? "50%" : "100%", padding: 6 }}>
      <TouchableOpacity
        onPress={onPress}
        activeOpacity={0.8}
        className="bg-white rounded-3xl px-5 py-5 flex-1"
        accessibilityRole="button"
        accessibilityLabel={`${title}. ${action}`}
      >
        <View className="flex-row items-center gap-2 mb-3">
          <Icon size={22} color={color} />
          <Text className="text-lg font-black text-gray-800 flex-1">{title}</Text>
        </View>
        <View className="flex-1">{children}</View>
        <View className="flex-row items-center justify-end gap-1 mt-4">
          <Text className="text-base font-extrabold text-blue-600">{action}</Text>
          <ChevronRight size={18} color={ACCENT} />
        </View>
      </TouchableOpacity>
    </View>
  );
}

function Big({ value, tone = "text-gray-900" }: { value: string; tone?: string }) {
  return <Text className={`text-4xl font-black ${tone}`}>{value}</Text>;
}

function Line({ children, tone = "text-gray-600" }: { children: React.ReactNode; tone?: string }) {
  return <Text className={`text-base font-bold mt-1 ${tone}`}>{children}</Text>;
}

function Unavailable() {
  return <Line tone="text-gray-400">Gagal memuat. Tarik ke bawah untuk mencoba lagi.</Line>;
}

type Attention = { key: string; text: string; href: Href; urgent: boolean };

function go(href: Href) {
  router.push(href);
}

// ---------------------------------------------------------------------------

export default function SuperadminHomeScreen() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";
  const { width } = useWindowDimensions();
  const wide = width >= 700;

  const { settings: kitchen, refetch: refetchKitchen } = useKitchenSettings();
  const [summary, setSummary] = useState<Summary>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      setSummary(await loadSummary());
      setUpdatedAt(new Date());
    } catch (e) {
      console.error("Failed to load the summary:", e);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (!isSuperadmin) return;
      load();
      refetchKitchen();
      const t = setInterval(load, 60_000);
      return () => clearInterval(t);
    }, [isSuperadmin, load, refetchKitchen])
  );

  const refresh = async () => {
    setRefreshing(true);
    await Promise.all([load(), refetchKitchen()]);
    setRefreshing(false);
  };

  const today = todayJakarta();
  const lastMonth = addMonths(startOfMonth(today), -1);
  const checkDue = Number(today.slice(8, 10)) <= CHECK_DUE_DAYS;

  const attention = useMemo(() => {
    const list: Attention[] = [];
    const s = summary;
    if (s.waitingRequests) {
      list.push({
        key: "qr",
        text: `${s.waitingRequests} pesanan QR menunggu kasir`,
        href: "/(admin)/(tabs)/tables",
        urgent: true,
      });
    }
    if (kitchen && !kitchen.kitchenEnabled) {
      list.push({ key: "kitchen", text: "Sistem dapur dimatikan", href: "/(admin)/(tabs)/kitchen-alarm", urgent: true });
    } else if (kitchen && !kitchen.alarmEnabled) {
      list.push({ key: "alarm", text: "Alarm dapur dimatikan", href: "/(admin)/(tabs)/kitchen-alarm", urgent: false });
    }
    if (s.stock?.empty.length) {
      list.push({ key: "empty", text: `${s.stock.empty.length} bahan stok habis`, href: "/(admin)/(tabs)", urgent: true });
    }
    if (s.unpaid?.earlier) {
      list.push({
        key: "unpaid",
        text: `${s.unpaid.earlier} pesanan dari hari sebelumnya belum lunas`,
        href: "/(admin)/(tabs)/orders",
        urgent: true,
      });
    }
    if (s.stock?.low.length) {
      list.push({ key: "low", text: `${s.stock.low.length} bahan stok hampir habis`, href: "/(admin)/(tabs)", urgent: false });
    }
    if (checkDue && s.nonStock && s.nonStock.items > 0) {
      list.push({
        key: "check",
        text: `Waktunya cek bulanan bahan non-stok (${monthName(lastMonth)})`,
        href: "/(admin)/(tabs)/non-stock-check",
        urgent: false,
      });
    }
    if (s.promos && s.promos.length === 0) {
      list.push({
        key: "promo",
        text: "Belum ada promo member bulan ini",
        href: "/(admin)/(tabs)/members",
        urgent: false,
      });
    }
    return list;
  }, [summary, kitchen, checkDue, lastMonth]);

  if (!isSuperadmin) {
    return (
      <SafeAreaView className="flex-1 bg-gray-100 items-center justify-center">
        <Text className="text-sm font-bold text-gray-400">Halaman ini khusus superadmin.</Text>
      </SafeAreaView>
    );
  }

  const s = summary;
  const minutesToday = kitchen ? (isJakartaWeekend() ? kitchen.weekendMinutes : kitchen.weekdayMinutes) : null;

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <ScrollView
        contentContainerStyle={{ padding: wide ? 20 : 10, paddingBottom: 48 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <View style={{ width: "100%", maxWidth: 1100, alignSelf: "center" }}>
          {/* Header */}
          <View className="flex-row items-center justify-between gap-3 px-1.5 pt-2 pb-3">
            <View className="flex-1">
              <Text className="text-3xl font-black text-gray-900">Ringkasan</Text>
              <Text className="text-base font-bold text-gray-500">
                {longDate(today)}
                {profile?.name ? ` · ${profile.name}` : ""}
              </Text>
            </View>
            <TouchableOpacity
              onPress={refresh}
              className="flex-row items-center gap-2 bg-white rounded-2xl px-4 py-3"
              accessibilityLabel="Muat ulang"
            >
              {refreshing ? <ActivityIndicator size="small" color={ACCENT} /> : <RefreshCw size={18} color="#374151" />}
              {wide && <Text className="text-base font-extrabold text-gray-700">Muat ulang</Text>}
            </TouchableOpacity>
          </View>

          {loading ? (
            <View className="items-center py-24">
              <ActivityIndicator size="large" color={ACCENT} />
            </View>
          ) : (
            <>
              {/* Needs attention */}
              <View style={{ padding: 6 }}>
                {attention.length === 0 ? (
                  <View className="bg-green-50 rounded-3xl px-5 py-4 flex-row items-center gap-3">
                    <CircleCheck size={26} color="#16a34a" />
                    <Text className="text-lg font-black text-green-700 flex-1">Semua aman. Tidak ada yang perlu ditangani.</Text>
                  </View>
                ) : (
                  <View className="bg-white rounded-3xl px-5 py-4">
                    <View className="flex-row items-center gap-2 mb-1">
                      <AlertTriangle size={22} color="#ea580c" />
                      <Text className="text-lg font-black text-gray-800">Perlu perhatian</Text>
                    </View>
                    {attention.map((a) => (
                      <TouchableOpacity
                        key={a.key}
                        onPress={() => go(a.href)}
                        className="flex-row items-center gap-3 py-3 border-t border-gray-100"
                      >
                        <View
                          style={{ width: 12, height: 12, borderRadius: 6 }}
                          className={a.urgent ? "bg-red-500" : "bg-yellow-400"}
                        />
                        <Text className={`text-base font-extrabold flex-1 ${a.urgent ? "text-red-700" : "text-gray-700"}`}>
                          {a.text}
                        </Text>
                        <ChevronRight size={20} color="#9ca3af" />
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
              </View>

              <View className="flex-row flex-wrap">
                <Card
                  title="Penjualan hari ini"
                  Icon={BarChart2}
                  color="#16a34a"
                  action="Lihat penjualan"
                  onPress={() => go("/(admin)/(tabs)/sales")}
                  wide={wide}
                >
                  {s.sales ? (
                    <>
                      <Big value={rupiah(s.sales.collected)} />
                      <Line>{s.sales.transactions} pesanan lunas</Line>
                    </>
                  ) : (
                    <Unavailable />
                  )}
                  {s.unpaid && (
                    <Line tone={s.unpaid.earlier ? "text-red-600" : "text-gray-600"}>
                      {s.unpaid.total} pesanan belum lunas
                      {s.unpaid.earlier ? `, ${s.unpaid.earlier} dari hari sebelumnya` : ""}
                    </Line>
                  )}
                </Card>

                <Card
                  title="Meja & QR"
                  Icon={QrCode}
                  color={ACCENT}
                  action="Atur meja & QR"
                  onPress={() => go("/(admin)/(tabs)/tables")}
                  wide={wide}
                >
                  {s.tables ? (
                    <>
                      <Big value={`${s.tables.open} meja terisi`} />
                      <Line>dari {s.tables.total} meja aktif</Line>
                    </>
                  ) : (
                    <Unavailable />
                  )}
                  {s.waitingRequests != null && (
                    <Line tone={s.waitingRequests ? "text-red-600" : "text-gray-600"}>
                      {s.waitingRequests ? `${s.waitingRequests} pesanan QR menunggu kasir` : "Tidak ada pesanan QR menunggu"}
                    </Line>
                  )}
                </Card>

                <Card
                  title="Stok"
                  Icon={Package}
                  color="#ea580c"
                  action="Buka stok"
                  onPress={() => go("/(admin)/(tabs)")}
                  wide={wide}
                >
                  {s.stock ? (
                    s.stock.empty.length + s.stock.low.length === 0 ? (
                      <>
                        <Big value="Aman" tone="text-green-600" />
                        <Line>Tidak ada bahan yang habis atau hampir habis</Line>
                      </>
                    ) : (
                      <>
                        <View className="flex-row flex-wrap gap-x-6">
                          <View>
                            <Big value={String(s.stock.empty.length)} tone={s.stock.empty.length ? "text-red-600" : "text-gray-900"} />
                            <Line>habis</Line>
                          </View>
                          <View>
                            <Big value={String(s.stock.low.length)} tone={s.stock.low.length ? "text-yellow-600" : "text-gray-900"} />
                            <Line>hampir habis</Line>
                          </View>
                        </View>
                        <Line tone="text-gray-500">
                          {[...s.stock.empty, ...s.stock.low]
                            .slice(0, 4)
                            .map((r) => `${r.name} (${Math.max(0, r.quantity)} ${r.unit})`)
                            .join(", ")}
                          {s.stock.empty.length + s.stock.low.length > 4 ? ", ..." : ""}
                        </Line>
                      </>
                    )
                  ) : (
                    <Unavailable />
                  )}
                </Card>

                <Card
                  title="Bahan non-stok"
                  Icon={Leaf}
                  color="#65a30d"
                  action="Cek bulanan"
                  onPress={() => go("/(admin)/(tabs)/non-stock-check")}
                  wide={wide}
                >
                  {s.nonStock ? (
                    s.nonStock.items === 0 ? (
                      <Line>Belum ada bahan non-stok.</Line>
                    ) : (
                      <>
                        <Big
                          value={s.nonStock.offEstimate.length ? `${s.nonStock.offEstimate.length} perlu dicek` : "Sesuai"}
                          tone={s.nonStock.offEstimate.length ? "text-yellow-600" : "text-green-600"}
                        />
                        <Line>
                          {s.nonStock.offEstimate.length
                            ? `Belanja ${monthName(lastMonth)} beda lebih dari 15% dari perkiraan: ${s.nonStock.offEstimate
                                .slice(0, 3)
                                .map((i) => i.name)
                                .join(", ")}${s.nonStock.offEstimate.length > 3 ? ", ..." : ""}`
                            : `Belanja ${monthName(lastMonth)} sesuai perkiraan`}
                        </Line>
                        {checkDue && <Line tone="text-blue-600">Waktunya cek bulanan.</Line>}
                      </>
                    )
                  ) : (
                    <Unavailable />
                  )}
                </Card>

                <Card
                  title="Dapur"
                  Icon={ChefHat}
                  color="#f97316"
                  action="Atur dapur & alarm"
                  onPress={() => go("/(admin)/(tabs)/kitchen-alarm")}
                  wide={wide}
                >
                  {kitchen ? (
                    <>
                      <Big
                        value={kitchen.kitchenEnabled ? "Menyala" : "Dimatikan"}
                        tone={kitchen.kitchenEnabled ? "text-green-600" : "text-red-600"}
                      />
                      <Line>
                        {!kitchen.kitchenEnabled
                          ? "Layar dapur mati, tidak ada alarm pesanan lama"
                          : kitchen.alarmEnabled
                          ? `Alarm menyala: merah dan bunyi di menit ${minutesToday} hari ini`
                          : "Alarm dimatikan"}
                      </Line>
                    </>
                  ) : (
                    <ActivityIndicator color={ACCENT} />
                  )}
                </Card>

                <Card
                  title="Promo member bulan ini"
                  Icon={Star}
                  color="#eab308"
                  action="Buka member & promo"
                  onPress={() => go("/(admin)/(tabs)/members")}
                  wide={wide}
                >
                  {s.promos ? (
                    s.promos.length === 0 ? (
                      <>
                        <Big value="Belum ada" tone="text-gray-400" />
                        <Line>Tidak ada promo yang berjalan bulan {monthName(today)}.</Line>
                      </>
                    ) : (
                      s.promos.map((p) => (
                        <View key={p.id} className="mb-2">
                          <Text className="text-2xl font-black text-gray-900">{p.title}</Text>
                          <Line>
                            {[
                              p.discount_type && p.discount_value != null
                                ? discountLabel(p.discount_type, p.discount_value)
                                : null,
                              windowLabel(p),
                              `dipakai ${p.uses} kali`,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Line>
                        </View>
                      ))
                    )
                  ) : (
                    <Unavailable />
                  )}
                </Card>
              </View>

              {/* The other screens */}
              <View style={{ padding: 6 }}>
                <Text className="text-base font-extrabold text-gray-500 mb-2 px-1">Buka halaman lain</Text>
                <View className="flex-row flex-wrap gap-2">
                  {(
                    [
                      { label: "Stok", href: "/(admin)/(tabs)", Icon: Package },
                      { label: "HPP", href: "/(admin)/(tabs)/cogs", Icon: TrendingDown },
                      { label: "Pembelian", href: "/(admin)/(tabs)/purchase", Icon: BookText },
                      { label: "Penjualan", href: "/(admin)/(tabs)/sales", Icon: BarChart2 },
                      { label: "Meja & QR", href: "/(admin)/(tabs)/tables", Icon: QrCode },
                      { label: "Dapur & alarm", href: "/(admin)/(tabs)/kitchen-alarm", Icon: ChefHat },
                      { label: "Member", href: "/(admin)/(tabs)/members", Icon: Star },
                      { label: "Profil", href: "/(admin)/(tabs)/profile", Icon: UserCircle },
                    ] as { label: string; href: Href; Icon: typeof Package }[]
                  ).map(({ label, href, Icon }) => (
                    <TouchableOpacity
                      key={label}
                      onPress={() => go(href)}
                      className="flex-row items-center gap-2 bg-white rounded-2xl px-4 py-3"
                    >
                      <Icon size={18} color={ACCENT} />
                      <Text className="text-base font-extrabold text-gray-700">{label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {updatedAt && (
                <Text className="text-sm font-bold text-gray-400 text-center mt-4">
                  Diperbarui{" "}
                  {updatedAt.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" })}
                  . Muat ulang otomatis setiap menit.
                </Text>
              )}
            </>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
