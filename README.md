# POCUS Passport app

Installable app for your electronic EMUGS POCUS Passport. Your data stays in your own Google Sheet and Drive;
this app only stores your connection link and any unsent entries on your phone.

## Put it online (GitHub Pages, free, about 10 minutes, on a computer)
1. Sign in at https://github.com (create a free account if needed).
2. Click **+ > New repository**. Name: `pocus-passport`. Choose **Public**. Click **Create repository**.
3. Click **uploading an existing file**. Drag in everything from this folder: `index.html`, `app.js`, `sw.js`,
   `manifest.webmanifest` and all the icon .png files. Click **Commit changes**.
4. Go to **Settings > Pages**. Under *Build and deployment*, Source: **Deploy from a branch**, Branch: **main**, folder **/(root)**. Save.
5. After a minute or two your app is at `https://YOUR-USERNAME.github.io/pocus-passport/`.

## Connect and install
1. In your Google Sheet, put that address in **App URL** on the *Approval Settings* tab.
2. Menu **POCUS Passport > Check setup / show my portal link**. Copy the **one-tap app connect link**.
3. Send it to yourself (e.g. WhatsApp/email to self) and open it **on your phone**.
4. Install: Android (Chrome) menu **Install app**; iPhone (Safari) **Share > Add to Home Screen**.

## Notes
- The repository is public but contains only the app's code, no patient data or keys.
- Offline: entries saved without signal wait on the phone ("1 waiting") and send automatically when you're back online.
- Updating the app later: upload the changed files to the same repository; the app refreshes itself on next open.
