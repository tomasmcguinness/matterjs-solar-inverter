import { EventEmitter } from "node:events";
import { DeviceEnergyManagement } from "@matter/main/clusters/device-energy-management";
import { buildForecast, ForecastStep } from "../shared/forecast.js";
import { Settings } from "../shared/settings.js";
import { nowUnixS } from "../shared/time.js";

const { ForecastUpdateReason } = DeviceEnergyManagement;

/** An external power adjustment (DEM PowerAdjustRequest) in force on the inverter or the battery. */
export interface PowerAdjustment {
    /** Solar: the most the array may generate. Battery: the flow to hold, positive charging. */
    watts: number;
    reason: DeviceEnergyManagement.ForecastUpdateReason;
}

/** Daylight hours for the clear-sky curve (local time). */
export const SUNRISE_HOUR = 7;
export const SUNSET_HOUR = 19;
export const MIN_SOC = 5;
export const MAX_SOC = 100;
const FORECAST_HOURS = 24;
/** Forecasts are rebuilt at least this often so the battery projection tracks the state of charge. */
const REFRESH_S = 15 * 60;

export interface SolarSettings {
    /** Peak output of the array in watts. */
    arrayW: number;
    /** Follow the clear-sky sun curve; otherwise use manualSolarW. */
    auto: boolean;
    manualSolarW: number;
    /** Fraction of clear-sky output used for forecasting, derived from the manual output. */
    cloudFactor: number;
    houseLoadW: number;
    batteryCapacityWh: number;
    batteryMaxW: number;
    socPercent: number;
    speed: number;
    solarExportedWh: number;
    batteryChargedWh: number;
    batteryDischargedWh: number;
}

/** Clear-sky output as a fraction of peak for a local fractional hour. */
export function sunFraction(hour: number) {
    if (hour <= SUNRISE_HOUR || hour >= SUNSET_HOUR) return 0;
    return Math.sin((Math.PI * (hour - SUNRISE_HOUR)) / (SUNSET_HOUR - SUNRISE_HOUR)) ** 1.5;
}

const localHour = (date: Date) => date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;

/**
 * A PV array feeding an inverter with a battery. Surplus solar charges the battery and any deficit against the house
 * load is discharged from it; whatever is left flows to or from the grid.
 *
 * Power sign convention follows Electrical Power Measurement: positive is consumed by the device, negative is produced.
 * Solar output is therefore negative, battery charging positive and discharging negative.
 */
export class SolarInverter extends EventEmitter {
    solarW = 0;
    batteryW = 0;
    gridW = 0;
    solarForecastId = 0;
    batteryForecastId = 0;
    lastMessage = "";
    #solarForecast: DeviceEnergyManagement.Forecast | null = null;
    #batteryForecast: DeviceEnergyManagement.Forecast | null = null;
    #lastForecastS = 0;
    #forecastHour = -1;
    #timer?: NodeJS.Timeout;
    #solarAdjustment: PowerAdjustment | null = null;
    #batteryAdjustment: PowerAdjustment | null = null;

    constructor(readonly settings: Settings<SolarSettings>) {
        super();
    }

    get solarForecast() {
        return this.#solarForecast;
    }

    get batteryForecast() {
        return this.#batteryForecast;
    }

    get generating() {
        return this.solarW > 0;
    }

    /** Current clear-sky output in watts. */
    clearSkyW(date = new Date()) {
        return this.settings.value.arrayW * sunFraction(localHour(date));
    }

    run() {
        this.#update(0);
        this.#publishForecasts();
        this.#timer = setInterval(() => this.tick(), 1000);
    }

    close() {
        clearInterval(this.#timer);
    }

    // ---- User actions. Each returns an error message on failure. ----

    setAuto(auto: boolean) {
        this.settings.update({ auto, ...(auto ? { cloudFactor: 1 } : {}) });
        if (!auto) this.settings.update({ manualSolarW: Math.round(this.solarW) });
        this.lastMessage = auto ? "Following the clear-sky sun curve" : "Manual solar output";
        this.#changed(true);
    }

    setSolar(watts: number) {
        const { arrayW } = this.settings.value;
        if (!Number.isFinite(watts) || watts < 0 || watts > arrayW) return `Solar output must be between 0 and ${arrayW} W`;
        // A manual output during daylight implies how cloudy it is; the forecast scales the sun curve by that.
        const clearSky = this.clearSkyW();
        const cloudFactor = clearSky > arrayW * 0.05 ? Math.min(1, watts / clearSky) : this.settings.value.cloudFactor;
        this.settings.update({ auto: false, manualSolarW: Math.round(watts), cloudFactor });
        this.lastMessage = `Solar output set to ${Math.round(watts)} W`;
        this.#changed(true);
    }

    setSoc(percent: number) {
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) return "State of charge must be 0–100 %";
        this.settings.update({ socPercent: Math.round(percent * 10) / 10 });
        this.lastMessage = `Battery set to ${Math.round(percent)} %`;
        this.#changed(true);
    }

