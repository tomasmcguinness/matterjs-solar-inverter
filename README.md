# matterjs-solar-inverter

A [matter.js](https://github.com/project-chip/matter.js) simulator of a solar inverter with a PV string and a home battery, for developing energy managers. It publishes **Device Energy Management** forecasts for solar generation and for battery charging and discharging. Solar output, battery charge and house load can be changed from the UI.

It is one of four simulators that also include [matterjs-dishwasher](https://github.com/tomasmcguinness/matterjs-dishwasher), [matterjs-washing-machine](https://github.com/tomasmcguinness/matterjs-washing-machine) and [matterjs-heat-pump](https://github.com/tomasmcguinness/matterjs-heat-pump). They are built to work with [matter-js-energy-manager](https://github.com/tomasmcguinness/matter-js-energy-manager).

## Running

Requires Node.js 20.19+ or 22.13+ (required by matter.js).

```bash
npm install
npm run dev
```

Open the UI at `http://localhost:8001`. Every asset (Bootstrap, socket.io and the QR code renderer) is served from `node_modules`, so the UI works with no internet connection.

| Setting | Default | Environment variable |
|---|---|---|
| Web UI port | 8001 | `WEB_PORT` |
| Matter port | 5544 | `MATTER_PORT` |
| Storage | `./.matter-storage` | `MATTER_STORAGE_PATH` |
| Log level | `info` | `MATTER_LOG_LEVEL` |

`npm run build` compiles to `dist/`, and `npm start` runs the compiled build.

## Commissioning

| | |
|---|---|
| Manual pairing code | `3497-041-2336` |
| QR payload | `MT:4CT914QI14-C1648G00` |
| Passcode / discriminator | `20202024` / `3844` |
| Vendor / product ID | `0xFFF1` (test vendor) / `0x8004` |

The **Settings** tab shows the QR code and the fabrics the device belongs to. It has two actions:

- **Open commissioning window** opens a window so another controller can join.
- **Factory reset** erases all fabrics, Matter storage and simulator settings, then restarts the node uncommissioned.

## Conventions

- **Power sign:** Electrical Power Measurement `activePower` is positive when the device consumes power and negative when it produces it. Units are mW, mV and mA.
- **Time:** matter.js takes epoch-s values (forecast start/end and `requestedStartTime`) as **Unix seconds** and converts them to the Matter epoch on the wire. Controllers built on matter.js should send Unix seconds too.
- **Forecast size:** forecasts have at most 10 slots, the limit in the Matter specification.

## Endpoints

| Endpoint | Device types | Clusters |
|---|---|---|
| 1 | Solar Power (0x0017) + Power Source (0x0011) + Electrical Sensor (0x0510) + Device Energy Management (0x050D) | Descriptor (tag Grid), Identify, Power Source (Wired AC), Electrical Power Measurement (AC output, **negative** while generating), Electrical Energy Measurement (exported), Power Topology (Tree), Device Energy Management (PowerForecastReporting, PowerAdjustment, `esaType` SolarPv), Device Energy Management Mode |
| 2, child of 1 | Electrical Sensor (0x0510), PV string 1 ("East roof") | Descriptor (tags Solar, One), Electrical Power Measurement (DC), Electrical Energy Measurement (exported), Power Topology, User Label |
| 5, child of 1 | Electrical Sensor (0x0510), PV string 2 ("West roof") | Same as endpoint 2, with tags Solar, Two |
| 3, child of 1 | Battery Storage (0x0018) + Power Source (0x0011) + Electrical Sensor (0x0510) + Device Energy Management (0x050D), the battery's AC side | Descriptor (tag Grid), Identify, Power Source (Wired AC), Electrical Power Measurement (AC, **positive** while charging, **negative** while discharging), Electrical Energy Measurement (imported = charged, exported = discharged), Power Topology (Tree), Device Energy Management (PowerForecastReporting, PowerAdjustment, `esaType` BatteryStorage), Device Energy Management Mode |
| 4, child of 3 | Power Source (0x0011) + Electrical Sensor (0x0510), DC battery pack 1 | Descriptor (tags Battery, One), Power Source (Battery, Rechargeable: `batPercentRemaining`, `batChargeState`, `batChargeLevel`, `batTimeRemaining`, `batTimeToFullCharge`), Electrical Power Measurement (DC, same signs as endpoint 3), Electrical Energy Measurement, Power Topology |
| 6, child of 3 | Power Source (0x0011) + Electrical Sensor (0x0510), DC battery pack 2 | Same as endpoint 4, with tags Battery, Two |

The battery is a child of the Solar Power endpoint, the layout matter-esp32-home-energy-manager looks for. Battery Storage needs a Power Source and an Electrical Sensor on each side of the battery inverter, and one Power Source cannot be both Wired and Battery, so each pack's state of charge is on its own endpoint (4 and 6) while the AC power of the whole battery is on endpoint 3. Conversion losses are not simulated: the AC side carries the sum of the packs' flows.

## Power adjustment

Both DEM endpoints accept `PowerAdjustRequest` and `CancelPowerAdjustRequest`. An adjustment lasts 10 s to 24 h.

- **Inverter (endpoint 1):** power goes from −5 kW to 0 and caps generation, so −1 500 000 mW limits the array to 1.5 kW.
- **Battery (endpoint 3):** power goes from −5 kW to +5 kW, the packs' combined rate. The battery holds that flow (positive charges, negative discharges) within its state-of-charge limits, instead of following the solar surplus.

While an adjustment runs:
- `ESAState` is `PowerAdjustActive`.
- `PowerAdjustmentCapability.Cause` and the forecast's `ForecastUpdateReason` show whether the adjustment is for local or grid optimization.

`PowerAdjustStart` is emitted when an adjustment starts, and `PowerAdjustEnd` when it ends. `PowerAdjustEnd` carries the duration, the energy used, and the cause:
- `NormalCompletion` when the duration elapses;
- `Cancelled` when the adjustment is cancelled or replaced by a new request;
- `UserOptOut` when the DEM mode changes.

The DEM mode sets `OptOutState`:

| DEM mode | `OptOutState` |
|---|---|
| No energy management or Device optimisation | `OptOut` |
| Local optimisation | `GridOptOut` |
| Grid optimisation | `LocalOptOut` |
| Local and grid optimisation | `NoOptOut` |

A request whose cause the mode opts out of is rejected with `CONSTRAINT_ERROR`. A power or duration outside the capability is also rejected with `CONSTRAINT_ERROR`.

## Model

- **Array:** 5 kW peak across two strings. The east roof has 3 kW and peaks late morning. The west roof has 2 kW and peaks early afternoon. Each string's clear-sky curve is `sin^1.5` between 07:00 and 19:00 local time, skewed towards its side of the day. Generation is shared between the strings in proportion to their clear-sky output, up to each string's peak.
- **Solar output:** follows the sun curve by default. Moving the *Solar generation* slider switches to manual output and records a **cloud factor** (manual ÷ clear sky), which then scales the forecast.
- **Battery:** two packs behind one battery inverter. Pack 1 is 10 kWh with a 3 kW maximum rate, and pack 2 is 5 kWh with 2 kW. The battery charges from surplus solar and covers any deficit against the house load, keeping each pack between 5 % and 100 %.
  - Charging fills the packs in proportion to their free room.
  - Discharging drains them in proportion to their usable energy.
  - Whatever a pack cannot take goes to the other pack.
  - Each pack has its own *Battery pack N charge* slider. The `setSoc` action still sets every pack at once.
- **House load:** a slider, 400 W by default. Grid power = house − solar + battery, where positive means import.
- **Simulation speed:** speeds up battery charging and discharging. Solar always follows the real time of day.

## Forecasts

Both forecasts cover 24 hours from the start of the current hour, merged to the 10-slot limit. They are republished with reason `InternalOptimization` when a slider changes, every hour and every 15 minutes.

- **Solar (endpoint 1):** hourly clear-sky generation × cloud factor, as negative power.
- **Battery (endpoint 3):** an hour-by-hour projection of the battery against the solar forecast and house load. Positive is charging, negative is discharging, and min/max is ±3 kW.

## UI

- **Main tab:**
  - an outline drawing of the sun, panel, inverter, battery, house and grid pylon: the sun's rays show while generating, the battery level fills to its charge, and dashes move along each line in the direction power flows;
  - sliders for solar output, battery charge and house load;
  - live power flows;
  - both forecasts.
- **Settings tab:** commissioning, simulation speed and factory reset.

## Project layout

```
src/
  main.ts               boots the simulator, Matter node and web server
  sim/solar.ts          sun curve, battery model, power flows and forecasts
  matter/device.ts      endpoints and the bridge from the model to Matter state
  matter/dem.ts         Device Energy Management server with PowerAdjustment and opt-out handling
  shared/               forecast builder, energy clusters, commissioning, node setup, settings (shared with the sibling simulators)
  web/server.ts         Express and socket.io UI server
public/                 index.html (drawing and controls), app.js, common.js (Settings tab, charts), style.css
```
