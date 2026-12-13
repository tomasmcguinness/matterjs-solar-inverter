import { join } from "node:path";
import { SolarPowerDevice } from "@matter/main/devices/solar-power";
import { Commissioning } from "./shared/commissioning.js";
import { createServerNode, STORAGE_PATH } from "./shared/node.js";
import { Settings } from "./shared/settings.js";
import { SolarInverter, SolarSettings } from "./sim/solar.js";
import { addEndpoints, bindEndpoints } from "./matter/device.js";
import { startWebServer } from "./web/server.js";

const WEB_PORT = Number(process.env.WEB_PORT ?? 8001);
const MATTER_PORT = Number(process.env.MATTER_PORT ?? 5544);

const settings = new Settings<SolarSettings>(join(STORAGE_PATH, "simulator.json"), {
    arrayW: 5000,
    auto: true,
    manualSolarW: 3000,
    cloudFactor: 1,
    houseLoadW: 400,
    packs: [
        { capacityWh: 10_000, maxW: 3000, socPercent: 50, chargedWh: 0, dischargedWh: 0 },
        { capacityWh: 5000, maxW: 2000, socPercent: 50, chargedWh: 0, dischargedWh: 0 },
    ],
    speed: 1,
    solarExportedWh: 0,
    stringExportedWh: [0, 0],
    batteryChargedWh: 0,
    batteryDischargedWh: 0,
});
const solar = new SolarInverter(settings);

const node = await createServerNode({
    id: "solar-inverter",
    name: "Simulated Solar Inverter",
    productId: 0x8004,
    deviceType: SolarPowerDevice.deviceType,
    port: MATTER_PORT,
    discriminator: 3844,
    passcode: 20202024,
    serialNumber: "SIM-PV-0001",
});
const endpoints = await addEndpoints(node, solar);
bindEndpoints(solar, endpoints);

const commissioning = new Commissioning(node);
startWebServer(WEB_PORT, {
    snapshot: () => solar.snapshot(),
    on: (event, listener) => solar.on(event, listener),
    action(name, args) {
        switch (name) {
            case "setAuto": return solar.setAuto(Boolean(args.auto));
            case "setSolar": return solar.setSolar(Number(args.watts));
            case "setSoc": return solar.setSoc(Number(args.percent));
            case "setPackSoc": return solar.setPackSoc(Number(args.index), Number(args.percent));
            case "setHouseLoad": return solar.setHouseLoad(Number(args.watts));
            case "setSpeed": return solar.setSpeed(Number(args.speed));
            case "factoryReset": return solar.factoryReset();
            default: return `Unknown action ${name}`;
        }
    },
}, commissioning);

solar.run();
await node.start();

const { qrPairingCode, manualPairingCode } = node.state.commissioning.pairingCodes;
console.log(`Manual pairing code: ${manualPairingCode}  QR: ${qrPairingCode}`);
