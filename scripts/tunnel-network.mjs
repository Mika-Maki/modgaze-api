import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Android's default-network rule follows Wi-Fi/mobile changes. Jump to it
// before VPN capture, without copying a transient interface, gateway or table.
export const priority = 11900;
const ownerProtocol = 242;
const destinationNetworks = ['198.41.192.0/24', '198.41.200.0/24'];
const number = value => Number(value);
const destination = rule => rule.dst?.includes('/') ? rule.dst : `${rule.dst}/${rule.dstlen ?? 32}`;
const target = rule => number(rule.goto ?? rule.target ?? rule.goto_target);
const execute = args => execFileSync('ip', args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });

export function ruleArguments(network) {
  return ['pref', String(priority), 'iif', 'lo', 'uidrange', '0-0',
    'fwmark', '0/0xffff', 'to', network, 'ipproto', 'tcp',
    'dport', '7844', 'protocol', String(ownerProtocol), 'goto', '31000'];
}

const ownedFields = new Set(['priority','protocol','dst','dstlen','iif','uid_start','uid_end','fwmark','fwmask','ipproto','dport','goto','target','goto_target','src','srclen','not','action']);
export function ownsRule(rule) {
  if (!rule || Object.keys(rule).some(k => !ownedFields.has(k))) return false;
  if ((rule.action !== undefined && rule.action !== 'goto') || (rule.srclen !== undefined && number(rule.srclen) !== 0) ||
      (rule.dstlen !== undefined && number(rule.dstlen) !== 24) || [rule.goto,rule.target,rule.goto_target].some(n => n !== undefined && number(n) !== 31000)) return false;
  return number(rule.priority) === priority && number(rule.protocol) === ownerProtocol &&
    destinationNetworks.includes(destination(rule)) && rule.iif === 'lo' &&
    number(rule.uid_start) === 0 && number(rule.uid_end) === 0 &&
    number(rule.fwmark) === 0 && number(rule.fwmask) === 65535 &&
    ['tcp', '6'].includes(String(rule.ipproto)) && String(rule.dport) === '7844' &&
    target(rule) === 31000 && (!rule.src || rule.src === 'all') && !rule.not;
}

// A physical default route does not prove that TCP/7844 is reachable. Keep
// Android/VPN routing by default; direct edge access requires an explicit opt-in.
export function manageNetwork(action, { mode = process.env.TUNNEL_ANDROID_BYPASS ?? 'off',
  uid = process.getuid?.(), run = execute } = {}) {
  if (!['ensure', 'remove', 'status'].includes(action)) throw new Error('Expected ensure, remove or status');
  if (action === 'ensure' && !['auto', 'off'].includes(mode)) throw new Error('TUNNEL_ANDROID_BYPASS must be auto or off');
  if (uid !== 0) return 'tunnel network: unchanged (requires root Android routing)';
  let rules;
  try { rules = JSON.parse(run(['-4', '-j', 'rule', 'show'])); }
  catch (error) {
    if (error.code === 'ENOENT') return 'tunnel network: unchanged (ip command unavailable)';
    throw error;
  }
  const owned = rules.filter(ownsRule);
  const removeOwned = () => {
    // A netlink delete can omit a selector on a more-specific foreign rule.
    if (owned.some(rule => rules.some(other => !ownsRule(other) && number(other.priority) === priority &&
        number(other.protocol) === ownerProtocol && destination(other) === destination(rule)))) {
      throw new Error('Ambiguous routing rule ownership; no rules removed');
    }
    for (const rule of owned) run(['-4', 'rule', 'del', ...ruleArguments(destination(rule))]);
  };
  if (action === 'remove' || (action === 'ensure' && mode === 'off')) {
    removeOwned();
    return `tunnel network: bypass removed (${owned.length} rules)`;
  }
  if (action === 'status') return `tunnel network: ${owned.length}/2 Android TCP bypass rules`;
  const defaults = rules.filter(rule => number(rule.priority) === 31000 &&
    rule.iif === 'lo' && number(rule.fwmark) === 0 && number(rule.fwmask) === 65535 && rule.table);
  if (defaults.length !== 1) return 'tunnel network: unchanged (no unambiguous Android default-network rule)';
  const routes = JSON.parse(run(['-4', '-j', 'route', 'show', 'table', String(defaults[0].table)]));
  if (!routes.some(route => route.dst === 'default' &&
    /^(wlan|rmnet|eth|en|ccmni|usb|rndis|wwan)/.test(route.dev ?? '') &&
    !['unreachable', 'blackhole', 'prohibit', 'throw'].includes(route.type))) {
    return 'tunnel network: unchanged (no physical default route)';
  }
  if (rules.some(rule => number(rule.priority) === priority && !ownsRule(rule))) {
    throw new Error(`Routing priority ${priority} is occupied; no rules changed (set TUNNEL_ANDROID_BYPASS=off to use Clash)`);
  }
  const added = [];
  try {
    for (const network of destinationNetworks) {
      if (owned.some(rule => destination(rule) === network)) continue;
      run(['-4', 'rule', 'add', ...ruleArguments(network)]);
      added.push(network);
    }
  } catch (error) {
    const failures = [];
    for (const network of added.reverse()) {
      try { run(['-4', 'rule', 'del', ...ruleArguments(network)]); }
      catch (rollbackError) { failures.push(rollbackError.message); }
    }
    if (failures.length) throw new Error(`${error.message}; rollback failed: ${failures.join('; ')}`);
    throw error;
  }
  return 'tunnel network: root TCP/7844 to Cloudflare edges follows Android physical network';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(manageNetwork(process.argv[2])); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
