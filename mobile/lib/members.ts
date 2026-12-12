// Talking to the member functions (supabase/migrations/20261209180100_members.sql).
//
// Every rule — who is active, how many stamps, whether a benefit may be used —
// is decided by the database. These wrappers only carry the calls and turn the
// database's refusal codes into sentences a cashier can act on.
import { useCallback, useEffect, useState } from "react";
import { supabase } from "./supabase";
import { isConnectionError, NO_CONNECTION } from "./errors";
import { MemberBenefitKind } from "../types/order";
import {
  MemberCard,
  MemberHistory,
  MemberListRow,
  MemberPromo,
  MemberRefusal,
  MemberSettings,
  PromoDraft,
  PromoQuote,
} from "../types/member";

type Result<T> = { data: T; error: null } | { data: null; error: string };

const REFUSAL_TEXT: Record<MemberRefusal, string> = {
  not_found: "Data tidak ditemukan. Muat ulang.",
  order_closed: "Pesanan sudah ditutup.",
  payer_paid: "Pembayar item ini sudah membayar.",
  no_member: "Tautkan member ke pesanan dulu.",
  already_applied: "Item ini sudah memakai benefit lain.",
  not_eligible: "Benefit ini tidak berlaku untuk item ini.",
  no_membership_line: "Minuman paket hanya untuk pesanan yang membeli Member Baru.",
  already_used: "Benefit ini sudah dipakai.",
  not_active: "Membership tidak aktif.",
  not_enough_stamps: "Stempel belum cukup.",
  not_birthday: "Di luar periode ulang tahun.",
  invalid_phone: "Nomor WhatsApp tidak valid.",
  invalid_name: "Nama wajib diisi.",
  invalid_birthday: "Tanggal lahir tidak valid.",
  phone_taken: "Nomor ini sudah terdaftar sebagai member.",
  birthday_locked: "Tanggal lahir hanya bisa diubah superadmin.",
  no_data_consent: "Pelanggan harus setuju datanya disimpan.",
  promo_inactive: "Promo ini sedang tidak berjalan.",
  outside_window: "Di luar hari atau jam promo.",
  min_spend: "Belanja belum mencapai minimum promo.",
  needs_two: "Beli 1 gratis 1 butuh minimal 2 item yang sama di baris ini.",
  order_limit: "Batas promo per pesanan sudah tercapai.",
  member_limit: "Jatah promo member ini bulan ini sudah habis.",
};

export function refusalText(reason: string | undefined): string {
  return (reason && REFUSAL_TEXT[reason as MemberRefusal]) || "Permintaan ditolak.";
}

function failure(error: { message?: string; code?: string } | null): string {
  if (isConnectionError(error)) return NO_CONNECTION;
  if (error?.code === "42501") return error.message || "Tidak diizinkan.";
  return error?.message || "Terjadi kesalahan. Coba lagi.";
}

/**
 * The same normalisation as the database's normalize_phone(): digits only,
 * Indonesian country code first. Used to look a member up and to show a
 * number back; the database normalises again on every write.
 */
export function normalizePhone(input: string): string {
  const d = input.replace(/[^0-9]/g, "");
  if (d.startsWith("62")) return d;
  if (d.startsWith("0")) return "62" + d.slice(1);
  if (d.startsWith("8")) return "62" + d;
  return d;
}

/** 6281234567890 → 0812-3456-7890, the way people say their number. */
export function formatPhone(phone: string | null): string {
  if (!phone) return "-";
  const local = phone.startsWith("62") ? "0" + phone.slice(2) : phone;
  return local.replace(/^(\d{4})(\d{4})(\d+)$/, "$1-$2-$3");
}

