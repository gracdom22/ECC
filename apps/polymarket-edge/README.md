# Polymarket Edge (simulación)

Escáner de **apuestas simuladas** (paper trading) en deportes. Compara el precio de los partidos en Polymarket (y, opcionalmente, en Kalshi) con la probabilidad "justa" que se deduce de las cuotas de Pinnacle, la casa de apuestas de referencia (la llamada casa *sharp*). Cuando el mercado está más barato de lo que debería, anota una señal y hace una apuesta simulada contra una banca virtual.

> No mueve dinero real. No tiene cartera, ni claves privadas, ni cuenta en Kalshi, y no envía ninguna orden a Polymarket ni a Kalshi. Las "órdenes límite" de la estrategia creadora existen solo en nuestra base de datos.

## Cómo funciona, en cuatro pasos

1. **Lee los mercados** (gratis, solo lectura). Cada 10 minutos descarga los partidos de las próximas 48 horas de NBA, NFL, Premier League, LaLiga, Bundesliga, Serie A, Ligue 1 y Champions. Solo usa el mercado de quién gana: dos opciones en NBA y NFL, y tres en fútbol (local, empate, visitante). Kalshi se lee con su API pública de datos de mercado.
2. **Lee Pinnacle** a través de The Odds API, región `eu`. El plan gratuito da 500 créditos al mes. El escáner los reparte a lo largo del mes: lleva una "línea de ritmo" (lo que debería llevar gastado a estas alturas del mes, más un margen de 2 días) y, si va por debajo, refresca más a menudo (hasta cada 2 horas). Nunca pasa de 500 − 5 de reserva, y para en cuanto la API dice que quedan 5. Unos 20 minutos antes de cada partido con una apuesta abierta hace una consulta extra para guardar la **cuota de cierre**.
3. **Calcula la ventaja.** A las cuotas de Pinnacle les quita el margen de la casa (lo que se llama *de-vig*) para obtener la probabilidad justa. Después la compara con el precio real del libro de órdenes, incluida la comisión:
   - EV = probabilidad justa / coste por acción − 1
   - Solo se apuesta si la EV está entre el +2 % y el +15 %. Una EV mayor suele indicar un error de datos y se descarta.
4. **Simula la apuesta** con Kelly fraccional al 25 %, con estos topes: 2 % de la banca, 25 $ por apuesta, 25 % de la banca en juego como máximo y una apuesta por partido. Cuando el mercado se resuelve, la apuesta se liquida sola y la banca se actualiza.

Hay disyuntores de seguridad: cada estrategia deja de abrir apuestas si pierde más del 5 % en un día o si su banca cae un 30 % desde su máximo. La revisión completa está en [docs/revision-riesgos.md](docs/revision-riesgos.md).

## Estrategias

Cada estrategia tiene su etiqueta, su propia banca virtual de 1.000 $ y su interruptor. La original no cambia.

| Etiqueta | Qué hace | Interruptor |
|---|---|---|
| `pm_taker` | La original: compra en Polymarket al precio de venta (ask) cuando hay ventaja. | `PAPER_TRADING_ENABLED` |
| `pm_maker` | Deja una orden límite simulada en Polymarket por debajo del mejor precio de venta, calculada para que, si se llena, tenga al menos +2 % de EV. Sin comisión de tomador. | `STRATEGY_PM_MAKER_ENABLED` |
| `kalshi_taker` | Como la original, pero en Kalshi y con la tabla de comisiones publicada por Kalshi. | `STRATEGY_KALSHI_TAKER_ENABLED` |
| `kalshi_maker` | Como `pm_maker`, pero en Kalshi (con su comisión de creador). | `STRATEGY_KALSHI_MAKER_ENABLED` |

**Cuándo se da por llenada una orden límite simulada** (regla conservadora): solo cuando, después de colocarla, una operación pública real se imprime a nuestro precio o mejor, y como mucho por el tamaño de esa operación. Se cancela al empezar el partido, si la cuota de Pinnacle se queda vieja o si la probabilidad justa se mueve en contra; si se mueve y la orden no tiene nada llenado, se recoloca al nuevo precio.

## CLV (valor de la línea de cierre)

Para cada apuesta de todas las estrategias se guarda la probabilidad justa de Pinnacle al cierre (la última cuota antes del partido) y el CLV:

- CLV = probabilidad justa al cierre / precio pagado − 1

