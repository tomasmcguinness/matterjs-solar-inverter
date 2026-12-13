import { CommonNumberTag, DeviceTypeId, Endpoint, EndpointNumber, PowerSourceTag, ServerNode } from "@matter/main";
import { DescriptorServer } from "@matter/main/behaviors/descriptor";
import { ElectricalPowerMeasurementServer } from "@matter/main/behaviors/electrical-power-measurement";
import { IdentifyServer } from "@matter/main/behaviors/identify";
import { PowerSourceServer } from "@matter/main/behaviors/power-source";
import { PowerTopologyServer } from "@matter/main/behaviors/power-topology";
import { UserLabelServer } from "@matter/main/behaviors/user-label";
import { DeviceEnergyManagement } from "@matter/main/clusters/device-energy-management";
import { ElectricalPowerMeasurement } from "@matter/main/clusters/electrical-power-measurement";
import { MeasurementType } from "@matter/main/types";
import { PowerSource } from "@matter/main/clusters/power-source";
import { BatteryStorageDevice } from "@matter/main/devices/battery-storage";
import { SolarPowerDevice } from "@matter/main/devices/solar-power";
import { DeviceEnergyManagementEndpoint } from "@matter/main/endpoints/device-energy-management";
import { ElectricalSensorEndpoint } from "@matter/main/endpoints/electrical-sensor";
import { PowerSourceEndpoint } from "@matter/main/endpoints/power-source";
import {
    DEFAULT_DEM_MODE,
    DEM_MODES,
    demModeServer,
    energyMeasurementState,
    EnergyMeasurementServer,
    NodePowerTopologyServer,
    PowerMeasurementServer,
    powerMeasurementState,
    powerValues,
} from "../shared/energy.js";
import { MAX_SOC, MIN_SOC, PackState, PV_STRINGS, SolarInverter } from "../sim/solar.js";
import { adjustableDemServer } from "./dem.js";

const DcPowerMeasurementServer = ElectricalPowerMeasurementServer.with("DirectCurrent");
const BatteryPowerSourceServer = PowerSourceServer.with("Battery", "Rechargeable");
const WiredPowerSourceServer = PowerSourceServer.with("Wired");
const TaggedDescriptorServer = DescriptorServer.with("TagList");

const deviceType = (type: { deviceType: number; deviceRevision: number }) => ({ deviceType: DeviceTypeId(type.deviceType), revision: type.deviceRevision });

/** Nominal battery pack voltage. */
const BATTERY_VOLTAGE_MV = 51_200;
const DC_STRING_VOLTAGE_MV = 380_000;

/** Initial state for a DC power measurement at a nominal voltage, covering the given range in watts. */
function dcPowerMeasurementState(minW: number, maxW: number, voltageMv: number) {
    const minMa = Math.round((minW * 1e6) / voltageMv);
    const maxMa = Math.round((maxW * 1e6) / voltageMv);
    const range = (min: number, max: number, percentMax: number) => ({
        measured: true,
        minMeasuredValue: min,
        maxMeasuredValue: max,
        accuracyRanges: [{ rangeMin: min, rangeMax: max, percentMax }],
    });
    return {
        powerMode: ElectricalPowerMeasurement.PowerMode.Dc,
        numberOfMeasurementTypes: 3,
        accuracy: [
            { measurementType: MeasurementType.ActivePower, ...range(minW * 1000, maxW * 1000, 200) },
            { measurementType: MeasurementType.Voltage, ...range(Math.round(voltageMv * 0.8), Math.round(voltageMv * 1.2), 100) },
            { measurementType: MeasurementType.ActiveCurrent, ...range(minMa, maxMa, 200) },
        ],
        activePower: 0,
        voltage: voltageMv,
        activeCurrent: 0,
    };
}

/** DC power, voltage and current for a flow in watts at a nominal voltage. */
function dcPowerValues(watts: number, voltageMv: number) {
    return {
        activePower: Math.round(watts * 1000),
        voltage: voltageMv,
        activeCurrent: Math.round((watts * 1e6) / voltageMv),
    };
}

/** Seconds until the battery reaches its floor (discharging) or full charge (charging); null when idle. */
function batteryTimes(capacityWh: number, socPercent: number, batteryW: number) {
    if (batteryW < -1) {
        const availableWh = Math.max(0, (capacityWh * (socPercent - MIN_SOC)) / 100);
        return { batTimeRemaining: Math.round((availableWh * 3600) / -batteryW), batTimeToFullCharge: null };
    }
    if (batteryW > 1) {
        const roomWh = Math.max(0, (capacityWh * (MAX_SOC - socPercent)) / 100);
        return { batTimeRemaining: null, batTimeToFullCharge: Math.round((roomWh * 3600) / batteryW) };
    }
    return { batTimeRemaining: null, batTimeToFullCharge: null };
}

