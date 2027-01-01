const NodeHelper = require("node_helper");

module.exports = NodeHelper.create({
    start: function () {
        this.config = {};
        this.lastShellyFetch = 0;
        this.shellyInterval = null;
        this.lastShellyData = null;
        this.froniusInterval = null;
        this.isFetchingShelly = false; // Lock für Shelly-Abfragen
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification === "MMM-FroniusSolar4_CONFIG") {
            this.config = payload;

            clearInterval(this.froniusInterval);
            clearInterval(this.shellyInterval);

            if (this.config.updateInterval) {
                this.startFroniusUpdates();
            }
            if (this.config.updateIntervalShelly) {
                // After a page reload, show the last values until the next request
                if (this.lastShellyData) {
                    this.sendSocketNotification(
                        "MMM-FroniusSolar4_SHELLY_DATA",
                        this.lastShellyData
                    );
                }
                this.startShellyUpdates();
            }
        }
    },

    startFroniusUpdates: function () {
        const update = async () => {
            try {
                const froniusData = await this.fetchFroniusData();
                this.sendSocketNotification(
                    "MMM-FroniusSolar4_FRONIUS_DATA",
                    froniusData
                );
            } catch (error) {
                console.error(
                    "[MMM-FroniusSolar4] Error fetching Fronius data:",
                    error.message || error
                );
            }
        };

        update();
        this.froniusInterval = setInterval(update, this.config.updateInterval);
    },

    startShellyUpdates: function () {
        this.shellyInterval = setInterval(async () => {
            const now = Date.now();

            if (now - this.lastShellyFetch < this.config.updateIntervalShelly) {
                return;
            }

            if (this.isFetchingShelly) {
                console.log(
                    "[MMM-FroniusSolar4] Shelly fetch already in progress, skipping..."
                );
                return;
            }

            this.lastShellyFetch = now;
            this.isFetchingShelly = true;

            try {
                const shellyData = await this.fetchShellyPVStatus();
                this.lastShellyData = shellyData;
                this.sendSocketNotification(
                    "MMM-FroniusSolar4_SHELLY_DATA",
                    shellyData
                );
            } catch (error) {
                console.error(
                    "[MMM-FroniusSolar4] Error fetching Shelly data:",
                    error.message || error
                );
            } finally {
                this.isFetchingShelly = false;
            }
        }, 1000);
    },

    // Errors are handled by the caller, so the display keeps the last values
    fetchFroniusData: async function () {
        if (!this.config.InverterIP) {
            throw new Error("InverterIP is not defined.");
        }

        const url = `http://${this.config.InverterIP}/solar_api/v1/GetPowerFlowRealtimeData.fcgi`;
        const response = await fetch(url, { signal: AbortSignal.timeout(10000) });

        if (!response.ok) {
            throw new Error(`HTTP error ${response.status}`);
        }

        return this.parsePowerFlow(await response.json());
    },

    parsePowerFlow: function (data) {
        const site = data?.Body?.Data?.Site;
        if (!site) {
            const reason = data?.Head?.Status?.Reason;
            throw new Error(reason || "No power flow data in response");
        }
        const inverters = Object.values(data.Body.Data.Inverters || {});

        // Inverters without a battery may report SOC as null or 0 and must not affect the average
        const socValues = inverters
            .filter(inverter => Number.isFinite(inverter?.SOC))
            .filter(inverter => inverter.SOC !== 0 ||
                (inverter.Battery_Mode && inverter.Battery_Mode !== "disabled"))
            .map(inverter => inverter.SOC);
        const soc = socValues.length > 0
            ? Math.round(socValues.reduce((sum, value) => sum + value, 0) / socValues.length * 10) / 10
            : 0;

        // House consumption: grid plus AC output of the inverters, so that
        // conversion losses are not counted as consumption
        const acValues = inverters.map(inverter => inverter?.P).filter(Number.isFinite);
        let housePower;
        if (acValues.length > 0) {
            housePower = (site.P_Grid || 0) + acValues.reduce((sum, p) => sum + p, 0);
        } else if (Number.isFinite(site.P_Load)) {
            housePower = -site.P_Load;
        } else {
            housePower = (site.P_Grid || 0) + (site.P_Akku || 0) + (site.P_PV || 0);
        }

        return {
            P_Akku: site.P_Akku || 0,
            P_Grid: site.P_Grid || 0,
            P_Load: site.P_Load || 0,
            P_PV: site.P_PV || 0,
            P_House: housePower,
            SOC: soc,
        };
    },

    fetchShellyPVStatus: async function () {
        const results = [];
        let totalShellyPower = 0;

        if (!this.config.shellysPV || !Array.isArray(this.config.shellysPV)) {
            return { devices: [], totalPower: 0 };
        }

        // Mehrere Einträge dürfen dieselbe ID nutzen (verschiedene Kanäle)
        const normalizeId = id => String(id).toLowerCase();
        const ids = [
            ...new Set(this.config.shellysPV.map(s => normalizeId(s.id)))
        ];
        const states = new Map();
        const batchSize = 10; // Maximum der Shelly API pro Anfrage

        for (let i = 0; i < ids.length; i += batchSize) {
            if (i > 0) {
                await new Promise(r => setTimeout(r, 3000));
            }
            const devices = await this.fetchShellyBatch(
                ids.slice(i, i + batchSize)
            );
            devices.forEach(d => states.set(normalizeId(d.id), d));
        }

        for (const shellyPV of this.config.shellysPV) {
            const device = states.get(normalizeId(shellyPV.id));
            const power = device?.online
                ? this.parseShellyPower(device.status, shellyPV.ch)
                : null;

            if (power !== null) {
                totalShellyPower += power;
                console.log(
                    `[MMM-FroniusSolar4] ✓ Successfully fetched ${shellyPV.name}: ${power}W`
                );
            } else {
                const reason = !device
                    ? "no data received"
                    : !device.online
                        ? "device is offline"
                        : "no status data";
                console.warn(
                    `[MMM-FroniusSolar4] ✗ ${shellyPV.name}: ${reason}`
                );
            }

            results.push({ name: shellyPV.name, power });
        }

        return {
            devices: results,
            totalPower: totalShellyPower,
        };
    },

    fetchShellyBatch: async function (ids) {
        const maxRetries = 4;

        for (let retryCount = 0; ; retryCount++) {
            try {
                return await this.requestShellyStates(
                    this.config.serverUriShelly,
                    this.config.authKey,
                    ids
                );
            } catch (error) {
                if (error.rateLimit && retryCount < maxRetries) {
                    // Zufällige Wartezeit, damit Module mit demselben Key
                    // nicht immer wieder gleichzeitig anfragen
                    const wait = (2000 + Math.random() * 3000) * (retryCount + 1);
                    console.log(
                        `[MMM-FroniusSolar4] Rate limit hit, retry ${retryCount + 1}/${maxRetries} in ${(wait / 1000).toFixed(1)} seconds...`
                    );
                    await new Promise(r => setTimeout(r, wait));
                    continue;
                }
                // Kein Update senden: die Anzeige behält den letzten Wert
                throw error;
            }
        }
    },

    // Shelly Cloud Control API v2: liest den Status von bis zu 10 Geräten
    // https://shelly-api-docs.shelly.cloud/cloud-control-api/communication-v2
    requestShellyStates: async function (serverUri, authKey, ids) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);

        try {
            const response = await fetch(
                `${serverUri.replace(/\/+$/, "")}/v2/devices/api/get?auth_key=${encodeURIComponent(authKey)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        ids,
                        select: ["status"],
                        pick: {
                            status: ["relays", "meters", "lights", "switch:0", "pm1:0"]
                        }
                    }),
                    signal: controller.signal
                }
            );

            const text = await response.text();

            if (!response.ok) {
                const error = new Error(
                    `HTTP error ${response.status}: ${text.slice(0, 200)}`
                );
                // Shelly meldet zu viele Anfragen als 429 oder als 401 "max_req"
                error.rateLimit =
                    response.status === 429 || text.includes("max_req");
                throw error;
            }

            const devices = JSON.parse(text);
            if (!Array.isArray(devices)) {
                throw new Error("Unexpected response from Shelly Cloud");
            }
            return devices;
        } catch (error) {
            if (error.name === "AbortError") {
                throw new Error("Request timed out");
            }
            throw error;
        } finally {
            clearTimeout(timeout);
        }
    },

    parseShellyPower: function (status, ch) {
        if (!status) return null;

        if (status.relays) {
            const channel = parseInt(ch || 0, 10);
            return status.meters?.[channel]?.power || 0;
        }
        if (status["pm1:0"]) return status["pm1:0"].apower || 0;
        if (status["switch:0"]) return status["switch:0"].apower || 0;
        if (status.lights) return status.meters?.[0]?.power || 0;

        return 0;
    },
});
