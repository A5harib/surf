// surf vault: 1Password integration and Chrome password migration inside Surf.
//   surf vault status
//   surf vault setup [--vault SurfAgents] [--email asharibhashmi7@gmail.com] [--token-env OP_SERVICE_ACCOUNT_TOKEN] [--mode sdk|cli|local]
//   surf vault import-chrome <path-to-Chrome-Passwords.csv>
//   surf vault lookup <domain>
//   surf setup   (opens the local Setup Homescreen in a visible window, or prints its URL)
import { HOME } from '../paths.js';
import { vaultStatus, configureVault, importChromeCsv, lookupCredential, registerRedactedSecret } from '../onepassword.js';
import { target } from './shared.js';

const USAGE = 'usage: surf vault status | setup [--vault name] [--email addr] [--token-env ENV] [--mode bitwarden|sdk|cli|local] | import-chrome <csv-path> | lookup <domain> | fill <target> <domain> [password|username|totp]';

export const commands = {
  async vault(s, [sub = 'status', ...rest], f) {
    if (sub === 'status') {
      const st = await vaultStatus(HOME);
      if (f.json) return st;
      return [
        `vault: ${st.configured ? `configured (${st.mode})` : 'not set up'}`,
        `1password vault: ${st.vault}`,
        st.email ? `email: ${st.email}` : null,
        `token (${st.tokenEnv}): ${st.hasToken ? 'set' : 'not set'}`,
        `sdk installed: ${st.sdkInstalled ? 'yes' : 'no'}, op cli: ${st.opCliInstalled ? 'yes' : 'no'}`,
        `saved items: ${st.items}${st.importedCount ? ` (${st.importedCount} imported from Chrome)` : ''}`,
      ].filter(Boolean).join('\n');
    }

    if (sub === 'setup') {
      const cfg = configureVault({
        vault: typeof f.vault === 'string' ? f.vault : undefined,
        email: typeof f.email === 'string' ? f.email : undefined,
        tokenEnv: typeof f['token-env'] === 'string' ? f['token-env'] : undefined,
        token: typeof f.token === 'string' ? f.token : undefined,
        mode: typeof f.mode === 'string' ? f.mode : undefined,
      }, HOME);
      if (f.json) return { ok: true, configured: cfg.configured, mode: cfg.mode, vault: cfg.vault, email: cfg.email, hasToken: cfg.hasToken };
      return `vault configured: mode=${cfg.mode}, vault=${cfg.vault}${cfg.email ? `, email=${cfg.email}` : ''}, token=${cfg.hasToken ? 'present' : 'not set'}`;
    }

    if (sub === 'import-chrome') {
      const csvPath = rest[0] || (typeof f.file === 'string' ? f.file : '');
      if (!csvPath) throw new Error('usage: surf vault import-chrome <path-to-Chrome-Passwords.csv>');
      const res = await importChromeCsv(csvPath, { home: HOME });
      if (f.json) return res;
      return `imported ${res.imported} Chrome passwords into Surf vault (${res.pushedTo1Password} pushed to 1Password, ${res.totalInVault} total) in ${res.ms}ms`;
    }

    if (sub === 'lookup') {
      const domain = rest[0] || (typeof f.site === 'string' ? f.site : '');
      if (!domain) throw new Error('usage: surf vault lookup <domain>');
      const hit = await lookupCredential(domain, HOME);
      if (!hit) return f.json ? { found: false, domain } : `no saved credential for ${domain}`;
      const safe = { found: true, source: hit.source, title: hit.title, url: hit.url, username: hit.username, hasPassword: !!hit.password, hasTotp: !!hit.totp };
      if (f.json) return safe;
      return `found (${hit.source}): ${hit.title} | username=${hit.username || '(none)'} | password=${hit.password ? 'set' : 'none'} | totp=${hit.totp ? 'ready' : 'none'}`;
    }

    if (sub === 'fill') {
      const [ref, domain, field = 'password'] = rest;
      if (!ref || !domain) throw new Error('usage: surf vault fill <target> <domain> [password|username|totp]');
      const cred = await lookupCredential(domain, HOME);
      if (!cred) throw new Error(`no saved credential for ${domain}`);
      const kind = String(field).toLowerCase();
      const val = kind === 'username' || kind === 'email' ? cred.username : kind === 'totp' || kind === 'otp' ? cred.totp : cred.password;
      if (!val) throw new Error(`saved credential for ${domain} has no ${kind}`);
      if (kind !== 'username' && kind !== 'email') registerRedactedSecret(val);
      await s.ensure();
      const el = await target(s, ref, f);
      await el.fill(val);
      if (kind !== 'username' && kind !== 'email') {
        await el.evaluate((e) => { e.setAttribute('data-surf-redacted', '1'); }).catch(() => {});
      }
      if (f.enter) await el.press('Enter').catch(() => {});
      return `pasted ${kind} from ${cred.source} into ${ref} (field redacted)`;
    }

    throw new Error(USAGE);
  },

  async homescreen(s, args, f) {
    const url = globalThis.__surfSetupUrl;
    if (!url) throw new Error('setup homescreen URL is not ready yet');
    if (f['url-only']) return url;
    if (typeof s.openForPerson === 'function') {
      await s.openForPerson([url]);
      return `setup homescreen open: ${url}`;
    }
    return `setup homescreen: ${url}`;
  },
};

export const noBrowser = ['vault', 'homescreen'];
