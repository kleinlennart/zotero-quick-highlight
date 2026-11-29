# Quick Highlight for Zotero

A Zotero 10 plugin for faster PDF highlighting. Text selections snap to whole words, and one key turns the selection into a highlight. You don't have to aim for the exact first and last letter, and you don't have to click through the color popup.

- **Snap to whole words.** Dragging over PDF text always selects whole words, so you don't have to land on the exact first and last letters. Shift-click to extend a selection, double-click and triple-click all still work as usual.
- **One key to highlight.** Select text, then press a key:

| Key           | With text selected                                                                                               | With nothing selected                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `H`           | Highlight in the color shown in the toolbar color picker                                                         | Toggle the highlight tool on/off         |
| `Shift+H`     | Underline in the toolbar color                                                                                   | Toggle the underline tool on/off         |
| `1`–`8`       | Highlight in that color (yellow, red, green, blue, purple, magenta, orange, gray), and make it the toolbar color | Zotero default (recolor the active tool) |
| `Shift+1`–`8` | Underline in that color                                                                                          | Zotero default                           |

The fastest way to work: press `H` once to turn on the highlight tool. Every drag then becomes a word-snapped highlight. Press `H` again to turn it off.

Works in the PDF reader, including split view and Reading Mode. EPUBs and web snapshots use a different reader view and aren't supported yet.

## Install

1. Download `quick-highlight-<version>.xpi` from the [latest release](https://github.com/kleinlennart/zotero-quick-highlight/releases/latest). If Firefox tries to install it, right-click the link and choose **Save Link As…** instead.
2. In Zotero, go to **Tools → Plugins → ⚙ → Install Plugin From File…** and choose the `.xpi`.
3. PDFs that were already open start using it within about a second. You don't need to restart.

Zotero updates the plugin automatically when a new release comes out.

Requires Zotero 10. It was tested on Zotero 10.0.9 on macOS.

To build it yourself, run `./build.sh`. It writes the `.xpi` and `updates.json` to `dist/`.

## Settings

To change these, use Zotero **Settings → Advanced → Config Editor**:

| Pref                                    | Default |                                     |
| --------------------------------------- | ------- | ----------------------------------- |
| `extensions.quickhighlight.snapToWords` | `true`  | Snap drag selections to whole words |
| `extensions.quickhighlight.shortcuts`   | `true`  | Turn on the H / 1–8 keys            |

## How it works / caveats

Zotero's public plugin API for the reader (`Zotero.Reader.registerEventListener`) only lets plugins add UI. It can't change how selection or keys behave, so this plugin uses private reader internals in two places:

- **Word snapping.** The reader already has a word-wise selection mode, which it uses for double-click-drag. Once a normal drag has moved more than a few pixels, the plugin switches the drag into that mode. A plain click therefore never highlights a word by accident.
- **Word snapping in Reading Mode.** Reading Mode shows the PDF as reflowed HTML text with the browser's normal selection, and it has no word mode. When you release a drag, the plugin moves both ends of the selection out to whole words. Zotero then shows the color popup or creates the highlight as usual.
- **Keys.** The plugin wraps the view's key forwarding (`_onKeyDown` in the PDF view, `onKeyDown` in Reading Mode), so it sees `H` and the digits before Zotero's own handlers do. In Zotero, plain `H` toggles the hand tool; this plugin takes that key over.

Every internal the plugin relies on is checked for first. If a Zotero update changes one, the plugin does nothing and the reader behaves as stock Zotero. It was written against Zotero 10.0.9. Disabling the plugin removes all of its hooks from open readers.

## License

[AGPL-3.0](LICENSE), the same license as Zotero.

## Prior work

Zotero users have asked for this on the forums, for example in [Keyboard shortcuts for highlighting by color](https://forums.zotero.org/discussion/116962/keyboard-shortcuts-for-highlighting-by-color) and [Pressing highlight/underline shortcut after selecting text](https://forums.zotero.org/discussion/107244/zotero-7-pressing-highlight-underline-shortcut-after-selecting-text). Related plugins:

- [zotero-onekey-annotations](https://github.com/Molaison/zotero-onekey-annotations): Q/W/E/R/T/Y/G/F keys per color.
- [zotero-color-shortcuts](https://github.com/manu-gibst/zotero-color-shortcuts): Cmd/Ctrl+Shift+1–8.
- [Zotero Vim Plus](https://github.com/ZorroStardust/zotero-vim-plus): keyboard-only selection and annotation.
- None of these snap mouse selections to whole words.
