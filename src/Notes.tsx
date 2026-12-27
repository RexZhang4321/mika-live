import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useMemo, useRef, useState } from "react";
import { pictureIn, type Task } from "../shared/protocol.ts";
import { Icon } from "./icons.tsx";
import type { Phone } from "./phone.ts";

/** What Mika is working on and what she's finished, as notes on the wall beside her. */
export function Notes({ phone, tasks }: { phone: Phone; tasks: Task[] }) {
  if (!tasks.length) return null;
  const runningWork = tasks.filter((task) => task.kind === "work" && task.status === "working").length;
  return (
    <ul className="notes" aria-label="Mika's notes" data-compact={runningWork >= 2}>
      {tasks.toReversed().map((task) => (
        <Note key={task.id} task={task} phone={phone} />
      ))}
    </ul>
  );
}

function Note({ task, phone }: { task: Task; phone: Phone }) {
  const working = task.status === "working";
  const picture = task.images?.[0] ?? pictureIn(task.report ?? "");
  const plan = task.plan;
  const stage = task.stage;
  const hasPlan = working && task.kind === "work" && Boolean(plan?.length) && stage !== undefined;

  return (
    <li className="note" data-status={task.status} data-kind={task.kind}>
      <h3>{task.title}</h3>
      {working && task.kind === "work" && (
        <>
          <div className="note-meta">
            <span className="note-meta-label">
              {hasPlan ? `Step ${stage! + 1} of ${plan!.length}` : task.step}
            </span>
            <Elapsed since={task.startedAt} />
          </div>
          <ProgressTrack task={task} />
          {hasPlan && (
            <ol className="note-plan">
              {plan!.map((label, index) => {
                const state = index < stage! ? "done" : index === stage! ? "current" : "todo";
                return (
                  <li key={index} data-state={state} aria-current={state === "current" ? "step" : undefined}>
                    <StepMark state={state} />
                    <span className="note-plan-body">
                      <span className="note-plan-label">
                        {state === "done" && <span className="sr-only">Done: </span>}
                        {label}
                      </span>
                      {state === "current" && <span className="note-detail">{task.step ?? ""}</span>}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </>
      )}
      {working && task.kind === "reminder" && <Countdown to={task.dueAt!} />}
      {task.status === "done" && task.kind === "work" && (
        <>
          <p className="note-done-in">
            {task.finishedAt != null ? `Done in ${clock(Math.max(0, (task.finishedAt - task.startedAt) / 1000))}` : "Done"}
          </p>
          <p className="note-summary">{task.spoken}</p>
        </>
      )}
      {task.status === "done" && task.kind === "reminder" && <p>Time's up</p>}
      {task.status === "failed" && <p>Didn't work: {task.spoken}</p>}
      {task.status === "cancelled" && <p>Stopped</p>}
      {picture && <img className="note-picture" src={picture} alt="" />}
      <div className="note-actions">
        {task.report || task.images?.length ? <button onClick={() => phone.openTask(task.id)}>Open note</button> : null}
        {working ? (
          <button onClick={() => phone.cancelTask(task.id)}>Stop</button>
        ) : (
          <button onClick={() => phone.forgetTask(task.id)}>Throw away</button>
        )}
      </div>
    </li>
  );
}

function StepMark({ state }: { state: "done" | "current" | "todo" }) {
  return (
    <svg className="note-mark" viewBox="0 0 16 16" aria-hidden="true">
      {state === "done" ? (
        <path
          d="M2.8 8.6c1.4 1.3 2.7 2.8 3.6 4.1C8.2 9.4 10.6 6 13.4 3.1"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : state === "current" ? (
        <circle cx="8" cy="8" r="3.6" fill="currentColor" />
      ) : (
        <circle cx="8" cy="8" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.5" />
      )}
    </svg>
  );
}

/** One stitched segment per stage; indeterminate until the plan arrives. */
function ProgressTrack({ task }: { task: Task }) {
  const plan = task.plan;
  const stage = task.stage;
  if (task.status !== "working") {
    return (
      <div className="note-track" aria-hidden="true">
        <span className="note-segment" data-state={task.status === "failed" ? "failed" : "done"} />
      </div>
    );
  }
  const hasPlan = Boolean(plan?.length) && stage !== undefined;
  const segments = hasPlan
    ? plan!.map((_, index) => (index < stage! ? "done" : index === stage! ? "current" : "todo"))
    : ["current"];
  return (
    <div
      className="note-track"
      role="progressbar"
      aria-label={task.title}
      aria-valuemin={hasPlan ? 1 : undefined}
      aria-valuemax={hasPlan ? plan!.length : undefined}
      aria-valuenow={hasPlan ? stage! + 1 : undefined}
      aria-valuetext={hasPlan ? `Step ${stage! + 1} of ${plan!.length}, ${plan![stage!]}` : undefined}
    >
      {segments.map((state, index) => (
        <span key={index} className="note-segment" data-state={state} />
      ))}
    </div>
  );
}

const POPPED_LINGER_MS = 6_000;

/** Slim top strip in the pop-out window: at most two jobs, lingering briefly when finished. */
export function PoppedJobs({ tasks }: { tasks: Task[] }) {
  const [, tick] = useState(0);
  const now = Date.now();
  const visible = tasks.filter(
    (task) =>
      task.kind === "work" &&
      (task.status === "working" ||
        ((task.status === "done" || task.status === "failed") &&
          task.finishedAt != null &&
          now - task.finishedAt < POPPED_LINGER_MS)),
  );
  const nextExpiry = visible.reduce<number | undefined>((soonest, task) => {
    if (task.status === "working" || task.finishedAt == null) return soonest;
    const at = task.finishedAt + POPPED_LINGER_MS;
    return soonest === undefined || at < soonest ? at : soonest;
  }, undefined);

  useEffect(() => {
    if (nextExpiry === undefined) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(50, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  if (!visible.length) return null;
  const ordered = visible.toReversed();
  const shown = ordered.slice(0, 2);
  const extra = ordered.length - shown.length;

  return (
    <aside className="popped-jobs" aria-label="Background jobs">
      {shown.map((task) => {
        const right =
          task.status === "done"
            ? "Done"
            : task.status === "failed"
              ? "Didn't work"
              : task.plan?.length && task.stage !== undefined
                ? `${task.stage + 1} of ${task.plan.length}`
                : undefined;
        return (
          <div key={task.id} className="popped-job" data-status={task.status}>
            <div className="popped-job-row">
              <span className="popped-job-title">{task.title}</span>
              {right && <span className="popped-job-meta">{right}</span>}
            </div>
            <ProgressTrack task={task} />
          </div>
        );
      })}
      {extra > 0 && <p className="popped-more">{extra} more</p>}
    </aside>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="note-clock">{clock(Math.max(0, (now - since) / 1000))}</span>;
}

function Countdown({ to }: { to: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  return <p className="note-step">In {clock(Math.max(0, Math.ceil((to - now) / 1000)))}</p>;
}

export function clock(seconds: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const whole = Math.floor(seconds);
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60];
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** The full write-up. Not modal: you can keep talking while you read. */
export function OpenNote({ task, onClose }: { task: Task; onClose: () => void }) {
  const html = useMemo(() => render(task.report ?? ""), [task.report]);
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    sheet.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
      if (before instanceof HTMLElement) before.focus();
    };
  }, [task.id]);
  return (
    <section className="open-note" ref={sheet} tabIndex={-1} aria-label={task.title}>
      <header>
        <h2>{task.title}</h2>
        <button className="close" onClick={onClose} aria-label="Close note">
          <Icon name="close" />
        </button>
      </header>
      <div className="open-note-body">
        {task.images?.map((src) => (
          <a key={src} href={src} target="_blank" rel="noreferrer">
            <img src={src} alt={task.title} />
          </a>
        ))}
        <div dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </section>
  );
}

const purify = DOMPurify();
purify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noreferrer");
  }
  // Notes quote the web. Only show pictures that came through our own server.
  if (node.tagName === "IMG" && !node.getAttribute("src")?.startsWith("/files/")) node.remove();
});

function render(markdown: string): string {
  return purify.sanitize(marked.parse(markdown, { async: false, gfm: true }), { FORBID_TAGS: ["style", "form", "input", "iframe", "video", "audio"] });
}
