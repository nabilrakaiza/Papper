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
  /** A free-text promo note from the old editor for this month, if any (shown as text only). */
  promo: { title: string; description: string | null } | null;
  /** This month's running promos, with what this member has left of each. */
  promos: CardPromo[];
};

export type PromoDiscountType = "percent" | "amount" | "price" | "bogo";

/** The rules of one promo, as member_card() and member_promo_log() return them. */
export type PromoRules = {
  discount_type: PromoDiscountType;
  /** percent: % off; amount: rupiah off; price: the special price; bogo: % off the second unit. */
  discount_value: number;
  menu_ids: number[];
  categories: string[];
  /** Uses per member in the promo's month; null = no limit. */
  per_member_limit: number | null;
  per_order_limit: number | null;
  /** Rupiah, line prices before member discounts; null = none. */
  min_spend: number | null;
  /** ISO days, 1 = Monday ... 7 = Sunday; null = every day. */
  days: number[] | null;
  /** "HH:MM" in Jakarta time, or null for all day. time_to is exclusive. */
  time_from: string | null;
  time_to: string | null;
};

/** One running promo on the member card. */
export type CardPromo = PromoRules & {
  id: number;
  title: string;
  description: string | null;
  /** Inside its day and time window right now. */
  in_window: boolean;
  /** Uses by this member, open orders included. */
  used: number;
  /** Uses left for this member; null when there is no per-member limit. */
  left: number | null;
};

/** member_promo_quote(): the promo buttons for an open order. */
export type PromoQuote = {
  options: { item_id: number; promo_id: number; title: string; amount: number; uses: number }[];
  applied: { item_id: number; promo_id: number; title: string; uses: number }[];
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
    /** Set for kind "promo". */
    promo_title: string | null;
    created_at: string;
  }[];
};

/** A row of member_promo_log(): every promo, planned, running or past. */
export type MemberPromo = Omit<PromoRules, "discount_type" | "discount_value"> & {
  id: number;
  /** "YYYY-MM-01". */
  month: string;
  title: string;
  description: string | null;
  /** A free-text note from before structured promos: no rules, never priced. */
  legacy: boolean;
  discount_type: PromoDiscountType | null;
  discount_value: number | null;
  menu_names: string[];
  created_at: string;
  created_by_name: string | null;
  updated_at: string | null;
  ended_at: string | null;
  ended_by_name: string | null;
  end_reason: string | null;
  /** planned: month not started (editable); running: this month; finished: month over; ended: ended early. */
  state: "planned" | "running" | "finished" | "ended";
  /** On paid orders. */
  uses: number;
  lines: number;
  amount: number;
  /** Held by orders still open. */
  open_uses: number;
};

/** What the planner sends to create or edit a planned promo. */
export type PromoDraft = PromoRules & {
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
  | "no_data_consent"
  | "promo_inactive"
  | "outside_window"
  | "min_spend"
  | "needs_two"
  | "order_limit"
  | "member_limit";
