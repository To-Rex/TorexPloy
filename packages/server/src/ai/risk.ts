/**
 * How much a shell command can change, judged from its text.
 *
 * The answer decides whether the person is asked first, so the rule is
 * lopsided on purpose: a command is `safe` only when every part of it is a
 * known read-only program used in a read-only way, with nothing that could
 * hide another command inside it. Anything the classifier does not fully
 * understand is a `change` (asked about, unless the conversation allows
 * ordinary changes), and anything that deletes, overwrites, cuts access or
 * stops the machine is `danger` (always asked about).
 */
import type { AiRisk } from '@ploy/shared';

/** Programs that only report. Each may still be refused below for the flags it is given. */
const READERS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'df', 'du', 'free', 'uptime', 'uname', 'whoami', 'id', 'hostname', 'date', 'ps', 'pwd',
  'echo', 'printf', 'wc', 'sort', 'uniq', 'cut', 'tr', 'stat', 'file', 'which', 'whereis', 'type', 'lsblk', 'lscpu', 'lsmem', 'lsof', 'ss', 'netstat', 'ip',
  'ifconfig', 'ping', 'dig', 'nslookup', 'host', 'journalctl', 'dmesg', 'last', 'w', 'who', 'nproc', 'getent', 'test', '[', 'true', 'false', 'md5sum', 'sha1sum',
  'sha256sum', 'base64', 'jq', 'column', 'tac', 'nl', 'realpath', 'dirname', 'basename', 'readlink', 'lsb_release', 'tree', 'pgrep', 'pidof', 'vmstat', 'iostat',
  'mpstat', 'sar', 'findmnt', 'mount', 'blkid', 'env', 'printenv', 'awk', 'sed', 'curl', 'docker', 'systemctl', 'git', 'crontab', 'ufw', 'iptables', 'nginx',
  'caddy', 'dpkg', 'apt', 'apt-cache', 'timedatectl', 'hostnamectl', 'loginctl', 'openssl', 'ssh-keygen', 'top', 'sysctl', 'swapon', 'zcat', 'xxd', 'od',
  'strings', 'diff', 'cmp', 'comm', 'seq', 'sleep', 'timeout', 'nc', 'traceroute', 'mtr', 'arp', 'route', 'resolvectl', 'node', 'python3', 'php', 'go', 'java',
]);

/**
 * Programs that are read-only for these arguments only. A rule sees the arguments as the program
 * gets them (quotes removed), and one that ends in `$` has to match all of them.
 */
