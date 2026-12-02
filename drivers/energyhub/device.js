'use strict';

const { Device } = require('homey');
const FerroampAPI = require('../../ferroamp-homey-api.js');

class EnergyHubDevice extends Device {

  async onInit() {
    this.log('EnergyHub Device has been initialized');
    
    const store = this.getStore();
    // Logga aldrig e-post eller lösenord: loggen följer med i diagnostikrapporter
    this.log('Device store:', {
      systemId: store.systemId,
      hasEmail: !!store.email,
      hasPassword: !!store.password
    });
    
    // Initiera API
    await this.initializeAPI();
    
    // Bygg flow card-handlers (själva korten registreras en gång i app.js)
    this.registerFlowCardActions();

    // Starta polling av live-data (SOC + solar var 60:e sekund)
    await this.pollStatus();
    this._pollInterval = this.homey.setInterval(() => this.pollStatus(), 60 * 1000);

    // Starta SSE-ström för realtids grid/consumption/battery
    await this.startStream();
    
    this.log('Device ready!');
  }

  async initializeAPI() {
    try {
      const store = this.getStore();
      
      this.api = new FerroampAPI(
        store.systemId,
        store.email,
        store.password
      );
      
      // Callback för token-förnyelse
      this.api.on_token_refreshed = async (accessToken, refreshToken, tokenExpiry) => {
        this.log('🔄 Tokens refreshed, saving...');
        await this.setStoreValue('tokens', {
          accessToken,
          refreshToken,
          tokenExpiry
        });
      };

      // Försök återanvända sparade tokens
      const savedTokens = this.getStoreValue('tokens');
      if (savedTokens) {
        this.log('📦 Found saved tokens, attempting to reuse...');
        this.api.accessToken = savedTokens.accessToken;
        this.api.refreshToken = savedTokens.refreshToken;
        this.api.tokenExpiry = savedTokens.tokenExpiry;
        
        try {
          await this.api.getConfig();
          this.log('✅ Saved tokens work! Skipping login.');
          return;
        } catch (error) {
          this.log('⚠️ Saved tokens expired, will login...');
        }
      }
      
      // Login
      this.log('📭 No valid tokens, logging in...');
      await this.api.login();
      
      // Spara tokens
      await this.setStoreValue('tokens', {
        accessToken: this.api.accessToken,
        refreshToken: this.api.refreshToken,
        tokenExpiry: this.api.tokenExpiry
      });
      
      this.log('✅ Successfully connected to Ferroamp!');
      
    } catch (error) {
      this.error('❌ Failed to initialize API:', error.message);
      throw error;
    }
  }

  async pollStatus() {
    try {
      const s = await this.api.getStatus();
      // Strömmen ger grid/förbrukning/batteri/sol i realtid. Pollens värden för dessa
      // används bara som reserv när strömmen är tyst, annars skriver de över färska värden.
      const streamFresh = this.isStreamFresh();

      if (s.soc != null) await this.setCapabilityValue('measure_battery', s.soc);
      if (!streamFresh) {
        if (s.solar != null)       await this.setCapabilityValue('measure_power.solar', s.solar);
        if (s.grid != null)        await this.setCapabilityValue('measure_power.grid', s.grid);
        if (s.battery != null)     await this.setCapabilityValue('measure_power.battery', s.battery);
        if (s.consumption != null) await this.setCapabilityValue('measure_power.consumption', s.consumption);
      }

      const age = this._lastStreamData ? `${Math.round((Date.now() - this._lastStreamData) / 1000)}s ago` : 'never';
      this.log(`📊 Poll: SOC=${s.soc}% Solar=${s.solar}W Grid=${s.grid}W Battery=${s.battery}W Consumption=${s.consumption}W | stream data: ${age}`);
    } catch (error) {
      this.error('⚠️ pollStatus failed:', error.message);
      // Inte fatalt — försöker igen vid nästa intervall
    }
    this.checkStream();
  }

  isStreamFresh() {
    return !!this._lastStreamData && Date.now() - this._lastStreamData < 2 * 60 * 1000;
  }

  // Vakthund: en ström kan tystna utan att ge 'end' eller 'error'. Starta om den då.
  checkStream() {
    if (!this._streamStartedAt || this._streamRetry) return;
    const last = Math.max(this._lastStreamData || 0, this._streamStartedAt);
    if (Date.now() - last > 3 * 60 * 1000) {
      this.log('⚠️ No stream data for 3 minutes, restarting SSE stream');
      this.startStream();
    }
  }

