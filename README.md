# Viewer of Things

A small installable web app (PWA) for viewing **STL** and **3MF** 3D-printing files on a phone or computer. Works offline once installed; files never leave your device.

## Features
- Open STL (binary and text) and 3MF (multiple objects and colours, including Bambu Studio / Orca Slicer project files)
- Rotate / zoom / pan with touch or mouse
- Size readout in mm and triangle count
- Tap a part to hide it (tap another to swap, tap empty space to show all) — handy for looking inside assemblies
- File panel: add folders, browse them as a tree with preview thumbnails (Android app, desktop Chrome/Edge)
- Wireframe, grid and colour toggles
- Drag & drop on desktop

## Opening files from other apps
- **Android – "Share"**: in your file manager, tap *Share* on an `.stl`/`.3mf` and pick **Viewer of Things**. This works on any recent Chrome once the app is installed.
- **"Open with"**: the app registers itself as a handler for `.stl` and `.3mf`. This works on desktop Chrome/Edge, and on Android in Chrome versions that support file handling for installed apps.

## Hosting
It's a static site with no build step. To publish on GitHub Pages: repo **Settings → Pages → Deploy from a branch**, choose the branch and `/ (root)`. Then open the Pages URL in Chrome on Android and choose **Install app** (or *Add to Home screen*).

To try it locally: `python3 -m http.server` and open http://localhost:8000.

When you change any file, bump `VERSION` in `sw.js` so installed copies pick up the update.

## Third-party
`vendor/three/` is [three.js](https://threejs.org) r170 (MIT licence), bundled so the app works offline.

## Android app
`android/` wraps the same web app in a small native app (WebView, files bundled, works offline). Unlike the web app it always appears under **Open with** and **Share** for STL/3MF files.

Build: install the Android SDK (platform 35), set `sdk.dir` in `android/local.properties`, then `cd android && ./gradlew assembleRelease`. Without a `keystore.properties` the release APK is unsigned; add one (storeFile, storePassword, keyAlias, keyPassword) to sign it. Use the same key for every build, or Android will refuse to update an installed copy.
