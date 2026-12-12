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
// Promos
// ---------------------------------------------------------------------------

export async function fetchPromos(): Promise<Result<MemberPromo[]>> {
  const { data, error } = await supabase
    .from("member_promos")
    .select("id, month, title, description")
    .order("month", { ascending: false })
    .limit(24);
  if (error) return { data: null, error: failure(error) };
  return { data: (data ?? []) as MemberPromo[], error: null };
}

/** Create or replace the promo for a month ("YYYY-MM-01"). */
export async function savePromo(month: string, title: string, description: string): Promise<string | null> {
  const { error } = await supabase
    .from("member_promos")
    .upsert(
      { month, title: title.trim(), description: description.trim() || null, updated_at: new Date().toISOString() },
      { onConflict: "month" }
    );
  return error ? failure(error) : null;
}

export async function deletePromo(id: number): Promise<string | null> {
  const { error } = await supabase.from("member_promos").delete().eq("id", id);
  return error ? failure(error) : null;
}