const SUBCOMMANDS: Record<string, RegExp> = {
  docker: /^(ps|images|image\s+(ls|inspect|history)|logs|inspect|stats|version|info|top|port|diff|history|events|search|network\s+(ls|inspect)|volume\s+(ls|inspect)|system\s+(df|info)|container\s+(ls|inspect|logs|top|port|stats)|compose\s+((-p|--project-name|--project-directory|--env-file|--profile)(\s+|=)\S+\s+)*(ps|logs|config|ls|images|top|version)|buildx\s+(ls|du|version)|context\s+(ls|inspect|show)|manifest\s+inspect)(\s|$)/,
  systemctl: /^(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|list-sockets|list-dependencies|show|cat|--version|--failed)(\s|$)/,
  // `branch x`, `tag x` and `remote add` change the repository; `ls-remote` can be told which program to run.
  git: /^((status|log|diff|show|rev-parse|describe|ls-files|shortlog|blame)(\s.*)?|--version|branch(\s+(-a|-r|-v|-vv|-av|-avv|--all|--remotes|--list|--show-current|--merged|--no-merged))*|tag(\s+(-l|--list)(\s+[^-\s]\S*)?|\s+-n\d*)*|remote(\s+(-v|show(\s+[^-\s]\S*)?|get-url\s+[^-\s]\S*))?|config\s+(--get(-all|-regexp)?|--list|-l)(\s.*)?)$/,
  crontab: /^-l(\s+-u\s+\S+)?$/,
  ufw: /^(status|show|version|app\s+(list|info))\b/,
  iptables: /^(-L|-S|--list|--list-rules|-t\s+\S+\s+(-L|-S)|-nL|-vnL|-nvL)\b/,
  nginx: /^(-t|-T|-v|-V)(\s+-q)?$/,
  caddy: /^(version|validate|list-modules|environ|fmt(?!.*\s(-w\b|--overwrite)))(\s|$)/,
  dpkg: /^(-l|-s|-L|-S|--list|--status|--listfiles|--search|--get-selections|--print-architecture)\b/,
  apt: /^(list|show|search|policy|depends|rdepends|--version)\b/,
  'apt-cache': /^(show|search|policy|depends|rdepends|showpkg|stats)\b/,
  timedatectl: /^(status|show|list-timezones|timesync-status)?(\s|$)/,
  hostnamectl: /^(status)?(\s|$)/,
  loginctl: /^(list-sessions|list-users|show-session|show-user|session-status|user-status)?(\s|$)/,
  openssl: /^(version(\s+-a)?|ciphers|x509(\s+(-noout|-text|-subject|-issuer|-dates|-startdate|-enddate|-serial|-fingerprint|-sha1|-sha256|-ext\s+\S+|-checkend\s+\d+|-in\s+[^-\s]\S*))+|s_client(\s+(-connect\s+\S+|-servername\s+\S+|-starttls\s+\S+|-showcerts|-brief|-tls1_[23]))+|verify(\s+(-CAfile\s+[^-\s]\S*|[^-\s]\S*))+)$/,
  'ssh-keygen': /^(-lf?|-F)(\s+(-f|-E|-v|[^-\s]\S*))*$/,
  top: /^-b\b/,
  sysctl: /^(-a|-n\s+[a-z0-9_.]+|[a-z0-9_.]+)$/,
  swapon: /^(--show|-s|--summary)$/,
  mount: /^(-l)?$/,
  ip: /^(-[46a-z]+\s+)*(a|addr|address|l|link|r|route|n|neigh|rule|netns\s+list|-s\s+link)(\s+(show|list|get)\b.*)?$/,
  hostname: /^((-[fsdiIAay]+|--fqdn|--long|--short|--domain|--ip-address|--all-ip-addresses|--all-fqdns|--alias)(\s+|$))*$/,
  ifconfig: /^(-[asv]+\s*)*([^-\s]\S*)?$/,
  route: /^(-[neCF46v]+\s*)*$/,
  arp: /^(-[anev]+\s*)*([^-\s]\S*)?$/,
  resolvectl: /^(status(\s+[^-\s]\S*)?|statistics|query\s+[^-\s]\S*|dns|domain)?$/,
  env: /^$/,
  node: /^(-v|--version)$/,
  python3: /^(-V|--version)$/,
  php: /^(-v|--version|-m|-i)$/,
  go: /^version$/,
  java: /^(-version|--version)$/,
  nc: /^(?=.*-[vn46u]*z)(-[zvn46u]+\s+|-w\s*\d+\s+)+[^-\s]\S*\s+\d+(-\d+)?$/,
  timeout: /^\d+[smh]?\s+\S/,
};

/**
 * What makes an otherwise read-only program write, run something else, or never return.
 * Short flags are looked for anywhere in a cluster: `sort -ro` writes as `sort -o` does.
 */