/** A wa.me link for a one-to-one message. */
export function waLink(phone: string, text?: string): string {
  return `https://wa.me/${phone}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

let settingsCache: MemberSettings | null = null;

export async function fetchMemberSettings(): Promise<Result<MemberSettings>> {
  const { data, error } = await supabase
    .from("member_settings")
    .select(
      "reward_cap, stamps_per_reward, stamp_min_total, tumbler_discount, birthday_window_days, membership_days, drink_categories, reward_categories, membership_menu_id"
    )
    .single();
  if (error || !data) return { data: null, error: failure(error) };
  settingsCache = data as MemberSettings;
  return { data: settingsCache, error: null };
}

/**
 * The member settings, loaded once per app session and shared. Null while
 * loading, and on a database without the member migration — every member
 * affordance hides itself then.
 */
export function useMemberSettings(): {
  settings: MemberSettings | null;
  reload: () => Promise<void>;
} {
  const [settings, setSettings] = useState<MemberSettings | null>(settingsCache);
  const reload = useCallback(async () => {
    const { data } = await fetchMemberSettings();
    if (data) setSettings(data);
  }, []);
  useEffect(() => {
    if (!settingsCache) reload();
  }, [reload]);
  return { settings, reload };
}

export async function saveMemberSettings(
  patch: Partial<MemberSettings>,
  userId: string | undefined
): Promise<string | null> {
  const { error } = await supabase
    .from("member_settings")
    .update({ ...patch, updated_at: new Date().toISOString(), updated_by: userId ?? null })
    .eq("id", true);
  if (error) return failure(error);
  await fetchMemberSettings();
  return null;
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

/** A member by WhatsApp number, in any format. Null data means "not registered". */
export async function findMemberByPhone(
  input: string
): Promise<Result<{ id: number; name: string } | null>> {
  const phone = normalizePhone(input);
  if (!/^62[0-9]{7,13}$/.test(phone)) return { data: null, error: REFUSAL_TEXT.invalid_phone };
  const { data, error } = await supabase
    .from("members")
    .select("id, name")
    .eq("phone", phone)
    .is("erased_at", null)
    .maybeSingle();
  if (error) return { data: null, error: failure(error) };
  return { data: data ?? null, error: null };
}

export async function fetchMemberCard(memberId: number): Promise<Result<MemberCard>> {
  const { data, error } = await supabase.rpc("member_card", { p_member_id: memberId });
  if (error || !data) return { data: null, error: failure(error) };
  return { data: data as MemberCard, error: null };
}

export async function registerMember(args: {
  name: string;
  phone: string;
  birthday: string | null;
  /** Agreement to store name, number and birthday. Required by the database. */
  dataConsent: boolean;
  consent: boolean;
}): Promise<{ memberId: number | null; error: string | null; existingId?: number }> {
  const { data, error } = await supabase.rpc("register_member", {
    p_name: args.name,
    p_phone: args.phone,
    p_birthday: args.birthday,
    p_consent: args.consent,
    p_data_consent: args.dataConsent,
  });
  if (error) return { memberId: null, error: failure(error) };
  if (!data?.ok) {
    return { memberId: null, error: refusalText(data?.reason), existingId: data?.member_id };
  }
  return { memberId: data.member_id, error: null };
}

export async function updateMember(args: {
  memberId: number;
  name?: string;
  phone?: string;
  birthday?: string | null;
  consent?: boolean;
}): Promise<string | null> {
  const { data, error } = await supabase.rpc("update_member", {
    p_member_id: args.memberId,
    p_name: args.name ?? null,
    p_phone: args.phone ?? null,
    p_birthday: args.birthday ?? null,
    p_consent: args.consent ?? null,
  });
  if (error) return failure(error);
  return data?.ok ? null : refusalText(data?.reason);
}

export async function eraseMember(memberId: number): Promise<string | null> {
  const { data, error } = await supabase.rpc("erase_member", { p_member_id: memberId });
  if (error) return failure(error);
  return data?.ok ? null : refusalText(data?.reason);
}

export async function fetchMemberDirectory(
  search: string,
  filter: "active" | "expiring" | "expired" | "pending" | "consent" | null
): Promise<Result<MemberListRow[]>> {
  const { data, error } = await supabase.rpc("member_directory", {
    p_search: search.trim() || null,
    p_filter: filter,
  });
  if (error) return { data: null, error: failure(error) };
  return { data: (data ?? []) as MemberListRow[], error: null };
}

export async function fetchMemberHistory(memberId: number): Promise<Result<MemberHistory>> {
  const { data, error } = await supabase.rpc("member_history", { p_member_id: memberId });
  if (error || !data) return { data: null, error: failure(error) };
  return { data: data as MemberHistory, error: null };
}

export async function fetchPromoExport(): Promise<
  Result<{ name: string; phone: string; consent_at: string | null; active: boolean }[]>
> {
  const { data, error } = await supabase.rpc("member_promo_export");
  if (error) return { data: null, error: failure(error) };
  return { data: data ?? [], error: null };
}

/** The consenting members as CSV, for WhatsApp Business broadcast lists or a spreadsheet. */
export function promoCsv(rows: { name: string; phone: string; active: boolean }[]): string {
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return [
    "nama,whatsapp,status",
    ...rows.map((r) => [esc(r.name), r.phone, r.active ? "aktif" : "tidak aktif"].join(",")),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Orders and benefits
// ---------------------------------------------------------------------------

/** Link (or with null, unlink) a member to an open order. */
export async function setOrderMember(orderId: number, memberId: number | null): Promise<string | null> {
  const { error } = await supabase.from("orders").update({ member_id: memberId }).eq("id", orderId);
  return error ? failure(error) : null;
}

export async function applyMemberBenefit(
  itemId: number,
  kind: MemberBenefitKind
): Promise<string | null> {
  const { data, error } = await supabase.rpc("apply_member_benefit", {
    p_item_id: itemId,
    p_kind: kind,
  });
  if (error) return failure(error);
  return data?.ok ? null : refusalText(data?.reason);
}

export async function removeMemberBenefit(itemId: number): Promise<string | null> {
  const { data, error } = await supabase.rpc("remove_member_benefit", { p_item_id: itemId });
  if (error) return failure(error);
  return data?.ok ? null : refusalText(data?.reason);
}

// ---------------------------------------------------------------------------
// Promos (supabase/migrations/20261212110000_member_promo_rules.sql)
// ---------------------------------------------------------------------------

/** The promo planner's errors: the trigger's own sentences, or the constraint in words. */
function promoFailure(error: { message?: string; code?: string } | null): string {
  if (error?.code === "23514" && error.message?.includes("member_promos_rules_check")) {
    return "Aturan promo tidak lengkap atau tidak valid. Periksa diskon, cakupan dan jam.";
  }
  if (error?.code === "42501" && error.message?.includes("row-level security")) {
    return "Hanya superadmin yang bisa membuat, mengubah atau menghapus promo.";
  }
  if (error?.code === "23514" && error.message?.includes("member_promos_end_check")) {
    return "Alasan mengakhiri promo 3 sampai 300 huruf.";
  }
  return failure(error);
}

/** Every promo with what it gave, newest month first. */
export async function fetchPromoLog(): Promise<Result<MemberPromo[]>> {
  const { data, error } = await supabase.rpc("member_promo_log");
  if (error) return { data: null, error: failure(error) };
  return { data: (data ?? []) as MemberPromo[], error: null };
}

function promoRow(d: PromoDraft) {
  return {
    month: d.month,
    title: d.title.trim(),
    description: d.description?.trim() || null,
    discount_type: d.discount_type,
    discount_value: d.discount_value,
    menu_ids: d.menu_ids,
    categories: d.categories,
    per_member_limit: d.per_member_limit,
    per_order_limit: d.per_order_limit,
    min_spend: d.min_spend,
    days: d.days,
    time_from: d.time_from,
    time_to: d.time_to,
  };
}

/** Superadmin: plan a promo. A promo for the current month is locked once saved. */
export async function createPromo(draft: PromoDraft): Promise<string | null> {
  const { error } = await supabase.from("member_promos").insert(promoRow(draft));
  return error ? promoFailure(error) : null;
}

/** Superadmin: change a promo whose month has not started. */
export async function updatePromo(id: number, draft: PromoDraft): Promise<string | null> {
  const { error } = await supabase.from("member_promos").update(promoRow(draft)).eq("id", id);
  return error ? promoFailure(error) : null;
}

/** Superadmin: delete a promo whose month has not started. */
export async function deletePromo(id: number): Promise<string | null> {
  const { error } = await supabase.from("member_promos").delete().eq("id", id);
  return error ? promoFailure(error) : null;
}

/** Superadmin: end a running promo early. The database records who and when. */
export async function endPromo(id: number, reason: string): Promise<string | null> {
  const { data, error } = await supabase.rpc("end_member_promo", { p_promo_id: id, p_reason: reason });
  if (error) return promoFailure(error);
  return data?.ok ? null : refusalText(data?.reason);
}

/** Which promo buttons an open order gets, priced by the database. */
export async function fetchPromoQuote(orderId: number): Promise<Result<PromoQuote>> {
  const { data, error } = await supabase.rpc("member_promo_quote", { p_order_id: orderId });
  if (error || !data) return { data: null, error: failure(error) };
  return { data: data as PromoQuote, error: null };
}

export async function applyMemberPromo(itemId: number, promoId: number): Promise<string | null> {
  const { data, error } = await supabase.rpc("apply_member_promo", {
    p_item_id: itemId,
    p_promo_id: promoId,
  });
  if (error) return failure(error);
  return data?.ok ? null : refusalText(data?.reason);
}
