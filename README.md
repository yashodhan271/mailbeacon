# MailBeacon — free email tracking for Gmail

**See when someone opens the email you sent.** **Completely free**, no sign-up, no limits, and no "Sent with…" line added to your emails.

![The tick turns blue and a notification pops up the moment the email is opened](docs/demo.gif)

## What you get

- **Blue ticks, like WhatsApp.** In your Gmail list:
  - ✓ sending
  - grey ✓✓ delivered
  - blue ✓✓ opened
- **A pop-up notification** the moment your email is opened ("Jane opened 'Proposal'").
- **Only real opens.** Your own views of your email are ignored.
- **Reminders.** "Remind me if not opened in 2 days."
- **Insights.** Which days and hours people read your emails, so you know the best time to send.
- **Private.** Your subjects, recipients and history stay on your own computer.

Works in **Google Chrome, Microsoft Edge, Brave** and other Chromium browsers.
Gmail is fully supported. Outlook on the web works too if Outlook's language is English.

## Install (about 2 minutes)

MailBeacon isn't in the Chrome Web Store yet, so you add it by hand. It's easy:

1. **Download it.** On this page, click the green **Code** button → **Download ZIP**.
2. **Unzip it.** Right-click the downloaded file → **Extract All**. You get a folder called `mailbeacon-main`.
3. **Open your browser's extensions page.** Type this in the address bar and press Enter:
   - Chrome / Brave: `chrome://extensions`
   - Edge: `edge://extensions`
4. **Turn on "Developer mode".** It's a switch at the top right in Chrome, or on the left side in Edge.
5. **Click "Load unpacked"** and choose the **`extension`** folder inside `mailbeacon-main`.
6. **Refresh Gmail** (or open it). Done!

Optional: click the puzzle-piece icon in the toolbar and **pin** MailBeacon so it's always visible.

> ⚠️ Don't delete or move the `mailbeacon-main` folder afterwards. The browser runs MailBeacon from it.

## How to use it

1. Write an email in Gmail as usual. Next to the **Send** button there's a new **✓✓** button. Tracking is **on** by default. Click it to turn tracking off for one email or to set a reminder.
2. Click **Send**.
3. Look at your **Sent** folder. Your email shows a grey ✓✓, which turns **blue** when it's opened, and you get a notification.
4. Click the MailBeacon icon in the toolbar to see your recent emails, or click **Open dashboard** to see everything.

### Testing it yourself

Send an email to **another email address of yours** and open it there: on your phone, or in another Gmail account.
Opening it from your **own sending account** won't count. That's on purpose: MailBeacon knows it's you.

## Something not working?

- **No ✓✓ button next to Send?** Refresh the Gmail page.
- **No notification?** Make sure your computer allows notifications from your browser:
  - Windows: **Settings → System → Notifications**. Your browser must be on, and **Do not disturb / Focus** must be off.
  - Mac: **System Settings → Notifications**.
- **Still stuck?** Open the MailBeacon dashboard → **Settings** → **Troubleshooting**. It can send a test notification and check your last email.

## Updating to a new version

1. Download the new ZIP and replace your old `mailbeacon-main` folder with it.
2. Open the extensions page and click the **reload** (↻) button on MailBeacon.

Your history is kept.

## Good to know

- Your browser needs to be open at least once every 12 hours to collect opens.
- If the person blocks images in their email app, their open can't be seen. This is true for every email tracker.
- If you send to several people, an open tells you that *someone* opened it.
- Your history lives in this browser only. Use **Export CSV** in the dashboard to back it up.

![Dashboard](docs/screenshots/dashboard.png)

<p float="left">
  <img src="docs/screenshots/insights.png" width="68%" alt="Insights">
  <img src="docs/screenshots/popup.png" width="28%" alt="Popup">
</p>

*(Screenshots use demo data.)*

## For developers

- `extension/`: the browser extension (Manifest V3, no build step).
- `server/`: an optional self-hosted server (Cloudflare Worker + D1). It adds link-click tracking and filters Apple Mail and security-scanner preloads.
  - To set it up: `cd server && npm install && npm run setup`.
  - Then paste the printed URL and key into **Settings → Own server**.
  - To run the tests: `npm test`.

## Author

Created by **[Yashodhan Advankar](https://www.linkedin.com/in/yashodhan-advankar/)**. Connect on LinkedIn!

## License

MIT, free to use and share.
