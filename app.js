'use strict';

const Homey = require('homey');

// Alla action-kort. Registreras en gång för appen och skickas vidare till den
// EnergyHub som är vald i kortet, så att flera EnergyHubs i samma Homey fungerar.
const ACTION_CARDS = [
  'charge_battery',
  'discharge_battery',
  'set_self_consumption',
  'set_peak_shaving',
  'set_solar_production',
  'set_limit_import',
  'set_limit_export',
  'set_ace',
  'get_ferroamp_mode',
  'configure_ferroamp'
];

class FerroampControlApp extends Homey.App {

  async onInit() {
    for (const cardId of ACTION_CARDS) {
      this.homey.flow.getActionCard(cardId)
        .registerRunListener(async (args, state) => args.device.onFlowAction(cardId, args, state));
    }
    this.log('Ferroamp Control has been initialized');
    this.log('All Flow Cards registered');
  }
}

module.exports = FerroampControlApp;
