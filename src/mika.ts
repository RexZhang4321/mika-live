import { Stage, type TimeOfDay } from "./avatar/stage.ts";
import { Phone } from "./phone.ts";

export const timeOfDay = (): TimeOfDay => {
  const hour = new Date().getHours();
  return hour >= 7 && hour < 17 ? "day" : "night";
};

/** The one call and the one Mika this page has. */
export const phone = new Phone();
export const stage = new Stage(timeOfDay());

export const loading = stage.load("/mika.vrm", phone.mouth).then(() => {
  phone.performer = stage.performer;
});
