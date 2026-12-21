import "server-only";

/**
 * Direcciones del servicio de precios del Ministerio (el mismo servicio y los mismos datos).
 * El 02-12-2026 la de siempre (sedeaplicaciones.minetur.gob.es) dejó de responder y el Ministerio
 * lo sirve ahora en energia.serviciosmin.gob.es. Se prueba primero la que funcionó la última vez
 * y, si falla, la otra: si un día cambian otra vez, la app sigue funcionando.
 */
export const MINISTRY_BASES = [
  "https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes",
  "https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes",
];

let preferred = 0;

/**
 * Si una dirección no contesta, no se vuelve a esperar por ella en cada consulta: se salta un rato y se usa
 * enseguida la otra o la copia de seguridad. Sin esto, con el Ministerio caído cada visita esperaba hasta 50 s.
 */
const PAUSE_MS = 2 * 60 * 1000;
const pausedUntil = MINISTRY_BASES.map(() => 0);

/**
 * Durante el build (Vercel) cada página tiene 60 s. Si el Ministerio no contesta desde allí (a veces bloquea
 * conexiones de fuera de España), no se espera en cada una de las 52 provincias: tras el primer fallo se
 * da por caído durante el build y las páginas salen con la copia de seguridad. En la web ya publicada no cambia nada.
 */
const BUILDING = process.env.NEXT_PHASE === "phase-production-build";
let downInBuild = false;

type Init = Omit<RequestInit, "signal"> & { next?: { revalidate?: number | false } };

/** fetch al Ministerio con la ruta (p. ej. "/EstacionesTerrestres/FiltroProvincia/08"), probando las dos direcciones */
export async function ministryFetch(path: string, init: Init = {}, timeoutMs = 8000): Promise<Response> {
  if (BUILDING) {
    if (downInBuild) throw new Error("Ministerio sin respuesta durante el build");
  }
  const order = MINISTRY_BASES.map((_, i) => (preferred + i) % MINISTRY_BASES.length);
  let last: Response | null = null;
  let error: unknown = null;
  for (const i of order) {
    if (Date.now() < pausedUntil[i]) continue;
    try {
      const res = await fetch(`${MINISTRY_BASES[i]}${path}`, {
        ...init,
        headers: { Accept: "application/json", ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        preferred = i;
        return res;
      }
      await res.body?.cancel().catch(() => {});
      last = res;
      if (res.status >= 500 || res.status === 403 || res.status === 429) pausedUntil[i] = Date.now() + PAUSE_MS;
    } catch (e) {
      error = e;
      pausedUntil[i] = Date.now() + PAUSE_MS;
    }
  }
  if (BUILDING) downInBuild = true;
  if (last) return last;
  throw error ?? new Error("Ministerio sin respuesta");
}
