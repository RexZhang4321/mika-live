export interface Microphone {
  id: string;
  name: string;
}

/** Whatever the system is set to use. Chrome and Edge list it under this id. */
const SYSTEM_DEFAULT = "default";

/** Echo cancellation is what lets her hear you over her own voice on speakers. */
const CLEAN = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };

/**
 * Opens the microphone you picked, or else the system's default.
 *
 * The request has to be exact. Given any leeway, Chrome follows its own saved
 * order, which can start with a virtual input that carries no sound.
 */
export async function openMicrophone(id = SYSTEM_DEFAULT): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { ...CLEAN, deviceId: { exact: id } } });
  } catch (error) {
    if ((error as Error).name !== "OverconstrainedError") throw error;
    // It's been unplugged, or this browser doesn't name a default.
    return id === SYSTEM_DEFAULT ? navigator.mediaDevices.getUserMedia({ audio: CLEAN }) : openMicrophone();
  }
}

/** What you can choose from, the default first. Browsers keep the names back until you've allowed one. */
export async function microphones(): Promise<Microphone[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter(({ kind, label, deviceId }) => kind === "audioinput" && label && deviceId !== "communications")
    .sort((a, b) => Number(b.deviceId === SYSTEM_DEFAULT) - Number(a.deviceId === SYSTEM_DEFAULT))
    .map(({ deviceId, label }) => ({ id: deviceId, name: label.replace(/ \([0-9a-f]{4}:[0-9a-f]{4}\)$/, "") }));
}
