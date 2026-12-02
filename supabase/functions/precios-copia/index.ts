// Copia de seguridad de los precios del Ministerio (toda España), por provincia.
// La lanza pg_cron cada 30 minutos. Si el servicio del Ministerio se cae, la web sirve esta copia
// (los últimos precios buenos, con su hora) en vez de un error.
// Solo se guardan los campos que usa la web, y nunca una lista vacía o incompleta.
import { createClient } from "jsr:@supabase/supabase-js@2";

const URL_ES = "https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/";
const KEEP = [
  "IDEESS", "IDMunicipio", "IDProvincia", "Rótulo", "Dirección", "Localidad", "Municipio", "Provincia",
  "C.P.", "Horario", "Latitud", "Longitud (WGS84)",
];
const MIN_TOTAL = 8000; // España tiene unas 12.000 gasolineras: con menos, la respuesta está incompleta

const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

type Raw = Record<string, string>;

function trim(r: Raw): Raw {
  const o: Raw = {};
  for (const k of KEEP) if (r[k]) o[k] = r[k];
  for (const [k, v] of Object.entries(r)) if (k.startsWith("Precio ") && v) o[k] = v;
  return o;
}

Deno.serve(async (req) => {
  const token = req.headers.get("x-sync-token") ?? "";
  const { data: secret } = await supa.from("ev_private").select("v").eq("k", "sync_token").maybeSingle();
  if (!secret?.v || token !== secret.v) return new Response("No autorizado", { status: 401 });

  let body: { Fecha?: string; ListaEESSPrecio?: Raw[] };
  try {
    const res = await fetch(URL_ES, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(90_000) });
    if (!res.ok) return Response.json({ ok: false, error: `Ministerio ${res.status}` }, { status: 502 });
    body = await res.json();
  } catch (e) {
    return Response.json({ ok: false, error: String(e) }, { status: 502 });
  }
  const list = Array.isArray(body.ListaEESSPrecio) ? body.ListaEESSPrecio : [];
  if (list.length < MIN_TOTAL || !body.Fecha) {
    return Response.json({ ok: false, error: `respuesta incompleta (${list.length})` }, { status: 502 });
  }

  const byProv = new Map<string, Raw[]>();
  for (const r of list) {
    const p = r["IDProvincia"];
    if (!/^\d{2}$/.test(p ?? "")) continue;
    if (!byProv.has(p)) byProv.set(p, []);
    byProv.get(p)!.push(trim(r));
  }
  const now = new Date().toISOString();
  const rows = [...byProv].map(([prov, data]) => ({ prov, fecha: body.Fecha!, data, updated_at: now }));
  // por tandas, para no mandar un único envío enorme
  for (let i = 0; i < rows.length; i += 10) {
    const { error } = await supa.from("precios_copia").upsert(rows.slice(i, i + 10));
    if (error) return Response.json({ ok: false, error: error.message }, { status: 500 });
  }
  return Response.json({ ok: true, fecha: body.Fecha, provincias: rows.length, gasolineras: list.length });
});
