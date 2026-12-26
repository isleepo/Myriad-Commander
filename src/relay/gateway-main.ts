import { startRelayGateway } from './gateway.js';
startRelayGateway();
console.log(`Myriad private relay listening on ${process.env.MYRIAD_RELAY_HOST||'127.0.0.1'}:${process.env.MYRIAD_RELAY_PORT||8787}`);
