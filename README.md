# Midnight — Dark Mode for Any Website

A Chrome extension (Manifest V3) that automatically detects whether a page needs dark mode. Light pages are darkened, and pages that are already dark are left untouched.

## Install
1. Download or clone this repo.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the project folder.

## Manual control
Detection is automatic, but you can override it any time from the extension popup (click the Midnight icon in the toolbar):

- **Per-site mode:** choose **Auto**, **Always dark** or **Off** for the current site. Use *Always dark* if a light page was wrongly detected as dark, and *Off* if you don't want a site changed.
- **Fine-tune:** adjust brightness, contrast, warmth and grayscale with the sliders.
- **Global switch:** the toggle at the top turns the extension on or off everywhere.
- **Shortcut:** `Alt+Shift+D` toggles the current site (change it at `chrome://extensions/shortcuts`).
- **Reset:** the *Reset* button restores the default look.

## Known limitations
- Doesn't work on `chrome://` pages, the Chrome Web Store, or the built-in PDF viewer.
- Native dropdowns and OS-drawn menus can't be darkened.
