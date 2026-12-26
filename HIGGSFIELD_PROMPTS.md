# Higgsfield prompts

Copy-paste prompts for every cinematic slot in Midnight Apex, matched to the in-game palette. The game runs without any of these: an empty slot shows a live shader or an in-engine camera move instead.

This file is generated from `scripts/higgsfield-shots.json`. Edit that file, then run `npm run assets -- --prompts`.

## Getting a clip into the game

1. In Higgsfield, choose a text-to-video model, set the aspect ratio, length and resolution shown for the shot, and pick the camera move by name.
2. Paste the prompt. Turn generated audio off: the game makes its own sound.
3. Download the result and register it, using the slot name:

```bash
npm run assets -- --register intro=~/Downloads/clip.mp4
```

4. Reload the page. The running server picks the file up without a rebuild.

With an API key in `.env` (see `.env.example`), `npm run assets` does all of this for every empty slot. It spends Higgsfield credits; add `-- --dry-run` to see the requests first.

## Palette

| Role | Colour |
| --- | --- |
| Street lamps | sodium amber `#FFC27D` |
| Horizon afterglow | ember `#FF9B62` |
| Sky and shadow | slate `#434E5B` down to `#0A0C0F` |
| Headlights, nitro | ice `#E4F3FF` |
| Tail lights, start lamps | signal red `#FF4530` |

## Intro cutscene

Slot `intro`, video, 21:9, 1080p, 6 seconds

- **Camera move:** *FPV Drone*, then *Crash Zoom*, then *Low-Angle Dolly*
- **Lens:** 24mm anamorphic, T2.8, 180-degree shutter
- **Why it is framed this way:** The last second must hold a steady, centred view from behind one car: that is exactly where the live chase camera is waiting when the clip fades out.

```text
FPV drone shot racing low over black harbour water toward the city, lifts over a concrete barrier and threads under a steel start gantry hung with five red lamps. Crash zoom down onto a grid of idling sports cars, steam and exhaust lifting off wet asphalt, rain crossing the headlight beams. The camera swings around the last car and settles into a low-angle dolly directly behind it, centred on its thin red tail light, 60 cm off the ground, looking down the straight. Camera: FPV Drone, then Crash Zoom, then Low-Angle Dolly. Lens: 24mm anamorphic, T2.8, 180-degree shutter. Photoreal cinematic night street race at a storm-soaked harbour circuit called Blackwater. Blue-hour sky almost gone to slate, a thin ember-orange afterglow on the horizon over the water, sodium-amber street lamps, ice-white headlights, thin signal-red tail lights. Rain-wet black asphalt with long vertical light streaks, weathered concrete barriers with a glowing LED strip along the top. Low, wide, unbranded sports cars in near-black paint beaded with rain. Shot on ARRI Alexa 35, anamorphic lenses, natural film grain, restrained contrast, deep but readable blacks. No text, no logos, no watermark, no people's faces, no daylight, no neon pink or purple, no cartoon or video-game look.
```

## Victory cutscene

Slot `victory`, video, 21:9, 1080p, 5 seconds

- **Camera move:** *Bullet Time*, then *Low-Angle Dolly*
- **Lens:** 40mm anamorphic, T2, overcranked 120 fps
- **Why it is framed this way:** Ends low at the front three-quarter, which is where the live slow-motion orbit finishes.

```text
Bullet time orbit around a near-black sports car crossing the finish line at speed, frozen crown of spray hanging off all four tyres, individual raindrops suspended and lit amber from behind, orange sparks trailing from the floor. Time creeps forward as the camera sinks into a low-angle dolly at bumper height and drifts to the front three-quarter of the car, headlights flaring softly across the lens. Camera: Bullet Time, then Low-Angle Dolly. Lens: 40mm anamorphic, T2, overcranked 120 fps. Photoreal cinematic night street race at a storm-soaked harbour circuit called Blackwater. Blue-hour sky almost gone to slate, a thin ember-orange afterglow on the horizon over the water, sodium-amber street lamps, ice-white headlights, thin signal-red tail lights. Rain-wet black asphalt with long vertical light streaks, weathered concrete barriers with a glowing LED strip along the top. Low, wide, unbranded sports cars in near-black paint beaded with rain. Shot on ARRI Alexa 35, anamorphic lenses, natural film grain, restrained contrast, deep but readable blacks. No text, no logos, no watermark, no people's faces, no daylight, no neon pink or purple, no cartoon or video-game look.
```

## LED wall at the end of the main straight

Slot `billboard`, video, 21:9, 720p, 6 seconds

- **Camera move:** *FPV Drone*, then *Whip Pan*
- **Lens:** 18mm spherical, T4
- **Why it is framed this way:** Plays in-world on a 2.37:1 LED wall seen at speed, so it needs one big readable shape and a clean loop.

```text
Side-on tracking shot at wheel height beside a near-black race car at 300 km/h through a rain-wet tunnel, white ceiling lights strobing across the bodywork, wheels blurred, orange sparks from the floor. Constant speed and constant framing from first frame to last so it loops without a visible cut. Camera: FPV Drone, then Whip Pan. Lens: 18mm spherical, T4. Photoreal cinematic night street race at a storm-soaked harbour circuit called Blackwater. Blue-hour sky almost gone to slate, a thin ember-orange afterglow on the horizon over the water, sodium-amber street lamps, ice-white headlights, thin signal-red tail lights. Rain-wet black asphalt with long vertical light streaks, weathered concrete barriers with a glowing LED strip along the top. Low, wide, unbranded sports cars in near-black paint beaded with rain. Shot on ARRI Alexa 35, anamorphic lenses, natural film grain, restrained contrast, deep but readable blacks. No text, no logos, no watermark, no people's faces, no daylight, no neon pink or purple, no cartoon or video-game look.
```

## 96 m hologram over the harbour

Slot `monolith`, video, 9:16, 720p, 6 seconds

- **Camera move:** *360 Orbit*
- **Lens:** 85mm spherical, T5.6, locked height
- **Why it is framed this way:** Blended additively, so pure black becomes transparent. Anything brighter than black in the background will show as a grey box.

```text
A tall translucent hologram of a sports car standing on its tail and rotating slowly about the vertical axis, drawn in fine amber wireframe with ice-blue scan rings travelling upward, on a pure black background. Steady 360 orbit at constant speed, loops without a visible cut. Nothing else in frame. Camera: 360 Orbit. Lens: 85mm spherical, T5.6, locked height. Crisp emissive line work with a soft halo, fine film grain, true black everywhere else. No text, no logos, no watermark, no people's faces, no daylight, no neon pink or purple, no cartoon or video-game look.
```

## Horizon vista behind the far shore

Slot `skyline`, image, 21:9, 2k

- **Camera move:** *Static*
- **Lens:** 35mm spherical, T8, tripod
- **Why it is framed this way:** The top and both sides fade into the procedural sky, so keep them dark and uneventful.

```text
Wide static vista across a black harbour at the end of blue hour: distant container cranes and a low skyline in silhouette, one narrow band of ember-orange afterglow along the horizon, heavy slate storm cloud above, soft curtains of rain far out over the water. Horizon level at the lower third, empty dark sky in the top quarter. Camera: Static. Lens: 35mm spherical, T8, tripod. Photoreal matte-plate realism, natural film grain, restrained contrast, sparse sodium-amber lamps and a few red aircraft-warning lights in the far distance. No vehicles, no road, no foreground. No text, no logos, no watermark, no people's faces, no daylight, no neon pink or purple, no cartoon or video-game look.
```
