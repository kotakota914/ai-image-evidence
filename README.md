# AI Image Evidence Check

**English** | [日本語](README.ja.md)

A Chrome extension that shows what an image file says about its own origin.
Right-click an image, and it lists the AI-generation evidence embedded in the file: Content Credentials (C2PA), IPTC "made with AI" labels, and the generation settings that tools like Stable Diffusion and ComfyUI write into their output.

It reads what is written in the file. It does not guess from the pixels, and it does not upload the image anywhere.

<p>
  <img src="docs/viewer-light-en.png" alt="Result page in light theme: AI-generation evidence found" width="410">
  <img src="docs/viewer-dark-ja.png" alt="Result page in dark theme, Japanese UI" width="410">
</p>

<sub>Screenshots show a sample image built for testing.</sub>

> **Unofficial.** This project is not affiliated with C2PA, the Content Authenticity Initiative, Adobe, IPTC, Google, or any image generator named below.

**Status:** v0.1.0, an early version. Not yet published on the Chrome Web Store. Install it from source (see below).

## Why not an "AI detector"?

Tools that look at the pixels and answer "87% AI" are convenient, but they are guesses. They get worse with every new image model, and a wrong answer can get a human artist accused of using AI.

This extension takes the other route. Many generators now label their own output, and that label is a fact you can read:

- OpenAI, Adobe, Microsoft, and others attach **Content Credentials (C2PA)**.
- Google and Meta write the **IPTC Digital Source Type** `trainedAlgorithmicMedia`.
- Stable Diffusion WebUI, ComfyUI, NovelAI, and InvokeAI save their **generation settings** in the file.

So the result is never a score. It is a list of what the file says, with the source of each item, and a plain statement of what that does and does not prove.

## What it reads

| Evidence | Read from | Shown as |
|---|---|---|
| Content Credentials action with source type `trainedAlgorithmicMedia` | JPEG `APP11`, PNG `caBX`, WebP `C2PA` | AI evidence |
| Content Credentials action with source type `compositeWithTrainedAlgorithmicMedia` | same | AI-assisted |
| IPTC Digital Source Type in XMP | JPEG `APP1`, PNG `iTXt`, WebP `XMP ` | AI evidence / AI-assisted |
| Credit line such as "Made with Google AI" | XMP `photoshop:Credit` | AI evidence |
| Stable Diffusion WebUI settings (AUTOMATIC1111, Forge, Fooocus) | PNG text `parameters`, EXIF `UserComment` | AI evidence |
| ComfyUI workflow | PNG text `prompt` / `workflow` | AI evidence |
| NovelAI and InvokeAI generation data | PNG text | AI evidence |
| A software field that names a generative AI tool | EXIF `Software`, XMP `CreatorTool`, PNG `Software`, C2PA claim generator | AI evidence |
| Other source types, camera make and model, other software, other text | all of the above | Info |

## What it cannot tell you

Read this before trusting any result.

- **"No embedded data" is the most common result, and it means nothing.** Many social networks and messaging apps strip metadata on upload, and a screenshot never has any. An AI-generated image with its data removed looks exactly like a photo with its data removed.
- **Embedded data can be forged.** Anyone can write `trainedAlgorithmicMedia` into a file, or delete it. The extension shows what the file claims.
- **Content Credentials signatures are not verified.** The extension reads the manifest but does not check the cryptographic signature. The result page links to the official verifier for that.
- **It never looks at the picture.** An AI image saved without metadata will not be flagged, no matter how obvious it looks.

## Install from source

1. Download this repository: click **Code → Download ZIP** and unzip it, or run `git clone https://github.com/kotakota914/ai-image-evidence.git`.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the repository folder (the one that contains `manifest.json`).

Requires Chrome 116 or later.

## Usage

**An image on a web page**

1. Right-click the image and choose **Check this image for AI evidence**.
2. A result page opens in the next tab.
3. If the image is on a site that does not let other sites read it, the page asks for permission to access that one site. Allow it, or save the image and drop the file on the page instead.

**A file on your computer**

1. Click the extension icon.
2. Drop the file on the page, or click **Choose a file**.

Use the original file when you can. Screenshots and copy and paste produce a new image without the embedded data.

## How it works

```mermaid
flowchart LR
  M["Right-click menu<br/>background.js"] -- "viewer.html?src=…" --> V
  F["Dropped or chosen file"] --> V["viewer.js"]
  V -- "bytes" --> A["lib/analyze.js"]
  A --> C["lib/formats.js<br/>PNG / JPEG / WebP, EXIF, XMP"]
  A --> J["lib/c2pa.js<br/>JUMBF boxes"]
  J --> B["lib/cbor.js"]
  A -- "findings" --> V
```

| File | Role |
|---|---|
| `manifest.json` | Declares the extension: name, permissions, and which file does what. |
| `background.js` | Service worker. Adds the right-click menu item and opens the result page. |
| `viewer.html` / `viewer.js` / `viewer.css` | The result page. Loads the image, runs the analysis, and renders the findings. |
| `lib/analyze.js` | Turns raw embedded data into findings and an overall result. |
| `lib/formats.js` | Splits PNG, JPEG, and WebP files into their chunks and reads text, EXIF, and XMP. |
| `lib/c2pa.js` | Reads the Content Credentials manifest store (nested JUMBF boxes). |
| `lib/cbor.js` | A small CBOR decoder for the data inside the manifest. |
| `_locales/` | UI text in English and Japanese. |
| `tests/` | Unit tests, with helpers that build test images byte by byte. |
| `e2e/run.mjs` | Loads the extension into a real Chrome and checks its behavior. |
| `tools/make_icons.py` | Regenerates the icons. Pure Python, no dependencies. |