  // Effekt från flow-kort: valfritt heltal i W (10-tal, 160 W osv), inte bara hela 100-tal
  parseWatts(value) {
    const watts = Math.round(Number(value));
    if (!Number.isFinite(watts) || watts < 0) {
      throw new Error(`Invalid power value: ${value}`);
    }
    return watts;
  }

  registerFlowCardActions() {
    const handlers = {};

    // CHARGE BATTERY
    handlers['charge_battery'] = async (args) => {
      try {
        const watts = this.parseWatts(args.watts);
        this.log(`🔋 Charging battery: ${watts}W`);
        await this.api.setBatteryPower(0, watts);
        this.log(`✅ Battery charging: ${watts}W`);
        return true;
      } catch (error) {
        this.error('❌ Failed to charge battery:', error.message);
        throw new Error(`Failed to charge battery: ${error.message}`);
      }
    };
    
    // DISCHARGE BATTERY
    handlers['discharge_battery'] = async (args) => {
      try {
        const watts = this.parseWatts(args.watts);
        this.log(`🔋 Discharging battery: ${watts}W`);
        await this.api.setBatteryPower(watts, 0);
        this.log(`✅ Battery discharging: ${watts}W`);
        return true;
      } catch (error) {
        this.error('❌ Failed to discharge battery:', error.message);
        throw new Error(`Failed to discharge battery: ${error.message}`);
      }
    };

    // SET SELF-CONSUMPTION
    handlers['set_self_consumption'] = async (args) => {
      try {
        this.log('☀️ Setting Self-Consumption mode');
        await this.api.updateConfig((payload) => {
          payload.mode = 3;
          payload.grid.thresholds.high = 0;
          payload.grid.thresholds.low = 0;
          if (args.discharge_reference != null) payload.battery.powerRef.discharge = args.discharge_reference;
          if (args.charge_reference != null) payload.battery.powerRef.charge = args.charge_reference;
          if (args.soc_lower != null) payload.battery.socRef.low = args.soc_lower;
          if (args.soc_upper != null) payload.battery.socRef.high = args.soc_upper;
        });
        this.log('✅ Self-Consumption mode set');
        return true;
      } catch (error) {
        this.error('❌ Failed to set Self-Consumption:', error.message);
        throw new Error(`Failed to set Self-Consumption: ${error.message}`);
      }
    };

    // SET PEAK SHAVING
    handlers['set_peak_shaving'] = async (args) => {
      try {
        this.log('📊 Setting Peak Shaving mode');
        await this.api.updateConfig((payload) => {
          payload.mode = 2;
          if (args.import_threshold != null) payload.grid.thresholds.high = args.import_threshold;
          if (args.export_threshold != null) payload.grid.thresholds.low = args.export_threshold;
          if (args.discharge_reference != null) payload.battery.powerRef.discharge = args.discharge_reference;
          if (args.charge_reference != null) payload.battery.powerRef.charge = args.charge_reference;
          if (args.soc_lower != null) payload.battery.socRef.low = args.soc_lower;
          if (args.soc_upper != null) payload.battery.socRef.high = args.soc_upper;
        });
        this.log('✅ Peak Shaving mode set');
        return true;
      } catch (error) {
        this.error('❌ Failed to set Peak Shaving:', error.message);
        throw new Error(`Failed to set Peak Shaving: ${error.message}`);
      }
    };

    // SOLAR PRODUCTION ON/OFF
    handlers['set_solar_production'] = async (args) => {
      try {
        this.log(`🌞 Solar Production: ${args.enabled}`);
        await this.api.updateConfig((payload) => {
          payload.pv.mode = args.enabled === 'true' ? 1 : 0;
        });
        this.log(`✅ Solar Production set to: ${args.enabled}`);
        return true;
      } catch (error) {
        this.error('❌ Failed to set Solar Production:', error.message);
        throw new Error(`Failed to set Solar Production: ${error.message}`);
      }
    };

    // LIMIT IMPORT (Use only Solar for EV charging)
    handlers['set_limit_import'] = async (args) => {
      try {
        this.log(`🚗 Limit Import for EV: ${args.enabled}`);
        await this.api.updateConfig((payload) => {
          payload.grid.limitImport = args.enabled === 'true';
        });
        this.log(`✅ Limit Import set to: ${args.enabled}`);
        return true;
      } catch (error) {
        this.error('❌ Failed to set Limit Import:', error.message);
        throw new Error(`Failed to set Limit Import: ${error.message}`);
      }
    };

    // LIMIT EXPORT OF SOLAR PRODUCTION
    handlers['set_limit_export'] = async (args) => {
      try {
        this.log(`📤 Limit Export: ${args.enabled}`);
        await this.api.updateConfig((payload) => {
          payload.grid.limitExport = args.enabled === 'true';
        });
        this.log(`✅ Limit Export set to: ${args.enabled}`);
        return true;
      } catch (error) {
        this.error('❌ Failed to set Limit Export:', error.message);
        throw new Error(`Failed to set Limit Export: ${error.message}`);
      }
    };

    // SET ACE
    handlers['set_ace'] = async (args) => {
      try {
        this.log(`⚖️ Setting ACE: enabled=${args.ace_enabled} threshold=${args.ace_threshold}A`);
        await this.api.updateConfig((payload) => {
          if (args.ace_enabled && args.ace_enabled !== 'keep') {
            payload.grid.ace.mode = args.ace_enabled === 'true' ? 1 : 0;
          }
          if (args.ace_threshold != null) {
            payload.grid.ace.threshold = args.ace_threshold;
          }
        });
        this.log(`✅ ACE updated`);
        return true;
      } catch (error) {
        this.error('❌ Failed to set ACE:', error.message);
        throw new Error(`Failed to set ACE: ${error.message}`);
      }
    };

    // GET FERROAMP MODE (hämtar aktuell config på begäran, returnerar tokens)
    handlers['get_ferroamp_mode'] = async (args) => {
      try {
        const data = await this.api.readConfig();
        const modeMap = { 1: 'Manual', 2: 'Peak Shaving', 3: 'Self-Consumption' };
        const charge = data.battery?.powerRef?.charge ?? 0;
        const discharge = data.battery?.powerRef?.discharge ?? 0;

        // Battery mode visas bara i Manual i portalen och härleds från effektreferenserna
        let batteryMode;
        if (data.mode !== 1) batteryMode = 'Automatic';
        else if (charge > 0 && discharge === 0) batteryMode = 'Charge';
        else if (discharge > 0 && charge === 0) batteryMode = 'Discharge';
        else if (charge === 0 && discharge === 0) batteryMode = 'Off';
        else batteryMode = 'Unknown';

        const result = {
          operation_mode: modeMap[data.mode] || `Unknown (${data.mode})`,
          battery_mode: batteryMode,
          charge_reference: charge,
          discharge_reference: discharge
        };
        this.log(`📡 Get Ferroamp mode: ${result.operation_mode}, battery ${batteryMode}, charge ${charge}W, discharge ${discharge}W`);
        return result;
      } catch (error) {
        this.error('❌ Failed to get Ferroamp mode:', error.message);
        throw new Error(`Failed to get Ferroamp mode: ${error.message}`);
      }
    };

    // CONFIGURE FERROAMP
    handlers['configure_ferroamp'] = async (args) => {

      try {
        this.log('🔧 Configure Ferroamp triggered');

        await this.api.updateConfig((payload) => {

          // OPERATION MODE
          if (args.operation_mode && args.operation_mode !== 'keep') {
            switch (args.operation_mode) {
              case 'default': payload.mode = 1; break;
              case 'peak_shaving': payload.mode = 2; break;
              case 'self_consumption': payload.mode = 3; break;
            }
          }

          // BATTERY MODE (Default only)
          if (payload.mode === 1 && args.battery_mode && args.battery_mode !== 'keep') {
            switch (args.battery_mode) {
              case 'off':
                payload.battery.powerRef.discharge = 0;
                payload.battery.powerRef.charge = 0;
                break;
              case 'charge':
                payload.battery.powerRef.discharge = 0;
                break;
              case 'discharge':
                payload.battery.powerRef.charge = 0;
                break;
            }
          }

          // PV
          if (args.pv_enabled && args.pv_enabled !== 'keep') {
            payload.pv.mode = args.pv_enabled === 'true' ? 1 : 0;
          }

          // ACE
          if (args.ace_enabled && args.ace_enabled !== 'keep') {
            payload.grid.ace.mode = args.ace_enabled === 'true' ? 1 : 0;
          }
          if (args.ace_threshold != null) {
            payload.grid.ace.threshold = args.ace_threshold;
          }

          // GRID LIMITS
          if (args.limit_import && args.limit_import !== 'keep') {
            payload.grid.limitImport = args.limit_import === 'true';
          }
          if (args.limit_export && args.limit_export !== 'keep') {
            payload.grid.limitExport = args.limit_export === 'true';
          }

          // THRESHOLDS
          if (payload.mode === 2) {
            if (args.discharge_threshold != null) payload.grid.thresholds.high = args.discharge_threshold;
            if (args.charge_threshold != null) payload.grid.thresholds.low = args.charge_threshold;
          } else {
            if (args.import_threshold != null) payload.grid.thresholds.high = args.import_threshold;
            if (args.export_threshold != null) payload.grid.thresholds.low = args.export_threshold;
          }

          // BATTERY REFERENCES
          if (args.discharge_reference != null) payload.battery.powerRef.discharge = args.discharge_reference;
          if (args.charge_reference != null) payload.battery.powerRef.charge = args.charge_reference;

          // SOC
          if (args.soc_lower != null) payload.battery.socRef.low = args.soc_lower;
          if (args.soc_upper != null) payload.battery.socRef.high = args.soc_upper;

        });
        this.log('✅ Configuration updated!');
        return true;

      } catch (error) {
        this.error('❌ Failed to configure:', error.message);
        throw new Error(`Failed to configure: ${error.message}`);
      }
    };

    this._flowHandlers = handlers;
  }

