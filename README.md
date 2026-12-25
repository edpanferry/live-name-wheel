# Names on Wheel

A free live wheel of names. Everyone joins from their own phone, their name lands on the wheel, and everyone sees the same spin.

**Try it:** https://namesonwheel.appsbyedpanferry.duckdns.org/

![Names on Wheel](public/share.png)

## What it does

- **Players on the wheel:** names appear when people join and drop off when they leave, or the host types them by hand and accepts or ignores players who ask to join. Each name can appear up to 20 times, with equal chances.
- **Prizes on the wheel:** one recorded spin per device, or more if the host allows it, with a counter for how many times each prize appears. The host can pick a grand prize that sets off confetti on every screen, mark prizes that give another spin, or let players keep only one prize: keep it, or give it up to spin again.
- **Separate games:** each has its own code, players' link, QR code and private host link, with an optional host password.
- **Star ratings** from real visitors, one per browser. The app asks in a small pop-up after a spin, and the app list shows the score.
- **No player maximum**, unless the host sets a limit. Tested with 2,000 simulated players.
- **End a game:** the host can delete a game and everything in it. A game with a password asks for it again.
- **Join by camera:** scan a game's QR code from the main page. Pictures stay on the device.
- **Full screen wheel** for projectors and shared screens.
- **Spin length:** the host picks 2 to 30 seconds.
- **Optional end time, with a live countdown:** after it, nobody can join or spin. Results are kept, and the host can reopen the game.
- **Live chat and emoji reactions**, both rate limited.
- **Optional GCash numbers** for sending prizes, off unless the host turns them on. Only the host sees them, and each number works on one device per game.

## Run it

Needs Node.js 20 or newer, or 22.13 or newer to use the database. There is nothing to install.

```sh
node server.js
```

Then open http://localhost:3000.

| Setting | What it does |
|---|---|
| `PORT` | Port to listen on (3000 if not set) |
| `DB_FILE` | Path of a SQLite file. Without it, games live in memory and end when the server stops |
| `LIVE=poll` | Pages ask for updates instead of holding a connection open, for shared hosting |
| `HOST_KEY` | Secret that signs host links and device tokens. Created in `.host-key` if not set |
| `NUMBER_KEY` | 64 hex characters that encrypt GCash numbers. Created in `.number-key` if not set |

Keep `.host-key`, `.number-key` and the database private, and back up both keys. Changing the host key breaks existing host links, and losing the number key makes saved numbers unreadable.

## How GCash numbers are protected

- They are sent only to the host's page, and the server checks every host action.
- They are encrypted in the database with AES-256-GCM.
- They are deleted 7 days after the spin. If your host puts the app to sleep, run `node forget-numbers.js path/to/wheel.db` once a day with cron.

## Files

- `server.js`: the whole server, with no dependencies
- `public/`: the page, icons and share image
- `forget-numbers.js`: daily deletion of old numbers
- `home/`: the page at https://appsbyedpanferry.duckdns.org/

Made by [Ferry Edpan](https://edpanferry.com/).
