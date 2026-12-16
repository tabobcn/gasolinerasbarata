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
 * Durante el build (Vercel) cada página tiene 60 s. Si el Ministerio no contesta desde allí (a veces bloquea
 * conexiones de fuera de España), no se espera en cada una de las 52 provincias: tras el primer fallo se
 * da por caído durante el build y las páginas salen con la copia de seguridad. En la web ya publicada no cambia nada.
 */
const BUILDING = process.env.NEXT_PHASE === "phase-production-build";
let downInBuild = false;

type Init = Omit<RequestInit, "signal"> & { next?: { revalidate?: number | false } };

/** fetch al Ministerio con la ruta (p. ej. "/EstacionesTerrestres/FiltroProvincia/08"), probando las dos direcciones */
export async function ministryFetch(path: string, init: Init = {}, timeoutMs = 25000): Promise<Response> {
  if (BUILDING) {
    if (downInBuild) throw new Error("Ministerio sin respuesta durante el build");
    timeoutMs = Math.min(timeoutMs, 8000);
  }
  const order = MINISTRY_BASES.map((_, i) => (preferred + i) % MINISTRY_BASES.length);
  let last: Response | null = null;
  let error: unknown = null;
  for (const i of order) {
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
    } catch (e) {
      error = e;
    }
  }
  if (BUILDING) downInBuild = true;
  if (last) return last;
  throw error ?? new Error("Ministerio sin respuesta");
}
