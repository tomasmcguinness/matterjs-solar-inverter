import { Seconds, Timer } from "@matter/main";
import { DeviceEnergyManagementServer } from "@matter/main/behaviors/device-energy-management";
import { DeviceEnergyManagementModeServer } from "@matter/main/behaviors/device-energy-management-mode";
import { DeviceEnergyManagement } from "@matter/main/clusters/device-energy-management";
import { Status, StatusResponseError } from "@matter/main/types";
import { demModePermissions } from "../shared/energy.js";

const { AdjustmentCause, Cause, EsaState, ForecastUpdateReason, OptOutState, PowerAdjustReason } = DeviceEnergyManagement;

/** Shortest and longest adjustment accepted, in seconds. */
const MIN_DURATION_S = 10;
const MAX_DURATION_S = 24 * 3600;

/** What a power adjustment acts on in the simulator. */
export interface PowerAdjustTarget {
    /** Lowest and highest power the ESA can be adjusted to, in watts (negative is generation). */
    minW: number;
    maxW: number;
    /** Applies an adjustment in watts, or clears it with null. */
    apply(adjustment: { watts: number; reason: DeviceEnergyManagement.ForecastUpdateReason } | null): void;
    /** Net energy used so far in Wh (imported minus exported), to report the energy used during an adjustment. */
    energyWh(): number;
}

/** The OptOutState matching what the current DEM mode permits. */
function optOutFor(mode: number) {
    const { local, grid } = demModePermissions(mode);
    if (local && grid) return OptOutState.NoOptOut;
    if (local) return OptOutState.GridOptOut;
    if (grid) return OptOutState.LocalOptOut;
    return OptOutState.OptOut;
}

function optedOut(optOut: DeviceEnergyManagement.OptOutState, cause: DeviceEnergyManagement.AdjustmentCause) {
    if (optOut === OptOutState.OptOut) return true;
    if (cause === AdjustmentCause.LocalOptimization) return optOut === OptOutState.LocalOptOut;
    return optOut === OptOutState.GridOptOut;
}

const AdjustableBase = DeviceEnergyManagementServer.with("PowerForecastReporting", "PowerAdjustment");

/**
 * DEM server with PowerForecastReporting and PowerAdjustment (Matter cluster §9.2.9.1–2). A PowerAdjustRequest holds the
 * ESA at the requested power until its duration elapses or it is cancelled; the DEM mode sets OptOutState, and opting
 * out of the cause of a running adjustment cancels it.
 */
export function adjustableDemServer(target: PowerAdjustTarget) {
    class Internal {
        timer?: Timer;
        cause?: DeviceEnergyManagement.AdjustmentCause;
        startedMs = 0;
        startEnergyWh = 0;
    }

    return class AdjustableDemServer extends AdjustableBase {
        declare internal: Internal;
        static override readonly Internal = Internal;

        override initialize() {
            super.initialize();
            this.state.powerAdjustmentCapability = {
                powerAdjustCapability: [
                    {
                        minPower: target.minW * 1000,
                        maxPower: target.maxW * 1000,
                        minDuration: MIN_DURATION_S,
                        maxDuration: MAX_DURATION_S,
                    },
                ],
                cause: PowerAdjustReason.NoAdjustment,
            };
            // An adjustment does not survive a restart: the simulator starts without one.
            if (this.state.esaState === EsaState.PowerAdjustActive) this.state.esaState = EsaState.Online;

            const mode = this.agent.get(DeviceEnergyManagementModeServer);
            this.state.optOutState = optOutFor(mode.state.currentMode);
            this.reactTo(mode.events.currentMode$Changed, this.#modeChanged);
        }

        override powerAdjustRequest({ power, duration, cause }: DeviceEnergyManagement.PowerAdjustRequest) {
            if (optedOut(this.state.optOutState, cause)) {
                throw new StatusResponseError("The user has opted out of this optimization", Status.ConstraintError);
            }
            const ranges = this.state.powerAdjustmentCapability?.powerAdjustCapability ?? [];
            const watts = Number(power) / 1000;
            const fits = ranges.some(
                r =>
                    Number(power) >= Number(r.minPower) &&
                    Number(power) <= Number(r.maxPower) &&
                    duration >= r.minDuration &&
                    duration <= r.maxDuration,
            );
            if (!fits) {
                throw new StatusResponseError("Power or duration is outside PowerAdjustmentCapability", Status.ConstraintError);
            }

            // A new request replaces a running one, which ends as cancelled.
            if (this.internal.cause !== undefined) this.#end(Cause.Cancelled);

            const reason =
                cause === AdjustmentCause.LocalOptimization ? ForecastUpdateReason.LocalOptimization : ForecastUpdateReason.GridOptimization;
            target.apply({ watts, reason });

            this.internal.cause = cause;
            this.internal.startedMs = Date.now();
            this.internal.startEnergyWh = target.energyWh();
            this.internal.timer = this.reactorTimer("power-adjust", Seconds(duration), this.#elapsed);
            this.internal.timer.start();

            this.state.esaState = EsaState.PowerAdjustActive;
            this.state.powerAdjustmentCapability = {
                powerAdjustCapability: ranges,
                cause:
                    cause === AdjustmentCause.LocalOptimization
                        ? PowerAdjustReason.LocalOptimizationAdjustment
                        : PowerAdjustReason.GridOptimizationAdjustment,
            };
            this.events.powerAdjustStart.emit(undefined, this.context);
        }

        override cancelPowerAdjustRequest() {
            if (this.internal.cause === undefined) {
                throw new StatusResponseError("No power adjustment is running", Status.InvalidInState);
            }
            this.#end(Cause.Cancelled);
        }

        #elapsed() {
            if (this.internal.cause !== undefined) this.#end(Cause.NormalCompletion);
        }

        #modeChanged(mode: number) {
            this.state.optOutState = optOutFor(mode);
            const { cause } = this.internal;
            if (cause !== undefined && optedOut(this.state.optOutState, cause)) this.#end(Cause.UserOptOut);
        }

        #end(cause: DeviceEnergyManagement.Cause) {
            this.internal.timer?.stop();
            this.internal.timer = undefined;
            this.internal.cause = undefined;
            target.apply(null);

            this.state.esaState = EsaState.Online;
            const capability = this.state.powerAdjustmentCapability;
            if (capability) this.state.powerAdjustmentCapability = { ...capability, cause: PowerAdjustReason.NoAdjustment };
            this.events.powerAdjustEnd.emit(
                {
                    cause,
                    duration: Math.round((Date.now() - this.internal.startedMs) / 1000),
                    energyUse: Math.round((target.energyWh() - this.internal.startEnergyWh) * 1000),
                },
                this.context,
            );
        }
    };
}
