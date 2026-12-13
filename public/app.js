import { $, act, formatPower, initSettings, renderForecast, renderForecastMeta, setIfIdle, socket, syncSpeed } from "./common.js";

initSettings({ speedHelp: "Speeds up battery charging and discharging. Solar follows the real time of day." });

$("auto").addEventListener("change", e => act("setAuto", { auto: e.target.checked }));
bindSlider("solar", "solarValue", v => formatPower(v), v => act("setSolar", { watts: v }));
bindSlider("house", "houseValue", v => formatPower(v), v => act("setHouseLoad", { watts: v }));

function bindSlider(id, valueId, format, onChange) {
    $(id).addEventListener("input", e => ($(valueId).textContent = format(Number(e.target.value))));
    $(id).addEventListener("change", e => onChange(Number(e.target.value)));
}

/** Builds one state-of-charge slider per battery pack the first time the pack count is known. */
function ensurePackSliders(packs) {
    const container = $("packSliders");
    if (container.childElementCount === packs.length) return;
    container.replaceChildren(
        ...packs.map((pack, i) => {
            const row = document.createElement("div");
            row.innerHTML = `
                <label class="form-label d-flex justify-content-between" for="soc${i}">
                    <span>Battery pack ${i + 1} charge <span class="text-body-secondary">(${(pack.capacityWh / 1000).toFixed(0)} kWh)</span></span>
                    <span id="soc${i}Value" class="fw-semibold">–</span>
                </label>
                <input id="soc${i}" type="range" class="form-range" min="0" max="100" step="1">`;
            return row;
        }),
    );
    packs.forEach((_, i) => bindSlider(`soc${i}`, `soc${i}Value`, v => `${v} %`, v => act("setPackSoc", { index: i, percent: v })));
}

/** Sets a flow line's animation direction: fwd follows the drawn direction, rev opposes it. */
function setFlow(id, watts, forwardWhenPositive = true) {
    const el = $(id);
    el.classList.remove("fwd", "rev", "none");
    if (Math.abs(watts) < 5) el.classList.add("none");
    else el.classList.add((watts > 0) === forwardWhenPositive ? "fwd" : "rev");
}

socket.on("state", s => {
    document.body.className = [s.running ? "running" : "", s.solarW > 0 ? "generating" : ""].join(" ");

    $("auto").checked = s.auto;
    $("solar").max = String(s.arrayW);
    setIfIdle($("solar"), String(s.solarW));
    ensurePackSliders(s.packs);
    s.packs.forEach((pack, i) => {
        setIfIdle($(`soc${i}`), String(Math.round(pack.socPercent)));
        if (document.activeElement !== $(`soc${i}`)) $(`soc${i}Value`).textContent = `${pack.socPercent.toFixed(1)} %`;
    });
    setIfIdle($("house"), String(s.houseLoadW));
    if (document.activeElement !== $("solar")) $("solarValue").textContent = formatPower(s.solarW);
    if (document.activeElement !== $("house")) $("houseValue").textContent = formatPower(s.houseLoadW);

    const charging = s.batteryW > 1;
    const discharging = s.batteryW < -1;
    $("stateBadge").textContent = s.solarW > 0 ? "Generating" : discharging ? "On battery" : "Idle";
    $("stateBadge").classList.toggle("on", s.running);

    $("solarStatus").textContent = formatPower(s.solarW);
    $("batteryStatus").textContent = charging ? `Charging ${formatPower(s.batteryW)}` : discharging ? `Discharging ${formatPower(-s.batteryW)}` : "Idle";
    $("gridStatus").textContent = s.gridW > 5 ? `Import ${formatPower(s.gridW)}` : s.gridW < -5 ? `Export ${formatPower(-s.gridW)}` : "Balanced";
    $("clearSky").textContent = formatPower(s.clearSkyW);
    $("cloud").textContent = s.auto ? "Clear sky" : `${Math.round(s.cloudFactor * 100)} % of clear sky`;
    $("batterySpec").textContent = `${(s.batteryCapacityWh / 1000).toFixed(0)} kWh / ${formatPower(s.batteryMaxW)}`;
    $("stringsStatus").innerHTML = s.strings.map(x => `${x.label}: ${formatPower(x.watts)}`).join("<br>");
    $("packsStatus").innerHTML = s.packs
        .map((p, i) => `${i + 1}: ${p.socPercent.toFixed(1)} % · ${p.watts > 1 ? "+" : ""}${formatPower(p.watts)}`)
        .join("<br>");
    $("solarEnergy").textContent = `${s.solarExportedKWh.toFixed(3)} kWh`;
    $("batteryEnergy").textContent = `${s.batteryChargedKWh.toFixed(2)} / ${s.batteryDischargedKWh.toFixed(2)} kWh`;
    $("message").textContent = s.message || "–";
    syncSpeed(s.speed);

    // Drawing
    $("solarLabel").textContent = formatPower(s.solarW);
    $("houseLabel").textContent = formatPower(s.houseLoadW);
    $("gridLabel").textContent = s.gridW > 5 ? `IMPORT ${formatPower(s.gridW)}` : s.gridW < -5 ? `EXPORT ${formatPower(-s.gridW)}` : "0 W";
    $("socLabel").textContent = `${Math.round(s.socPercent)}%`;
    const barHeight = (88 * s.socPercent) / 100;
    $("socBar").setAttribute("y", String(270 + 88 - barHeight));
    $("socBar").setAttribute("height", String(barHeight));
    $("batteryFlowLabel").textContent = Math.abs(s.batteryW) > 1 ? formatPower(Math.abs(s.batteryW)) : "";
    $("gridFlowLabel").textContent = Math.abs(s.gridW) > 5 ? formatPower(Math.abs(s.gridW)) : "";
    setFlow("flowSolar", s.solarW);
    setFlow("flowBattery", s.batteryW);
    setFlow("flowHouse", s.houseLoadW);
    setFlow("flowGrid", -s.gridW);

    renderForecast($("solarChart"), s.solarForecast);
    renderForecastMeta($("solarMeta"), s.solarForecast, {
        "Energy (24 h)": s.solarForecast ? `${(-s.solarForecast.slots.reduce((sum, x) => sum + x.watts * x.durationS, 0) / 3.6e6).toFixed(1)} kWh` : "–",
    });
    renderForecast($("batteryChart"), s.batteryForecast);
    renderForecastMeta($("batteryMeta"), s.batteryForecast, { "Sign": "+ charge / − discharge" });
});