function demState(esaType: DeviceEnergyManagement.EsaType, absMinPowerW: number, absMaxPowerW: number, forecast: DeviceEnergyManagement.Forecast | null) {
    return {
        esaType,
        esaCanGenerate: true,
        esaState: DeviceEnergyManagement.EsaState.Online,
        absMinPower: absMinPowerW * 1000,
        absMaxPower: absMaxPowerW * 1000,
        forecast,
    };
}

/** Endpoint numbers of the PV strings and battery packs, in PV_STRINGS and packs order. */
const STRING_ENDPOINTS = [2, 5];
const PACK_ENDPOINTS = [4, 6];
/** Endpoint ids of the first string and pack predate the second ones and stay unchanged so storage carries over. */
const STRING_IDS = ["pv-string", "pv-string-2"];
const PACK_IDS = ["battery-pack", "battery-pack-2"];
const NUMBER_TAGS = [CommonNumberTag.One, CommonNumberTag.Two];

function chargeLevel(socPercent: number) {
    if (socPercent < 10) return PowerSource.BatChargeLevel.Critical;
    if (socPercent < 20) return PowerSource.BatChargeLevel.Warning;
    return PowerSource.BatChargeLevel.Ok;
}

function chargeState(socPercent: number, packW: number) {
    if (packW > 1) return PowerSource.BatChargeState.IsCharging;
    if (socPercent >= 99.9) return PowerSource.BatChargeState.IsAtFullCharge;
    return PowerSource.BatChargeState.IsNotCharging;
}

/** Battery Power Source attributes that follow a pack's state. */
function packPowerSource(pack: PackState, packW: number) {
    return {
        batPercentRemaining: Math.round(pack.socPercent * 2),
        batChargeLevel: chargeLevel(pack.socPercent),
        batChargeState: chargeState(pack.socPercent, packW),
        batChargingCurrent: Math.max(0, Math.round((packW * 1e6) / BATTERY_VOLTAGE_MV)),
        ...batteryTimes(pack.capacityWh, pack.socPercent, packW),
    };
}

const energy = (importedWh: number, exportedWh: number) => ({
    cumulativeEnergy: { imported: { energy: Math.round(importedWh * 1000) }, exported: { energy: Math.round(exportedWh * 1000) } },
});

/**
 * Endpoint 1 is the solar inverter (Solar Power + Power Source + Electrical Sensor + DEM) at the AC connection, with
 * children:
 * - endpoints 2 and 5: the PV strings, Electrical Sensors measuring DC output
 * - endpoint 3: the battery's AC connection (Battery Storage + Power Source + Electrical Sensor + DEM), with children
 *   - endpoints 4 and 6: the DC battery packs (Power Source with the pack's state + Electrical Sensor)
 *
 * The battery stays a child of the Solar Power endpoint, the layout matter-esp32-home-energy-manager looks for. The
 * state of charge lives on the packs, because one Power Source cluster cannot be both Wired and Battery.
 */