const REFUSED_FLAGS: Record<string, RegExp> = {
  // `-s` names the lookup module to load.
  getent: /\s(-[a-zA-Z]*s|--service)/,
  find: /\s-(delete|exec\w*|ok\w*|fprint\w*|fls)\b/,
  tail: /\s(-[a-zA-Z0-9]*[fF]|--follow)/,
  journalctl: /\s(-[a-zA-Z0-9]*f|--follow|--vacuum|--rotate|--flush|--sync|--setup-keys|--relinquish|--smart-relinquish|--update-catalog|--cursor-file)/,
  docker: /\s(-f\b|--follow\b|-o\b|--output\b)|\bevents\b(?!.*--until)|\bstats\b(?!.*--no-stream)/,
  systemctl: /\s(-H|--host|-M|--machine)\b/,
  dmesg: /\s(-[a-zA-Z]*[cCwWDEn]|--clear|--read-clear|--follow|--console)/,
  // `date 010112002030` sets the clock as `date -s` does.
  date: /\s(-(?!I)[a-zA-Z]*s\b|--set|\d{8,}(\.\d+)?(\s|$))/,
  tree: /\s(-[a-zA-Z]*[oR]|--output)/,
  sort: /\s(-[a-zA-Z]*o|--output|--compress-program)/,
  ping: /^(?!.*\s-c\s*\d{1,3}(\s|$))|\s-[a-zA-Z]*f/,
  git: /\s(--output|-o\b|--ext-diff|--textconv)/,
  iptables: /\s(-Z|--zero)\b/,
  apt: /\s(-o|--option|-c\b|--config-file)/,
  'apt-cache': /\s(-o|--option|-c\b|--config-file)/,
  rg: /\s--(pre|hostname-bin)\b/,
  file: /\s(-[a-zA-Z]*C|--compile)/,
  ss: /\s(-[a-zA-Z0-9]*[KD]|--kill|--diag)/,
  sar: /\s-[a-zA-Z]*o/,
  blkid: /\s(-[a-zA-Z]*[cg]\b|--cache-file|--garbage-collect)/,
  top: /^(?!.*\s-n\s*\d)/,
  sleep: /^sleep\s+(?!([0-9]|[1-5][0-9])(\.\d+)?s?$)/,
  mtr: /^(?!.*(\s-r\b|--report))/,
};

const SED_ADDRESS = String.raw`(?:\d+|\$|\/(?:\\.|[^\/\\])*\/I?)`;
/** A sed command that prints, drops or substitutes. Not among them: `e` runs a program, `w` writes a file. */
const SED_COMMAND = new RegExp(
  String.raw`^\s*(?:${SED_ADDRESS}(?:\s*,\s*(?:${SED_ADDRESS}|[+~]\d+))?)?\s*!?\s*(?:[pdqQ=nNDPhHgGxl]|[sy]([\/|#,:@])(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1[gpiImM0-9]*)\s*$`,
);

function sedOnlyReads(args: string[]): boolean {
  const scripts: string[] = [];
  const operands: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (/^-[nErsuz]*e$/.test(arg) || arg === '--expression') {
      const script = args[(index += 1)];
      if (script === undefined) return false;
      scripts.push(script);
    } else if (arg.startsWith('--expression=')) scripts.push(arg.slice('--expression='.length));
    else if (!arg.startsWith('-') || arg === '-') operands.push(arg);
    // Not here on purpose: -i edits the file in place, -f takes the script from a file nobody has read.
    else if (!/^(-[nErsuz]+|--(quiet|silent|regexp-extended|null-data|separate|unbuffered|posix|sandbox))$/.test(arg)) return false;
  }
  if (scripts.length === 0) {
    const script = operands.shift();
    if (script === undefined) return false;
    scripts.push(script);
  }
  return scripts.every((script) => script.split(/[;\n]/).every((command) => SED_COMMAND.test(command)));
}

/**
 * An awk program runs a command with `system` or a pipe, writes a file with `print >`, loads code
 * with `@`. Awk has no way to spell these differently, so their absence from the text is enough;
 * a regex with `|` or a comparison next to a print is refused with them, which only costs a question.
 */
function awkOnlyReads(args: string[]): boolean {
  let index = 0;
  for (; index < args.length && args[index]!.startsWith('-'); index += 1) {
    const arg = args[index]!;
    if (arg === '-F' || arg === '-v') index += 1;
    else if (!/^-[Fv]./.test(arg)) return false;
  }
  const program = args[index];
  if (program === undefined) return false;
  if (/system|@/.test(program) || program.replaceAll('||', '').includes('|') || (program.includes('>') && program.includes('print'))) return false;
  return args.slice(index + 1).every((arg) => !arg.startsWith('-') || arg === '-');
}

