/**
 * Validated runtime/build domain configuration for Echoes Web.
 * Production domains are NEVER hardcoded; all origins derive from validated
 * configuration or the active window.location origin.
 */

const SUBDOMAIN_APPS = Object.freeze(['calendar', 'tasks', 'notes', 'mail']);

export function isValidOrigin(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password || u.hash || u.search) return false;
    return u.origin === raw.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

export function deriveOriginsFromRootDomain(rootDomain, protocol = 'https:') {
  const clean = String(rootDomain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!clean || !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(clean)) {
    throw new Error(`Invalid root domain: ${rootDomain}`);
  }
  const proto = protocol === 'http:' ? 'http:' : 'https:';
  return {
    rootDomain: clean,
    portal: `${proto}//${clean}`,
    calendar: `${proto}//calendar.${clean}`,
    tasks: `${proto}//tasks.${clean}`,
    notes: `${proto}//notes.${clean}`,
    mail: `${proto}//mail.${clean}`,
  };
}

/**
 * Resolves ecosystem origins from:
 * 1. Explicit validated config object (from echoes-config.json)
 * 2. Active browser window.location (supports subdomains OR local multi-port dev)
 */
export function resolveEcosystemConfig(explicitConfig = null, locationLike = null) {
  const loc = locationLike || (typeof globalThis.location !== 'undefined' ? globalThis.location : null);

  if (explicitConfig && typeof explicitConfig === 'object') {
    if (explicitConfig.origins && typeof explicitConfig.origins === 'object') {
      const o = explicitConfig.origins;
      if (isValidOrigin(o.portal) && isValidOrigin(o.calendar) && isValidOrigin(o.tasks) && isValidOrigin(o.notes)) {
        return {
          rootDomain: explicitConfig.rootDomain || new URL(o.portal).host,
          origins: {
            portal: o.portal.replace(/\/+$/, ''),
            calendar: o.calendar.replace(/\/+$/, ''),
            tasks: o.tasks.replace(/\/+$/, ''),
            notes: o.notes.replace(/\/+$/, ''),
            ...(isValidOrigin(o.mail) ? { mail: o.mail.replace(/\/+$/, '') } : {}),
          },
          version: explicitConfig.version || '0.1.0',
          environment: explicitConfig.environment || 'production',
          copy: explicitConfig.copy || defaultCopy(),
        };
      }
    }
    if (explicitConfig.rootDomain) {
      const proto = loc?.protocol === 'http:' ? 'http:' : 'https:';
      const derived = deriveOriginsFromRootDomain(explicitConfig.rootDomain, proto);
      return {
        rootDomain: derived.rootDomain,
        origins: {
          portal: derived.portal,
          calendar: derived.calendar,
          tasks: derived.tasks,
          notes: derived.notes,
          mail: derived.mail,
        },
        version: explicitConfig.version || '0.1.0',
        environment: explicitConfig.environment || 'production',
        copy: explicitConfig.copy || defaultCopy(),
      };
    }
  }

  if (loc && loc.hostname) {
    const proto = loc.protocol === 'http:' ? 'http:' : 'https:';
    const host = loc.hostname.toLowerCase();
    const port = loc.port ? `:${loc.port}` : '';

    // Localhost multi-path or multi-port fallback for local dev/preview
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      const base = `${proto}//${host}${port}`;
      // If serving built dist/ under one dev server (/portal/, /calendar/, /tasks/, /notes/)
      // vs separate ports (4170..4173):
      if (loc.port === '4170' || loc.port === '4171' || loc.port === '4172' || loc.port === '4173') {
        return {
          rootDomain: `${host}:4170`,
          origins: {
            portal: `${proto}//${host}:4170`,
            calendar: `${proto}//${host}:4171`,
            tasks: `${proto}//${host}:4172`,
            notes: `${proto}//${host}:4173`,
          },
          version: '0.1.0',
          environment: 'development',
          copy: defaultCopy(),
        };
      }
      return {
        rootDomain: `${host}${port}`,
        origins: {
          portal: `${base}/portal/`,
          calendar: `${base}/calendar/`,
          tasks: `${base}/tasks/`,
          notes: `${base}/notes/`,
        },
        version: '0.1.0',
        environment: 'development',
        copy: defaultCopy(),
      };
    }

    // Strip leading app subdomain if we are currently on calendar./tasks./notes.
    const parts = host.split('.');
    const rootHost = SUBDOMAIN_APPS.includes(parts[0]) && parts.length >= 3
      ? parts.slice(1).join('.')
      : host;
    const derived = deriveOriginsFromRootDomain(`${rootHost}${port}`, proto);
    return {
      rootDomain: derived.rootDomain,
      origins: {
        portal: derived.portal,
        calendar: derived.calendar,
        tasks: derived.tasks,
        notes: derived.notes,
      },
      version: '0.1.0',
      environment: 'production',
      copy: defaultCopy(),
    };
  }

  return {
    rootDomain: 'localhost:4170',
    origins: {
      portal: 'http://localhost:4170',
      calendar: 'http://localhost:4171',
      tasks: 'http://localhost:4172',
      notes: 'http://localhost:4173',
    },
    version: '0.1.0',
    environment: 'development',
    copy: defaultCopy(),
  };
}

export async function loadRuntimeConfig(configPath = './echoes-config.json') {
  try {
    if (typeof fetch !== 'function') return resolveEcosystemConfig();
    const res = await fetch(configPath, { cache: 'no-store' });
    if (!res.ok) return resolveEcosystemConfig();
    const json = await res.json();
    return resolveEcosystemConfig(json);
  } catch {
    return resolveEcosystemConfig();
  }
}

export function defaultCopy() {
  return {
    headline: 'One identity. Your data. Your workspace.',
    subheadline:
      'A decentralized workspace for your time, tasks and thoughts. Powered by Nostr, designed around your freedom.',
    upstreamRepos: {
      calendar: 'https://github.com/Lwb89dev/astraea',
      tasks: 'https://github.com/Lwb89dev/kairos',
      notes: 'https://github.com/Lwb89dev/echoes',
    },
    androidDownloads: {
      calendar: 'https://github.com/Lwb89dev/astraea/releases',
      tasks: 'https://github.com/Lwb89dev/kairos/releases',
      notes: 'https://github.com/Lwb89dev/echoes/releases',
    },
    lightningAddress: 'lwb89@blink.sv',
  };
}
