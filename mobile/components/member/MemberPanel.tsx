import { useEffect, useState } from "react";
import { View, Text, TouchableOpacity, ActivityIndicator } from "react-native";
import { Cake, Gift, Megaphone, Star, Tag, X } from "lucide-react-native";
import { Order, OrderItem, MemberBenefitKind } from "../../types/order";
import { MemberCard, MemberSettings, PromoQuote } from "../../types/member";
import {
  applyMemberBenefit,
  applyMemberPromo,
  fetchMemberCard,
  fetchPromoQuote,
  formatPhone,
  removeMemberBenefit,
  setOrderMember,
} from "../../lib/members";
import { BENEFIT_LABEL } from "../../lib/memberBenefits";
import { discountLabel, limitsLabel, windowLabel } from "../../lib/memberPromos";
import { paymentFor } from "../../lib/splitBill";
import ConfirmDialog from "../ConfirmDialog";
import { MemberLookup } from "./MemberLookup";

function rupiah(n: number): string {
  return "Rp " + Math.round(n).toLocaleString("id-ID");
}

function dateLabel(iso: string): string {
  return new Date(iso).toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Jakarta",
  });
}

/** True when the order carries the "Member Baru" line. */
export function hasMembershipLine(order: Order, settings: MemberSettings | null): boolean {
  const id = settings?.membership_menu_id;
  return id != null && order.items.some((i) => i.menuId === id);
}

/**
 * True when the order sells a membership but nobody is linked to receive it.
 * The payment screen refuses to take payment then: the database would grant
 * no membership year without a member, and the customer would have paid for
 * nothing.
 */
export function membershipNeedsMember(order: Order, settings: MemberSettings | null): boolean {
  return hasMembershipLine(order, settings) && !order.memberId;
}

type Props = {
  order: Order;
  settings: MemberSettings | null;
  /** Paying, saving — anything that should freeze the panel. */
  disabled: boolean;
  /** Reload the order after a change, so totals and lines update. */
  onChanged: () => Promise<void>;
};

/**
 * The member block on the payment screen: link a member by WhatsApp number,
 * see their status, stamps, birthday and this month's promos, and put a
 * benefit or a promo on an eligible line. Every check is the database's; the buttons shown here
 * are only the ones likely to be accepted.
 */
