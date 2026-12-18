# Polymarket Edge (simulación)

Escáner de **apuestas simuladas** (paper trading) en deportes. Compara el precio de los partidos en Polymarket (y, opcionalmente, en Kalshi) con la probabilidad "justa" que se deduce de las cuotas de Pinnacle, la casa de apuestas de referencia (la llamada casa *sharp*). Cuando el mercado está más barato de lo que debería, anota una señal y hace una apuesta simulada contra una banca virtual.

> No mueve dinero real. No tiene cartera, ni claves privadas, ni cuenta en Kalshi, y no envía ninguna orden a Polymarket ni a Kalshi. Las "órdenes límite" de la estrategia creadora existen solo en nuestra base de datos.

## Cómo funciona, en cuatro pasos

1. **Lee los mercados** (gratis, solo lectura). Cada 10 minutos descarga los partidos de las próximas 48 horas de NBA, NFL, Premier League, LaLiga, Bundesliga, Serie A, Ligue 1 y Champions. Solo usa el mercado de quién gana: dos opciones en NBA y NFL, y tres en fútbol (local, empate, visitante). Kalshi se lee con su API pública de datos de mercado.
2. **Lee Pinnacle** a través de The Odds API, región `eu`. El plan gratuito da 500 créditos al mes. El escáner los reparte a lo largo del mes: lleva una "línea de ritmo" (lo que debería llevar gastado a estas alturas del mes, más un margen de 2 días) y, si va por debajo, refresca más a menudo (hasta cada 2 horas). Nunca pasa de 500 − 5 de reserva, y para en cuanto la API dice que quedan 5. Unos 20 minutos antes de cada partido con una apuesta abierta hace una consulta extra para guardar la **cuota de cierre**. Con un plan de pago se sube el presupuesto y se activan los "tramos" de refresco (ver [Plan de 20.000 créditos](#plan-de-20000-créditos-the-odds-api-20k)).
3. **Calcula la ventaja.** A las cuotas de Pinnacle les quita el margen de la casa (lo que se llama *de-vig*) para obtener la probabilidad justa. Después la compara con el precio real del libro de órdenes, incluida la comisión:
   - EV = probabilidad justa / coste por acción − 1
   - Solo se apuesta si la EV está entre el +2 % y el +15 %. Una EV mayor suele indicar un error de datos y se descarta.
4. **Simula la apuesta** con Kelly fraccional al 25 %, con estos topes: 2 % de la banca, 25 $ por apuesta, 25 % de la banca en juego como máximo y una apuesta por partido. Cuando el mercado se resuelve, la apuesta se liquida sola y la banca se actualiza.

Hay disyuntores de seguridad: cada estrategia deja de abrir apuestas si pierde más del 5 % en un día o si su banca cae un 30 % desde su máximo. La revisión completa está en [docs/revision-riesgos.md](docs/revision-riesgos.md).

## Estrategias

Cada estrategia tiene su etiqueta, su propia banca virtual de 1.000 $ y su interruptor. La original no cambia: sigue solo con "quién gana" y sus 8 ligas, con su propia banca.

| Etiqueta | Qué hace | Interruptor |
|---|---|---|
| `pm_taker` | La original: compra en Polymarket al precio de venta (ask) cuando hay ventaja. | `PAPER_TRADING_ENABLED` |
| `pm_taker_plus` | Como la original, en Polymarket, pero para los mercados nuevos: hándicaps y totales en las 8 ligas de siempre, y todos los tipos de mercado en las ligas nuevas. Banca propia de 1.000 $. | `STRATEGY_PM_TAKER_PLUS_ENABLED` |
| `pm_maker` | Deja una orden límite simulada en Polymarket por debajo del mejor precio de venta, calculada para que, si se llena, tenga al menos +2 % de EV. Sin comisión de tomador. | `STRATEGY_PM_MAKER_ENABLED` |
| `kalshi_taker` | Como la original, pero en Kalshi y con la tabla de comisiones publicada por Kalshi. | `STRATEGY_KALSHI_TAKER_ENABLED` |
| `kalshi_maker` | Como `pm_maker`, pero en Kalshi (con su comisión de creador). | `STRATEGY_KALSHI_MAKER_ENABLED` |

**Cuándo se da por llenada una orden límite simulada** (regla conservadora): solo cuando, después de colocarla, una operación pública real se imprime a nuestro precio o mejor, y como mucho por el tamaño de esa operación. Se cancela al empezar el partido, si la cuota de Pinnacle se queda vieja o si la probabilidad justa se mueve en contra; si se mueve y la orden no tiene nada llenado, se recoloca al nuevo precio.

### Hándicaps, totales y más ligas (apagado por defecto)

Con `LINE_MARKETS_ENABLED=true`, las estrategias nuevas (`pm_taker_plus`, `pm_maker`, `kalshi_taker` y `kalshi_maker`) miran también:

- **Hándicap** (*spread*): por ejemplo "Heat −10,5". Gana si el Heat gana por 11 o más.
- **Total** (más/menos): por ejemplo "Más de 232,5 puntos".

Reglas:

- **Solo la misma línea.** Si Polymarket o Kalshi ofrecen "−10,5" y Pinnacle tiene "−9,5", no se compara: se ignora.
- **De-vig por pareja.** Se quita el margen a cada pareja de Pinnacle (Heat −10,5 / Wizards +10,5; Más 232,5 / Menos 232,5).
- **Empates en la línea** (*push*). Con líneas enteras (por ejemplo −7) se puede empatar con la línea. Pinnacle devuelve el dinero, pero el mercado de predicción puede pagar la mitad o nada. Por prudencia, el escáner rebaja la probabilidad justa como si hubiera hasta un 10 % de empate pagado a mitad (`PUSH_PROB_MAX`). Hoy todas las líneas que se ven en Polymarket y Kalshi son de medio punto, así que no hay empate posible.
- **Una apuesta por partido y estrategia**, como antes. Si hay varias opciones con ventaja en el mismo partido, se queda la de mayor EV.

Con `EXTRA_LEAGUES` se añaden ligas que existen tanto en un mercado (Polymarket o Kalshi) como en Pinnacle vía The Odds API: `nhl` (NHL), `ncaab` (baloncesto universitario NCAA), `ncaaf` (fútbol americano universitario NCAA), `uel` (Europa League) y `euroleague` (Euroliga, solo "quién gana"). La estrategia original **no** las usa.

Cada apuesta guarda su **tipo de mercado** (ganador, hándicap o total) y su **liga**, y el panel muestra los resultados desglosados por ambos.

## CLV (valor de la línea de cierre)

Para cada apuesta de todas las estrategias se guarda la probabilidad justa de Pinnacle al cierre (la última cuota antes del partido) y el CLV:

- CLV = probabilidad justa al cierre / precio pagado − 1

En hándicaps y totales, el CLV se calcula con la cuota de cierre de Pinnacle **para la misma línea**. Si al cierre Pinnacle ya no ofrece esa línea, el CLV queda vacío en vez de inventarse.

Un CLV medio positivo y sostenido es la mejor señal de que la ventaja es real, mucho antes de que lo diga el resultado (que con pocas apuestas es sobre todo suerte).

## Qué ves en el panel

La web del servicio (la URL que da Railway) muestra:

- la banca de la estrategia original (efectivo, dinero en juego y resultado acumulado);
- los créditos de The Odds API: usados este mes, restantes según la API, disponibles ahora y cada cuántas horas se refresca;
- la **comparativa de estrategias**: efectivo, dinero en juego, reservado en órdenes, patrimonio, ganadas/perdidas, apostado, PnL, rendimiento sobre lo apostado y CLV medio;
- las apuestas abiertas y cerradas de todas las estrategias, cada una con su liga, su tipo de mercado, su probabilidad al cierre y su CLV;
- los resultados **por tipo de mercado** y **por liga** de cada estrategia;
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
| `STRATEGY_PM_TAKER_PLUS_ENABLED` | No | `true` para activar `pm_taker_plus`. Por defecto, apagada. |
| `LINE_MARKETS_ENABLED` | No | `true` para usar hándicaps y totales (cada consulta a The Odds API cuesta 3 créditos en vez de 1). Por defecto, `false`. |
| `EXTRA_LEAGUES` | No | Ligas extra para las estrategias nuevas, separadas por comas: `nhl,ncaab,ncaaf,uel,euroleague`. Por defecto, ninguna. |
| `ODDS_MONTHLY_BUDGET` | No | Créditos al mes de The Odds API. Por defecto `500` (plan gratuito). |
| `ODDS_REFRESH_TIERS` | No | Tramos de refresco según lo que falta para el partido (ver abajo). Por defecto, vacío (comportamiento de siempre). |
| `LEAGUES` | No | Ligas de la estrategia original, separadas por comas: `nba,nfl,epl,laliga,bundesliga,seriea,ligue1,ucl`. |

El resto de ajustes (topes, umbrales, presupuesto de consultas) están en [.env.example](.env.example) y en `src/config.ts`.

## Plan de 20.000 créditos (The Odds API 20K)

Valores recomendados en Railway para el plan de 20.000 créditos al mes:

| Variable | Valor |
|---|---|
| `ODDS_MONTHLY_BUDGET` | `20000` |
| `ODDS_RESERVE` | `100` |
| `SCAN_INTERVAL_MIN` | `5` |
| `ODDS_REFRESH_HOURS` | `6` |
| `ODDS_MIN_REFRESH_HOURS` | `6` |
| `ODDS_REFRESH_TIERS` | `20:5,60:15,180:60` |
| `LINE_MARKETS_ENABLED` | `true` |
| `EXTRA_LEAGUES` | `nhl,ncaab,ncaaf,uel,euroleague` |
| `STRATEGY_PM_TAKER_PLUS_ENABLED` | `true` |

`ODDS_REFRESH_TIERS=20:5,60:15,180:60` se lee así: cada liga se refresca cada 5 minutos si su próximo partido empieza en 20 minutos o menos, cada 15 si empieza en una hora o menos, cada 60 si empieza en 3 horas o menos, y cada 6 horas (`ODDS_REFRESH_HOURS`) si falta más. La consulta de cierre antes de cada partido con apuesta abierta se mantiene.

Consumo esperado, simulado con el calendario real de Polymarket del 4 al 7 de diciembre de 2026 (13 ligas, 3 créditos por consulta): unos 430 créditos un jueves y unos 670 un viernes o sábado. Son entre 15.000 y 17.000 al mes, por debajo de 20.000. Aunque un mes venga más cargado, el escáner nunca pasa del presupuesto: si va por encima de la línea de ritmo, espera.

Sin `LINE_MARKETS_ENABLED`, cada consulta cuesta 1 crédito y el consumo baja a un tercio.

## Experimento de ligas menores (solo `h2h`, banca de 3.000 $)

Apagado por defecto (`MINOR_LEAGUES_ENABLED=false`). Permite evaluar en papel las 9 ligas menores de fútbol con mejor liquidez (`championship,turkey,scotland,aleague,saudi,bundesliga2,eredivisie,laliga2,primeira`) más opcionalmente `wncaab`, sin tocar `pm_taker` ni las otras estrategias de 1.000 $:

- **Solo `h2h` (1 crédito/llamada):** aunque `LINE_MARKETS_ENABLED=true` esté activo para las ligas principales, las ligas menores nunca piden spreads ni totales. Las 9 ligas de fútbol consumen ~68 créditos/día (~1.700 en 25 días); con `wncaab` se añaden ~38 créditos/día (~950 en 25 días).
- **Cuatro estrategias independientes con banca virtual de 3.000 $ cada una:** `minor_pm_taker`, `minor_pm_maker`, `minor_kalshi_taker` y `minor_kalshi_maker`.
- **Tope real de profundidad del libro (≤1¢):** cada apuesta se limita a `min(Kelly, 60 $ [2 % de 3.000 $], profundidad real en USD a ≤1¢ del mejor precio)` y se descarta si la profundidad utilizable baja de `10 $`.
- **Simulador maker realista (sin llenados fantasma):** las órdenes límite de `minor_pm_maker` y `minor_kalshi_maker` registran la profundidad de cola visible a su precio al colocarse (`queue_ahead_shares`) y solo se llenan cuando el precio cruza *estrictamente por debajo* del límite o el volumen acumulado al precio del límite iguala o supera `cola + nuestro tamaño`. Además, al llenarse anotan la `fair_prob` fresca de ese instante y sus órdenes abiertas no consumen el tope diario de operaciones.

Variables de entorno para activarlo en Railway (tras aplicar `supabase/migrations/20261218090000_minor_leagues.sql`):

| Variable | Valor recomendado |
|---|---|
| `MINOR_LEAGUES_ENABLED` | `true` |
| `MINOR_LEAGUES` | `championship,turkey,scotland,aleague,saudi,bundesliga2,eredivisie,laliga2,primeira` (opcional: añadir `,wncaab`) |
| `MINOR_BANKROLL_START` | `3000` |
| `MINOR_MAX_STAKE_PCT` | `0.02` |
| `MINOR_MAX_STAKE_USD` | `60` |
| `MINOR_MIN_STAKE_USD` | `10` |
| `MINOR_MAX_SLIPPAGE` | `0.01` |
| `STRATEGY_MINOR_PM_TAKER_ENABLED` | `true` |
| `STRATEGY_MINOR_PM_MAKER_ENABLED` | `true` |
| `STRATEGY_MINOR_KALSHI_TAKER_ENABLED` | `true` |
| `STRATEGY_MINOR_KALSHI_MAKER_ENABLED` | `true` |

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
| `line_snapshots` | Cuotas de Pinnacle de hándicaps y totales, solo de partidos que alguna estrategia puede apostar o tiene apostados (para el CLV). |

`strategy_signals`, `maker_orders`, `strategy_trades` y `paper_trades` tienen además la columna `market_type` (por defecto `moneyline`, "quién gana"); las tres primeras también `line` (la línea del hándicap o del total). La migración `20261204090000_lines_leagues.sql` hay que aplicarla **antes** de desplegar este código.

Todas las tablas tienen RLS activado y no se pueden leer con la clave pública; solo el servicio, con la clave secreta, accede a ellas.

## Para desarrolladores

```bash
cd apps/polymarket-edge
npm install
npm test               # pruebas (de-vig, edge, Kelly, CLV, órdenes límite, Kalshi, hándicaps y totales, presupuesto, escáner, panel)
npm run test:coverage  # cobertura (mínimo 80 %)
npm run once           # un ciclo real contra las APIs y muestra el informe
npm run dev            # servicio completo con panel en http://localhost:8080
```

Despliegue: Railway con `Root Directory` = `apps/polymarket-edge`. Usa el `Dockerfile` y el `railway.json` de esta carpeta. Railway pide pasar `railway.json` al formato nuevo con `railway config migrate --variables=unmanaged --apply` y después `railway config migrate cutover`; hace falta un token de Railway válido.
