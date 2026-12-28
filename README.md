# Midnight Apex

Multiplayer street racing in the browser, for 2 to 16 people and as many bots as you like. Everyone joins from one URL. There is nothing to install on their side.

A round goes: garage, short intro, three minutes of racing, slow-motion finish, rematch. Drifts, 360s, jumps, slipstream and the bottles on the road fill your nitro. Knock rivals into the wall, or hit them with a shockwave.

The first person in a room is the host. Only the host can start a race, call a rematch or change the grid size. If they leave, or go quiet for a minute, the next person to have arrived takes over.

## Run it

Node 20.19 or newer.

```bash
npm install
```

```bash
npm start
```

This builds the client and serves the page, the API and the WebSocket on port 3000. The terminal prints every address people can use.

### Playing over office Wi-Fi

Share the `Office Wi-Fi` address from the terminal, or use **Copy join link** or the QR code in the game. If colleagues cannot connect, the host's firewall is probably blocking incoming connections to Node on port 3000. Guest networks often block device-to-device traffic too, and then a Codespace is the easier route.

### Playing from GitHub Codespaces

Run `npm start`, then make the port public. Until you do, only you can open the link.

- **PORTS** tab, right-click **3000**, **Port Visibility**, **Public**
- or in the terminal:

```bash
gh codespace ports visibility 3000:public -c "$CODESPACE_NAME"
```

Some organisations disable public ports. In that case choose **Private to Organization**.

### Rooms

`?room=NAME` opens a separate room. Without it everyone lands in the same one. A 17th person is sent to an overflow room.

## Static website (GitHub Pages)

```bash
npm run build:pages
```

The site lands in `dist-pages/` and works from any folder, for example `https://user.github.io/racing/`. GitHub Pages cannot run a server, so the player who opens a room first runs the game server inside their browser tab, and everyone else connects to that tab over WebRTC.

- One person picks **Create a room** and becomes the host. The others open the invite link, scan the QR code or type the room code.
- Players do not need to be on the same network: the link or the room code is enough.
- If the host closes the tab, another player takes over within a few seconds and the room returns to the garage.
- Browsers find each other through the free public PeerJS service. If it is unreachable you can still race the bots. Players in a room can see each other's IP address, as with any direct connection.
- A web page cannot choose a proxy. The browser uses the one set in the operating system.

If a company network blocks the website version, from most to least convenient:

1. Run `npm run pack:office` and copy `release/midnight-apex-office.zip` to one office computer. On Windows it needs no install: unzip, double-click `START-WINDOWS.bat`, share the address. That computer is always the host. Or run `npm start` on one office computer and share its `http://10.x.x.x:3000` address. Nothing leaves the building. If browsers use a company proxy, that address must be on its bypass list, and the computer's firewall must allow incoming connections on port 3000.
2. Use a Codespace. All its traffic is ordinary HTTPS on port 443, so it works through a proxy that allows `app.github.dev`.
3. Ask IT to allow `0.peerjs.com` on port 443 and UDP to `stun.cloudflare.com:3478` and `stun.l.google.com:19302`.

## Controls

| Action | Keyboard | Gamepad |
|---|---|---|
| Steer | `A` `D` or `←` `→` | Left stick |
| Nitro | `Space` or `Shift` | A |
| Drift, or brake when going straight | `S` or `↓` | B, X or left trigger |
| 360 | `S` twice | the same, twice |
| Look back / camera | `Q` / `C` | Bumper / Y |
| Chat / emotes / menu | `Enter` / `1`–`6` / `Esc` | |

The car accelerates by itself and brakes for the hairpins. Let go of the wheel and it straightens along the road. In a bend, holding drift is enough: the car slides round it, and steering moves you across the road. A car left stopped or facing backwards is put back on the road after a second and a half.

**Steering mode** is the host's choice, for everyone in the room, in the garage or on the results screen: **Manual**, or **Auto-steer** (cars follow the road; you pick the line and time the drifts and nitro). It is fixed while a race is on.

**Nitro grades**, by how you press:

| Colour | How | Effect |
|---|---|---|
| Yellow | one press | mildest push, lasts longest |
| Blue, perfect | press again while the bar is inside the marked slice | strong push |
| Orange, double | press again outside the slice | strong push, burns faster |
| Purple, shockwave | press twice quickly with a full bar | the strongest; touching a rival knocks them down |

**Ramps**: orange ones jump, pink ones roll the car over. Both pay nitro on landing. Blue bottles refill part of the bar, purple ones all of it.

Phones and tablets get on-screen buttons and accelerate by themselves.

## Graphics quality

Switch at any time in the garage or the menu.

- **Office Laptop Smooth**: direct rendering with all materials, wet reflections and car lights. Resolution scales down automatically if the frame rate drops.
- **Balanced**: adds shadows, bloom, speed blur, rain mist and water beads on the paint at a moderate resolution.
- **Cinematic Ultra**: adds N8AO ambient occlusion, mipmap bloom, speed-based chromatic aberration and lens blur, vignette, film grain, light cones in the rain and denser particles.

The first visit picks one based on the graphics card.

The look is a wet city expressway at night. The neon signs stand where a rule in track space puts them, so the road shader works out which sign a reflected ray hits and reads its lettering (`client/src/render/neon.ts`): planar reflections without drawing the scene twice. The intro and victory shots run at 24 frames per second like film; driving runs at the full rate of the screen.

## Higgsfield cinematics

The game looks for five optional files in `public/assets/higgsfield/`. Whatever is missing is replaced by a live shader or an in-engine camera move, so it always works.

| Slot | Where it appears |
| --- | --- |
| `intro` | Letterboxed cutscene before the countdown |
| `victory` | Letterboxed cutscene over the slow-motion finish |
| `billboard` | LED wall at the end of the main straight (shows live standings otherwise) |
| `monolith` | 96 m hologram in the harbour |
| `skyline` | Horizon behind the far shore |

**By hand:** use the prompts in [HIGGSFIELD_PROMPTS.md](HIGGSFIELD_PROMPTS.md), then register each file:

```bash
npm run assets -- --register intro=~/Downloads/clip.mp4
```

**With an API key:** copy `.env.example` to `.env`, fill in the key, and run `npm run assets`. This spends Higgsfield credits. Add `-- --dry-run` to see the requests without sending them.

New files show up on the next page load. No rebuild needed.

## Development

```bash
npm run dev
```

Same port, with hot reload. `npm test` runs the simulation and network tests, `npm run typecheck` checks types.

| Variable | Default | |
| --- | --- | --- |
| `PORT` | 3000 | |
| `ROUND_SECONDS` | 180 | Handy for testing the finish |
| `INTRO_SECONDS` | 7 | |

### How it fits together

- `shared/`: track, car physics and wire format. The same code runs on both sides.
- `server/`: Express and Socket.io on one HTTP server bound to `0.0.0.0`. The simulation is authoritative at 60 Hz and sends binary snapshots at 30 Hz.
- `client/`: Three.js renderer, WebAudio synthesis and UI. Every texture, model and sound is generated in code.

Clients send inputs, never positions. Each client applies its own input at once. When a snapshot arrives it rewinds to the server state, replays the inputs the server has not seen yet, and blends any difference away. If someone's connection drops, a bot drives their car until they are back.
