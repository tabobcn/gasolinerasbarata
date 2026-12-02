-- Copia de seguridad de los precios del Ministerio, por provincia.
-- La rellena la función "precios-copia" cada 30 minutos. La web solo la lee si el Ministerio no responde.
-- Son los mismos datos públicos del Ministerio: lectura pública, escritura solo desde el servidor.
create table if not exists public.precios_copia (
  prov text primary key check (prov ~ '^\d{2}$'),
  fecha text not null,              -- "02/12/2026 13:00:12" (hora de Madrid, como la da el Ministerio)
  data jsonb not null,              -- lista de gasolineras con los campos que usa la web
  updated_at timestamptz not null default now()
);
alter table public.precios_copia enable row level security;
revoke all on table public.precios_copia from anon, authenticated;
grant select on table public.precios_copia to anon, authenticated;
drop policy if exists "lectura publica" on public.precios_copia;
create policy "lectura publica" on public.precios_copia for select to anon, authenticated using (true);

-- Gasolineras de un municipio (la web no sabe de qué provincia es solo por el código del municipio)
create or replace function public.copia_municipio(mun text)
returns table (fecha text, data jsonb)
language sql stable
set search_path = ''
as $$
  select c.fecha, coalesce(jsonb_agg(e), '[]'::jsonb)
  from public.precios_copia c, jsonb_array_elements(c.data) e
  where mun ~ '^\d{1,5}$' and (e->>'IDMunicipio')::int = mun::int
  group by c.fecha
  limit 1;
$$;
revoke all on function public.copia_municipio(text) from public;
grant execute on function public.copia_municipio(text) to anon, authenticated;

-- Cada 30 minutos (minutos 12 y 42, después de que el Ministerio publique)
select cron.schedule('copia-precios-cada-30-min', '12,42 * * * *', $cmd$ select net.http_post(
       url := 'https://qdutgibdyrrwwhpzvwja.supabase.co/functions/v1/precios-copia',
       headers := jsonb_build_object('Content-Type','application/json','x-sync-token',(select v from public.ev_private where k='sync_token')),
       body := '{}'::jsonb,
       timeout_milliseconds := 150000
     ); $cmd$);