## Design decisions

- **Evidence, not a verdict.** The four possible results are "AI evidence found", "AI-assisted editing evidence found", "no AI evidence in the embedded data", and "no embedded data". None of them says "this is real".
- **Parsers written from the specifications, with no dependencies.** The official C2PA library is large and compiled to WebAssembly. Reading the manifest (without verifying the signature) needs only a box parser and a CBOR decoder, about 300 lines, which keeps the whole extension reviewable.
- **Images are untrusted input.** Every length and offset is bounds-checked, nesting depth and decompressed size are capped, and CBOR maps are created without a prototype. The tests feed the parsers truncated files and random bytes.
- **Text from the image is never treated as HTML.** Findings are rendered with `textContent`. The browser test loads an image whose metadata contains a `<script>` tag and checks that it is shown as text.
- **No standing access to websites.** Fetching an image from a site that blocks cross-site reads needs a host permission. The extension asks for that one site, at the moment it is needed, instead of asking for all sites at install time.
- **No cookies, no referrer.** Images are fetched with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`, so the request does not carry your login. The cost is that images behind a login cannot be fetched; save them and drop the file.

## Permissions

| Permission | Why it is needed |
|---|---|
| `contextMenus` | Add "Check this image for AI evidence" to the right-click menu on images. |
| Optional access to a single site, requested when needed | Download an image from a site that does not allow cross-site reads. You approve each site, and you can remove it in the extension's settings. |

Nothing else. No access to tabs, history, or page content.

## Privacy

- Images are analyzed inside your browser and are never uploaded.
- The extension has no server, no analytics, and stores nothing.
- The only network request it makes is downloading the image you asked it to check, from the site that hosts it.

The full policy is in [PRIVACY.md](PRIVACY.md).

## Development

No install step. Everything uses what ships with Node.js (22 or later) and Python 3.

```bash
node --test
```

```bash
node e2e/run.mjs
```

The first command runs 51 unit tests. The second starts a headless Chrome with a throwaway profile, loads the extension through the DevTools protocol, and runs 27 checks against the real thing. It needs Google Chrome; set `CHROME_PATH` if it is not in the default macOS location.

What has been checked so far:

| Check | How |
|---|---|
| Parsers and analysis | 51 unit tests on images built byte by byte from the specifications: every evidence type in PNG, JPEG, and WebP, plus truncated files, random bytes, corrupt compression, and oversized lengths |
| Real files | C2PA sample JPEGs from the official `c2pa-rs` test fixtures: the manifest store is reassembled from multiple `APP11` segments and decoded. PNG and WebP samples with EXIF and XMP |
| Real browser | 27 checks in Chrome 158 with the extension loaded, run once with the Japanese UI and once with the English UI: menu registration, opening from the menu and the icon, each result type, error messages, the permission request, a file chosen from disk, and script injection through image metadata |
| Manual use | Loaded by a person as an unpacked extension through `chrome://extensions` in an everyday Chrome profile, and confirmed to work |

Not verified:

- **Clicking "Allow" in Chrome's permission dialog.** Automation cannot click it. The steps before it (the request appears) and after it (an allowed site is read) are each covered.
- **Output files from each real generator.** The generator formats are tested with files built from their documented layouts, not with files produced by the tools themselves.
- **A real WebP file carrying Content Credentials.** Only a synthetic one is tested.

To build a ZIP for the Chrome Web Store:

```bash
mkdir -p dist && zip -r dist/ai-image-evidence-0.1.0.zip manifest.json background.js viewer.html viewer.js viewer.css lib _locales icons
```

## Known limitations

- **PNG, JPEG, and WebP only.** AVIF, HEIC, and GIF are reported as unsupported.
- **Some metadata is not read:** NovelAI's hidden data in the alpha channel, IPTC-IIM blocks, extended XMP, ImageMagick raw profiles, and anything stored after the image data in a JPEG.
- **Images that need a login or a specific referrer cannot be fetched.** Save the image and drop the file.
- **Images that exist only inside a page** (`blob:` addresses) cannot be fetched either.
- **Site access stays granted** until you remove it in the extension's settings.

## Roadmap

- Verify Content Credentials signatures
- AVIF and HEIC support
- NovelAI hidden (alpha-channel) data
- Chrome Web Store release

## References

- [C2PA Technical Specification](https://c2pa.org/specifications/specifications/2.2/specs/C2PA_Specification.html)
- [IPTC Digital Source Type vocabulary](https://cv.iptc.org/newscodes/digitalsourcetype/)
- [ComfyUI workflow metadata](https://docs.comfy.org/development/api-development/workflow-metadata)
- [RFC 8949: CBOR](https://www.rfc-editor.org/rfc/rfc8949)

## License

[MIT](LICENSE)
