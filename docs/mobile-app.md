# Mobile app (MyMu)

Use this server from the MyMu app on your phone, from anywhere, without opening
a port, setting up a VPN or typing an address.

## Install

You need Node.js 22 or newer and Git.

```
git clone https://github.com/OverDriveGain/claudecodeui.git
cd claudecodeui
npm install
npm start
```

The web UI is at `http://localhost:3001`. Get the MyMu app from the App Store or
Google Play.

## Pair your phone

1. Start the server. The first time it asks `Use MyMu on your phone? (Y/n)` and
   prints a QR code in the terminal.
2. Open MyMu on your phone and tap the QR icon on the sign-in screen (later:
   account switcher → Add account), then scan the code.
3. The app asks "Connect to <this computer>?" — tap Connect. Done.

Later, get a new code from **Settings → Mobile app**, or in the server folder with
`npm run pair` (`cloudcli pair` when the server is installed as a global command).
A code works once, for five minutes.

Tutorial, videos and diagrams: [mymultibrain.app](https://mymultibrain.app).

## What happens

```mermaid
flowchart LR
  C["Your computer<br/>this server"] -- connects out --> R(["Relay<br/>cannot read"])
  P["Your phone<br/>MyMu app"] -- connects out --> R
  C <-. "end-to-end encrypted" .-> P
```

The server opens one outbound connection to a relay. The phone connects to the
same relay. Everything between the phone and this server is end-to-end
encrypted with keys that only the two of them hold: the relay passes sealed
bytes and cannot read chats, files or notification text. Nothing listens for
incoming connections on your computer.

A paired phone acts as the user who showed it the code. It reaches the same API
as the web UI except: no sign-in or registration, no pairing or relay settings,
no terminal, no web pages.

## Managing phones

**Settings → Mobile app** lists paired phones (name, platform, last seen,
notifications on or off). **Revoke** cuts a phone off within seconds.
Administrators can switch phone access off for the whole server; pairings are
kept and work again when it is switched back on.

## Relay

The server needs to know a relay: its address and its fingerprint. A release
that ships with the hosted MyMu relay has both built in and asks the question
above on first start; without them it stays quiet until you set them. To use
your own relay
(the `relay/` package of the MyMu repository; see its README), set the address and the
relay's fingerprint in Settings → Mobile app (administrators), or start the
server with:

```
MYMU_RELAY_HOST=relay.example.com MYMU_RELAY_PIN=<fingerprint> cloudcli
```

`MYMU_RELAY=0` keeps phone access off without asking.

## Files

- `mymu-relay.key` next to the database: this computer's key (mode 600). Delete
  it to make every paired phone invalid.
- Code: `server/modules/relay/`. The protocol files in
  `server/modules/relay/protocol/` are shared with the relay; do not edit them
  here.
