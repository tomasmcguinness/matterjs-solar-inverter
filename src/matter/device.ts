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
import { MAX_SOC, MIN_SOC, SolarInverter } from "../sim/solar.js";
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

/**
 * Endpoint 1 is the solar inverter (Solar Power + Power Source + Electrical Sensor + DEM) at the AC connection, with
 * children:
 * - endpoint 2: the PV string, an Electrical Sensor measuring DC output
 * - endpoint 3: the battery's AC connection (Battery Storage + Power Source + Electrical Sensor + DEM), with child
 *   - endpoint 4: the DC battery pack (Power Source with the battery state + Electrical Sensor)
 *
 * The battery stays a child of the Solar Power endpoint, the layout matter-esp32-home-energy-manager looks for. Its
 * state of charge now lives on endpoint 4, because one Power Source cluster cannot be both Wired and Battery.
 */
export async function addEndpoints(node: ServerNode, solar: SolarInverter) {
    const { arrayW, batteryMaxW } = solar.settings.value;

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
                endpointList: [EndpointNumber(1), EndpointNumber(2)],
            },
            electricalPowerMeasurement: powerMeasurementState(-arrayW, 0),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
            deviceEnergyManagement: demState(DeviceEnergyManagement.EsaType.SolarPv, -arrayW, 0, solar.solarForecast),
            deviceEnergyManagementMode: { supportedModes: DEM_MODES, currentMode: DEFAULT_DEM_MODE },
        },
    );
    await node.add(inverter);

    const pvString = new Endpoint(
        ElectricalSensorEndpoint.with(
            TaggedDescriptorServer,
            DcPowerMeasurementServer,
            EnergyMeasurementServer,
            NodePowerTopologyServer,
            UserLabelServer,
        ),
        {
            id: "pv-string",
            number: 2,
            // Solar Power's Electrical Sensor children are tagged Solar plus a number telling strings apart.
            descriptor: { tagList: [PowerSourceTag.Solar, CommonNumberTag.One] },
            electricalPowerMeasurement: dcPowerMeasurementState(-arrayW, 0, DC_STRING_VOLTAGE_MV),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
            userLabel: { labelList: [{ label: "string", value: "Roof array" }] },
        },
    );
    await inverter.add(pvString);

    // Battery Storage (§14.4) needs a Power Source and an Electrical Sensor on each side of the battery inverter:
    // endpoint 3 is the AC connection to the premises wiring, endpoint 4 the DC battery pack behind it.
    const batteryPack = new Endpoint(
        ElectricalSensorEndpoint.with(
            TaggedDescriptorServer,
            BatteryPowerSourceServer,
            DcPowerMeasurementServer,
            EnergyMeasurementServer,
            NodePowerTopologyServer,
        ),
        {
            id: "battery-pack",
            number: 4,
            descriptor: {
                deviceTypeList: [deviceType(PowerSourceEndpoint), deviceType(ElectricalSensorEndpoint)],
                tagList: [PowerSourceTag.Battery],
            },
            powerSource: {
                status: PowerSource.PowerSourceStatus.Active,
                order: 2,
                description: "Battery",
                batVoltage: BATTERY_VOLTAGE_MV,
                batPercentRemaining: Math.round(solar.settings.value.socPercent * 2),
                batChargeLevel: PowerSource.BatChargeLevel.Ok,
                batReplacementNeeded: false,
                batReplaceability: PowerSource.BatReplaceability.NotReplaceable,
                batPresent: true,
                batCapacity: Math.round((solar.settings.value.batteryCapacityWh * 1000) / (BATTERY_VOLTAGE_MV / 1000)),
                batChargeState: PowerSource.BatChargeState.IsNotCharging,
                batFunctionalWhileCharging: true,
                batChargingCurrent: 0,
                batTimeRemaining: null,
                batTimeToFullCharge: null,
                activeBatFaults: [],
                activeBatChargeFaults: [],
                endpointList: [EndpointNumber(4)],
            },
            electricalPowerMeasurement: dcPowerMeasurementState(-batteryMaxW, batteryMaxW, BATTERY_VOLTAGE_MV),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
        },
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
            // Added as a part so the device type conformance check sees the whole Battery Storage composition.
            parts: [batteryPack],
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
                endpointList: [EndpointNumber(3), EndpointNumber(4)],
            },
            electricalPowerMeasurement: powerMeasurementState(-batteryMaxW, batteryMaxW),
            electricalEnergyMeasurement: energyMeasurementState(),
            powerTopology: {},
            deviceEnergyManagement: demState(DeviceEnergyManagement.EsaType.BatteryStorage, -batteryMaxW, batteryMaxW, solar.batteryForecast),
            deviceEnergyManagementMode: { supportedModes: DEM_MODES, currentMode: DEFAULT_DEM_MODE },
        },
    );
    await inverter.add(battery);


    return { inverter, pvString, battery, batteryPack };
}

