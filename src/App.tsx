import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { EndReason } from "../shared/protocol.ts";
import type { TimeOfDay } from "./avatar/stage.ts";
import { Icon } from "./icons.tsx";
import { loading, phone, stage, timeOfDay } from "./mika.ts";
import { clock, Notes, OpenNote, PoppedJobs } from "./Notes.tsx";
import type { PhoneState } from "./phone.ts";
import { Ribbons } from "./ribbons.ts";
import { usePopOut } from "./usePopOut.ts";

export function App() {
  const state = useSyncExternalStore(phone.subscribe, phone.snapshot);
  const [time, setTime] = useState(timeOfDay);
  const [loaded, setLoaded] = useState<boolean | string>(false);
  const popOut = usePopOut({ width: 380, height: 470 }, state.phase === "live");
  const onCall = state.phase === "live";
  const open = state.tasks.find((task) => task.id === state.openTask);

  useEffect(() => {
    loading.then(
      () => setLoaded(true),
      (error) => setLoaded(`Mika's model didn't load: ${error instanceof Error ? error.message : error}`),
    );
    const timer = setInterval(() => setTime(timeOfDay()), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => stage.light(time), [time]);
  useEffect(() => {
    Object.assign(stage.cues, { onCall, sharing: Boolean(state.screen), reading: state.reading, thinking: state.thinking });
  }, [onCall, state.screen, state.reading, state.thinking]);

  const scene = <Scene time={time} loaded={loaded === true} />;
  const problem = typeof loaded === "string" ? loaded : state.problem;

  return (
    <main className="call" data-phase={state.phase} data-time={time}>
      <section className="hers" aria-label="Mika">
        {popOut.window ? (
          <div className="away" data-time={time}>
            <button onClick={popOut.close}>
              <Icon name="popIn" /> Bring Mika back here
            </button>
          </div>
        ) : (
          scene
        )}
        {!popOut.window && <HerWords state={state} />}
        <Notes phone={phone} tasks={state.tasks} />
        {open && <OpenNote task={open} onClose={() => phone.openTask(undefined)} />}
      </section>

      <section className="yours" aria-label="You">
        <Seam />
        {problem && (
          <p className="problem" role="alert">
            {problem}
            {state.problem && <button onClick={() => phone.dismissProblem()}>Dismiss</button>}
          </p>
        )}
        {onCall ? <OnCall state={state} popOut={popOut.supported ? popOut : undefined} /> : <OffCall state={state} loaded={loaded === true} />}
      </section>

      {popOut.window &&
        createPortal(
          <div className="popped" data-time={time}>
            {scene}
            <PoppedJobs tasks={state.tasks} />
            <HerWords state={state} />
            <div className="popped-controls">
              <MuteButton state={state} />
              <button className="control end" onClick={() => phone.hangUp()}>
                <Icon name="hangUp" /> Hang up
              </button>
            </div>
          </div>,
          popOut.window.document.body,
        )}
    </main>
  );
}

function Scene({ time, loaded }: { time: TimeOfDay; loaded: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stage.mount(host.current!);
    return () => stage.unmount();
  }, []);
  return (
    <div className="scene" data-time={time} data-loaded={loaded}>
      <div className="room" />
      <div className="mika" ref={host} role="img" aria-label="Mika, sitting at her desk" />
      <div className="desk" />
    </div>
  );
}

/** Her captions, in the outlined style of anime subtitles. */
function HerWords({ state }: { state: PhoneState }) {
  const words =
    state.phase === "live"
      ? state.mika?.text
      : state.phase === "calling"
        ? "Calling Mika…"
        : state.phase === "ending" || state.lastCall
          ? "Talk soon!"
          : "Got a minute?";
  const isPrompt = state.phase === "calling";
  return (
    <div className="her-words" data-quiet={isPrompt}>
      <p key={state.phase === "live" ? (state.mika?.id ?? "none") : state.phase}>{words}</p>
    </div>
  );
}

function Seam() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ribbons = new Ribbons(canvas.current!);
    stage.onFrame = (dt) => {
      const { voices, mouth } = phone;
      voices.update(dt, phone.state.muted);
      const muted = phone.state.muted || phone.state.phase !== "live";
      stage.cues.youSpeaking = voices.youSpeaking && !muted;
      ribbons.draw(dt, { her: mouth.level, you: muted ? 0 : voices.yourLevel, together: mouth.speaking && stage.cues.youSpeaking });
    };
    return () => (stage.onFrame = undefined);
  }, []);
  return <canvas className="seam" ref={canvas} aria-hidden="true" />;
}

