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

/** "1990-12-31" → "31 Desember 1990". */
function birthdayLabel(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

type Props = {
  order: Order;
  settings: MemberSettings | null;
  /** Paying, saving — anything that should freeze the panel. */
  disabled: boolean;
  /** Reload the order after a change, so totals and lines update. */
  onChanged: () => Promise<void>;
  /** True while the customer still has to be asked about a promo that fits. */
  onAskPromo: (asking: boolean) => void;
};

/**
 * The member block on the payment screen: link a member by WhatsApp number,
 * see their stamps, birthday and this month's promos, and put a
 * benefit or a promo on an eligible line. Every check is the database's; the buttons shown here
 * are only the ones likely to be accepted.
 */
export function MemberPanel({ order, settings, disabled, onChanged, onAskPromo }: Props) {
  const [card, setCard] = useState<MemberCard | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The line waiting on "have you seen their ID?" before the birthday treat.
  const [birthdayItem, setBirthdayItem] = useState<OrderItem | null>(null);
  // The member who said no to this month's promo on this order.
  const [promoDeclinedBy, setPromoDeclinedBy] = useState<number | null>(null);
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

  const lineLocked = (i: OrderItem) => paymentFor(order, i.customerNum ?? 1) !== undefined;

  /** The promos the database would accept on this line now, with the amount. */
  const promosFor = (i: OrderItem) =>
    !card || i.discountKind || lineLocked(i)
      ? []
      : (quote?.options ?? []).filter((o) => o.item_id === i.id);

  // A promo fits this order and nobody has said yes or no to it. Uses can be
  // limited, so it is the customer's choice: the payment screen waits for it.
  // Months without a promo never get here.
  const askPromo =
    order.status === "unpaid" &&
    (quote?.applied.length ?? 0) === 0 &&
    promoDeclinedBy !== order.memberId &&
    order.items.some((i) => promosFor(i).length > 0);
  useEffect(() => {
    onAskPromo(askPromo);
  }, [askPromo, onAskPromo]);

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
  // The birthday treat needs an order of a minimum size, counted the way the
  // database does: menu prices of every line, before discounts and tax.
  const spend = order.items.reduce((sum, i) => sum + i.price * i.quantity, 0);
  const birthdayShort = Math.max(settings.birthday_min_spend - spend, 0);

  /** Which benefits could go on this line right now. */
  const optionsFor = (i: OrderItem): MemberBenefitKind[] => {
    if (!card || i.menuId == null || !i.category || i.discountKind || lineLocked(i)) return [];
    if (!settings.reward_categories.includes(i.category)) return [];
    const options: MemberBenefitKind[] = [];
    if (card.reward_available) options.push("reward");
    if (card.birthday_available && birthdayShort === 0) options.push("birthday");
    return options;
  };

  /** Both vouchers go on one unit: a dearer one costs the difference, a cheaper one is free. */
  const amountFor = (i: OrderItem) => Math.min(i.price, settings.reward_cap);

  const appliedPromo = (i: OrderItem) => quote?.applied.find((a) => a.item_id === i.id);

  const rewardsReady = card ? Math.floor(card.stamps / card.stamps_per_reward) : 0;

  const lines = order.items.filter(
    (i) => i.discountKind || optionsFor(i).length > 0 || promosFor(i).length > 0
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
        <MemberLookup
          disabled={frozen}
          onSelect={(m) => run(() => setOrderMember(order.id, m.id))}
        />
      ) : loading && !card ? (
        <ActivityIndicator size="small" color="#7c3aed" />
      ) : card ? (
        <>
          <Text className="text-base font-black text-gray-900">{card.name}</Text>
          <Text className="text-xs font-bold text-gray-400">{formatPhone(card.phone)}</Text>

          {/* Stamps: fifteen dots do not fit one line on a phone. */}
          <View className="flex-row flex-wrap items-center gap-1.5 mt-3">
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
              <Text className="shrink text-xs font-bold text-violet-700">
                {rewardsReady > 1 ? `${rewardsReady} voucher tersedia` : "Voucher tersedia"}: {rupiah(settings.reward_cap)}{" "}
                untuk 1 porsi menu
              </Text>
            </View>
          )}
          <Text className="text-[11px] font-bold text-gray-400 mt-1">
            1 stempel tiap kelipatan {rupiah(settings.stamp_every)} dari total (setelah diskon & pajak), diberikan saat
            lunas. {card.stamps_per_reward} stempel = 1 voucher. Voucher tidak berlaku untuk pastry, paketan dan tambahan;
            harga di atas {rupiah(settings.reward_cap)} dibayar selisihnya.
          </Text>

          {/* Birthday */}
          {card.days_to_birthday !== null && (
            <View className="flex-row items-center gap-1.5 mt-2">
              <Cake size={13} color={card.birthday_available ? "#db2777" : "#9ca3af"} />
              <Text className={`shrink text-xs font-bold ${card.birthday_available ? "text-pink-600" : "text-gray-400"}`}>
                {card.birthday_available
                  ? birthdayShort > 0
                    ? `Voucher ulang tahun: minimal pesanan ${rupiah(settings.birthday_min_spend)}, kurang ${rupiah(birthdayShort)}`
                    : "Voucher ulang tahun bisa dipakai sekarang"
                  : card.birthday_used
                    ? "Voucher ulang tahun ini sudah dipakai"
                    : card.days_to_birthday > 0
                      ? `Ulang tahun dalam ${card.days_to_birthday} hari`
                      : `Ulang tahun ${-card.days_to_birthday} hari lalu`}
              </Text>
            </View>
          )}

          {/* This month's promos: applied per line below, priced by the database. */}
          {(card.promos ?? []).length > 0 && (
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

          {askPromo && (
            <View className="bg-pink-50 border-2 border-pink-200 rounded-2xl px-3 py-2.5 mt-3">
              <Text className="text-sm font-extrabold text-pink-700">
                Tanya pelanggan dulu: mau pakai promo ini?
              </Text>
              <Text className="text-xs font-bold text-gray-600 mt-0.5">
                Kalau mau, tekan tombol Promo di itemnya. Pembayaran bisa dilanjutkan setelah dijawab.
              </Text>
              <TouchableOpacity
                onPress={() => setPromoDeclinedBy(order.memberId ?? null)}
                disabled={frozen}
                className="self-start bg-white border-2 border-gray-200 rounded-xl px-3 py-1.5 mt-2"
              >
                <Text className="text-xs font-extrabold text-gray-600">Tidak pakai promo</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* A free-text promo from the old editor: shown as text, applied by hand. */}
          {card.promo && (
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
                            kind === "birthday"
                              ? setBirthdayItem(i)
                              : run(() => applyMemberBenefit(i.id!, kind))
                          }
                          disabled={frozen}
                          className={`max-w-full rounded-xl px-3 py-1.5 border-2 ${
                            frozen ? "border-gray-200 bg-gray-100" : "border-violet-300 bg-white"
                          }`}
                        >
                          <Text className={`text-xs font-extrabold ${frozen ? "text-gray-400" : "text-violet-700"}`}>
                            {BENEFIT_LABEL[kind]} −{rupiah(amountFor(i))}
                            {i.price > amountFor(i) ? `, selisih ${rupiah(i.price - amountFor(i))}` : ""}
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

      {/* Anyone can register with today's date as their birthday, so the
          cashier looks at an ID before the treat is given. */}
      <ConfirmDialog
        visible={birthdayItem !== null}
        title="Tanggal lahir sudah dicocokkan?"
        message={`Lihat KTP atau identitas lain dulu. Voucher ulang tahun hanya sekali tiap ulang tahun.${
          card?.birthday ? `\n\nTanggal lahir terdaftar: ${birthdayLabel(card.birthday)}` : ""
        }${birthdayItem ? `\n${birthdayItem.name}: −${rupiah(amountFor(birthdayItem))}` : ""}`}
        confirmLabel="Ya, cocok"
        cancelLabel="Batal"
        onConfirm={() => {
          const item = birthdayItem;
          setBirthdayItem(null);
          if (item) run(() => applyMemberBenefit(item.id!, "birthday"));
        }}
        onCancel={() => setBirthdayItem(null)}
      />
    </View>
  );
}
