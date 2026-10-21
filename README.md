# LAN Scanner

A web UI for scanning documents from network printers/scanners (Canon, HP, Epson, Brother, ...)
using the eSCL / AirScan protocol. Runs on one machine in your network; other devices open it in a browser.

## Run

```
npm install
npm start
```

Open `http://<this-computer-ip>:<port>` from any device on the same network.
Allow Node.js through Windows Firewall (private networks) when prompted.

## Notes

- Only loopback and private-range IPs (10.x, 172.16-31.x, 192.168.x) can access the server.
  Do not port-forward it to the internet.
- Scanners are found via mDNS; if yours isn't listed, add it by IP.
- Scanned pages are stored in `data/` (git-ignored).
- The app must run on a machine inside the LAN. GitHub only hosts the source code;
  GitHub Pages cannot reach local scanners.
- Printer needs eSCL/AirScan enabled (default on most models made after ~2014).
