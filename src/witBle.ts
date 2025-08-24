/**
 * WitMotion BLE Manager for React Native
 *
 * Provides:
 *   - Bluetooth permission handling
 *   - Device scanning
 *   - Connection management
 *   - Subscription to notifications
 *   - Command sending to WitMotion devices
 *
 * Uses react-native-ble-plx for BLE operations.
 */

import { BleManager, Characteristic, Device, State, Subscription } from 'react-native-ble-plx';
import { Platform, PermissionsAndroid } from 'react-native';
import * as Base64 from 'base64-js';
import { WitStreamParser, WitData } from './witParser';

export const manager = new BleManager();

/**
 * Ensure required BLE permissions are granted.
 * - Android 12+ requires BLUETOOTH_SCAN + BLUETOOTH_CONNECT
 * - Android <12 requires ACCESS_FINE_LOCATION
 */
export async function ensureBlePermissions() {
  if (Platform.OS === 'android') {
    if (Platform.Version >= 31) {
      const res = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      ] as any);
      const ok = res[PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN] === PermissionsAndroid.RESULTS.GRANTED
              && res[PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] === PermissionsAndroid.RESULTS.GRANTED;
      if (!ok) throw new Error('BLE permissions denied');
    } else {
      const ok = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION as any);
      if (ok !== PermissionsAndroid.RESULTS.GRANTED) throw new Error('Location permission denied');
    }
  }
}

/**
 * Ensure BLE state is powered on before use.
 */
async function ensureBleReady() {
  const current = await manager.state();
  if (current === 'PoweredOn') return;
  await new Promise<void>((resolve, reject) => {
    const sub = manager.onStateChange((state: State) => {
      if (state === 'PoweredOn') { sub.remove(); resolve(); }
      if (state === 'Unsupported' || state === 'Unauthorized') {
        sub.remove(); reject(new Error(`Bluetooth ${state}`));
      }
    }, true);
    setTimeout(() => { sub.remove(); reject(new Error('Bluetooth not ready')); }, 10000);
  });
}

/** Minimal device info returned during scanning */
export type FoundDevice = { id: string; name?: string | null; rssi?: number | null };

/**
 * Scan for nearby devices.
 * @param onDevice callback fired for each device found
 * @param ms duration of scan in milliseconds
 */
export async function scanForDevices(onDevice: (d: FoundDevice) => void, ms = 8000): Promise<void> {
  await ensureBlePermissions();
  await ensureBleReady();
  const uuids = Platform.OS === 'ios' ? [] : (null as any);
  return new Promise((resolve) => {
    manager.startDeviceScan(uuids, { allowDuplicates: true }, (err, dev) => {
      if (err) { console.warn('Scan error:', err.message); return; }
      if (!dev) return;
      onDevice({ id: dev.id, name: dev.name, rssi: dev.rssi });
    });
    setTimeout(() => { manager.stopDeviceScan(); resolve(); }, ms);
  });
}

/**
 * Find the first writable characteristic of a device.
 */
async function findWrite(device: Device) {
  await device.discoverAllServicesAndCharacteristics();
  const services = await device.services();
  for (const s of services) {
    const chars = await device.characteristicsForService(s.uuid);
    for (const c of chars) {
      if (c.isWritableWithResponse || c.isWritableWithoutResponse)
        return { serviceUUID: s.uuid, characteristicUUID: c.uuid };
    }
  }
  return null;
}

/**
 * Subscribe to all notifiable characteristics of a device.
 * Incoming data is streamed through WitStreamParser.
 */
async function subscribeAll(device: Device, onData: (d: WitData) => void): Promise<Subscription[]> {
  const services = await device.services();
  const parser = new WitStreamParser();
  parser.onData = onData;
  const subs: Subscription[] = [];

  for (const s of services) {
    const chars = await device.characteristicsForService(s.uuid);
    for (const c of chars) {
      if (!c.isNotifiable) continue;
      const sub = device.monitorCharacteristicForService(s.uuid, c.uuid, (error, ch: Characteristic | null) => {
        if (error) {
          if (__DEV__) console.log('Notify error', c.uuid, error.message);
          return;
        }
        if (!ch?.value) return;
        const bytes = Base64.toByteArray(ch.value);
        parser.push(bytes);
      });
      subs.push(sub);
    }
  }

  if (!subs.length) throw new Error('No notifiable characteristics found');
  return subs;
}

/**
 * Connect to a device by ID, subscribe to data, and get send() helper.
 * @param deviceId target BLE device id
 * @param onData callback invoked with parsed WitData
 * @returns device instance, subscriptions, and send() helper
 */
export async function connectById(deviceId: string, onData: (d: WitData) => void) {
  await ensureBlePermissions();
  await ensureBleReady();

  const device = await manager.connectToDevice(deviceId, { timeout: 8000 })
    .catch(async () => manager.connectToDevice(deviceId));
  await device.discoverAllServicesAndCharacteristics();

  const subs = await subscribeAll(device, onData);
  const write = await findWrite(device);

  const send = write ? async (bytes: number[]) => {
    const base64 = Base64.fromByteArray(Uint8Array.from(bytes));
    await device.writeCharacteristicWithResponseForService(write.serviceUUID, write.characteristicUUID, base64);
  } : undefined;

  return { device, subs, send } as const;
}

/**
 * Predefined WitMotion commands (mirroring the official SDK).
 */
export const WitCmd = {
  /** Start magnetometer calibration */
  startMagCalib: [0xFF, 0xAA, 0x01, 0x07, 0x00],

  /** Save current settings */
  save:          [0xFF, 0xAA, 0x00, 0x00, 0x00],

  /** Reset yaw angle */
  resetYaw:      [0xFF, 0xAA, 0x01, 0x04, 0x00],

  /** Set output rate in Hz */
  setRateHz: (hz: number) => [0xFF, 0xAA, 0x03, hz & 0xFF, (hz >> 8) & 0xFF],
};
