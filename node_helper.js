const NodeHelper = require("node_helper");

module.exports = NodeHelper.create({
    start: function () {
        this.config = {};
        this.lastShellyFetch = 0;
        this.shellyInterval = null;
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
                this.startShellyUpdates();
            }
        }
    },

    startFroniusUpdates: function () {
        this.froniusInterval = setInterval(async () => {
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
        }, this.config.updateInterval);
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

    fetchFroniusData: async function () {
        try {
            if (!this.config.InverterIP) {
                throw new Error("InverterIP is not defined.");
            }

            const url = `http://${this.config.InverterIP}/solar_api/v1/GetPowerFlowRealtimeData.fcgi`;
            const response = await fetch(url);

            if (!response.ok) {
                throw new Error(`HTTP error ${response.status}`);
            }

            const data = await response.json();

            return {
                P_Akku: data.Body?.Data?.Site?.P_Akku || 0,
                P_Grid: data.Body?.Data?.Site?.P_Grid || 0,
                P_Load: data.Body?.Data?.Site?.P_Load || 0,
                P_PV: data.Body?.Data?.Site?.P_PV || 0,
                SOC: data.Body?.Data?.Inverters?.["1"]?.SOC || 0,
            };
        } catch (error) {
            console.error(
                "[MMM-FroniusSolar4] Error in fetchFroniusData:",
                error.message || error
            );
            return { P_Akku: 0, P_Grid: 0, P_Load: 0, P_PV: 0, SOC: 0 };
        }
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
                if (error.rateLimit) throw error;

                console.error(
                    "[MMM-FroniusSolar4] ✗ Error fetching Shelly status:",
                    error.message || error
                );
                return [];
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
