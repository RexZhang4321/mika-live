import { VRMLoaderPlugin, VRMUtils, type VRM } from "@pixiv/three-vrm";
import { AmbientLight, Color, DirectionalLight, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { Mouth } from "./mouth.ts";
import { Performer, type Cues } from "./performer.ts";

/** Metres of the world the frame shows at her distance. */
const FRAME_HEIGHT = 0.64;
const FRAME_MIN_WIDTH = 0.46;
const FIELD_OF_VIEW = 19;

/** Light that matches each version of the painted room, whose window and lamp are on the left. */
const LIGHT: Record<TimeOfDay, { key: string; keyPower: number; from: [number, number, number]; ambient: string; ambientPower: number }> = {
  night: { key: "#ffe8d0", keyPower: 2.2, from: [-1.7, 0.9, 1.3], ambient: "#9c92cc", ambientPower: 1.1 },
  day: { key: "#fff4e8", keyPower: 2.1, from: [-1.5, 1.5, 1.6], ambient: "#bcc3ee", ambientPower: 1.05 },
};

export type TimeOfDay = "night" | "day";

/** Renders Mika into a transparent canvas that can move between windows. */
export class Stage {
  readonly canvas = document.createElement("canvas");
  performer?: Performer;
  cues: Cues = { onCall: false, youSpeaking: false, sharing: false, reading: false, thinking: false };
  /** Called every frame, before drawing. */
  onFrame?: (dt: number) => void;

  private readonly renderer = new WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true });
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 0.1, 20);
  private readonly key = new DirectionalLight();
  private readonly ambient = new AmbientLight();
  private host?: HTMLElement;
  private observer?: ResizeObserver;
  private frame = 0;
  private last = 0;
  private headHeight = 1.4;

  constructor(time: TimeOfDay) {
    this.scene.add(this.key, this.key.target, this.ambient);
    this.light(time);
  }

  async load(url: string, mouth: Mouth): Promise<void> {
    const loader = new GLTFLoader().register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.loadAsync(url);
    const vrm = gltf.userData.vrm as VRM;
    VRMUtils.rotateVRM0(vrm);
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    vrm.scene.traverse((node) => (node.frustumCulled = false));
    this.performer = new Performer(gltf, mouth);
    this.headHeight = vrm.humanoid.getNormalizedBoneNode("head")!.getWorldPosition(new Vector3()).y;
    this.fit();
    // Let the hair settle before anyone sees her.
    for (let i = 0; i < 90; i++) this.performer.update(1 / 60, this.cues);
    this.scene.add(vrm.scene);
    await this.renderer.compileAsync(this.scene, this.camera);
  }

  light(time: TimeOfDay): void {
    const { key, keyPower, from, ambient, ambientPower } = LIGHT[time];
    this.key.color = new Color(key);
    this.key.intensity = keyPower;
    this.key.position.set(...from).add(new Vector3(0, this.headHeight, 0));
    this.key.target.position.set(0, this.headHeight, 0);
    this.ambient.color = new Color(ambient);
    this.ambient.intensity = ambientPower;
  }

  /** Moves the picture into `host`, which may live in another window. */
  mount(host: HTMLElement): void {
    this.unmount();
    this.host = host;
    host.append(this.canvas);
    const view = host.ownerDocument.defaultView!;
    this.observer = new (view as typeof globalThis).ResizeObserver(() => this.fit());
    this.observer.observe(host);
    this.fit();
    this.last = view.performance.now();
    const tick = (now: number) => {
      this.frame = view.requestAnimationFrame(tick);
      // A hidden tab pauses; don't let the hair catch up all at once.
      const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000));
      this.last = now;
      this.onFrame?.(dt);
      this.performer?.update(dt, this.cues);
      this.renderer.render(this.scene, this.camera);
    };
    this.frame = view.requestAnimationFrame(tick);
  }

  unmount(): void {
    this.host?.ownerDocument.defaultView?.cancelAnimationFrame(this.frame);
    this.observer?.disconnect();
    this.canvas.remove();
    this.host = undefined;
  }

  private fit(): void {
    if (!this.host) return;
    const { clientWidth: width, clientHeight: height } = this.host;
    if (!width || !height) return;
    const view = this.host.ownerDocument.defaultView!;
    this.renderer.setPixelRatio(Math.min(view.devicePixelRatio, 2));
    this.renderer.setSize(width, height, false);

    const aspect = width / height;
    const shown = Math.max(FRAME_HEIGHT, FRAME_MIN_WIDTH / aspect);
    const distance = shown / 2 / Math.tan((FIELD_OF_VIEW * Math.PI) / 360);
    // Keep the same space above her head at every size.
    const top = this.headHeight + 0.285;
    this.camera.aspect = aspect;
    this.camera.position.set(0, top - shown / 2 + 0.02, distance);
    this.camera.lookAt(0, top - shown / 2, 0);
    this.camera.updateProjectionMatrix();

    const eyes = this.performer?.eyeline;
    if (eyes) {
      const y = this.headHeight + 0.06;
      eyes.you.set(0, y, distance);
      eyes.screen.set(-0.62, y - 0.52, distance);
      eyes.notes.set(0.72, y - 0.06, distance);
    }
  }
}