const GOODBYES: Record<EndReason, string> = {
  you: "You hung up.",
  mika: "Mika said goodbye and hung up.",
  silence: "Mika hung up because it had been quiet for a while.",
  limit: "The call reached its two-hour limit.",
  dropped: "The call dropped.",
};

function OffCall({ state, loaded }: { state: PhoneState; loaded: boolean }) {
  const { key, keyBox, phase, server, lastCall } = state;
  const callButton = useRef<HTMLButtonElement>(null);
  const hadKeyBox = useRef(false);
  useEffect(() => {
    // The box you were typing in is gone, so put the keyboard on what comes next.
    if (hadKeyBox.current && !keyBox) callButton.current?.focus();
    hadKeyBox.current = Boolean(keyBox);
  }, [keyBox]);
  return (
    <div className="off-call">
      <div className="pitch">
        {lastCall ? (
          <p>
            {GOODBYES[lastCall.reason]} That was {spoken(lastCall.cost.seconds)}, about {money(lastCall.cost.dollars)}. She'll remember it until you close the app.
          </p>
        ) : (
          <p>
            Talk over each other like you would on any call. Share your screen and she'll react to what's on it. Ask for something bigger and she'll work on it while you chat.
          </p>
        )}
        <p className="fine-print">
          {server === "lost"
            ? "Mika's server isn't running. Start it again with npm start and this page will reconnect."
            : `Calls ${key ? `use ${key === ".env" ? "your saved OpenAI key" : "your OPENAI_API_KEY"}` : "go on your OpenAI account"}: about 5¢ a minute, 7¢ while you share your screen. `}
          {server === "ready" && phase === "idle" && !keyBox && <button onClick={() => phone.changeKey(true)}>Change key</button>}
        </p>
      </div>
      {server === "ready" && keyBox ? (
        <KeyBox replacing={Boolean(key)} {...keyBox} />
      ) : (
        <button className="call-button" ref={callButton} onClick={() => void phone.call()} disabled={phase !== "idle" || server !== "ready" || !loaded}>
          <Icon name="video" />
          {phase === "calling" ? "Calling…" : lastCall ? "Call again" : "Call Mika"}
        </button>
      )}
    </div>
  );
}

/** Takes the call button's place until there's a key that works. */
function KeyBox({ replacing, checking, problem }: { replacing: boolean; checking?: boolean; problem?: string }) {
  const [value, setValue] = useState("");
  return (
    <form
      className="key-box"
      onSubmit={(event) => {
        event.preventDefault();
        phone.saveKey(value);
      }}
    >
      <label htmlFor="key">{replacing ? "Paste a new OpenAI API key" : "Paste your OpenAI API key to call Mika"}</label>
      <div className="key-row">
        <input
          id="key"
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="sk-…"
          autoComplete="off"
          autoFocus
          readOnly={checking}
          aria-invalid={Boolean(problem)}
          aria-describedby="key-problem key-help"
        />
        <button disabled={!value.trim() || checking}>{checking ? "Checking…" : "Save key"}</button>
      </div>
      {problem && (
        <p id="key-problem" role="alert">
          {problem}
        </p>
      )}
      <p id="key-help">
        <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">
          Create a key
        </a>{" "}
        if you don't have one. It's saved in this app's .env file on your computer, and only sent to OpenAI.
        {replacing && (
          <button type="button" onClick={() => phone.changeKey(false)}>
            Keep the old one
          </button>
        )}
      </p>
    </form>
  );
}

