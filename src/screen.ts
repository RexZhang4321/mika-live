const MAX_FRAME_CHARS = 14_000_000;

/** Your shared screen: a live track for Mika, a preview for you, and sharp stills on request. */
export class SharedScreen {
  readonly stream: MediaStream;
  readonly track: MediaStreamTrack;
  private readonly video = document.createElement("video");

  private constructor(stream: MediaStream) {
    this.stream = stream;
    this.track = stream.getVideoTracks()[0]!;
    // Spend the bits on legible text rather than smooth motion.
    this.track.contentHint = "text";
    this.video.muted = true;
    this.video.srcObject = stream;
    void this.video.play();
  }

  /** Opens the browser's picker. Resolves to undefined if you back out of it. */
  static async choose(): Promise<SharedScreen | undefined> {
    const options = {
      video: { frameRate: { ideal: 5, max: 10 } },
      audio: false,
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    } satisfies DisplayMediaStreamOptions & Record<string, unknown>;
    try {
      return new SharedScreen(await navigator.mediaDevices.getDisplayMedia(options));
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") return undefined;
      throw error;
    }
  }

  /** The current picture at full resolution, as a data URL. */
  async still(): Promise<string> {
    const { video } = this;
    if (!video.videoWidth) await new Promise((resolve) => video.addEventListener("loadeddata", resolve, { once: true }));
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")!.drawImage(video, 0, 0);
    const png = canvas.toDataURL("image/png");
    return png.length <= MAX_FRAME_CHARS ? png : canvas.toDataURL("image/jpeg", 0.92);
  }

  stop(): void {
    for (const track of this.stream.getTracks()) track.stop();
    this.video.srcObject = null;
  }
}

/** Keeps screen text readable: full resolution, fewer frames. */
export async function preferSharpText(sender: RTCRtpSender): Promise<void> {
  const parameters = sender.getParameters();
  parameters.degradationPreference = "maintain-resolution";
  for (const encoding of parameters.encodings) {
    encoding.maxBitrate = 6_000_000;
    encoding.maxFramerate = 5;
    encoding.scaleResolutionDownBy = 1;
  }
  await sender.setParameters(parameters);
}
