# Dotmination: where each version ships

Read this before changing Dotmination for any platform.

| Platform | Source | How it ships |
| --- | --- | --- |
| Web (vivido-design.com/dotmination/game/) | `game/` in this repo | Push to `master` (GitHub Pages) |
| Dev / staging | `game/dev/` in this repo | Same push; test here first, then copy to `game/` |
| Google Play app (`com.dotmination`) | TWA shell in `Projects/Vivido design/dotmination-twa` | Loads the live web URL, so it updates with every web push. Rebuild only for store-listing or manifest changes. |
| Discord Activity | the live web build (`game/modules/discord.js`) | Updates with the web push |
| itch.io | zip of `game/` in `Apps\WebXR\Dotmination-itch` | Rebuild the zip (keep a `-before-...` backup), then `butler push <zip> vivido-design/dotmination:html5 --userversion <build>` |
| DotminationVR + Quest app (`com.dotminationvr`) | `webxr/DotminationVR/` (separate A-Frame code) | Push; the Quest TWA loads the live VR URL |
| DotminationVR on itch.io | zip in `Apps\WebXR\DotminationVR-itch` (same files as the repo folder minus README and scripts) | Rebuild from git, keep a `-before-update` backup, `butler push DotminationVR.zip vivido-design/dotminationvr:html5 --userversion <stacks-version>` |

## Do not update the Cordova project

`Projects/Apps/Dotmination-v1/dotmination-v3` (and v1, v1-1, v2 and v4 next to it) is **legacy**.
It bundles its own copy of the game, but nothing ships from it any more: the Play listing
uses the same package id and is now served by the TWA, which loads the live web game.
Do not sync, rebuild or "bring it up to date" when the game changes. Only touch it if the
owner explicitly asks for a Cordova build.

## Keeping dev and live in step

`game/` and `game/dev/` must not drift apart. Work done straight in `game/` must also go into
`game/dev/`, and the other way round; in December 2026 they had diverged (Discord/online play
in live, Blitz in dev) and needed a three-way merge. Keep `manifest.json` separate: live
carries the store app id.