/** Mirrors simulator changes onto the Matter endpoints. Updates are serialised and coalesced. */
export function bindEndpoints(
    solar: SolarInverter,
    endpoints: { inverter: Endpoint; pvString: Endpoint; battery: Endpoint; batteryPack: Endpoint },
) {
    const { inverter, pvString, battery, batteryPack } = endpoints;
    let pending = false;
    let running: Promise<void> = Promise.resolve();
    let lastEnergyPush = 0;
    let lastPower = "";

    const push = async () => {
        pending = false;
        const s = solar.settings.value;
        const solarW = -solar.solarW;
        const batteryW = solar.batteryW;

        await inverter.set({ deviceEnergyManagement: { forecast: solar.solarForecast } } as never);
        await battery.set({ deviceEnergyManagement: { forecast: solar.batteryForecast } } as never);
        await batteryPack.set({
            powerSource: {
                batPercentRemaining: Math.round(s.socPercent * 2),
                batChargeLevel: s.socPercent < 10 ? PowerSource.BatChargeLevel.Critical : s.socPercent < 20 ? PowerSource.BatChargeLevel.Warning : PowerSource.BatChargeLevel.Ok,
                batChargeState: batteryW > 1
                    ? PowerSource.BatChargeState.IsCharging
                    : s.socPercent >= 99.9
                        ? PowerSource.BatChargeState.IsAtFullCharge
                        : PowerSource.BatChargeState.IsNotCharging,
                batChargingCurrent: Math.max(0, Math.round((batteryW * 1e6) / BATTERY_VOLTAGE_MV)),
                ...batteryTimes(s.batteryCapacityWh, s.socPercent, batteryW),
            },
        } as never);

        // Power is pushed when it changes; cumulative energy at most every 10 s to keep event traffic down.
        const power = `${Math.round(solarW)}/${Math.round(batteryW)}`;
        const now = Date.now();
        if (power !== lastPower || now - lastEnergyPush > 10_000) {
            lastPower = power;
            await inverter.setStateOf(PowerMeasurementServer, powerValues(solarW));
            await pvString.setStateOf(DcPowerMeasurementServer, dcPowerValues(solarW, DC_STRING_VOLTAGE_MV));
            // Conversion losses are not simulated, so both sides of the battery inverter carry the same flow.
            await battery.setStateOf(PowerMeasurementServer, powerValues(batteryW));
            await batteryPack.setStateOf(DcPowerMeasurementServer, dcPowerValues(batteryW, BATTERY_VOLTAGE_MV));
        }
        if (now - lastEnergyPush > 10_000) {
            lastEnergyPush = now;
            await inverter.act(agent => {
                agent.get(EnergyMeasurementServer).setMeasurement({
                    cumulativeEnergy: { imported: { energy: 0 }, exported: { energy: Math.round(s.solarExportedWh * 1000) } },
                });
            });
            // The single PV string produces everything the inverter exports.
            await pvString.act(agent => {
                agent.get(EnergyMeasurementServer).setMeasurement({
                    cumulativeEnergy: { imported: { energy: 0 }, exported: { energy: Math.round(s.solarExportedWh * 1000) } },
                });
            });
            const batteryEnergy = {
                cumulativeEnergy: {
                    imported: { energy: Math.round(s.batteryChargedWh * 1000) },
                    exported: { energy: Math.round(s.batteryDischargedWh * 1000) },
                },
            };
            await battery.act(agent => agent.get(EnergyMeasurementServer).setMeasurement(batteryEnergy));
            await batteryPack.act(agent => agent.get(EnergyMeasurementServer).setMeasurement(batteryEnergy));
        }
    };

    solar.on("change", () => {
        if (pending) return;
        pending = true;
        running = running.then(push).catch(error => {
            // Updates racing a factory reset are dropped; the reset publishes fresh state once the node is back.
            if (!inverter.lifecycle.isReady || !battery.lifecycle.isReady || !batteryPack.lifecycle.isReady) return;
            console.error("Failed to update Matter state", error);
        });
    });
}
