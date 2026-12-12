import { deviceDbContract } from './device-db.contract';
import { memoryDeviceDb } from './device-db-memory';

deviceDbContract('memory', async () => memoryDeviceDb());