    setHouseLoad(watts: number) {
        if (!Number.isFinite(watts) || watts < 0 || watts > 15_000) return "House load must be between 0 and 15 kW";
        this.settings.update({ houseLoadW: Math.round(watts) });
        this.lastMessage = `House load set to ${Math.round(watts)} W`;
        this.#changed(true);
    }

    /** Caps solar generation at adjustment.watts, or lifts the cap with null. */
    adjustSolar(adjustment: PowerAdjustment | null) {
        this.#solarAdjustment = adjustment;
        this.lastMessage = adjustment ? `Solar output limited to ${Math.round(adjustment.watts)} W` : "Solar limit lifted";
        this.#changed(true);
    }

    /** Holds the battery at adjustment.watts (positive charging), or returns it to self-consumption with null. */
    adjustBattery(adjustment: PowerAdjustment | null) {
        this.#batteryAdjustment = adjustment;
        this.lastMessage = adjustment
            ? `Battery held at ${Math.round(adjustment.watts)} W (${adjustment.watts >= 0 ? "charging" : "discharging"})`
            : "Battery back to self-consumption";
        this.#changed(true);
    }

    setSpeed(speed: number) {
        this.settings.update({ speed: Math.max(1, Math.min(600, speed)) });
        this.emit("change");
    }

    factoryReset() {
        this.settings.reset();
        this.#solarAdjustment = this.#batteryAdjustment = null;
        this.solarForecastId = this.batteryForecastId = 0;
        this.lastMessage = "Factory reset";
        this.#changed(true);
    }

    // ---- Simulation ----

    tick() {
        this.#update(this.settings.value.speed);
        const now = nowUnixS();
        if (new Date().getHours() !== this.#forecastHour || now - this.#lastForecastS >= REFRESH_S) {
            this.#publishForecasts();
        }
        this.emit("change");
    }

