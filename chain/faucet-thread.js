// Signs one payment for the faucet, then ends.
import { parentPort, workerData } from 'node:worker_threads';
import { signPayment } from './payment.js';

parentPort.postMessage(signPayment(workerData.keys, workerData.payment, workerData.network));
