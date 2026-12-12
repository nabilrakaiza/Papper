// Shapes returned by the member functions (supabase/migrations/20261209180100_members.sql).
import { MemberBenefitKind } from "./order";

export type MemberStatus = "active" | "expired" | "pending";

/** `member_settings`: one row, editable by a superadmin. Money in rupiah. */
export type MemberSettings = {
  reward_cap: number;
  stamps_per_reward: number;
  /** An order's final total must be OVER this for a stamp. */
  stamp_min_total: number;
  tumbler_discount: number;
  birthday_window_days: number;
  membership_days: number;
  /** Menu categories the tumbler discount and the welcome drink apply to. */
  drink_categories: string[];
  /** Menu categories the reward and the birthday treat apply to. */
  reward_categories: string[];
  /** The "Member Baru" menu item. Null until a superadmin picks it. */
  membership_menu_id: number | null;
};

/** `member_card()`: what the till shows for one member. */
export type MemberCard = {
  id: number;
  name: string;
  /** Digits, 62 first, e.g. 6281234567890. Null once erased. */
  phone: string | null;
  /** "YYYY-MM-DD" or null. */
  birthday: string | null;
  promo_consent: boolean;
  erased: boolean;
  /** pending = registered, membership not paid yet. */
  status: MemberStatus;
  expires_at: string | null;
  /** Stamps available, after rewards already taken (including on open orders). */
  stamps: number;
  stamps_per_reward: number;
  reward_available: boolean;
  /** Days to the nearest birthday; negative = already past. Null without a birthday. */
  days_to_birthday: number | null;
  birthday_available: boolean;
  birthday_used: boolean;
  /** This month's member promo, if one was set. */
  promo: { title: string; description: string | null } | null;
};

/** A row of `member_directory()`. */
export type MemberListRow = {
  id: number;
  name: string;
  phone: string;
  birthday: string | null;
  promo_consent: boolean;
  created_at: string;
  expires_at: string | null;
  status: MemberStatus;
  stamps: number;
};

export type MemberHistory = {
  periods: { order_id: number; daily_number: number | null; starts_at: string; ends_at: string }[];
  stamps: { order_id: number; daily_number: number | null; order_total: number; earned_at: string }[];
  redemptions: {
    kind: MemberBenefitKind;
    order_id: number;
    daily_number: number | null;
    order_status: string;
    item_name: string;
    amount: number;
    created_at: string;
  }[];
};

/** `member_promos`: one per month. */
export type MemberPromo = {
  id: number;
  /** "YYYY-MM-01". */
  month: string;
  title: string;
  description: string | null;
};

/** Why apply_member_benefit / register_member said no. */
export type MemberRefusal =
  | "not_found"
  | "order_closed"
  | "payer_paid"
  | "no_member"
  | "already_applied"
  | "not_eligible"
  | "no_membership_line"
  | "already_used"
  | "not_active"
  | "not_enough_stamps"
  | "not_birthday"
  | "invalid_phone"
  | "invalid_name"
  | "invalid_birthday"
  | "phone_taken"
  | "birthday_locked"
  | "no_data_consent";