const CURL_SWITCH = /^(-[sSfLIikvg46]+|--(silent|show-error|fail|fail-with-body|location|head|include|insecure|verbose|compressed|globoff|ipv4|ipv6|http1\.1|http2|no-progress-meter))$/;
const CURL_TEXT = new Set(['-H', '--header', '-A', '--user-agent', '-e', '--referer', '-u', '--user', '--resolve']);
const CURL_NUMBER = new Set(['-m', '--max-time', '--connect-timeout', '--retry', '--retry-delay']);

/** curl as a plain GET or HEAD over HTTP. Its other flags send data or write files, so only these are let through. */
function curlOnlyReads(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value = args[index + 1] ?? '';
    if (!arg.startsWith('-')) {
      // gopher and dict write raw bytes to any port; curl also picks dict or ftp from a host name that starts with it.
      if (/^[a-z][a-z0-9+.-]*:\//i.test(arg) ? !/^https?:\//i.test(arg) : /^(ftp|dict|ldap|imap|smtp|pop3)\./i.test(arg)) return false;
    } else if (CURL_SWITCH.test(arg)) continue;
    // `-H @file` sends the file's lines as headers.
    else if (CURL_TEXT.has(arg) && !value.startsWith('@')) index += 1;
    else if (CURL_NUMBER.has(arg) && /^\d+(\.\d+)?$/.test(value)) index += 1;
    else if ((arg === '-o' || arg === '--output') && value === '/dev/null') index += 1;
    else if ((arg === '-X' || arg === '--request') && (value === 'GET' || value === 'HEAD')) index += 1;
    // A format read from a file, or one with %output{file}, is a way to write.
    else if ((arg === '-w' || arg === '--write-out') && !/^@|output\{/.test(value)) index += 1;
    else return false;
  }
  return true;
}

/** xxd writes when it reverts a dump (-r) or is given a second file. */
function xxdOnlyReads(args: string[]): boolean {
  let files = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith('-r')) return false;
    if (/^-(c|cols|g|groupsize|l|len|s|seek|o|n|name)$/.test(arg)) index += 1;
    else if (!arg.startsWith('-')) files += 1;
  }
  return files < 2;
}

/** Programs whose arguments are read one by one, because a pattern over the whole line cannot judge them. */
const ARGUMENTS: Record<string, (args: string[]) => boolean> = {
  sed: sedOnlyReads,
  awk: awkOnlyReads,
  curl: curlOnlyReads,
  xxd: xxdOnlyReads,
  // `uniq in out` writes its second file.
  uniq: (args) => args.filter((arg) => !arg.startsWith('-') && !/^\d+$/.test(arg)).length < 2,
};