  // Anropas från app.js — korten registreras en gång för appen och skickas till rätt enhet
  async onFlowAction(cardId, args) {
    const handler = this._flowHandlers && this._flowHandlers[cardId];
    if (!handler) throw new Error(`Unknown flow card: ${cardId}`);
    if (!this.api) throw new Error('Ferroamp is not connected yet, try again shortly');
    return handler(args);
  }

  async startStream() {
    // Varje start får ett nummer, så att en gammal ström som svarar sent ignoreras
    const gen = (this._streamGen = (this._streamGen || 0) + 1);
    this.stopStream();
    this._streamStartedAt = Date.now();

    const store = this.getStore();
    try {
      const stop = await this.api.startPowerStream(
        store.systemId,
        async (d) => {
          if (gen !== this._streamGen) return;
          this._lastStreamData = Date.now();

          // SSE-data i kW — konvertera till W
          const grid    = d.gridPower    != null ? Math.round(d.gridPower    * 1000) : null;
          const consumption = d.loadPower != null ? Math.round(d.loadPower   * 1000) : null;
          const battery = d.batteryPower != null ? Math.round(-d.batteryPower * 1000) : null;
          const solar   = d.pvPower      != null ? Math.round(d.pvPower      * 1000) : null;

          if (grid != null)        await this.setCapabilityValue('measure_power.grid', grid).catch(() => {});
          if (consumption != null) await this.setCapabilityValue('measure_power.consumption', consumption).catch(() => {});
          if (battery != null)     await this.setCapabilityValue('measure_power.battery', battery).catch(() => {});
          if (solar != null)       await this.setCapabilityValue('measure_power.solar', solar).catch(() => {});
        },
        async (err) => {
          if (gen !== this._streamGen) return;
          this.error('⚠️ SSE stream error:', err.message);
          this.scheduleStreamRestart(30 * 1000);
        }
      );
      if (gen !== this._streamGen) {
        stop();
        return;
      }
      this._stopStream = stop;
      this.log('📡 SSE stream started');
    } catch (err) {
      if (gen !== this._streamGen) return;
      this.error('⚠️ Could not start SSE stream:', err.message);
      this.scheduleStreamRestart(60 * 1000);
    }
  }

  scheduleStreamRestart(delayMs) {
    if (this._streamRetry) this.homey.clearTimeout(this._streamRetry);
    this._streamRetry = this.homey.setTimeout(() => {
      this._streamRetry = null;
      this.startStream();
    }, delayMs);
  }

  stopStream() {
    if (this._streamRetry) {
      this.homey.clearTimeout(this._streamRetry);
      this._streamRetry = null;
    }
    if (this._stopStream) {
      try { this._stopStream(); } catch (e) { /* redan stängd */ }
      this._stopStream = null;
    }
  }

  async onUninit() {
    this._streamGen = (this._streamGen || 0) + 1;
    if (this._pollInterval) this.homey.clearInterval(this._pollInterval);
    this.stopStream();
  }

  async onDeleted() {
    this.log('Device has been deleted');
    this._streamGen = (this._streamGen || 0) + 1;
    if (this._pollInterval) this.homey.clearInterval(this._pollInterval);
    this.stopStream();
  }
}

module.exports = EnergyHubDevice;
