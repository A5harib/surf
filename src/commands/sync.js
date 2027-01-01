// surf sync: encrypted cookie + localStorage sync across machines. The work lives in src/sync.js.
//   surf sync push [--force]    export, encrypt, upload (skipped when nothing changed since the last push)
//   surf sync pull [--force]    hash check, then download, decrypt, inject (skipped when the remote is unchanged)
//   surf sync status            config, local sync state and the remote hash; never launches Chrome
//   surf sync setup [--backend supabase|local|http] [--url U] [--key K] [--dir D] [--table T] [--passphrase P] [--ttl S] [--base]
//
// Linked to a Google account (surf remote connect), all of that is automatic and there is nothing to set up:
//   surf sync           is this computer up to date with the account
//   surf sync push|pull  sync right now, both ways
//   surf sync list      every site the account is signed in to, and the computer each login first came from
//
// "sync" is in noBrowser, so status and setup answer without a browser; push and pull start one when needed.
import { HOME } from '../paths.js';
import { linked, syncAccount, accountStatus, accountView } from '../account.js';
import { pushSync, pullSync, syncStatus, configureSync, profileOf } from '../sync.js';

const VALUE = ['backend', 'url', 'key', 'table', 'dir', 'passphrase', 'ttl', 'token', 'name'];
const USAGE = 'usage: surf sync push [--force] | pull [--force] | status | setup [--backend supabase|local|http] [--url U] [--key K] [--dir D] [--table T] [--passphrase P] [--ttl S] [--base]';

// A client that does not know a flag takes a value ("--dir C:/x") sends dir=true plus a stray "C:/x" arg.
// Flags keep argv order, so each bare value flag takes the next stray word.
function values(rest, f) {
  const o = {};
  const stray = [...rest];
  for (const k of Object.keys(f)) {
    if (!VALUE.includes(k)) continue;
    if (typeof f[k] === 'string') o[k] = f[k];
    else if (f[k] === true && stray.length) o[k] = stray.shift();
  }
  return { o, stray };
}

export const commands = {
  async sync(s, args, f) {
    const [sub = 'status', ...rest] = args;
    const home = HOME;
    const profile = profileOf(home);
    const own = ['BACKEND', 'SUPABASE_URL', 'DIR', 'URL'].some((k) => process.env[`SURF_SYNC_${k}`]); // a store set up by hand wins, as in the daemon
    if (!own && linked(home) && sub !== 'setup') {
      if (sub === 'push' || sub === 'pull') return syncAccount(s, { home, when: 'manual' });
      if (sub === 'status') return accountStatus(home);
      if (sub === 'list') return accountView(home);
      throw new Error('usage: surf sync [status|push|pull|list]');
    }
    if (sub === 'push' || sub === 'pull') {
      if (rest.length) throw new Error(USAGE);
      // push needs the browser to read the jar; pull starts it only once there is something to inject,
      // so a pull that finds the remote unchanged never launches Chrome.
      if (sub === 'push') await s.ensure();
      return sub === 'push' ? pushSync(s, { profile, home, force: !!f.force }) : pullSync(s, { profile, home, force: !!f.force });
    }
    if (sub === 'status') return syncStatus({ profile, home, offline: !!f.offline });
    if (sub === 'setup') {
      const { o, stray } = values(rest, f);
      if (stray.length) throw new Error(`unexpected "${stray[0]}". ${USAGE}`);
      return configureSync({ home, ...o, scope: f.base ? 'base' : 'profile' });
    }
    throw new Error(USAGE);
  },
};

export const noBrowser = ['sync'];