/** Things that are never ordinary: they destroy data, cut access, or stop the machine or the panel. */
const DANGER: RegExp[] = [
  /\brm\s+(-[a-zA-Z-]+\s+)*-[a-zA-Z]*[rR]/, // rm -r, rm -rf
  /\brm\s+(-[a-zA-Z-]+\s+)*--recursive/,
  /\brm\s+(-[a-zA-Z]+\s+)*(\/|~|\$HOME|\/\*|\.\/?\*?)(\s|$)/,
  /\b(mkfs(\.\w+)?|wipefs|shred|fdisk|sfdisk|parted|sgdisk|blkdiscard)\b/,
  /\bdd\b[^|;&]*\bof=/,
  /\b(shutdown|reboot|poweroff|halt)\b|\binit\s+[06]\b|\bsystemctl\s+(reboot|poweroff|halt|kexec|suspend|hibernate)\b/,
  /\bsystemctl\s+(stop|disable|mask|kill)\b/,
  /\bservice\s+\S+\s+stop\b/,
  /\bdocker\s+(system|volume|image|container|network|builder|buildx)\s+prune\b/,
  /\bdocker\s+(volume\s+rm|rmi|image\s+rm|rm|container\s+rm|network\s+rm|swarm\s+leave|compose\s+(\S+\s+)*down)\b/,
  /\bdocker\s+\S+.*\bploy-(control|proxy|updater)\b/,
  /\b(drop\s+(database|table|schema|user|role)|truncate\s+table|delete\s+from)\b/i,
  /\b(dropdb|dropuser)\b/,
  />\s*\/dev\/(sd|nvme|vd|xvd|mapper|disk)/,
  /\bchmod\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*R|\bchown\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*R/,
  /\b(userdel|deluser|groupdel|passwd|chpasswd|usermod|visudo)\b/,
  /\b(iptables|ip6tables|nft)\b[^|;&]*(-F\b|--flush|-X\b|-P\s+\w+\s+DROP|flush\s+ruleset)/,
  /\bufw\s+(disable|reset|default\s+deny|deny|delete)\b/,
  /:\(\)\s*\{[^}]*\}\s*;?\s*:/, // fork bomb
  /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/,
  /\bapt(-get)?\s+(-\S+\s+)*(remove|purge|autoremove|dist-upgrade|full-upgrade)\b/,
  /\b(yum|dnf)\s+(-\S+\s+)*(remove|erase|autoremove)\b/,
  /\bkill\s+(-\S+\s+)*1\b|\b(killall|pkill)\b/,
  /\bcrontab\s+(-\S+\s+)*-r\b/,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|push\s+[^|;&]*(--force|-f\b))/,
  /\b(swapoff|umount)\b/,
  /\btruncate\s+(-\S+\s+)*-s\b/,
  /(>|\btee\b)[^|;&]*\/etc\/(passwd|shadow|sudoers|group|fstab|hosts\.allow|hosts\.deny|ssh\/|sudoers\.d\/)/,
  /\.ssh\/authorized_keys/,
  /\/etc\/(ssh\/sshd_config|sudoers)/,
  /\bhistory\s+-c\b|\bunset\s+HISTFILE\b/,
  /\bmv\s+[^|;&]*\s\/dev\/null\b/,
  /\bfind\b[^|;&]*\s-delete\b/,
  /\bxargs\b[^|;&]*\brm\b/,
];

/**
 * Redirections that write nowhere: to the bit bucket, or one stream into another. Each must end there:
 * `>/dev/nullx` and `>&1x` name a file.
 */
const HARMLESS_REDIRECT = /(?:\d|&)?>>?\s*\/dev\/null(?=\s|$)|\d?>&\d+(?=\s|$)|\d?<\s*\/dev\/null(?=\s|$)/g;

/** Split on `|`, `||`, `&&`, `;` and newlines outside quotes. Returns null when quotes do not balance. */
export function splitCommand(command: string): string[] | null {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== null) {
      current += char;
      if (char === '\\' && quote === '"' && index + 1 < command.length) {
        current += command[index + 1];
        index += 1;
      } else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      current += char + command[index + 1];
      index += 1;
      continue;
    }
    if (char === '|' || char === ';' || char === '\n' || (char === '&' && command[index + 1] === '&')) {
      if ((char === '|' && command[index + 1] === '|') || char === '&') index += 1;
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quote !== null) return null;
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** One word of a command, as the program receives it. */
export interface Word {
  text: string;
  /** The shell still rewrites it (`$var`, `{a,b}`, a leading `*`), so the text is not what the program gets. */
  open: boolean;
  /** Something in it, wherever it stands, is filled in by the shell: a wildcard, a brace list, a variable. */
  wild: boolean;
}

/**
 * Read a piece of a command the way sh does: quotes and backslashes taken off, words split on blanks.
 * `bare` is the text outside quotes, where shell syntax lives. Null when it cannot be told what
 * would run: quotes that do not balance, `$(…)`, backticks, `$'…'`.
 */
