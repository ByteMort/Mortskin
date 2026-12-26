# Mortskin

Opens League of Legends skin mods in the browser, shows them in 3D, and lets you edit, check, repair and package them as `.fantome`.
The interface is available in English, Turkish and Russian. *[Türkçe anlatım](README.tr.md)*

![Library](docs/screenshots/en/library.png)

## Start

Double-click `start.cmd`. The page opens at `http://localhost:8123`; nothing has to be installed. The server can only be reached
from this computer, and the page never connects to the internet. Choose the language in the top right corner.

The app does not write to the game folder and does not load mods into the game.

## The window

| Area | What it does |
| --- | --- |
| Top bar | Name of the open skin, **Close**, **Save to library**, **Download .fantome**, language |
| Left | Choose a skin: your **Library** or the **Game skins** of a champion |
| Middle | The 3D view. Drag to turn, use the wheel to zoom, right-drag to move |
| Right | What the open skin consists of: **Textures**, **Effects**, **Sounds**, **Package** |

You can also drop `.fantome`, `.modpkg`, `.wad.client` and image files anywhere on the page.

## Make your first skin

1. In the game folder, open `Game\DATA\FINAL\Champions` and **copy** the champion's file (e.g. `Talon.wad.client`) to another folder. Do not rename it.
2. **Game skins → Choose WAD copy**, select the copy, then choose a skin from the list.
3. Change textures, effects or sounds on the right.
4. Under **Package**, enter a name and author and choose a cover.
5. **Save to library** to continue later, or **Download .fantome** to get the finished mod.

## Library

Your mods and the skins you saved. **Add mod** accepts `.fantome` and `.modpkg`. Search by name, author or description, or filter by
champion. The shield checks a mod (see [Check and repair](#check-and-repair)); the bin deletes it after a second click.

**Save to library** never overwrites a mod you downloaded: the first save makes a copy, later saves update that copy.
The files are kept in the browser's storage, so clearing the browser data also clears the library.

Some mods have no model of their own. The page then asks for a copy of the champion's `.wad.client` and shows the mod on top of it.

## Game skins

![Game skins](docs/screenshots/en/game.png)

Lists every skin in the WAD copy you choose. Skins have their internal names (`TalonSkin05`), because shop names are not in the file.
**Close** in the top bar closes the skin and its WAD.

## Textures

Select a material; the part flashes on the model. **Replace image** takes PNG, JPG, WebP, `.tex` and `.dds`. **Download PNG** saves the
texture so that you can edit it in another program. **Restore original** undoes the change. Under **Parts** you show or hide parts of the model;
this only affects the preview.

**Paint** opens the editor, with the texture on the left and the model following every change on the right:

![Texture editor](docs/screenshots/en/editor.png)

- **Color adjustment** changes the whole texture and leaves brush strokes alone.
- **Brush:** Alt + click picks a color, the wheel zooms, the right mouse button pans, `Ctrl+Z` / `Ctrl+Y` undo and redo.
- **Apply** keeps the result, **Cancel** discards it.

## Effects

![Effects](docs/screenshots/en/effects.png)

The particle effects of the skin. The colored squares show the main colors of each one. Select an effect to play it around the model.

- **Hue, saturation, brightness** change its colors; the preview follows while you drag.
- **Use these colors for all effects** applies the same setting to the whole skin.
- **Images:** click one to replace it. The color setting also applies to your image.
- **Restore this effect** or **Restore all effects** undoes the changes.

Skins often share effect files, for example chromas. The page says how many other skins change too.

## Sounds

![Sounds](docs/screenshots/en/sounds.png)

The sound events of the skin. ▶ plays one of the variants, as the game does. Click a row to see all variants; each one can be
played, replaced with your own file (WAV, MP3, OGG and others, up to 60 seconds) and downloaded.

Voice lines are in a separate file for each game language, such as `Talon.tr_TR.wad.client`. **Choose voice WAD copy** adds them.
Changed voice lines are only heard by players who use that language.

## Package

![Package](docs/screenshots/en/package.png)

Name, author, version, description and cover of the mod. **Use current view** makes the cover from the 3D view. From a game skin only the
files you changed are packed; a mod keeps all its other files.

## Below the 3D view

- **Animation:** choose one from the list, pause it, rewind it, or play it at 0.1× to 3×.
- **Center** brings the camera back to the model.
- **Compare** shows the original on the left and your version on the right:

  ![Compare](docs/screenshots/en/compare.png)
- **Light** adjusts brightness, shading and light direction. It only affects the preview.
- **Save image** downloads the view as a PNG with a transparent background.

## Check and repair

![Check](docs/screenshots/en/check.png)

Click the shield next to a mod in the library and choose an up-to-date copy of the champion's WAD. Each problem is marked as fixable
automatically, needing your approval, or not fixable. **Repair** first shows what will change, then writes a new file. The original mod is never
touched. Afterwards you can compare both versions side by side.

## Known limits

- Exported mods are read back and verified, but **not tested in the game**. This applies especially to changed effects and sounds.
- The effect preview is an approximation. Trails and beams are not shown (the page tells you how many), and custom shaders are not simulated.
  Parts that use them can look different in the game.
- Replaced sounds are stored uncompressed, so long files make the mod larger.
- The brush does not change transparency; paint on transparent areas is not visible on the model.
- In mods with several layers only the base layer is previewed. The others are kept when you export.
- The check looks at one champion WAD and cannot verify files in other WADs.

## Development

The page has no build step: `web/` is served as it is. `web/mortskin.wasm` is included; rebuild it after changing `wasm/`
(needs Rust and a linker, e.g. Visual C++ Build Tools):

```
rustup target add wasm32-unknown-unknown
cd wasm
cargo build --release --target wasm32-unknown-unknown
copy target\wasm32-unknown-unknown\release\mortskin.wasm ..\web\
```

Tests: set `SKIN_TEST_WADS` to a folder with WAD copies and `SKIN_TEST_MODS` to one with `.modpkg` files and unpacked mod WADs, then run
`cargo test --release`. Without them the tests that need real files are skipped.

To add a language, copy `web/locales/en.js`, translate it and register it in `web/i18n.js`. The design is described in [PLAN.md](PLAN.md) (Turkish).

## License

Free for everyone to use and to share unmodified. Changing the code or publishing modified versions is not allowed without permission.
Skins you make with Mortskin are yours. See [LICENSE](LICENSE).

## Third-party software

LeagueToolkit crates (Apache-2.0), ww2ogg (BSD-3-Clause), Three.js (MIT), fflate (MIT). The licence texts are in `web/vendor`.
Not affiliated with Riot Games; no game files are included.