Un CLV medio positivo y sostenido es la mejor señal de que la ventaja es real, mucho antes de que lo diga el resultado (que con pocas apuestas es sobre todo suerte).

## Qué ves en el panel

La web del servicio (la URL que da Railway) muestra:

- la banca de la estrategia original (efectivo, dinero en juego y resultado acumulado);
- los créditos de The Odds API: usados este mes, restantes según la API, disponibles ahora y cada cuántas horas se refresca;
- la **comparativa de estrategias**: efectivo, dinero en juego, reservado en órdenes, patrimonio, ganadas/perdidas, apostado, PnL, rendimiento sobre lo apostado y CLV medio;
- las apuestas abiertas y cerradas de todas las estrategias, cada una con su probabilidad al cierre y su CLV;
- las órdenes límite simuladas abiertas;
- las últimas señales con EV positiva de la estrategia original, cada una con su estado. Por ejemplo, `traded` significa que se apostó, `below_threshold` que la ventaja era demasiado pequeña y `risk_blocked` que se frenó por los límites de riesgo.

Arriba aparece un aviso si falta alguna clave. Si las cuotas están "en pausa por ritmo de gasto", no es un error: el escáner reparte los créditos y reanuda solo en unas horas.

## Variables de entorno

| Variable | ¿Obligatoria? | Para qué sirve |
|---|---|---|
| `SUPABASE_SECRET_KEY` | Sí, para guardar datos | Clave secreta de Supabase (empieza por `sb_secret_`). Sin ella, los datos se pierden al reiniciar. |
| `ODDS_API_KEY` | Sí, para generar señales | Clave de [The Odds API](https://the-odds-api.com). Sin ella solo se leen precios. |
| `SUPABASE_URL` | No | Por defecto `https://ylhojqettwscqrobjtze.supabase.co`. |
| `DASHBOARD_PASSWORD` | No | Si la pones, el panel pide contraseña (con cualquier usuario). |
| `PAPER_TRADING_ENABLED` | No | Ponla en `false` para que la estrategia original registre señales sin simular apuestas. |
| `STRATEGY_PM_MAKER_ENABLED`, `STRATEGY_KALSHI_TAKER_ENABLED`, `STRATEGY_KALSHI_MAKER_ENABLED` | No | `true` para activar cada estrategia nueva. Por defecto, apagadas. |
| `LEAGUES` | No | Ligas separadas por comas: `nba,nfl,epl,laliga,bundesliga,seriea,ligue1,ucl`. |

El resto de ajustes (topes, umbrales, presupuesto de consultas) están en [.env.example](.env.example) y en `src/config.ts`.

## Base de datos (Supabase)

Las migraciones están en `supabase/migrations/` y solo añaden cosas (nunca borran ni cambian lo que ya hay). Tablas:

| Tabla | Contenido |
|---|---|
| `events` | Partidos de Polymarket. |
| `markets` | Mercados de esos partidos. |
| `odds_snapshots` | Cuotas de Pinnacle y probabilidades justas. |
| `signals` | Oportunidades de la estrategia original y qué se hizo con cada una. |
| `paper_trades` | Apuestas simuladas de la estrategia original (ahora también con su CLV). |
| `bankroll` | Libro de movimientos de la banca de la estrategia original. |
| `api_calls` | Registro de consultas a The Odds API. |
| `strategy_signals` | Oportunidades de las estrategias nuevas. |
| `maker_orders` | Órdenes límite simuladas. |
| `strategy_trades` | Apuestas simuladas de las estrategias nuevas, con su CLV. |
| `strategy_bankroll` | Libro de movimientos de cada banca nueva. |

Todas las tablas tienen RLS activado y no se pueden leer con la clave pública; solo el servicio, con la clave secreta, accede a ellas.

## Para desarrolladores

```bash
cd apps/polymarket-edge
npm install
npm test               # pruebas (de-vig, edge, Kelly, CLV, órdenes límite, Kalshi, presupuesto, escáner, panel)
npm run test:coverage  # cobertura (mínimo 80 %)
npm run once           # un ciclo real contra las APIs y muestra el informe
npm run dev            # servicio completo con panel en http://localhost:8080
```

Despliegue: Railway con `Root Directory` = `apps/polymarket-edge`. Usa el `Dockerfile` y el `railway.json` de esta carpeta. Railway pide pasar `railway.json` al formato nuevo con `railway config migrate --variables=unmanaged --apply` y después `railway config migrate cutover`; hace falta un token de Railway válido.
