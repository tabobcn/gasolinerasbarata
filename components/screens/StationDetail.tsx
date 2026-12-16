"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useJSON } from "@/lib/useJSON";
import type { HistoryResponse, StationDetailResponse } from "@/lib/types";
import { FUELS, fuelByKey } from "@/lib/fuels";
import { fmtEuros, fmtKm, fmtPrice, signedCents, fmtKmEta, timeAgo } from "@/lib/format";
import { openStatus, prettySchedule } from "@/lib/hours";
import { haversineKm } from "@/lib/geo";
import { favoritesStore, recordVisit, useFavorites, useSettings } from "@/lib/store";
import { useLocation } from "../LocationProvider";
import { useNavigate } from "../NavigateProvider";
import { BrandTile, EmptyState, Skeleton } from "../ui";
import { Icon } from "../Icon";
import { useDiscounts } from "@/lib/discountStore";
import { DiscountControls } from "../DiscountControls";
import { discOff, discountFor, discText, isLive, PROGRAMS, type DiscountItem, type DiscountState } from "@/lib/discounts";
import { activeOffers, fmtDay } from "@/lib/offers";
import { knownBrand } from "@/lib/brands";
import { ShareButton } from "../ShareButton";
import { contactHref } from "@/lib/config";

/** Días de historial de precios que se enseñan en la ficha (el servidor admite hasta 30) */
const HIST_DAYS = 30;
const WEEKDAYS = ["domingos", "lunes", "martes", "miércoles", "jueves", "viernes", "sábados"];

