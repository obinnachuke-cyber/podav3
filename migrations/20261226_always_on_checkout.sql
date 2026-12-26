-- ============================================================
-- Always-on checkout. Run once in the Supabase SQL editor.
--
-- The shop no longer has timed drops, so a piece can be bought as soon as it
-- is placed in a scheduled or live folder. The only change from
-- 20261111_checkout.sql is the folder check inside create_order_hold: it no
-- longer waits for launched_at or publish_at. Everything else is identical.
-- Safe to re-run.
-- ============================================================

create or replace function public.create_order_hold(p_product uuid, p_hold_minutes integer default 32)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  p       public.products%rowtype;
  s       public.suppliers%rowtype;
  v_edit  uuid;
  v_holds integer;
  v_bps   integer;
  v_comm  integer;
  v_id    uuid;
  v_exp   timestamptz;
begin
  select * into p from public.products where id = p_product for update;
  if not found then
    raise exception 'poda_unavailable';
  end if;

  if p.state <> 'accepted' or not p.is_available or p.is_hidden
     or p.price_cents is null or p.price_cents <= 0 then
    raise exception 'poda_unavailable';
  end if;
  if p.quantity <= 0 then
    raise exception 'poda_sold';
  end if;

  -- Always-on shop: a piece placed in any scheduled or live folder can be
  -- bought. There is no drop time to wait for any more.
  select pl.edit_id into v_edit
  from public.edit_placements pl
  join public.edits e
    on e.id = pl.edit_id
   and e.status in ('scheduled', 'live')
  where pl.product_id = p.id
  order by e.created_at desc nulls last
  limit 1;
  if v_edit is null then
    raise exception 'poda_unavailable';
  end if;

  select count(*) into v_holds
  from public.orders
  where product_id = p.id and status = 'pending' and hold_expires_at > now();
  if v_holds >= p.quantity then
    raise exception 'poda_held';
  end if;

  select * into s from public.suppliers where id = p.supplier_id;
  v_bps  := coalesce(p.commission_bps_override, s.commission_bps, 0);
  v_comm := round(p.price_cents::numeric * v_bps / 10000)::integer;
  v_exp  := now() + make_interval(mins => p_hold_minutes);

  insert into public.orders (
    product_id, supplier_id, edit_id, status, title, brand, price_cents, currency,
    commission_bps, commission_cents, seller_payout_cents, hold_expires_at, payout_status
  ) values (
    p.id, p.supplier_id, v_edit, 'pending',
    coalesce(p.title, 'Untitled'), p.brand, p.price_cents, coalesce(p.currency, 'USD'),
    v_bps, v_comm, p.price_cents - v_comm, v_exp,
    case when s.type = 'poda' then 'none' else 'unpaid' end
  ) returning id into v_id;

  return jsonb_build_object(
    'order_id', v_id,
    'title', coalesce(p.title, 'Untitled'),
    'brand', p.brand,
    'price_cents', p.price_cents,
    'currency', coalesce(p.currency, 'USD'),
    'hold_expires_at', v_exp
  );
end;
$$;

grant execute on function public.create_order_hold(uuid, integer) to service_role;