function OnCall({ state, popOut }: { state: PhoneState; popOut?: ReturnType<typeof usePopOut> }) {
  return (
    <div className="on-call">
      {state.screen && <Preview stream={state.screen} reading={state.reading} />}
      <div className="your-words">
        <YourWords state={state} />
        <TypeInstead />
      </div>
      <div className="controls">
        <div className="buttons">
          <div className="mic">
            <MuteButton state={state} />
            {state.mics.length > 1 && <MicPicker state={state} />}
          </div>
          <button className="control" aria-pressed={Boolean(state.screen)} onClick={() => (state.screen ? phone.stopSharing() : void phone.share())}>
            <Icon name={state.screen ? "screenOff" : "screen"} /> {state.screen ? "Stop sharing" : "Share screen"}
          </button>
          {popOut && !popOut.window && (
            <button className="control" onClick={() => void popOut.open()}>
              <Icon name="popOut" /> Pop out
            </button>
          )}
          <button className="control end" onClick={() => phone.hangUp()}>
            <Icon name="hangUp" /> Hang up
          </button>
        </div>
        <Meter state={state} />
      </div>
    </div>
  );
}

function MuteButton({ state }: { state: PhoneState }) {
  return (
    <button className="control mute" aria-pressed={state.muted} onClick={() => phone.toggleMute()}>
      <Icon name={state.muted ? "micOff" : "mic"} /> {state.muted ? "Unmute" : "Mute"}
    </button>
  );
}

/** The system's own list, behind a small arrow. */
function MicPicker({ state }: { state: PhoneState }) {
  return (
    <label className="control mic-picker" title="Choose a microphone" data-needed={state.silent}>
      <Icon name="down" />
      <select aria-label="Microphone" value={state.mic} onChange={(event) => void phone.switchMic(event.target.value)}>
        {state.mics.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

function YourWords({ state: { you, muted, silent, mics, mic } }: { state: PhoneState }) {
  let words: ReactNode = you?.text;
  if (muted) words = <span className="hint">You're muted</span>;
  else if (silent) words = `No sound from ${mics.find(({ id }) => id === mic)?.name.replace(/^Default - /, "") ?? "your microphone"}. Check it isn't muted, or pick another with the arrow next to Mute.`;
  else if (!you) words = <span className="hint">Just start talking</span>;
  return (
    <div className="your-words-text" data-warning={silent && !muted}>
      <p>{words}</p>
    </div>
  );
}

function TypeInstead() {
  const [text, setText] = useState("");
  return (
    <form
      className="type"
      onSubmit={(event) => {
        event.preventDefault();
        phone.type(text);
        setText("");
      }}
    >
      <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Or type to her" aria-label="Type a message to Mika" maxLength={1500} />
      {text.trim() && (
        <button aria-label="Send">
          <Icon name="send" />
        </button>
      )}
    </form>
  );
}

function Preview({ stream, reading }: { stream: MediaStream; reading: boolean }) {
  const attach = useCallback((video: HTMLVideoElement | null) => {
    if (video) video.srcObject = stream;
  }, [stream]);
  return (
    <figure className="preview" data-reading={reading}>
      <video ref={attach} autoPlay muted playsInline />
      <figcaption>{reading ? "Mika's reading this" : "Mika sees this"}</figcaption>
    </figure>
  );
}

function Meter({ state }: { state: PhoneState }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = state.startedAt ? Math.max(0, (now - state.startedAt) / 1000) : 0;
  return (
    <p className="meter">
      {clock(seconds)}, about {money(state.cost.dollars)}
    </p>
  );
}

const money = (dollars: number) => (dollars < 0.995 ? `${Math.max(1, Math.round(dollars * 100))}¢` : `$${dollars.toFixed(2)}`);

const spoken = (seconds: number) => {
  if (seconds < 90) return `${Math.round(seconds)} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
};
