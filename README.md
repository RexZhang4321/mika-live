# Mika

A video call with an animated friend, running on OpenAI's full-duplex voice model, `gpt-live-1.2`. You can talk over each other, share your screen, and hand her things to work on while you chat.

![On a call with Mika](docs/call.webp)

[Download a video of a call](https://github.com/RexZhang4321/mika-live/raw/main/docs/demo.mp4) (80 seconds, 6 MB). It's unedited, and the caller's voice is synthetic.

## Set it up

You need [Node](https://nodejs.org) 24 or newer, Chrome or Edge, a microphone, and an OpenAI account with API credit. (ChatGPT plans don't include any.)

1. Get the code:

   ```
   git clone https://github.com/RexZhang4321/mika-live.git
   cd mika-live
   npm install
   ```

2. Start it:

   ```
   npm start
   ```

3. Open http://localhost:5178, paste your [OpenAI API key](https://platform.openai.com/api-keys), and press **Call Mika**. You only paste the key once.

Headphones help, but speakers work too. She listens to your system's default microphone, and the arrow next to **Mute** switches to another.

## Your API key

Calls are charged to your OpenAI account. The safest setup is a key just for Mika with a cap on it: create one on the [API keys page](https://platform.openai.com/api-keys), then edit it and set a monthly hard limit.

The app saves your key as plain text in a file called `.env`, in this folder. Git ignores that file, so it stays out of your commits. The key is only ever sent to OpenAI. It isn't logged, and the page can't read it back. **Change key** on the start screen replaces it, and deleting `.env` removes it.

If you'd rather not paste it into the page, copy `.env.example` to `.env` and fill it in, or set `OPENAI_API_KEY` yourself. If you do both, `.env` wins.

## What it costs

About 5¢ a minute to talk and 7¢ while you share your screen, plus a few cents per background job. The page shows a running estimate, and your [usage page](https://platform.openai.com/usage) has the exact figure.

If she hears nothing for four minutes (twelve while you're sharing) she asks if you're there, then hangs up a minute later. Calls end after two hours.

## Things to try

- Tell her some news, and interrupt her halfway through her reply.
- Share a window and ask "what do you think?", then let something surprising happen on it without saying a word.
- "Can you read me that tracking number exactly?"
- "Find me a good ramen place nearby, just do it in the background." Keep talking. She brings it up when it's done.
- "Turn this table into a chart", while sharing the table.
- "Remind me in ten minutes to take the tea out."
- Press **Pop out** and she floats over your other windows while you work. Chrome may also do this by itself when you switch tabs during a call.
- Say goodbye. She usually hangs up herself, and she remembers the conversation if you call back.

## What gets sent to OpenAI

- Your voice, and anything you type.
- Your screen, only while you're sharing it.
- The last few lines of the conversation, to choose her expressions.
- Your local date and time.
- The brief for each background job, with a picture of your shared screen if the job is about it.
- The recent part of your earlier calls when you call back, which is how she remembers them.

Nothing goes anywhere else, and the app doesn't record your calls. Her memory, notes and reminders are gone when you stop it. OpenAI [says](https://developers.openai.com/api/docs/guides/your-data) it doesn't train on API data unless you opt in, and usually deletes it after 30 days.

## Make her your own

- **Looks.** Replace `public/mika.vrm`. Characters made in [VRoid Studio](https://vroid.com/en/studio) work best, because her expressions use the face shapes it adds. Any that are missing are skipped.
- **Personality.** Edit `server/persona.ts`, which holds everything she's told about how to behave. Her name also appears in the page's text, in `src` and `index.html`.
- **Voice.** Change `VOICE` in `server/call.ts`.
- **Room.** Replace the `room-` and `desk-` pictures in `public`.

## How it works

```
 your browser ──── voice and screen (WebRTC) ────► gpt-live-1.2
      │                                                │
      │ captions, notes, cues                          │ side channel: tools,
      ▼                                                ▼ context, hanging up
 local server (server/) ───────────────────────────────┘
      ├── gpt-6-luna     quick lookups, reading the screen, her expressions
      └── gpt-6.2-sol    background jobs: web search, Python, pictures
```

- **Voice.** Audio goes straight between the browser and OpenAI, so there's no turn-taking logic here. The model decides when to speak, murmur "mm-hm", or stop.
- **Screen.** She watches a live feed and can react unprompted. The feed is too soft for small text, so for anything exact the server fetches a full-resolution still from the page and reads that.
- **Lip sync.** `src/avatar/viseme-worklet.ts` listens to her voice on the audio thread and picks a mouth shape every 10 ms, with a tiny classifier trained by `scripts/train-visemes.ts`. Nothing is sent anywhere for this.
- **Expressions.** After every few words from either of you, `server/acting.ts` asks a small model how she'd look, about 150 ms behind the conversation. Blinks, glances, breathing and hand gestures are in `src/avatar/performer.ts`.
- **Background jobs.** They belong to the server, not the call, so they survive hanging up. Each one starts by writing a short checklist, then ticks it off live on its note and in the pop-out window. Mika hears about every step too, so you can ask her how it's going.

The server only listens on this computer and only answers its own page. Set `PORT` to move it off 5178.

`npm test` runs the tests, which are free: they talk to a stand-in for OpenAI. `npm run check` checks types.

## Where it's been tested

On Windows 11, with Chrome and Edge. It also installs, passes its tests and starts on Linux (Ubuntu, under WSL), but no calls have been made from there yet. macOS and other browsers haven't been tried.

## Credits and license

The code is under the [MIT license](LICENSE). The avatar isn't:

- **Avatar.** `public/mika.vrm` is [AvatarSample_A](https://hub.vroid.com/en/characters/2843975675147313744/models/5644550979324015604) by pixiv's VRoid Project, unchanged. [Their terms](https://vroid.pixiv.help/hc/en-us/articles/4402394424089) let anyone use, change and share her for free, in commercial projects too. They don't allow charging for this file, calling it CC0, using it to build a character maker, or suggesting that pixiv backs your project. Read them before you publish anything with her.
- **Fonts.** Zen Maru Gothic and Klee One, both under the SIL Open Font License.
- **Room paintings.** Generated with OpenAI's image model.

This project isn't affiliated with OpenAI or pixiv.
