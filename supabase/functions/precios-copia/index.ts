// Copia de seguridad de los precios del Ministerio (toda España), por provincia.
// La lanza pg_cron cada 30 minutos. Si el servicio del Ministerio se cae, la web sirve esta copia
// (los últimos precios buenos, con su hora) en vez de un error.
// Solo se guardan los campos que usa la web, y nunca una lista vacía o incompleta.
//
// Plan B (18-12-2026): a veces el servicio REST del Ministerio no responde o bloquea las conexiones de fuera de
// España (Vercel y Supabase están en París). El Geoportal de Gasolineras (la web oficial del mismo Ministerio) sí
// contesta: si el REST falla, se actualizan los precios de la copia desde allí, provincia a provincia.
// Así la copia no se queda con precios de hace horas. Cuando el REST vuelve, se usa otra vez él solo.
import { createClient } from "jsr:@supabase/supabase-js@2";

// El Ministerio sirve los precios en dos direcciones (la de siempre dejó de responder el 02-12-2026): se prueban las dos
const URLS_ES = [
  "https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/",
  "https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/",
];
const KEEP = [
  "IDEESS", "IDMunicipio", "IDProvincia", "Rótulo", "Dirección", "Localidad", "Municipio", "Provincia",
  "C.P.", "Horario", "Latitud", "Longitud (WGS84)",
];
const MIN_TOTAL = 8000; // España tiene unas 12.000 gasolineras: con menos, la respuesta está incompleta

// Geoportal: id de producto → campo del Ministerio (los combustibles que enseña la web). Comprobado con datos reales.
const GEO_URL = "https://geoportalgasolineras.es/geoportal/rest/busquedaEstaciones";
const GEO_PRODUCTS: [number, string][] = [
  [1, "Precio Gasolina 95 E5"],
  [4, "Precio Gasoleo A"],
  [3, "Precio Gasolina 98 E5"],
  [5, "Precio Gasoleo Premium"],
  [20, "Precio Gasolina 95 E5 Premium"],
  [23, "Precio Gasolina 95 E10"],
  [17, "Precio Gases licuados del petróleo"],
  [18, "Precio Gas Natural Comprimido"],
];
const GEO_REQUIRED = new Set([1, 4]); // sin gasolina 95 y diésel, esa provincia no se toca
const GEO_CHUNKS = 4; // se reparte en 4 ejecuciones a la vez para no pasar el límite de CPU de cada una
const GEO_PARALLEL = 2; // consultas simultáneas por ejecución (8 en total): sin saturar el Geoportal

const PROVS = Array.from({ length: 52 }, (_, i) => String(i + 1).padStart(2, "0"));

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

