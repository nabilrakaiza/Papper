-- Registering a member needs the customer's agreement to store their data.
--
-- The registration form now has two checkboxes. The first, required, is the
-- customer agreeing that their name, WhatsApp number and birthday are stored
-- for the membership; the second, optional as before, is promotional messages
-- (UU PDP: marketing consent must be freely given, so it cannot be a condition
-- of joining). register_member() refuses without the first and records when
-- it was given in members.data_consent_at.
--
-- Members registered before this migration have no data_consent_at: their
-- agreement was never recorded, and it is not invented here.
--
-- The old app calls register_member without p_data_consent, so after this
-- migration it can no longer register members (it shows "Permintaan
-- ditolak."). Everything else in the old app keeps working. Ship it together
-- with the build that has the checkbox.

alter table public.members
  add column if not exists data_consent_at timestamptz;

drop function if exists public.register_member(text, text, date, boolean);

create or replace function public.register_member(
  p_name         text,
  p_phone        text,
  p_birthday     date,
  p_consent      boolean,
  p_data_consent boolean default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_phone text := public.normalize_phone(p_phone);
  v_id    bigint;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_data_consent is not true then
    return jsonb_build_object('ok', false, 'reason', 'no_data_consent');
  end if;
  if v_phone is null or v_phone !~ '^62[0-9]{7,13}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_phone');
  end if;
  if length(trim(coalesce(p_name, ''))) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;
  if p_birthday is not null and (p_birthday > current_date or p_birthday < date '1900-01-01') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_birthday');
  end if;

  select id into v_id from public.members where phone = v_phone;
  if v_id is not null then
    return jsonb_build_object('ok', false, 'reason', 'phone_taken', 'member_id', v_id);
  end if;

  insert into public.members (name, phone, birthday, promo_consent, consent_at, data_consent_at)
  values (trim(p_name), v_phone, p_birthday, coalesce(p_consent, false),
          case when p_consent then now() end, now())
  returning id into v_id;

  return jsonb_build_object('ok', true, 'member_id', v_id);
end;
$$;

revoke all on function public.register_member(text, text, date, boolean, boolean) from public, anon;
grant execute on function public.register_member(text, text, date, boolean, boolean) to authenticated;

-- Erasing a member also clears when they agreed: the data it covered is gone.
create or replace function public.erase_member(p_member_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  update public.members set
    name = 'Member dihapus', phone = null, birthday = null,
    promo_consent = false, consent_at = null, data_consent_at = null,
    erased_at = now(), updated_at = now()
  where id = p_member_id and erased_at is null;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.erase_member(bigint) from public, anon;
grant execute on function public.erase_member(bigint) to authenticated;
