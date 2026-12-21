"use client";

import Link from "next/link";
import { useEffect } from "react";
import { BottomNav } from "@/components/ui";

/** Pantalla de error: algo ha fallado al preparar la página. Se puede reintentar sin salir de la app. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => console.error("[página]", error.digest ?? error.message), [error]);
  return (
    <div className="screen with-nav">
      <div className="stack-16 pad-x top">
        <h1 className="h1 big">Ahora mismo no podemos cargar esta página</h1>
        <p className="b15 muted">Suele ser algo pasajero. Prueba otra vez en unos segundos.</p>
        <button type="button" className="btn primary big" onClick={() => (reset(), window.location.reload())}>
          Reintentar
        </button>
        <Link href="/" className="btn soft">
          Ver gasolineras cerca
        </Link>
      </div>
      <BottomNav />
    </div>
  );
}