export function MemberPanel({ order, settings, disabled, onChanged }: Props) {
  const [card, setCard] = useState<MemberCard | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The line waiting on "is it going into their tumbler?" before the discount.
  const [tumblerItem, setTumblerItem] = useState<OrderItem | null>(null);
  // The promo buttons, priced by the database for this order as it stands.
  const [quote, setQuote] = useState<PromoQuote | null>(null);

  // Reload the card and the promo quote whenever what they depend on changes:
  // the member, and the lines and benefits on this order (a reward applied here
  // spends the stamps it shows; a quantity or a new line changes what a promo
  // gives and whether a minimum spend is met).
  const benefitSignature = order.items
    .map((i) => `${i.id}:${i.quantity}:${i.price}:${i.discountKind ?? ""}`)
    .join(",");

  useEffect(() => {
    let cancelled = false;
    if (!order.memberId) {
      setCard(null);
      setQuote(null);
      return;
    }
    setLoading(true);
    Promise.all([
      fetchMemberCard(order.memberId),
      order.status === "unpaid" ? fetchPromoQuote(order.id) : Promise.resolve({ data: null, error: null }),
    ]).then(([c, q]) => {
      if (cancelled) return;
      setLoading(false);
      if (c.error) setError(c.error);
      else setCard(c.data);
      // A database without the promo migration has no quote: no promo buttons.
      setQuote(q.data);
    });
    return () => {
      cancelled = true;
    };
  }, [order.id, order.status, order.memberId, benefitSignature]);

  if (!settings) return null;

  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError("");
    try {
      const e = await action();
      if (e) setError(e);
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  const frozen = disabled || busy || order.status !== "unpaid";
  const anyBenefit = order.items.some((i) => i.discountKind);
  const membershipLine = hasMembershipLine(order, settings);
  const usedOnOrder = (kind: MemberBenefitKind) => order.items.some((i) => i.discountKind === kind);
  const lineLocked = (i: OrderItem) => paymentFor(order, i.customerNum ?? 1) !== undefined;

  const drinks = settings.drink_categories;
  const rewards = settings.reward_categories;

  /** Which benefits could go on this line right now. */
  const optionsFor = (i: OrderItem): MemberBenefitKind[] => {
    if (!card || i.menuId == null || !i.category || i.discountKind || lineLocked(i)) return [];
    const options: MemberBenefitKind[] = [];
    const isDrink = drinks.includes(i.category);
    const isReward = rewards.includes(i.category);
    if (isDrink && membershipLine && !usedOnOrder("welcome")) options.push("welcome");
    if (card.status === "active") {
      if (isReward && card.reward_available) options.push("reward");
      if (isReward && card.birthday_available) options.push("birthday");
      if (isDrink && !usedOnOrder("tumbler")) options.push("tumbler");
    }
    return options;
  };

  const amountFor = (i: OrderItem, kind: MemberBenefitKind) =>
    kind === "tumbler"
      ? Math.min(i.price, settings.tumbler_discount)
      : Math.min(i.price, settings.reward_cap);

  /** The promos the database would accept on this line now, with the amount. */
  const promosFor = (i: OrderItem) =>
    !card || card.status !== "active" || i.discountKind || lineLocked(i)
      ? []
      : (quote?.options ?? []).filter((o) => o.item_id === i.id);
  const appliedPromo = (i: OrderItem) => quote?.applied.find((a) => a.item_id === i.id);

  const lines = order.items.filter(
    (i) => i.discountKind || optionsFor(i).length > 0 || promosFor(i).length > 0
  );

  const statusBadge = card && (
    <View
      className={`rounded-full px-2.5 py-0.5 ${
        card.status === "active" ? "bg-green-100" : card.status === "expired" ? "bg-red-100" : "bg-amber-100"
      }`}
    >
      <Text
        className={`text-[11px] font-extrabold ${
          card.status === "active" ? "text-green-700" : card.status === "expired" ? "text-red-600" : "text-amber-700"
        }`}
      >
        {card.status === "active"
          ? `Aktif s/d ${card.expires_at ? dateLabel(card.expires_at) : "-"}`
          : card.status === "expired"
            ? `Berakhir ${card.expires_at ? dateLabel(card.expires_at) : ""}`
            : "Belum aktif"}
      </Text>
    </View>
  );

  return (
    <View className="bg-violet-50 rounded-3xl px-5 py-4 mb-4 border-2 border-violet-100">
      <View className="flex-row items-center justify-between mb-3">
        <View className="flex-row items-center gap-2">
          <Star size={15} color="#7c3aed" />
          <Text className="text-sm font-extrabold text-violet-800">Member</Text>
        </View>
        {order.memberId && !anyBenefit && order.status === "unpaid" && (
          <TouchableOpacity
            onPress={() => run(() => setOrderMember(order.id, null))}
            disabled={frozen}
            className="flex-row items-center gap-1"
          >
            <X size={13} color="#9ca3af" />
            <Text className="text-xs font-bold text-gray-400">Lepas</Text>
          </TouchableOpacity>
        )}
      </View>

      {!order.memberId ? (
        <>
          <MemberLookup
            disabled={frozen}
            onSelect={(m) => run(() => setOrderMember(order.id, m.id))}
          />
          {membershipLine && (
            <Text className="text-xs font-bold text-red-500 mt-2">
              Pesanan ini membeli Member Baru. Cari atau daftarkan membernya dulu sebelum bayar.
            </Text>
          )}
        </>
      ) : loading && !card ? (
        <ActivityIndicator size="small" color="#7c3aed" />
      ) : card ? (
        <>
          <View className="flex-row items-center justify-between flex-wrap gap-2">
            <View>
              <Text className="text-base font-black text-gray-900">{card.name}</Text>
              <Text className="text-xs font-bold text-gray-400">{formatPhone(card.phone)}</Text>
            </View>
            {statusBadge}
          </View>

          {card.status === "pending" && membershipLine && (
            <Text className="text-xs font-bold text-amber-700 mt-2">
              Membership aktif setelah pesanan ini dibayar.
            </Text>
          )}

          {/* Stamps */}
          <View className="flex-row items-center gap-1.5 mt-3">
            {Array.from({ length: card.stamps_per_reward }, (_, k) => (
              <View
                key={k}
                className={`w-5 h-5 rounded-full ${
                  k < Math.min(card.stamps, card.stamps_per_reward) ? "bg-violet-600" : "bg-white border-2 border-violet-200"
                }`}
              />
            ))}
            <Text className="text-xs font-extrabold text-violet-700 ml-1">
              {card.stamps}/{card.stamps_per_reward} stempel
            </Text>
          </View>
          {card.reward_available && (
            <View className="flex-row items-center gap-1.5 mt-1.5">
              <Gift size={13} color="#7c3aed" />
              <Text className="text-xs font-bold text-violet-700">
                Reward tersedia: 1 minuman/dessert gratis s/d {rupiah(settings.reward_cap)}
              </Text>
            </View>
          )}
          <Text className="text-[11px] font-bold text-gray-400 mt-1">
            1 stempel tiap pesanan di atas {rupiah(settings.stamp_min_total)} (setelah diskon & pajak), diberikan saat lunas.
          </Text>

          {/* Birthday */}
          {card.days_to_birthday !== null && (
            <View className="flex-row items-center gap-1.5 mt-2">
              <Cake size={13} color={card.birthday_available ? "#db2777" : "#9ca3af"} />
              <Text className={`text-xs font-bold ${card.birthday_available ? "text-pink-600" : "text-gray-400"}`}>
                {card.birthday_available
                  ? "Hadiah ulang tahun bisa dipakai sekarang"
                  : card.birthday_used
                    ? "Hadiah ulang tahun tahun ini sudah dipakai"
                    : card.days_to_birthday > 0
                      ? `Ulang tahun dalam ${card.days_to_birthday} hari`
                      : `Ulang tahun ${-card.days_to_birthday} hari lalu`}
              </Text>
            </View>
          )}

          {/* This month's promos: applied per line below, priced by the database. */}
          {card.status === "active" && (card.promos ?? []).length > 0 && (
            <View className="bg-white rounded-2xl px-3 py-2.5 mt-3">
              <View className="flex-row items-center gap-1.5 mb-1">
                <Tag size={13} color="#7c3aed" />
                <Text className="text-xs font-extrabold text-violet-800">Promo member bulan ini</Text>
              </View>
              {(card.promos ?? []).map((p) => {
                const note = !p.in_window
                  ? "di luar hari/jam promo"
                  : p.left === 0
                    ? "jatah member ini habis"
                    : p.left !== null
                      ? `sisa ${p.left}x untuk member ini`
                      : "";
                return (
                  <View key={p.id} className="mt-1">
                    <Text className={`text-xs font-extrabold ${p.in_window && p.left !== 0 ? "text-gray-800" : "text-gray-400"}`}>
                      {p.title} · {discountLabel(p.discount_type, p.discount_value)}
                      {note ? <Text className="text-[11px] font-bold text-amber-600"> · {note}</Text> : null}
                    </Text>
                    <Text className="text-[11px] font-bold text-gray-400">
                      {[windowLabel(p), ...limitsLabel(p)].join(" · ")}
                    </Text>
                  </View>
                );
              })}
            </View>
          )}

          {/* A free-text promo from the old editor: shown as text, applied by hand. */}
          {card.promo && card.status === "active" && (
            <View className="bg-white rounded-2xl px-3 py-2.5 mt-3">
              <View className="flex-row items-center gap-1.5">
                <Megaphone size={13} color="#7c3aed" />
                <Text className="text-xs font-extrabold text-violet-800">Promo bulan ini: {card.promo.title}</Text>
              </View>
              {!!card.promo.description && (
                <Text className="text-xs font-bold text-gray-500 mt-1">{card.promo.description}</Text>
              )}
              <Text className="text-[10px] font-bold text-gray-400 mt-1">Terapkan manual lewat diskon bila berlaku.</Text>
            </View>
          )}

          {/* Benefits per line */}
          {lines.length > 0 && (
            <View className="mt-3 border-t border-violet-100 pt-3">
              <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest mb-2">
                Benefit per item
              </Text>
              {lines.map((i) => (
                <View key={i.id} className="mb-2.5">
                  <Text className="text-sm font-bold text-gray-800">
                    {i.quantity}x {i.name}
                    <Text className="text-xs font-bold text-gray-400"> · {rupiah(i.price)}</Text>
                  </Text>
                  {i.discountKind ? (
                    <View className="flex-row items-center justify-between mt-1">
                      <Text className="text-xs font-extrabold text-violet-700 flex-1 pr-2">
                        ✓ {i.discountKind === "promo" && appliedPromo(i)
                          ? `Promo ${appliedPromo(i)!.title}`
                          : BENEFIT_LABEL[i.discountKind]}{" "}
                        −{rupiah(i.discountAmount ?? 0)}
                      </Text>
                      {!lineLocked(i) && order.status === "unpaid" && (
                        <TouchableOpacity onPress={() => run(() => removeMemberBenefit(i.id!))} disabled={frozen}>
                          <Text className="text-xs font-extrabold text-red-500">Hapus</Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  ) : (
                    <View className="flex-row flex-wrap gap-2 mt-1">
                      {optionsFor(i).map((kind) => (
                        <TouchableOpacity
                          key={kind}
                          onPress={() =>
                            kind === "tumbler"
                              ? setTumblerItem(i)
                              : run(() => applyMemberBenefit(i.id!, kind))
                          }
                          disabled={frozen}
                          className={`rounded-xl px-3 py-1.5 border-2 ${
                            frozen ? "border-gray-200 bg-gray-100" : "border-violet-300 bg-white"
                          }`}
                        >
                          <Text className={`text-xs font-extrabold ${frozen ? "text-gray-400" : "text-violet-700"}`}>
                            {BENEFIT_LABEL[kind]} −{rupiah(amountFor(i, kind))}
                          </Text>
                        </TouchableOpacity>
                      ))}
                      {promosFor(i).map((o) => (
                        <TouchableOpacity
                          key={`promo-${o.promo_id}`}
                          onPress={() => run(() => applyMemberPromo(i.id!, o.promo_id))}
                          disabled={frozen}
                          className={`max-w-full flex-row items-center gap-1 rounded-xl px-3 py-1.5 border-2 ${
                            frozen ? "border-gray-200 bg-gray-100" : "border-pink-300 bg-pink-50"
                          }`}
                        >
                          <Tag size={11} color={frozen ? "#9ca3af" : "#db2777"} />
                          {/* Shrinks to wrap: a long promo title ran past the
                              card's edge on a phone. */}
                          <Text className={`shrink text-xs font-extrabold ${frozen ? "text-gray-400" : "text-pink-700"}`}>
                            Promo {o.title} −{rupiah(o.amount)}
                            {o.uses > 1 ? ` (${o.uses}x)` : ""}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  )}
                </View>
              ))}
            </View>
          )}
        </>
      ) : null}

      {busy && <ActivityIndicator size="small" color="#7c3aed" style={{ marginTop: 8 }} />}
      {!!error && <Text className="text-xs font-bold text-red-500 mt-2">{error}</Text>}

      {/* The till can't see the cup, so the cashier confirms it. The discount
          is for the drink served in the member's own tumbler, not in ours. */}
      <ConfirmDialog
        visible={tumblerItem !== null}
        title="Diisi ke tumbler member?"
        message={`Diskon tumbler hanya untuk minuman yang diisi ke tumbler milik member, bukan ke gelas atau cup dari kami.${
          tumblerItem ? `\n\n${tumblerItem.name}: −${rupiah(Math.min(tumblerItem.price, settings.tumbler_discount))}` : ""
        }`}
        confirmLabel="Ya, di tumbler"
        cancelLabel="Bukan"
        onConfirm={() => {
          const item = tumblerItem;
          setTumblerItem(null);
          if (item) run(() => applyMemberBenefit(item.id!, "tumbler"));
        }}
        onCancel={() => setTumblerItem(null)}
      />
    </View>
  );
}