/** `initial`: datos que ya trae el servidor, para que la ficha salga escrita en la página (y Google la lea) sin esperar a la app */
export function StationDetail({ id, m, initial }: { id: string; m: string | null; initial?: StationDetailResponse | null }) {
  const router = useRouter();
  const { loc } = useLocation();
  const [settings] = useSettings();
  const [favs] = useFavorites();
  const goTo = useNavigate();
  const fuel = settings.fuel;
  const live = useJSON<StationDetailResponse>(m ? `/api/stations/${encodeURIComponent(id)}?m=${encodeURIComponent(m)}` : null);
  const { error, loading, reload } = live;
  const data = live.data ?? initial ?? null;
  const st = data?.station;
  useEffect(() => {
    if (st) recordVisit({ id: st.id, m: st.munId, name: st.name, brand: st.brand, how: "ficha" });
  }, [st?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [discState, setDiscState] = useDiscounts();
  const myDisc = st ? discountFor(st.brand, discState, st.id) : null;
  // Descuento solo en esta gasolinera (acuerdo de autónomo, tarjeta de la estación…)
  const own: DiscountItem = discState.stations?.[id] ?? { on: false, cts: 5 };
  const setOwn = (patch: Partial<DiscountItem>) =>
    setDiscState((s: DiscountState) => ({ ...s, enabled: true, stations: { ...(s.stations ?? {}), [id]: { ...own, name: st?.name, ...patch } } }));
  const brandK = st ? knownBrand(st.brand) : null;
  const offers = brandK ? activeOffers().filter((o) => PROGRAMS.find((p) => p.id === o.program)?.brands.includes(brandK)) : [];
  const histFuel = st && st.prices[fuel] == null ? (FUELS.find((f) => st.prices[f.key] != null)?.key ?? fuel) : fuel;
  const hist = useJSON<HistoryResponse>(st ? `/api/stations/${encodeURIComponent(id)}/history?m=${encodeURIComponent(st.munId)}&fuel=${histFuel}&days=${HIST_DAYS}` : null);

  // Rebaja en el surtidor (un descuento en saldo no baja lo que se paga)
  const direct = st && myDisc && myDisc.kind !== "saldo" && st.prices[histFuel] != null ? discOff(myDisc, st.prices[histFuel]!) : 0;
  const dist = st && loc ? haversineKm(loc.lat, loc.lon, st.lat, st.lon) : undefined;
  const isFav = favs.some((f) => f.id === id);
  const status = st ? openStatus(st.hours, st.provId) : null;

  const chart = useMemo(() => {
    const pts = hist.data?.points.filter((p) => p.price != null) ?? [];
    if (pts.length < 2) return null;
    const prices = pts.map((p) => p.price!);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const span = Math.max(0.01, max - min);
    // Gráfica de puntos: posición de cada día en % (x) y en % de la altura útil (y); los días sin dato se saltan
    const all = hist.data!.points;
    const n = all.length;
    const dots = all
      .map((p, i) => ({ i, price: p.price, date: p.date }))
      .filter((p): p is { i: number; price: number; date: string } => p.price != null)
      .map((p) => ({ ...p, x: n > 1 ? (p.i / (n - 1)) * 100 : 50, y: max - min < 0.0005 ? 50 : ((max - p.price) / span) * 100 }));
    const lastDot = dots[dots.length - 1];
    const minDot = [...dots].reverse().find((d) => d.price === min)!;
    const maxDot = dots.find((d) => d.price === max)!;
    // Etiquetas con el precio: el último día siempre, y el más caro y el más barato si son otros días
    const labelled = new Map<number, "last" | "min" | "max">([[lastDot.i, "last"]]);
    if (max - min >= 0.005) {
      if (!labelled.has(minDot.i)) labelled.set(minDot.i, "min");
      if (!labelled.has(maxDot.i)) labelled.set(maxDot.i, "max");
    }
    const day = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("es-ES", { day: "numeric", month: "short" }).replace(".", "");
    const points = dots.map((d) => ({
      ...d,
      tag: labelled.get(d.i) ?? null,
      text: `${fmtPrice(d.price)} €`,
      title: `${day(d.date)}: ${fmtPrice(d.price)} €`,
      align: d.x < 12 ? "left" : d.x > 88 ? "right" : "mid",
    }));
    const line = dots.map((d) => `${d.x.toFixed(2)},${d.y.toFixed(2)}`).join(" ");
    // Tramos de un día al siguiente: verde si baja, rojo si sube, gris si sigue igual
    const segs = dots.slice(1).map((d, k) => {
      const prev = dots[k];
      const ch = d.price - prev.price;
      return { x1: prev.x, y1: prev.y, x2: d.x, y2: d.y, kind: ch <= -0.0005 ? "down" : ch >= 0.0005 ? "up" : "same" };
    });
    // Cambio de cada día respecto al día anterior con precio (para el detalle al tocar y la lista de cambios)
    const longDay = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short" }).replace(/\./g, "");
    const detail = dots.map((d, k) => ({ i: d.i, date: longDay(d.date), price: d.price, change: k ? d.price - dots[k - 1].price : null, prev: k ? dots[k - 1].price : null }));
    const changes = detail.filter((d) => d.change != null && Math.abs(d.change) >= 0.0005).reverse();
    const downs = changes.filter((d) => d.change! < 0).length;
    const ups = changes.length - downs;
    // Fechas en el eje: una por semana más o menos (y "Hoy" al final)
    const ticks = [0, 0.25, 0.5, 0.75].map((f) => Math.round(f * (n - 1))).map((i) => ({ x: n > 1 ? (i / (n - 1)) * 100 : 0, text: day(all[i].date) }));
    const area = `${dots[0].x.toFixed(2)},100 ${line} ${lastDot.x.toFixed(2)},100`;
    const axis = { from: day(all[0].date), to: "Hoy", min: fmtPrice(min), max: fmtPrice(max) };
    const diff = prices[prices.length - 1] - prices[0];
    // ¿qué día de la semana suele estar más barata?
    const byDay = new Map<number, number[]>();
    hist.data!.points.forEach((p) => {
      if (p.price == null) return;
      const d = new Date(p.date + "T12:00:00").getDay();
      byDay.set(d, [...(byDay.get(d) ?? []), p.price]);
    });
    const avgAll = prices.reduce((a, b) => a + b, 0) / prices.length;
    const ranked = [...byDay.entries()].map(([d, v]) => [d, v.reduce((a, b) => a + b, 0) / v.length] as const).sort((a, b) => a[1] - b[1]);
    // Solo se dice si se repite al menos tres semanas y la diferencia se nota (1,5 cts o más)
    const top = ranked[0];
    const topVals = top ? (byDay.get(top[0]) ?? []) : [];
    const cheapDay = top && Math.abs(diff) < 0.03 && topVals.length >= 3 && avgAll - top[1] >= 0.015 && topVals.every((v) => v <= avgAll - 0.01) ? WEEKDAYS[top[0]] : null;
    // si el mínimo cae pegado al último día, la etiqueta de hoy va arriba para que no se pisen
    const minNearEnd = labelled.get(minDot.i) === "min" && lastDot.x - minDot.x < 28;
    return { points, line, area, axis, diff, minNearEnd, cheapDay, stable: max - min < 0.005, segs, detail, changes: changes.slice(0, 5), ups, downs, ticks };
  }, [hist.data]);

  // Día elegido en la gráfica (por defecto, hoy)
  const [pick, setPick] = useState<number | null>(null);
  useEffect(() => setPick(null), [hist.data]);
  const picked = chart ? (chart.detail.find((d) => d.i === pick) ?? chart.detail[chart.detail.length - 1]) : null;
  const pickAt = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!chart) return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * 100;
    let best = chart.points[0];
    for (const p of chart.points) if (Math.abs(p.x - x) < Math.abs(best.x - x)) best = p;
    setPick(best.i);
  };

  const toggleFav = () => {
    if (!st) return;
    favoritesStore.set((list) => (list.some((f) => f.id === st.id) ? list.filter((f) => f.id !== st.id) : [...list, { id: st.id, m: st.munId, name: st.name, brand: st.brand }]));
  };

  const back = () => (window.history.length > 1 ? router.back() : router.push("/"));

  return (
    <div className="screen with-bar">
      <div className="stack-16 pad-x top">
        <div className="row-between">
          <button type="button" aria-label="Volver" className="icon-btn round" onClick={back}>
            <Icon name="back" size={20} stroke={2.4} />
          </button>
          {st && (
            <div className="row-8">
              <ShareButton title={st.name} text={`${st.name} (${st.town || st.mun}): mira sus precios`} />
              <button
                type="button"
                aria-label={isFav ? "Quitar de favoritas" : "Guardar en favoritas"}
                aria-pressed={isFav}
                className={`icon-btn round${isFav ? " fav-on" : ""}`}
                onClick={toggleFav}
              >
                <Icon name="star" size={22} fill={isFav ? "currentColor" : "none"} />
              </button>
            </div>
          )}
        </div>

        {!m && <EmptyState icon="info" title="Enlace incompleto" text="Vuelve a abrir la gasolinera desde la lista o el mapa." />}
        {loading && !data && (
          <>
            <Skeleton h={64} />
            <Skeleton h={230} r={22} />
            <Skeleton h={150} r={22} />
          </>
        )}
        {error && !data && (
          <EmptyState icon="info" title="No hemos podido cargar la ficha" text={error}>
            <button type="button" className="btn soft" onClick={reload}>
              Reintentar
            </button>
          </EmptyState>
        )}

        {st && status && (
          <>
            <div className="row-14">
              <BrandTile brand={st.brand} size={64} />
              <div className="col-4 min0">
                <h1 className="h1">{st.name}</h1>
                <span className="muted b14">
                  {st.address} · {st.mun}
                </span>
              </div>
            </div>

            <div className="chips wrap">
              <span className={`chip-static ${status.open === false ? "red" : status.open ? "green" : ""}`}>
                <Icon name="clock" size={14} stroke={2.6} />
                {status.label}
              </span>
              {dist != null && (
                <span className="chip-static white">
                  {fmtKmEta(dist)}
                </span>
              )}
              <span className="chip-static white">CP {st.cp}</span>
            </div>

            <div className="card tight" aria-label="Precios">
              {FUELS.filter((f) => st.prices[f.key] != null).map((f, i, arr) => {
                const p = st.prices[f.key]!;
                const y = data?.yesterday?.[f.key];
                const change = y != null ? signedCents(p - y) : null;
                const down = y != null && p < y - 0.0005;
                const sel = f.key === fuel;
                return (
                  <div key={f.key} className={`price-row${i < arr.length - 1 ? " line" : ""}${sel ? " sel" : ""}`}>
                    <span className="b15 grow">{f.label}</span>
                    {change && (
                      <span className={`delta${down ? " down" : ""}`} title="Respecto a ayer">
                        {change}
                      </span>
                    )}
                    {myDisc && myDisc.kind !== "saldo" ? (
                      <span className="col-0 end price-md">
                        <span className="strike b12">{fmtPrice(p)} €</span>
                        <span className="green">{fmtPrice(p - discOff(myDisc, p))} €</span>
                      </span>
                    ) : (
                      <span className="price-md">{fmtPrice(p)} €</span>
                    )}
                  </div>
                );
              })}
              {FUELS.every((f) => st.prices[f.key] == null) && <p className="muted sm pad">Esta estación no publica precios de los combustibles habituales.</p>}
            </div>

            {st.prices[histFuel] != null && (
              <p className="fill-line">
                <span>
                  Llenar {settings.tank} litros de {fuelByKey(histFuel)?.label.toLowerCase()}
                </span>
                <strong>{fmtEuros((st.prices[histFuel]! - direct) * settings.tank)} €</strong>
              </p>
            )}

            {st.prices[histFuel] != null && myDisc?.kind === "saldo" && (
              <p className="muted b13">
                Pagas {fmtEuros(st.prices[histFuel]! * settings.tank)} € y te quedan <strong className="green">{fmtEuros(discOff(myDisc, st.prices[histFuel]!) * settings.tank)} €</strong> en saldo.
              </p>
            )}

            {st.prices[histFuel] != null && (
              <Link
                href={`/repostajes?nuevo=1&id=${st.id}&m=${st.munId}&nombre=${encodeURIComponent(st.name)}&marca=${encodeURIComponent(st.brand)}&fuel=${histFuel}&precio=${(st.prices[histFuel]! - direct).toFixed(3)}`}
                className="btn soft"
              >
                <Icon name="plus" size={18} /> Apuntar un repostaje aquí
              </Link>
            )}

            <div className="card tight">
              <div className="row-12 disc-head">
                <span className="soft-icon amber" aria-hidden="true">
                  <Icon name="card" size={20} />
                </span>
                <span className="col-2 grow min0">
                  <span className="b14">Tengo descuento en esta gasolinera</span>
                  <span className="muted b12">Solo se aplica aquí</span>
                </span>
                <button type="button" role="switch" aria-checked={isLive(own)} aria-label="Tengo descuento en esta gasolinera" className={`switch-btn${isLive(own) ? " on" : ""}`} onClick={() => setOwn({ on: !isLive(own) })}>
                  <span aria-hidden="true" />
                </button>
              </div>
              {isLive(own) && <DiscountControls it={own} onChange={setOwn} />}
            </div>

            {myDisc && (
              <Link href="/descuentos" className="note amber link">
                <Icon name="card" size={18} />
                <span className="grow">
                  {myDisc.kind === "saldo"
                    ? `${myDisc.label}: ${discText(myDisc)}. Pagas el precio del surtidor y te lo devuelven en la tarjeta.`
                    : `Precios con ${myDisc.label}: ${discText(myDisc)}. El de surtidor aparece tachado.`}
                </span>
              </Link>
            )}
            {offers.map((o) => (
              <a key={o.id} href={o.url} target="_blank" rel="noopener" className="note amber link">
                <Icon name="info" size={18} />
                <span className="grow">
                  <strong>Oferta:</strong> {o.title} · hasta el {fmtDay(o.until)}
                </span>
              </a>
            ))}

            <div className="card stack-12">
              <div className="row-between baseline">
                <h2 className="h3">{fuelByKey(histFuel)?.label} · últimos {HIST_DAYS} días</h2>
                {chart && !chart.stable && (
                  <span className={`b13 ${chart.diff < 0 ? "green" : chart.diff > 0 ? "red" : ""}`}>{signedCents(chart.diff)}</span>
                )}
              </div>
              {hist.loading && !hist.data && <Skeleton h={72} r={8} />}
              {chart && (
                <div className={`pchart${chart.points.length > 20 ? " dense" : ""}`} role="img" aria-label={`Evolución del precio en ${HIST_DAYS} días: de ${chart.points[0].text} a ${chart.points[chart.points.length - 1].text}`}>
                  <div className="pchart-plot" onPointerDown={pickAt} onPointerMove={(e) => e.buttons && pickAt(e)}>
                    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                      <line x1="0" y1="0" x2="100" y2="0" className="pchart-grid" vectorEffect="non-scaling-stroke" />
                      <line x1="0" y1="50" x2="100" y2="50" className="pchart-grid" vectorEffect="non-scaling-stroke" />
                      <line x1="0" y1="100" x2="100" y2="100" className="pchart-grid" vectorEffect="non-scaling-stroke" />
                      <polygon points={chart.area} className="pchart-area" />
                      {chart.segs.map((g, k) => (
                        <line key={k} x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} className={`pchart-seg ${g.kind}`} vectorEffect="non-scaling-stroke" />
                      ))}
                      {picked && <line x1={chart.points.find((p) => p.i === picked.i)!.x} y1="-8" x2={chart.points.find((p) => p.i === picked.i)!.x} y2="108" className="pchart-cursor" vectorEffect="non-scaling-stroke" />}
                    </svg>
                    {chart.points.map((d) => (
                      <span key={d.i} title={d.title} className={`pchart-dot${d.tag ? ` ${d.tag}` : ""}${picked?.i === d.i ? " picked" : ""}`} style={{ left: `${d.x}%`, top: `${d.y}%` }}>
                        {d.tag && <span className={`pchart-label ${d.align}${d.tag === "min" || (d.tag === "last" && d.y > 60 && !chart.minNearEnd) ? " below" : ""}`}>{d.text}</span>}
                      </span>
                    ))}
                  </div>
                  <div className="pchart-ticks muted b12" aria-hidden="true">
                    {chart.ticks.map((t, k) => (
                      <span key={k} style={{ left: `${t.x}%` }} className={k === 0 ? "first" : ""}>
                        {t.text}
                      </span>
                    ))}
                    <span style={{ left: "100%" }} className="last">
                      Hoy
                    </span>
                  </div>
                </div>
              )}
              {chart && picked && (
                <div className="pchart-pick" aria-live="polite">
                  <span className="b13 cap">{picked.i === chart.detail[chart.detail.length - 1].i ? "Hoy" : picked.date}</span>
                  <strong className="b15">{fmtPrice(picked.price)} €/l</strong>
                  <span className={`chg ${picked.change == null ? "" : picked.change < -0.0005 ? "down" : picked.change > 0.0005 ? "up" : "same"}`}>
                    {picked.change == null ? "primer día" : Math.abs(picked.change) < 0.0005 ? "= igual que el día antes" : `${picked.change < 0 ? "▼" : "▲"} ${signedCents(picked.change)} vs. día antes`}
                  </span>
                </div>
              )}
              {chart && (
                <span className="muted b13">
                  {chart.stable
                    ? "Precio estable en el último mes"
                    : chart.cheapDay
                      ? `Este último mes ha estado más barata los ${chart.cheapDay}`
                      : Math.abs(chart.diff) >= 0.03
                        ? `Ha ${chart.diff < 0 ? "bajado" : "subido"} ${Math.round(Math.abs(chart.diff) * 100)} céntimos en el último mes`
                        : "Precio con pocos cambios"}
                  {!chart.stable && ` · ${chart.downs} ${chart.downs === 1 ? "bajada" : "bajadas"} y ${chart.ups} ${chart.ups === 1 ? "subida" : "subidas"}`}
                </span>
              )}
              {chart && chart.changes.length > 0 && (
                <div className="pchart-changes">
                  <span className="eyebrow">ÚLTIMOS CAMBIOS</span>
                  {chart.changes.map((c) => (
                    <button type="button" key={c.i} className="pchart-change" onClick={() => setPick(c.i)}>
                      <span className="cap muted">{c.date}</span>
                      <span className="grow">
                        {fmtPrice(c.prev!)} → <strong>{fmtPrice(c.price)} €</strong>
                      </span>
                      <span className={`chg ${c.change! < 0 ? "down" : "up"}`}>
                        {c.change! < 0 ? "▼" : "▲"} {signedCents(c.change!)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {!hist.loading && !chart && <span className="muted sm">Sin histórico suficiente todavía.</span>}
            </div>

            <div className="card row-12 tight-y">
              <span className="soft-icon green" aria-hidden="true">
                <Icon name="clock" size={20} />
              </span>
              <span className="col-2 grow min0">
                <span className="b14">Horario</span>
                <span className="muted b12">{prettySchedule(st.hours) || "No publicado"}</span>
              </span>
            </div>

            <div className="card row-12 tight-y">
              <span className="soft-icon green" aria-hidden="true">
                <Icon name="pin" size={20} />
              </span>
              <span className="col-2 grow min0">
                <span className="b14">Ubicación GPS</span>
                <span className="muted b12">
                  {st.lat.toFixed(5)}, {st.lon.toFixed(5)}
                </span>
              </span>
              <Link href={`/mapa?sel=${st.id}&lat=${st.lat}&lon=${st.lon}`} rel="nofollow" className="link-btn">
                Ver en mapa
              </Link>
            </div>

            <p className="source">
              {data!.backup ? "Últimos precios guardados (el servicio oficial no responde ahora)" : timeAgo(data!.updatedAt)} · Fuente oficial:{" "}
              <a href="https://geoportalgasolineras.es" target="_blank" rel="noopener">
                Ministerio (Geoportal de Gasolineras)
              </a>{" "}
              · App independiente, no oficial ·{" "}
              <a href={contactHref(`Precio equivocado: ${st.name}`, `Gasolinera: ${st.name} (${st.id})\nDirección: ${st.address}\n\nEl precio que he visto es: `)}>¿Algún precio no coincide? Avísanos</a>
            </p>
          </>
        )}
      </div>

      {st && (
        <div className="action-bar">
          <Link href="/alertas/nueva" aria-label="Crear alerta de precio" className="btn soft square-56">
            <Icon name="bell" size={22} />
          </Link>
          <button type="button" className="btn primary big grow" onClick={() => goTo({ ...st, dist })}>
            <Icon name="navigate" size={20} stroke={2.4} />
            Cómo llegar
          </button>
        </div>
      )}
    </div>
  );
}
