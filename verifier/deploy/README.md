# Hosting the verifier on mainnet

The verifier runs on a small Linux server, listens only on `127.0.0.1`, and
reaches the internet through a Cloudflare Tunnel at `https://verify.cryescrow.com`.
No ports are open except SSH, and Cloudflare handles HTTPS.

What you need:
- an Ubuntu 24.04 server (1 vCPU, 1 GB RAM is enough; e.g. Hetzner CX22 or a $6 DigitalOcean droplet)
- `cryescrow.com` on Cloudflare
- a second Helius API key for the server
- `verifier/.keys/verifier-mainnet.json` from your Windows machine

## 1. Prepare the server

SSH in as root and run:

```sh
apt update && apt upgrade -y
ufw allow OpenSSH && ufw --force enable
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs git
adduser --disabled-password --gecos "" cry
```

## 2. Install the verifier

```sh
su - cry
git clone --branch release/mainnet https://github.com/jtbourget/CryEscrow.git
cd CryEscrow/verifier
npm ci --omit=dev
mkdir -p data .keys && chmod 700 .keys
cp deploy/mainnet.env.example .env
nano .env        # set RPC_URL to the server's Helius key, add X / YouTube keys
exit
```

## 3. Copy the signing key

From PowerShell on Windows, in the repo folder:

```powershell
scp verifier\.keys\verifier-mainnet.json root@SERVER_IP:/home/cry/CryEscrow/verifier/.keys/
```

Then on the server, as root:

```sh
chown cry:cry /home/cry/CryEscrow/verifier/.keys/verifier-mainnet.json
chmod 600 /home/cry/CryEscrow/verifier/.keys/verifier-mainnet.json
```

## 4. Run it as a service

```sh
cp /home/cry/CryEscrow/verifier/deploy/cry-verifier.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cry-verifier
journalctl -u cry-verifier -f      # Ctrl+C to stop watching
curl -s http://127.0.0.1:8787/health
```

`/health` must show `"cluster":"mainnet-beta"` and
`"signer":"51vcyEn39q9gKfFdbSgLeaGFNfbhgm9giMRmw89dqPCG"`.

## 5. Connect the Cloudflare Tunnel

1. Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared.
   Name it `cry-verifier`.
2. Choose Debian / 64-bit and run the install command it shows on the server, as root
   (it ends in `cloudflared service install <token>`).
3. Add a public hostname: subdomain `verify`, domain `cryescrow.com`,
   service type `HTTP`, URL `localhost:8787`. Save.
4. Check it from anywhere: `curl https://verify.cryescrow.com/health`

## 6. Point the website at it

In Cloudflare Pages → the site → Settings → Environment variables (Production), add
`VITE_VERIFIER_URL=https://verify.cryescrow.com`, and redeploy.

If the site also answers on `www.cryescrow.com`, add a redirect from `www` to
`cryescrow.com`. The verifier allows only one origin (`ALLOWED_ORIGIN`).

## 7. Run the keeper

The keeper releases expired deals, refunds no-shows, and runs dispute draws, tallies and
payouts. It signs as `8ZrrrAPNVPXGWXJTUnsBm8VkLXwywKbsoY6193Atw1ta`; keep about 0.5 SOL there
for fees. It needs `solana/deployments/mainnet-beta.json`, which exists only after the
program is initialized and that commit is pulled.

As `cry`:

```sh
cd ~/CryEscrow && git pull
cd solana && npm ci --omit=dev
mkdir -p .keys && chmod 700 .keys
cp ../verifier/deploy/keeper.env.example .env
nano .env        # set RPC_URL to the server's Helius key
```

From PowerShell on Windows, copy the keeper keypair (the file for `8Zrr…`):

```powershell
scp PATH\TO\keeper.json root@SERVER_IP:/home/cry/CryEscrow/solana/.keys/keeper.json
```

Then as root:

```sh
chown cry:cry /home/cry/CryEscrow/solana/.keys/keeper.json
chmod 600 /home/cry/CryEscrow/solana/.keys/keeper.json
cp /home/cry/CryEscrow/verifier/deploy/cry-keeper.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cry-keeper
journalctl -u cry-keeper -f      # first line: "keeper 8Zrrr… on mainnet-beta"
```

## 8. Telegram alerts for reviewers (optional)

The keeper can post to a reviewers' Telegram group when a dispute opens, when a panel is
drawn (with the voting deadlines), 6 hours before the vote deadline if votes are missing,
when reveals open, and when there's a ruling. The group message never says who was drawn.

1. In Telegram, message **@BotFather** → `/newbot` → pick a name. Copy the token it gives you.
2. Add the bot to your reviewers' group. Send any message in the group, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy the group's
   `"chat":{"id":-100…}` number.
3. On the server, as `cry`:
   ```sh
   mkdir -p ~/CryEscrow/solana/data
   nano ~/CryEscrow/solana/.env     # set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
   ```
4. As root: `cp /home/cry/CryEscrow/verifier/deploy/cry-keeper.service /etc/systemd/system/ && systemctl daemon-reload && systemctl restart cry-keeper`.
   The first log line ends in `· Telegram alerts on`. Disputes that already exist are marked as
   seen on the first run, so they don't all alert at once.

**Private messages to drawn reviewers (optional):** each reviewer presses **Start** on the bot,
you get their chat id from `getUpdates` (the `"from":{"id":…}` number), and you list them in
`~/CryEscrow/solana/data/reviewer-telegram.json`:

```json
{ "WALLET_ADDRESS_1": "123456789", "WALLET_ADDRESS_2": "987654321" }
```

The keeper reads this file on every alert, so no restart is needed after editing it.

## Updating

```sh
su - cry -c "cd CryEscrow && git pull && cd verifier && npm ci --omit=dev && cd ../solana && npm ci --omit=dev"
systemctl restart cry-verifier cry-keeper
```

## Backups

- `verifier/.keys/verifier-mainnet.json`: keep an offline copy. If it's lost, a new key
  means a new `VITE_VERIFIER_PUBKEY` and old reports no longer verify in the app.
- `solana/.keys/keeper.json`: keep an offline copy too. If it's lost, the multisig must
  set a new keeper key.
- `verifier/data/`: holds the signed reports. Back it up regularly, e.g. with your host's snapshots.