    #changed(republish: boolean) {
        this.#update(0);
        if (republish) this.#publishForecasts();
        this.emit("change");
    }

    /** Updates instantaneous flows and integrates the battery over dtS simulated seconds. */
    #update(dtS: number) {
        const s = this.settings.value;
        const available = s.auto ? this.clearSkyW() : s.manualSolarW;
        const generation = this.#solarAdjustment ? Math.min(available, Math.max(0, this.#solarAdjustment.watts)) : available;
        const { batteryW } = this.#batteryAdjustment
            ? this.#heldBatteryFlow(this.#batteryAdjustment.watts, s.socPercent, dtS || 1)
            : this.#batteryFlow(generation - s.houseLoadW, s.socPercent, dtS || 1);

        this.solarW = generation;
        this.batteryW = batteryW;
        this.gridW = s.houseLoadW - generation + batteryW;

        if (dtS > 0) {
            const deltaWh = (batteryW * dtS) / 3600;
            const socPercent = Math.min(MAX_SOC, Math.max(0, s.socPercent + (100 * deltaWh) / s.batteryCapacityWh));
            this.settings.update(
                {
                    socPercent,
                    solarExportedWh: s.solarExportedWh + (generation * dtS) / 3600,
                    batteryChargedWh: s.batteryChargedWh + Math.max(0, deltaWh),
                    batteryDischargedWh: s.batteryDischargedWh + Math.max(0, -deltaWh),
                },
                false,
            );
        }
    }

    /** Battery power for a given surplus (positive = spare solar), limited by rate and remaining capacity. */
    #batteryFlow(surplusW: number, socPercent: number, dtS: number) {
        const { batteryCapacityWh, batteryMaxW } = this.settings.value;
        if (surplusW > 0) {
            const roomWh = (batteryCapacityWh * (MAX_SOC - socPercent)) / 100;
            return { batteryW: Math.max(0, Math.min(surplusW, batteryMaxW, (roomWh * 3600) / dtS)) };
        }
        const availableWh = (batteryCapacityWh * (socPercent - MIN_SOC)) / 100;
        return { batteryW: -Math.max(0, Math.min(-surplusW, batteryMaxW, (availableWh * 3600) / dtS)) };
    }

    /** Battery power held at a setpoint (positive charging), limited by rate and remaining capacity. */
    #heldBatteryFlow(setpointW: number, socPercent: number, dtS: number) {
        const { batteryCapacityWh, batteryMaxW } = this.settings.value;
        if (setpointW > 0) {
            const roomWh = Math.max(0, (batteryCapacityWh * (MAX_SOC - socPercent)) / 100);
            return { batteryW: Math.min(setpointW, batteryMaxW, (roomWh * 3600) / dtS) };
        }
        const availableWh = Math.max(0, (batteryCapacityWh * (socPercent - MIN_SOC)) / 100);
        return { batteryW: -Math.min(-setpointW, batteryMaxW, (availableWh * 3600) / dtS) };
    }

    /** Hourly solar (negative) and battery forecasts for the next 24 h, starting at the current hour. */
    forecastSteps() {
        const s = this.settings.value;
        const start = new Date();
        start.setMinutes(0, 0, 0);
        const factor = s.auto ? 1 : s.cloudFactor;

        const solar: ForecastStep[] = [];
        const battery: ForecastStep[] = [];
        let soc = s.socPercent;
        for (let i = 0; i < FORECAST_HOURS; i++) {
            // Average clear-sky output across the hour, sampled every 10 minutes.
            let fraction = 0;
            for (let m = 5; m < 60; m += 10) fraction += sunFraction(((start.getHours() + i) % 24) + m / 60) / 6;
            const generation = Math.round(s.arrayW * fraction * factor);
            solar.push({ durationS: 3600, watts: -generation, minWatts: -generation, maxWatts: 0 });

            const { batteryW } = this.#batteryFlow(generation - s.houseLoadW, soc, 3600);
            soc = Math.min(MAX_SOC, Math.max(0, soc + (100 * batteryW) / s.batteryCapacityWh));
            battery.push({ durationS: 3600, watts: Math.round(batteryW), minWatts: -s.batteryMaxW, maxWatts: s.batteryMaxW });
        }
        return { startUnixS: Math.floor(start.getTime() / 1000), solar, battery };
    }

    #publishForecasts() {
        const { startUnixS, solar, battery } = this.forecastSteps();
        const now = nowUnixS();
        this.#lastForecastS = now;
        this.#forecastHour = new Date().getHours();
        this.#solarForecast = buildForecast({
            forecastId: ++this.solarForecastId,
            steps: solar,
            startUnixS,
            elapsedS: now - startUnixS,
            reason: this.#solarAdjustment?.reason ?? ForecastUpdateReason.InternalOptimization,
        });
        this.#batteryForecast = buildForecast({
            forecastId: ++this.batteryForecastId,
            steps: battery,
            startUnixS,
            elapsedS: now - startUnixS,
            reason: this.#batteryAdjustment?.reason ?? ForecastUpdateReason.InternalOptimization,
        });
    }

    snapshot() {
        const s = this.settings.value;
        const summarise = (forecast: DeviceEnergyManagement.Forecast | null) =>
            forecast && {
                forecastId: forecast.forecastId,
                reason: ForecastUpdateReason[forecast.forecastUpdateReason],
                startUnixS: forecast.startTime,
                endUnixS: forecast.endTime,
                activeSlotNumber: forecast.activeSlotNumber,
                slots: forecast.slots.map(slot => ({ durationS: slot.defaultDuration, watts: Number(slot.nominalPower ?? 0) / 1000 })),
            };
        return {
            kind: "solar-inverter",
            running: this.generating || Math.abs(this.batteryW) > 1,
            auto: s.auto,
            arrayW: s.arrayW,
            cloudFactor: s.cloudFactor,
            solarW: Math.round(this.solarW),
            clearSkyW: Math.round(this.clearSkyW()),
            houseLoadW: s.houseLoadW,
            batteryW: Math.round(this.batteryW),
            gridW: Math.round(this.gridW),
            socPercent: s.socPercent,
            batteryCapacityWh: s.batteryCapacityWh,
            batteryMaxW: s.batteryMaxW,
            solarExportedKWh: s.solarExportedWh / 1000,
            batteryChargedKWh: s.batteryChargedWh / 1000,
            batteryDischargedKWh: s.batteryDischargedWh / 1000,
            speed: s.speed,
            solarLimitW: this.#solarAdjustment ? Math.round(this.#solarAdjustment.watts) : null,
            batterySetpointW: this.#batteryAdjustment ? Math.round(this.#batteryAdjustment.watts) : null,
            message: this.lastMessage,
            solarForecast: summarise(this.#solarForecast),
            batteryForecast: summarise(this.#batteryForecast),
        };
    }
}