export async function addEndpoints(node: ServerNode, solar: SolarInverter) {
    const { arrayW, packs } = solar.settings.value;
    const batteryMaxW = solar.batteryMaxW;
    const stringPeaks = solar.stringPeakW();

    const inverter = new Endpoint(
        SolarPowerDevice.with(
            TaggedDescriptorServer,
            IdentifyServer,
            WiredPowerSourceServer,
            PowerMeasurementServer,
            EnergyMeasurementServer,
            PowerTopologyServer.with("TreeTopology"),
            // PowerAdjustRequest curtails the array: power is the most it may generate, as a negative value.
            adjustableDemServer({
                minW: -arrayW,
                maxW: 0,
                apply: adjustment => solar.adjustSolar(adjustment && { ...adjustment, watts: -adjustment.watts }),
                energyWh: () => -solar.settings.value.solarExportedWh,
            }),
            demModeServer(() => {}),
        ),
        {
            id: "inverter",
            number: 1,
            descriptor: {
                deviceTypeList: [
                    deviceType(SolarPowerDevice),
                    deviceType(PowerSourceEndpoint),
                    deviceType(ElectricalSensorEndpoint),
                    deviceType(DeviceEnergyManagementEndpoint),
                ],
                // The Power Source connected to premises wiring is tagged Grid (Device Library §14.3).
                tagList: [PowerSourceTag.Grid],
            },
            powerSource: {
                status: PowerSource.PowerSourceStatus.Active,
                order: 0,
                description: "Inverter AC output",
                wiredCurrentType: PowerSource.WiredCurrentType.Ac,
                endpointList: [1, ...STRING_ENDPOINTS].map(n => EndpointNumber(n)),
            },
            electricalPowerMeasurement: powerMeasurementState(-arrayW, 0),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
            deviceEnergyManagement: demState(DeviceEnergyManagement.EsaType.SolarPv, -arrayW, 0, solar.solarForecast),
            deviceEnergyManagementMode: { supportedModes: DEM_MODES, currentMode: DEFAULT_DEM_MODE },
        },
    );
    await node.add(inverter);

    const pvStrings: Endpoint[] = [];
    for (const [i, string] of PV_STRINGS.entries()) {
        const pvString = new Endpoint(
            ElectricalSensorEndpoint.with(
                TaggedDescriptorServer,
                DcPowerMeasurementServer,
                EnergyMeasurementServer,
                NodePowerTopologyServer,
                UserLabelServer,
            ),
            {
                id: STRING_IDS[i],
                number: STRING_ENDPOINTS[i],
                // Solar Power's Electrical Sensor children are tagged Solar plus a number telling strings apart.
                descriptor: { tagList: [PowerSourceTag.Solar, NUMBER_TAGS[i]] },
                electricalPowerMeasurement: dcPowerMeasurementState(-Math.round(stringPeaks[i]), 0, DC_STRING_VOLTAGE_MV),
                electricalEnergyMeasurement: energyMeasurementState(),
                powerTopology: {},
                userLabel: { labelList: [{ label: "string", value: string.label }] },
            },
        );
        await inverter.add(pvString);
        pvStrings.push(pvString);
    }

    // Battery Storage (§14.4) needs a Power Source and an Electrical Sensor on each side of the battery inverter:
    // endpoint 3 is the AC connection to the premises wiring, the packs are the DC side behind it.
    const batteryPacks = packs.map(
        (pack, i) =>
            new Endpoint(
                ElectricalSensorEndpoint.with(
                    TaggedDescriptorServer,
                    BatteryPowerSourceServer,
                    DcPowerMeasurementServer,
                    EnergyMeasurementServer,
                    NodePowerTopologyServer,
                ),
                {
                    id: PACK_IDS[i],
                    number: PACK_ENDPOINTS[i],
                    descriptor: {
                        deviceTypeList: [deviceType(PowerSourceEndpoint), deviceType(ElectricalSensorEndpoint)],
                        tagList: [PowerSourceTag.Battery, NUMBER_TAGS[i]],
                    },
                    powerSource: {
                        status: PowerSource.PowerSourceStatus.Active,
                        order: 2 + i,
                        description: `Battery pack ${i + 1}`,
                        batVoltage: BATTERY_VOLTAGE_MV,
                        batReplacementNeeded: false,
                        batReplaceability: PowerSource.BatReplaceability.NotReplaceable,
                        batPresent: true,
                        batCapacity: Math.round((pack.capacityWh * 1000) / (BATTERY_VOLTAGE_MV / 1000)),
                        batFunctionalWhileCharging: true,
                        activeBatFaults: [],
                        activeBatChargeFaults: [],
                        endpointList: [EndpointNumber(PACK_ENDPOINTS[i])],
                        ...packPowerSource(pack, 0),
                    },
                    electricalPowerMeasurement: dcPowerMeasurementState(-pack.maxW, pack.maxW, BATTERY_VOLTAGE_MV),
                    electricalEnergyMeasurement: energyMeasurementState(),
                    powerTopology: {},
                },
            ),
    );
    const battery = new Endpoint(
        BatteryStorageDevice.with(
            TaggedDescriptorServer,
            IdentifyServer,
            WiredPowerSourceServer,
            PowerMeasurementServer,
            EnergyMeasurementServer,
            PowerTopologyServer.with("TreeTopology"),
            // PowerAdjustRequest holds the battery at the requested flow: positive charges, negative discharges.
            adjustableDemServer({
                minW: -batteryMaxW,
                maxW: batteryMaxW,
                apply: adjustment => solar.adjustBattery(adjustment),
                energyWh: () => solar.settings.value.batteryChargedWh - solar.settings.value.batteryDischargedWh,
            }),
            demModeServer(() => {}),
        ),
        {
            id: "battery",
            number: 3,
            // Added as parts so the device type conformance check sees the whole Battery Storage composition.
            parts: batteryPacks,
            descriptor: {
                deviceTypeList: [
                    deviceType(BatteryStorageDevice),
                    deviceType(PowerSourceEndpoint),
                    deviceType(ElectricalSensorEndpoint),
                    deviceType(DeviceEnergyManagementEndpoint),
                ],
                tagList: [PowerSourceTag.Grid],
            },
            powerSource: {
                status: PowerSource.PowerSourceStatus.Active,
                order: 1,
                description: "Battery AC connection",
                wiredCurrentType: PowerSource.WiredCurrentType.Ac,
                endpointList: [3, ...PACK_ENDPOINTS].map(n => EndpointNumber(n)),
            },
            electricalPowerMeasurement: powerMeasurementState(-batteryMaxW, batteryMaxW),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
            deviceEnergyManagement: demState(DeviceEnergyManagement.EsaType.BatteryStorage, -batteryMaxW, batteryMaxW, solar.batteryForecast),
            deviceEnergyManagementMode: { supportedModes: DEM_MODES, currentMode: DEFAULT_DEM_MODE },
        },
    );
    await inverter.add(battery);

    return { inverter, pvStrings, battery, batteryPacks };
}

