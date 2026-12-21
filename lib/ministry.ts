import "server-only";
import { unstable_cache } from "next/cache";
import { FUELS } from "./fuels";
import type { Prices, Station } from "./types";
import { brandKey, fixMunicipality, stationName } from "./brands";
import { cleanAddress, titleCase } from "./format";
import { bboxIntersects, type BBox } from "./geo";
import PROVINCE_BBOX from "./province-bbox.json";
import { ministryFetch } from "./ministryFetch";
import { SUPABASE_KEY, SUPABASE_URL } from "./config";

/**
 * API pública del Ministerio (precios de carburantes). Gratuita, sin clave.
 * Las direcciones del servicio están en ministryFetch.ts.
 */
const TTL_MS = 10 * 60 * 1000; // el Ministerio actualiza cada ~30 min

type RawStation = Record<string, string>;
type RawResponse = { Fecha: string; ListaEESSPrecio: RawStation[]; ResultadoConsulta: string };

/** backup = true: el Ministerio no responde y son los últimos precios guardados (ver loadBackup) */
export type Dataset = { updatedAt: string | null; stations: Station[]; backup?: boolean };

const num = (v: string | undefined) => {
  if (!v) return null;
  const n = Number(v.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Desfase de Madrid respecto a UTC (en horas) en un instante dado */
function madridOffsetH(ms: number): number {
  const tz = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid", timeZoneName: "shortOffset" })
    .formatToParts(new Date(ms))
    .find((p) => p.type === "timeZoneName")?.value;
  const off = tz?.match(/GMT([+-]\d+)/)?.[1];
  return off ? Number(off) : 1;
}

/** "04/11/2026 2:14:32" (hora peninsular) → ISO. Correcto también en los días de cambio de hora. */
export function madridDateToISO(fecha: string | undefined): string | null {
  if (!fecha) return null;
  const m = fecha.match(/(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, d, mo, y, h, mi, s] = m.map(Number) as unknown as number[];
  const asUTC = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = madridOffsetH(asUTC);
  let t = asUTC - first * 3600 * 1000;
  const second = madridOffsetH(t);
  if (second !== first) t = asUTC - second * 3600 * 1000;
  return new Date(t).toISOString();
}

/** "HOSPITALET DE LLOBREGAT (L')" → "L'Hospitalet de Llobregat" */
function fixTown(raw: string): string {
  const t = fixMunicipality(titleCase(raw));
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function normalize(r: RawStation): Station | null {
  const lat = num(r["Latitud"]);
  const lonRaw = r["Longitud (WGS84)"];
  const lon = lonRaw ? Number(lonRaw.replace(",", ".")) : NaN;
  if (lat == null || !Number.isFinite(lon)) return null;
  if (lat < 27 || lat > 44.5 || lon < -18.5 || lon > 4.6) return null;
  const prices: Prices = {};
  for (const f of FUELS) {
    const p = num(r[f.field]);
    if (p != null) prices[f.key] = p;
  }
  const brand = brandKey(r["Rótulo"] || "");
  const mun = fixMunicipality(r["Municipio"] || "");
  // Los identificadores acaban en enlaces y direcciones: solo se aceptan si son números
  if (!/^\d{1,6}$/.test(r["IDEESS"] ?? "") || !/^\d{1,5}$/.test(r["IDMunicipio"] ?? "")) return null;
  return {
    id: r["IDEESS"],
    brand,
    name: stationName(brand, mun),
    address: cleanAddress(titleCase(r["Dirección"] || "")),
    town: fixTown(r["Localidad"] || ""),
    mun,
    munId: r["IDMunicipio"],
    prov: titleCase(r["Provincia"] || ""),
    provId: r["IDProvincia"],
    cp: r["C.P."] || "",
    lat,
    lon,
    hours: r["Horario"] || "",
    prices,
  };
}

/** Siempre frescos: ya hay caché en memoria de 10 min y en la CDN (los días pasados se guardan aparte, ver historyDay) */
async function getJSON(path: string): Promise<RawResponse> {
  const res = await ministryFetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`Ministerio respondió ${res.status}`);
  return (await res.json()) as RawResponse;
}

// Caché en memoria por provincia (vive mientras la función está "caliente")
const memo = new Map<string, { at: number; data: Dataset; pending?: Promise<Dataset> }>();

const BACKUP_TTL_MS = 60 * 1000; // con la copia, se vuelve a probar el Ministerio cada minuto

async function cached(key: string, load: () => Promise<Dataset>): Promise<Dataset> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < (hit.data.backup ? BACKUP_TTL_MS : TTL_MS)) return hit.data;
  if (hit?.pending) return hit.pending;
  const pending = load()
    .then((data) => {
      memo.set(key, { at: Date.now(), data });
      return data;
    })
    .catch((e) => {
      // si falla pero tenemos datos antiguos, los seguimos sirviendo
      if (hit) {
        memo.set(key, { ...hit, pending: undefined });
        return hit.data;
      }
      memo.delete(key);
      throw e;
    });
  memo.set(key, { at: hit?.at ?? 0, data: hit?.data ?? { updatedAt: null, stations: [] }, pending });
  return pending;
}

function toDataset(raw: RawResponse): Dataset {
  return {
    updatedAt: madridDateToISO(raw.Fecha),
    stations: raw.ListaEESSPrecio.map(normalize).filter((s): s is Station => s !== null),
  };
}

/**
 * A veces el Ministerio contesta "OK" con la lista vacía (pasó el 16-11-2026 con Barcelona). Si se guardara,
 * la zona se quedaría sin gasolineras un buen rato. Se trata como un fallo: se sirven los datos anteriores si los
 * hay y, si no, se avisa del error para que se reintente.
 */
function notEmpty(d: Dataset): Dataset {
  if (!d.stations.length) throw new Error("El Ministerio ha devuelto una lista vacía");
  return d;
}

/**
 * Copia de seguridad (Supabase, tabla precios_copia, la rellena cada 30 min la función "precios-copia").
 * Solo se usa si el Ministerio falla: así se ven los últimos precios buenos, con su hora, en vez de un error.
 */
async function loadBackup(path: string, init?: RequestInit, revalidate = 0): Promise<Dataset | null> {
  try {
    const row = await backupRow<{ fecha: string; data: RawStation[] }>(path, init, revalidate);
    if (!row?.data?.length) return null;
    const ds = toDataset({ Fecha: row.fecha, ListaEESSPrecio: row.data, ResultadoConsulta: "copia" });
    return ds.stations.length ? { ...ds, backup: true } : null;
  } catch {
    return null;
  }
}

/**
 * Primera fila de una consulta a la copia. OJO: en las páginas por ciudad (guardadas con ISR) hay que pasar
 * "revalidate": con "no-store" Next da un error 500 en toda la página (pasó del 17 al 21-12-2026).
 */
async function backupRow<T>(path: string, init: RequestInit | undefined, revalidate: number): Promise<T | null> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, "Content-Type": "application/json", Accept: "application/json" },
    ...(revalidate > 0 ? { next: { revalidate } } : { cache: "no-store" as const }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  return ((await res.json()) as T[])[0] ?? null;
}