export function shellWords(segment: string): { words: Word[]; bare: string } | null {
  const words: Word[] = [];
  let bare = '';
  let word: Word | null = null;
  let quote: '"' | "'" | null = null;
  const put = (text: string): Word => {
    word ??= { text: '', open: false, wild: false };
    word.text += text;
    return word;
  };
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    const next = segment[index + 1];
    if (quote === "'") {
      if (char === "'") quote = null;
      else put(char);
      continue;
    }
    // Inside double quotes too: there the shell still runs `$(…)` and backticks.
    if (char === '`' || (char === '$' && (next === '(' || (quote === null && (next === "'" || next === '"'))))) return null;
    if (char === '\\' && next !== undefined && (quote === null || '$`"\\\n'.includes(next))) {
      if (next !== '\n') put(next);
      if (quote === null) bare += '_';
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '$') Object.assign(put(char), { open: true, wild: true });
      else put(char);
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      put('');
      bare += '_';
      continue;
    }
    bare += char;
    if (char === ' ' || char === '\t' || char === '\n') {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    // A pattern that starts an argument can match a file named like a flag (`-delete`).
    const glob = words.length > 0 && (char === '*' || char === '?' || char === '[');
    const current = put('');
    current.open ||= (glob && (current.text === '' || current.text.startsWith('-'))) || char === '$' || char === '{' || char === '}';
    current.wild ||= /[*?[{$]/.test(char);
    current.text += char;
  }
  if (quote !== null) return null;
  if (word !== null) words.push(word);
  return { words, bare };
}

/** Whether these words are a read-only program used in a read-only way. */
function wordsOnlyRead(words: Word[]): boolean {
  const [first, ...args] = words;
  if (first === undefined || first.open) return false;
  // By name or from the system's own directories: `./ls` and `/tmp/ls` are somebody's file.
  const program = /^(?:(?:\/usr(?:\/local)?)?\/s?bin\/)?([^/]+)$/.exec(first.text)?.[1] ?? '';
  if (!READERS.has(program)) return false;
  const allowed = SUBCOMMANDS[program];
  const refused = REFUSED_FLAGS[program];
  const reads = ARGUMENTS[program];
  if (allowed === undefined && refused === undefined && reads === undefined) return true;
  // The rules read the arguments, so each has to be what the program will really get.
  if (args.some((arg) => arg.open)) return false;
  const texts = args.map((arg) => arg.text);
  const rest = texts.join(' ');
  if (allowed !== undefined && !allowed.test(rest)) return false;
  if (refused !== undefined && refused.test(`${program} ${rest}`)) return false;
  if (reads !== undefined && !reads(texts)) return false;
  // `timeout 10 <command>` is as safe as the command it bounds.
  return program !== 'timeout' || wordsOnlyRead(args.slice(1));
}

function segmentIsSafe(segment: string): boolean {
  const parsed = shellWords(segment.replace(HARMLESS_REDIRECT, ' '));
  // A redirection that is left writes a file, and a lone `&` backgrounds.
  if (parsed === null || /[<>&]/.test(parsed.bare)) return false;
  return wordsOnlyRead(parsed.words);
}

export function classifyCommand(command: string): AiRisk {
  const text = command.trim();
  if (text.length === 0) return 'safe';
  // A command proven to only read destroys nothing, whatever it mentions: `cat /etc/passwd`, `grep reboot /var/log/syslog`.
  // The danger list is a list of words, so it is asked only about commands that can do something.
  const segments = splitCommand(text);
  if (segments !== null && segments.length > 0 && segments.every(segmentIsSafe)) return 'safe';
  // Quotes, backslashes and $IFS do not change what runs, so they must not hide it either (`"rm" -rf`, `r\m`).
  const flat = text.replace(/\$\{?IFS\}?/g, ' ').replace(/['"\\]/g, '');
  return DANGER.some((pattern) => pattern.test(text) || pattern.test(flat)) ? 'danger' : 'change';
}

/** Files on a host whose change can lock people out or break the system: writing them is always asked about. */
const SENSITIVE_PATHS = /^\/(etc\/(passwd|shadow|group|sudoers|sudoers\.d\/|ssh\/|fstab|crontab|cron\.|systemd\/|hosts$|resolv\.conf|netplan\/|network\/|docker\/daemon\.json|pam\.d\/)|root\/\.ssh\/|home\/[^/]+\/\.ssh\/|boot\/|usr\/(bin|sbin|lib)\/|bin\/|sbin\/|lib\/|var\/lib\/docker\/|var\/run\/docker\.sock)/;

export function classifyHostWrite(path: string): AiRisk {
  return SENSITIVE_PATHS.test(path) ? 'danger' : 'change';
}