/** Mirrors simulator changes onto the Matter endpoints. Updates are serialised and coalesced. */
export function bindEndpoints(
    solar: SolarInverter,
    endpoints: { inverter: Endpoint; pvStrings: Endpoint[]; battery: Endpoint; batteryPacks: Endpoint[] },
) {
    const { inverter, pvStrings, battery, batteryPacks } = endpoints;
    const all = [inverter, ...pvStrings, battery, ...batteryPacks];
    let pending = false;
    let running: Promise<void> = Promise.resolve();
    let lastEnergyPush = 0;
    let lastPower = "";

    const push = async () => {
        pending = false;
        const s = solar.settings.value;
        const { stringW, packW } = solar;

        await inverter.set({ deviceEnergyManagement: { forecast: solar.solarForecast } } as never);
        await battery.set({ deviceEnergyManagement: { forecast: solar.batteryForecast } } as never);
        for (const [i, pack] of batteryPacks.entries()) {
            await pack.set({ powerSource: packPowerSource(s.packs[i], packW[i] ?? 0) } as never);
        }

        // Power is pushed when it changes; cumulative energy at most every 10 s to keep event traffic down.
        const power = [...stringW, ...packW].map(Math.round).join("/");
        const now = Date.now();
        if (power !== lastPower || now - lastEnergyPush > 10_000) {
            lastPower = power;
            await inverter.setStateOf(PowerMeasurementServer, powerValues(-solar.solarW));
            for (const [i, pvString] of pvStrings.entries()) {
                await pvString.setStateOf(DcPowerMeasurementServer, dcPowerValues(-stringW[i], DC_STRING_VOLTAGE_MV));
            }
            // Conversion losses are not simulated: the AC side carries the sum of the packs' flows.
            await battery.setStateOf(PowerMeasurementServer, powerValues(solar.batteryW));
            for (const [i, pack] of batteryPacks.entries()) {
                await pack.setStateOf(DcPowerMeasurementServer, dcPowerValues(packW[i] ?? 0, BATTERY_VOLTAGE_MV));
            }
        }
        if (now - lastEnergyPush > 10_000) {
            lastEnergyPush = now;
            const measure = (endpoint: Endpoint, value: ReturnType<typeof energy>) =>
                endpoint.act(agent => agent.get(EnergyMeasurementServer).setMeasurement(value));
            await measure(inverter, energy(0, s.solarExportedWh));
            for (const [i, pvString] of pvStrings.entries()) await measure(pvString, energy(0, s.stringExportedWh[i] ?? 0));
            await measure(battery, energy(s.batteryChargedWh, s.batteryDischargedWh));
            for (const [i, pack] of batteryPacks.entries()) await measure(pack, energy(s.packs[i].chargedWh, s.packs[i].dischargedWh));
        }
    };

    solar.on("change", () => {
        if (pending) return;
        pending = true;
        running = running.then(push).catch(error => {
            // Updates racing a factory reset are dropped; the reset publishes fresh state once the node is back.
            if (all.some(endpoint => !endpoint.lifecycle.isReady)) return;
            console.error("Failed to update Matter state", error);
        });
    });
}
