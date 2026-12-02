import { Icon } from "./Icon";

/** Hora (Madrid) de los precios guardados, p. ej. "13:00" o "1 dic, 13:00" si no son de hoy */
function when(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const tz = { timeZone: "Europe/Madrid" } as const;
  const day = (x: Date) => x.toLocaleDateString("es-ES", tz);
  const hour = d.toLocaleTimeString("es-ES", { ...tz, hour: "2-digit", minute: "2-digit" });
  return day(d) === day(new Date()) ? `de las ${hour}` : `del ${d.toLocaleDateString("es-ES", { ...tz, day: "numeric", month: "short" })}, ${hour}`;
}

/** Aviso cuando el Ministerio no responde y se enseñan los últimos precios guardados */
export function BackupNote({ updatedAt }: { updatedAt: string | null }) {
  return (
    <div className="backup-note" role="status">
      <Icon name="info" size={18} />
      <span>
        El servicio oficial de precios no responde ahora mismo. Te enseñamos los últimos precios guardados {when(updatedAt)}; se actualizarán
        solos en cuanto vuelva.
      </span>
    </div>
  );
}
