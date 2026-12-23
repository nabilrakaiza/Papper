import { useEffect, useRef, useState } from "react";
import { View, Text } from "react-native";
import { supabase } from "@/lib/supabase";
import { describeError, useOwnerReport } from "@/context/OwnerReportContext";
import { BarList, Card, ErrorBanner, Loading, Notice, StatTile } from "@/components/owner/ui";
import { count, rupiah } from "@/components/owner/format";
import { BENEFIT_LABEL } from "@/lib/memberBenefits";
import { discountLabel } from "@/lib/memberPromos";
import type { MemberReport } from "@/types/owner";

const KINDS = ["reward", "birthday", "welcome", "tumbler", "promo"] as const;

/**
 * The owner's view of the member scheme: how many members, how many joined,
 * and what the benefits cost. Counts
 * and money only — the owner account never sees a member's name or number.
 */
export default function Member() {
  const { range, refreshKey, sales } = useOwnerReport();
  const [report, setReport] = useState<MemberReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const latest = useRef(0);

  useEffect(() => {
    const request = ++latest.current;
    setLoading(true);
    (async () => {
      const { data, error: rpcError } = await supabase.rpc("owner_member_report", {
        p_from: range.from,
        p_to: range.to,
      });
      if (request !== latest.current) return;
      if (rpcError || !data) {
        console.error("owner_member_report failed:", rpcError);
        setError(describeError(rpcError));
      } else {
        setReport(data as MemberReport);
        setError(null);
      }
      setLoading(false);
    })();
  }, [range, refreshKey, retry]);

  if (!report) return error ? <ErrorBanner message={error} onRetry={() => setRetry((r) => r + 1)} /> : <Loading />;

  const { members, sales: memberSales, benefits, member_orders } = report;
  // Older databases (before the promo migration) send no `promos`.
  const promos = report.promos ?? [];
  const given = KINDS.reduce((s, k) => s + (benefits[k]?.amount ?? 0), 0);
  const collected = sales?.summary.collected ?? 0;

  const rows = KINDS.filter((k) => benefits[k]).map((k) => ({
    key: k,
    label: BENEFIT_LABEL[k],
    value: benefits[k]!.amount,
    valueLabel: rupiah(benefits[k]!.amount),
    detail: `${count(benefits[k]!.count)} kali`,
  }));

  return (
    <View className="gap-4" style={{ opacity: loading ? 0.5 : 1 }}>
      <View className="flex-row flex-wrap gap-4">
        <StatTile
          label="Member terdaftar"
          value={count(members.total)}
          hint={`${count(members.consent)} setuju menerima promo`}
        />
        <StatTile label="Member baru" value={count(memberSales.joins)} hint="Mendaftar dalam periode ini" />
        <StatTile label="Stempel diberikan" value={count(report.stamps_earned)} hint="Dari pesanan lunas periode ini" />
        <StatTile
          label="Belanja member"
          value={rupiah(member_orders.collected)}
          hint={`${count(member_orders.orders)} pesanan dari ${count(member_orders.members)} member${
            collected > 0 ? ` · ${Math.round((member_orders.collected / collected) * 100)}% dari total diterima` : ""
          }`}
        />
        <StatTile label="Nilai benefit diberikan" value={rupiah(given)} hint="Dipotong dari harga item, sebelum diskon % dan pajak" />
      </View>

      <Card title="Benefit yang dipakai" subtitle="Pada pesanan lunas dalam periode ini">
        {rows.length === 0 ? (
          <Text className="text-sm font-bold text-gray-400 py-2">Belum ada benefit dipakai pada periode ini.</Text>
        ) : (
          <BarList rows={rows} />
        )}
      </Card>

      <Card title="Promo member" subtitle="Biaya tiap promo pada pesanan lunas dalam periode ini">
        {promos.length === 0 ? (
          <Text className="text-sm font-bold text-gray-400 py-2">Belum ada promo dipakai pada periode ini.</Text>
        ) : (
          <BarList
            rows={promos.map((p) => ({
              key: String(p.id),
              label: p.title,
              value: p.amount,
              valueLabel: rupiah(p.amount),
              detail: `${discountLabel(p.discount_type, p.discount_value)} · ${count(p.uses)} kali`,
            }))}
          />
        )}
      </Card>

      <Notice>
        Nama dan nomor member hanya bisa dilihat staf di aplikasi (Penjualan → Member). Halaman ini hanya
        menampilkan jumlah, sesuai UU PDP.
      </Notice>
    </View>
  );
}