/** Hora de Madrid con el formato del Ministerio: "18/12/2026 15:42:00" */
function madridNow(): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("es-ES", {
      timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).formatToParts(new Date()).map((x) => [x.type, x.value]),
  );
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second}`;
}

async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

type GeoStation = {
  id?: number; rotulo?: string; direccion?: string; localidad?: string; municipio?: string; provincia?: string;
  codPostal?: string; horario?: string; coordenadaX_dec?: number; coordenadaY_dec?: number;
};
const norm = (t: string) => (t ?? "").normalize("NFD").replace(/\p{Mn}/gu, "").trim().toLowerCase();

/** Todas las gasolineras de una provincia según el Geoportal (fichas, sin precio). null si falla. */
async function geoStations(prov: string): Promise<GeoStation[] | null> {
  const r = await geoFetch(prov, null);
  return r ? r.map((e) => e.estacion ?? {}) : null;
}

/** Precios de un combustible en una provincia según el Geoportal: id de gasolinera → precio. null si falla. */
async function geoPrices(prov: string, product: number): Promise<Map<string, number> | null> {
  const r = await geoFetch(prov, product);
  if (!r) return null;
  const m = new Map<string, number>();
  for (const e of r) {
    if (e.estacion?.id != null && typeof e.precio === "number" && e.precio > 0) m.set(String(e.estacion.id), e.precio);
  }
  return m;
}

async function geoFetch(prov: string, product: number | null): Promise<{ precio: number | null; estacion?: GeoStation }[] | null> {
  const body = {
    tipoEstacion: "EESS", idProvincia: prov, idMunicipio: null, idProducto: product, rotulo: "",
    eessEconomicas: false, conPlanesDescuento: false, horarioInicial: null, horarioFinal: null, calle: "",
    numero: "", codPostal: "", tipoVenta: null, idOperador: null, nombrePlan: "", idTipoDestinatario: null,
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(GEO_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      const j = (await res.json()) as { estaciones?: { precio: number | null; estacion?: GeoStation }[] };
      return j.estaciones ?? [];
    } catch {
      // se reintenta una vez
    }
  }
  return null;
}

/** Actualiza desde el Geoportal los precios de las provincias indicadas, sobre los datos de la copia */
async function geoUpdate(provs: string[]) {
  const { data: rows, error } = await supa.from("precios_copia").select("prov,data").in("prov", provs);
  if (error) return { ok: false, error: error.message };
  const { data: masters } = await supa.from("copia_maestro").select("prov,data").in("prov", provs);
  const masterBy = new Map<string, Raw[]>((masters ?? []).map((m: { prov: string; data: Raw[] }) => [m.prov, m.data]));
  const { data: munRows } = await supa.from("municipios_ids").select("prov,nombre,id").in("prov", provs);
  const fecha = madridNow();
  const now = new Date().toISOString();
  const done: string[] = [];
  const skipped: string[] = [];
  for (const row of rows ?? []) {
    const data = row.data as Raw[];
    if (!data?.length) {
      skipped.push(row.prov);
      continue;
    }
    const results = await pool(GEO_PRODUCTS, GEO_PARALLEL, ([id]) => geoPrices(row.prov, id));
    const okRequired = GEO_PRODUCTS.every(([id], i) => !GEO_REQUIRED.has(id) || (results[i] && results[i]!.size > 0));
    if (!okRequired) {
      skipped.push(row.prov);
      continue;
    }
    const fmt = (n: number) => n.toFixed(3).replace(".", ",");
    // Gasolineras que el Geoportal tiene con precio pero faltan en la copia: se reponen con su ficha guardada
    const have = new Set(data.map((st) => st["IDEESS"]));
    const withPrice = new Set(results.flatMap((m) => (m ? [...m.keys()] : [])));
    const restored = (masterBy.get(row.prov) ?? []).filter((st) => !have.has(st["IDEESS"]) && withPrice.has(st["IDEESS"]));
    for (const st of restored) have.add(st["IDEESS"]);
    // Y si no hay ficha guardada, se hace con la del Geoportal (el municipio se busca por su nombre)
    const missing = [...withPrice].filter((id) => !have.has(id));
    if (missing.length) {
      const geo = await geoStations(row.prov);
      const munId = new Map<string, string>();
      for (const st of [...data, ...(masterBy.get(row.prov) ?? [])]) munId.set(norm(st["Municipio"]), st["IDMunicipio"]);
      for (const m of munRows ?? []) if (m.prov === row.prov && !munId.has(m.nombre)) munId.set(m.nombre, m.id);
      const c = (v?: number) => (typeof v === "number" ? v.toFixed(6).replace(".", ",") : "");
      const want = new Set(missing);
      for (const g of geo ?? []) {
        const id = String(g.id ?? "");
        const mid = munId.get(norm(g.municipio ?? ""));
        if (!want.has(id) || !mid || !g.coordenadaY_dec || !g.coordenadaX_dec) continue;
        restored.push({
          IDEESS: id, IDMunicipio: mid, IDProvincia: row.prov, "Rótulo": g.rotulo ?? "", "Dirección": g.direccion ?? "",
          Localidad: (g.localidad ?? "").trim(), Municipio: g.municipio ?? "", Provincia: g.provincia ?? "", "C.P.": g.codPostal ?? "",
          Horario: g.horario ?? "", Latitud: c(g.coordenadaY_dec), "Longitud (WGS84)": c(g.coordenadaX_dec),
        });
      }
    }
    const base = restored.length ? [...data, ...restored] : data;
    const updated = base.map((st) => {
      const o = { ...st };
      GEO_PRODUCTS.forEach(([, field], i) => {
        const m = results[i];
        if (!m) return; // ese combustible falló: se deja el precio que había
        const p = m.get(st["IDEESS"]);
        if (p != null) o[field] = fmt(p);
        else delete o[field]; // ya no lo vende (o no lo informa)
      });
      return o;
    });
    const { error: e2 } = await supa.from("precios_copia").upsert({ prov: row.prov, fecha, data: updated, updated_at: now });
    if (e2) skipped.push(row.prov);
    else done.push(row.prov);
  }
  return { ok: done.length > 0, fecha, done, skipped };
}

async function fromMinistry(): Promise<{ list: Raw[]; fecha: string } | string> {
  const errors: string[] = [];
  for (const url of URLS_ES) {
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(25_000) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        errors.push(`${new URL(url).host} ${res.status}`);
        continue;
      }
      const body = (await res.json()) as { Fecha?: string; ListaEESSPrecio?: Raw[] };
      const list = Array.isArray(body.ListaEESSPrecio) ? body.ListaEESSPrecio : [];
      if (list.length >= MIN_TOTAL && body.Fecha) return { list, fecha: body.Fecha };
      errors.push(`${new URL(url).host} respuesta incompleta (${list.length})`);
    } catch (e) {
      errors.push(`${new URL(url).host} ${String(e)}`);
    }
  }
  return errors.join(" · ");
}

Deno.serve(async (req) => {
  const token = req.headers.get("x-sync-token") ?? "";
  const { data: secret } = await supa.from("ev_private").select("v").eq("k", "sync_token").maybeSingle();
  if (!secret?.v || token !== secret.v) return new Response("No autorizado", { status: 401 });

  const url = new URL(req.url);

  // Una parte del plan B (la lanza la propia función)
  const chunk = url.searchParams.get("geo");
  if (chunk != null) {
    const provs = (url.searchParams.get("provs") ?? "").split(",").filter((p) => PROVS.includes(p));
    return Response.json(await geoUpdate(provs));
  }

  const forceGeo = url.searchParams.get("forzar") === "geo"; // para probar el plan B
  const min = forceGeo ? "forzado" : await fromMinistry();

  // Cuántas gasolineras tiene ahora la copia de cada provincia
  const { data: counts } = await supa.rpc("copia_recuentos");
  // Referencia: las gasolineras que tenía la provincia la última vez que el Ministerio dio la lista completa
  const before = new Map<string, number>((counts ?? []).map((r: { prov: string; ref_n: number }) => [r.prov, r.ref_n]));

  // Provincias que se guardan del Ministerio y las que van al Geoportal
  const needGeo: string[] = [];
  let fromMin = 0;
  let stations = 0;
  if (typeof min !== "string") {
    const byProv = new Map<string, Raw[]>();
    for (const r of min.list) {
      const p = r["IDProvincia"];
      if (!/^\d{2}$/.test(p ?? "")) continue;
      if (!byProv.has(p)) byProv.set(p, []);
      byProv.get(p)!.push(trim(r));
    }
    // El 21-12-2026 el Ministerio dio 9.112 de ~11.500 gasolineras y Barcelona se quedó con 350 de ~800.
    // Una provincia solo se guarda del Ministerio si trae casi todas las que debería (98 %); si no, Geoportal.
    const now = new Date().toISOString();
    // Lista de toda España completa (99 % de lo esperado): se acepta entera y sirve de nueva referencia
    const expected = [...before.values()].reduce((a, n) => a + n, 0);
    const complete = min.list.length >= Math.max(11000, expected * 0.99);
    const rows: { prov: string; fecha: string; data: Raw[]; updated_at: string; ref_n: number }[] = [];
    for (const prov of PROVS) {
      const data = byProv.get(prov) ?? [];
      const prev = before.get(prov) ?? 0;
      if (data.length && (complete || data.length >= prev - Math.max(1, Math.floor(prev * 0.02)))) {
        rows.push({ prov, fecha: min.fecha, data, updated_at: now, ref_n: complete ? data.length : prev || data.length });
      } else needGeo.push(prov);
    }
    for (let i = 0; i < rows.length; i += 10) {
      const { error } = await supa.from("precios_copia").upsert(rows.slice(i, i + 10));
      if (error) return Response.json({ ok: false, error: error.message }, { status: 500 });
    }
    if (complete) {
      // Fichas de las gasolineras (sin precios): si un día falta alguna en la copia, el Geoportal la puede reponer
      const master = [...byProv].map(([prov, data]) => ({
        prov,
        data: data.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("Precio ")))),
        updated_at: now,
      }));
      for (let i = 0; i < master.length; i += 10) await supa.from("copia_maestro").upsert(master.slice(i, i + 10));
    }
    fromMin = rows.length;
    stations = rows.reduce((a, r) => a + r.data.length, 0);
  } else {
    needGeo.push(...PROVS);
  }
  if (!needGeo.length) {
    return Response.json({ ok: true, fuente: "ministerio", fecha: (min as { fecha: string }).fecha, provincias: fromMin, gasolineras: stations });
  }

  // Plan B: Geoportal para las que faltan, repartido en varias ejecuciones a la vez
  const self = `${Deno.env.get("SUPABASE_URL")}/functions/v1/precios-copia`;
  const groups = Array.from({ length: GEO_CHUNKS }, (_, i) => needGeo.filter((_, k) => k % GEO_CHUNKS === i)).filter((g) => g.length);
  const parts = await Promise.all(
    groups.map((g, i) =>
      fetch(`${self}?geo=${i}&provs=${g.join(",")}`, { method: "POST", headers: { "x-sync-token": token, "Content-Type": "application/json" }, body: "{}" })
        .then((r) => r.json())
        .catch((e) => ({ ok: false, error: String(e) })),
    ),
  );
  const done = parts.flatMap((p) => p.done ?? []);
  const skipped = parts.flatMap((p) => p.skipped ?? []);
  return Response.json(
    {
      ok: fromMin + done.length > 0,
      fuente: fromMin ? "ministerio+geoportal" : "geoportal",
      ministerio: typeof min === "string" ? min : `${fromMin} provincias`,
      geoportal: done.length,
      sin_actualizar: skipped,
      partes: parts.map((p) => p.error ?? "ok"),
    },
    { status: fromMin + done.length > 0 ? 200 : 502 },
  );
});
