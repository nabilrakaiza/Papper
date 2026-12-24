-- The member voucher: fewer, bigger stamps and one voucher for both benefits.
--
-- Changes 20261224120000 before that scheme reached the cafe:
--
--   * One stamp per full Rp 100.000 of a paid order (was Rp 50.000), and 10
--     stamps a voucher (was 15).
--   * The birthday voucher needs an order of Rp 200.000 (was Rp 100.000).
--   * Both vouchers go on any one menu item except pastries, packages
--     (Paketan) and add-ons (Additions), instead of drinks, desserts and
--     pastries only.
--
-- Nothing in the functions changes. apply_member_benefit already takes
-- least(price, reward_cap) off a single unit, which is the rule: on a dearer
-- item the customer pays the difference, on a cheaper one the rest is lost,
-- and a second piece on the same line is charged.
--
-- Only the amounts the last migration set are replaced, so replaying this
-- file never undoes what a superadmin has changed since.

update public.member_settings set
  stamp_every        = 100000,
  stamps_per_reward  = 10,
  birthday_min_spend = 200000,
  reward_categories  = array['Nasi', 'Ayam', 'Sapi', 'Udang', 'Ikan', 'Steak', 'Burger', 'Pasta',
                             'Snacks', 'Coffee', 'Drinks', 'Milkshake', 'Juice', 'Dessert', 'Lain Lain'],
  -- Only read by older builds, for the sentence under the stamps.
  stamp_min_total    = 100000
where stamp_every = 50000
  and stamps_per_reward = 15
  and birthday_min_spend = 100000;

alter table public.member_settings
  alter column stamp_every        set default 100000,
  alter column stamps_per_reward  set default 10,
  alter column birthday_min_spend set default 200000,
  alter column stamp_min_total    set default 100000,
  alter column reward_categories  set default array['Nasi', 'Ayam', 'Sapi', 'Udang', 'Ikan', 'Steak', 'Burger', 'Pasta',
                                                    'Snacks', 'Coffee', 'Drinks', 'Milkshake', 'Juice', 'Dessert', 'Lain Lain'];

comment on column public.member_settings.reward_categories is
  'Menu categories a voucher can go on. A category missing here (Pastry, Paketan, Additions) takes none.';