const PATIENCE_MS = 3500;

/**
 * Intenta el Ministerio; si falla o tarda más de 3,5 s, la copia (que tiene menos de media hora) para no hacer
 * esperar a nadie. Si tampoco hay copia, se espera al Ministerio hasta el final.
 */
async function withBackup(live: () => Promise<Dataset>, backup: () => Promise<Dataset | null>): Promise<Dataset> {
  const attempt = live().then(
    (ds) => ({ ds, error: null }),
    (error: unknown) => ({ ds: null, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([attempt, new Promise<null>((r) => (timer = setTimeout(() => r(null), PATIENCE_MS)))]);
  clearTimeout(timer);
  if (first?.ds) return first.ds;
  const b = await backup();
  if (b) {
    console.warn("[ministerio] se usa la copia de", b.updatedAt, "·", first ? String((first.error as Error)?.message ?? first.error) : "tarda demasiado");
    return b;
  }
  const last = await attempt;
  if (last.ds) return last.ds;
  throw last.error;
}

/**
 * A veces el Ministerio contesta con la lista incompleta (el 18-12-2026 faltaban la mitad de las gasolineras de
 * España). Se completa con la copia de seguridad: las que faltan salen con los precios de la copia (de hace menos
 * de media hora normalmente). Si la copia es de hace más de 6 horas, no se usa.
 */
async function fillGaps(live: Dataset, backup: () => Promise<Dataset | null>): Promise<Dataset> {
  const b = await backup();
  if (!b || b.stations.length <= live.stations.length) return live;
  const lt = live.updatedAt ? Date.parse(live.updatedAt) : Date.now();
  const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  if (lt - bt > 6 * 3600 * 1000) return live;
  const have = new Set(live.stations.map((s) => s.id));
  const missing = b.stations.filter((s) => !have.has(s.id));
  if (!missing.length) return live;
  console.warn("[ministerio] lista incompleta:", live.stations.length, "gasolineras; se añaden", missing.length, "de la copia");
  return { ...live, stations: [...live.stations, ...missing] };
}

/**
 * Completa la lista de una provincia, pero solo se baja la copia entera (cientos de KB) si de verdad faltan
 * gasolineras: primero se mira cuántas debería haber, que son unos pocos bytes.
 */
export async function fillProvince(live: Dataset, provId: string, revalidate = 0): Promise<Dataset> {
  const ref = /^\d{2}$/.test(provId)
    ? await backupRow<{ ref_n: number | null }>(`precios_copia?prov=eq.${provId}&select=ref_n`, undefined, revalidate).catch(() => null)
    : null;
  if (ref?.ref_n && live.stations.length >= ref.ref_n - Math.max(1, Math.floor(ref.ref_n * 0.01))) return live;
  return fillGaps(live, () => provinceBackup(provId, revalidate));
}

export function provinceStations(provId: string): Promise<Dataset> {
  return cached(`p:${provId}`, () =>
    withBackup(
      async () => fillProvince(notEmpty(toDataset(await getJSON(`/EstacionesTerrestres/FiltroProvincia/${provId}`))), provId),
      () => provinceBackup(provId),
    ),
  );
}

/** Copia de seguridad de una provincia (o null si no hay): para las páginas por ciudad cuando el Ministerio no responde */
export function provinceBackup(provId: string, revalidate = 0): Promise<Dataset | null> {
  return /^\d{2}$/.test(provId) ? loadBackup(`precios_copia?prov=eq.${provId}&select=fecha,data`, undefined, revalidate) : Promise.resolve(null);
}

/** "0861" y "861" son el mismo municipio: una sola entrada de caché y una sola dirección del Ministerio */
const canonMun = (munId: string) => String(Number(munId) || 0);

/** Ejecuta las tareas en tandas pequeñas para no lanzar decenas de consultas a la vez al Ministerio */
export async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

export function municipalityStations(munIdRaw: string): Promise<Dataset> {
  const munId = canonMun(munIdRaw);
  return cached(`m:${munId}`, () =>
    withBackup(
      async () =>
        fillGaps(notEmpty(toDataset(await getJSON(`/EstacionesTerrestres/FiltroMunicipio/${munId}`))), () =>
          loadBackup("rpc/copia_municipio", { method: "POST", body: JSON.stringify({ mun: munId }) }),
        ),
      () => loadBackup("rpc/copia_municipio", { method: "POST", body: JSON.stringify({ mun: munId }) }),
    ),
  );
}

/**
 * Un día pasado no cambia: se guarda un mes. Pero solo si trae datos: con el Ministerio fallando (o justo después
 * de medianoche) contesta con la lista vacía, y guardarla dejaría un hueco de un mes en el historial.
 */
const historyDay = unstable_cache(
  async (munId: string, ddmmyyyy: string): Promise<Station[]> =>
    notEmpty(toDataset(await getJSON(`/EstacionesTerrestresHist/FiltroMunicipio/${ddmmyyyy}/${munId}`))).stations,
  ["mun-dia-v1"],
  { revalidate: 60 * 60 * 24 * 30 },
);

/** Precios de un municipio en un día pasado (dd-mm-aaaa) */
export function municipalityHistory(munIdRaw: string, ddmmyyyy: string): Promise<Station[]> {
  return historyDay(canonMun(munIdRaw), ddmmyyyy);
}

const BBOXES = PROVINCE_BBOX as unknown as Record<string, BBox>;

export function provincesFor(area: BBox): string[] {
  return Object.entries(BBOXES)
    .filter(([, b]) => bboxIntersects(b, area))
    .map(([id]) => id);
}

export async function stationsInArea(area: BBox): Promise<Dataset> {
  const ids = provincesFor(area);
  const sets = await Promise.allSettled(ids.map(provinceStations));
  const ok = sets.filter((s): s is PromiseFulfilledResult<Dataset> => s.status === "fulfilled").map((s) => s.value);
  if (!ok.length && ids.length) throw new Error("No se han podido cargar los precios del Ministerio");
  const updatedAt = ok.map((d) => d.updatedAt).filter(Boolean).sort().pop() ?? null;
  return { updatedAt, stations: ok.flatMap((d) => d.stations), backup: ok.some((d) => d.backup) || undefined };
}

/** Fecha en formato dd-mm-aaaa, n días naturales atrás (hora de Madrid, sin fallos en los cambios de hora) */
export function daysAgo(n: number): { key: string; iso: string } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const dt = new Date(Date.UTC(get("year"), get("month") - 1, get("day") - n));
  const d = String(dt.getUTCDate()).padStart(2, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const y = dt.getUTCFullYear();
  return { key: `${d}-${m}-${y}`, iso: `${y}-${m}-${d}` };
}

/** Convierte una respuesta del Ministerio (ya descargada) en el formato de la app */
export function normalizeList(raw: RawResponse): Dataset {
  return toDataset(raw);
}
