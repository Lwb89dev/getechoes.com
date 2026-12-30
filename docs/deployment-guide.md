# Echoes Web — Production & Staging Deployment Guide

Echoes Web is deployed as **four independent static sites** with zero permanent Node.js application server required.

## 1. Domain & DNS Configuration

Replace `<ROOT_DOMAIN>` with your chosen root domain (e.g. `echoes.lwb.one` for staging, or `echoes.<TLD>` for production):

| Record Type | Name | Target | Purpose |
|---|---|---|---|
| `A` / `AAAA` | `<ROOT_DOMAIN>` | `<VPS_IPv4>` / `<VPS_IPv6>` | Echoes Portal (`https://<ROOT_DOMAIN>`) |
| `CNAME` (or `A`/`AAAA`) | `calendar.<ROOT_DOMAIN>` | `<ROOT_DOMAIN>` | Echoes Calendar PWA (`https://calendar.<ROOT_DOMAIN>`) |
| `CNAME` (or `A`/`AAAA`) | `tasks.<ROOT_DOMAIN>` | `<ROOT_DOMAIN>` | Echoes Tasks PWA (`https://tasks.<ROOT_DOMAIN>`) |
| `CNAME` (or `A`/`AAAA`) | `notes.<ROOT_DOMAIN>` | `<ROOT_DOMAIN>` | Echoes Notes PWA (`https://notes.<ROOT_DOMAIN>`) |

## 2. Build Configurable Static Artifacts

Never hardcode production domains into source files. Pass `ECHOES_ROOT_DOMAIN` at build time:

```bash
# Staging example
ECHOES_ENV=staging ECHOES_ROOT_DOMAIN=echoes.lwb.one ./scripts/build-all

# Production example
ECHOES_ENV=production ECHOES_ROOT_DOMAIN=echoes.example ./scripts/build-all
```

Verify SHA-256 release checksums before transferring artifacts:

```bash
(cd dist && sha256sum -c SHA256SUMS.txt)
```

## 3. VPS Directory Layout & Atomic Deployment

Target layout on a Debian-based VPS (such as Contabo):

```text
/srv/www/echoes/
├── portal/
│   ├── releases/<release-id>/
│   └── current -> releases/<release-id>
├── calendar/
│   ├── releases/<release-id>/
│   └── current -> releases/<release-id>
├── tasks/
│   ├── releases/<release-id>/
│   └── current -> releases/<release-id>
└── notes/
    ├── releases/<release-id>/
    └── current -> releases/<release-id>
```

### Dry-Run First (Default)
```bash
ECHOES_DEPLOY_BASE=/srv/www/echoes ./scripts/deploy all
```

### Execute Atomic Deploy (After Explicit Approval)
```bash
# Deploy all four apps atomically
ECHOES_DEPLOY_BASE=/srv/www/echoes ./scripts/deploy all --execute

# Or deploy a single app independently (e.g. notes only)
ECHOES_DEPLOY_BASE=/srv/www/echoes ./scripts/deploy notes --execute
```

### Instant Atomic Rollback (Per-App)
```bash
# Dry-run rollback of Calendar to previous release
ECHOES_DEPLOY_BASE=/srv/www/echoes ./deployment/scripts/rollback-release.sh calendar

# Execute rollback
ECHOES_DEPLOY_BASE=/srv/www/echoes ./deployment/scripts/rollback-release.sh calendar --execute
```

## 4. Web Server Configuration (Caddy or Nginx)

Before touching web server configs on your VPS, **inspect existing virtual hosts** (`/etc/caddy/Caddyfile` or `/etc/nginx/sites-enabled/`) so existing websites/services are untouched:

- **Caddy** (automatic Let's Encrypt HTTPS): review `deployment/caddy/Caddyfile.example` and add an `import` line to your Caddyfile. Test with `caddy validate --config /etc/caddy/Caddyfile` before reloading.
- **Nginx**: review `deployment/nginx/echoes-web.conf.example` and `deployment/nginx/echoes-common.conf.example`. Obtain TLS certificates with Certbot, test with `nginx -t`, then reload `nginx`.

## 5. Post-Deployment Health Checks

```bash
for host in "<ROOT_DOMAIN>" "calendar.<ROOT_DOMAIN>" "tasks.<ROOT_DOMAIN>" "notes.<ROOT_DOMAIN>"; do
  curl -fsSI "https://${host}/healthz" | head -n 5
done
```
