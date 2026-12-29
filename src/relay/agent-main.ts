import { runRelayAgent } from './agent.js';
import { logger } from '../utils/logger.js';

const relayUrl = process.env.MYRIAD_RELAY_AGENT_URL || '';
const secret = process.env.MYRIAD_RELAY_SECRET || '';
if (!relayUrl || !secret) throw new Error('Set MYRIAD_RELAY_AGENT_URL and MYRIAD_RELAY_SECRET before starting the MC relay agent.');
const url = new URL(relayUrl);
if (url.protocol !== 'wss:') throw new Error('MYRIAD_RELAY_AGENT_URL must use wss://.');
const device = process.env.MYRIAD_RELAY_DEVICE_ID || url.searchParams.get('device') || 'chromebook';
if (!['phone', 'chromebook'].includes(device)) throw new Error('MYRIAD_RELAY_DEVICE_ID must be phone or chromebook.');
url.searchParams.set('device', device);
logger.info(`Starting Myriad Commander private relay agent for ${device}.`);
void runRelayAgent({ relayUrl: url.href, secret, localOrigin: process.env.MYRIAD_RELAY_LOCAL_ORIGIN || 'http://127.0.0.1:8765', localAuthorization: device === 'chromebook' ? secret : undefined });
