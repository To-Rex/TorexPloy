/**
 * Secret values stay out of what a model reads.
 *
 * Whatever a tool answers with (an API reply, a command's output, a file, a log) goes to a model provider or to
 * an outside agent, so passwords, tokens and keys in it are replaced by `[hidden]`. The person sees the whole
 * answer on their side. A step that needs the values asks for them with `reveal: true`, which waits for the
 * person's yes and is refused on a connection that may only read.
 *
 * Text has no fields to go by, so it is covered four ways: by what a value looks like (a private key, a password
 * hash, a known token format), by looking random the way generated passwords do, by the name it stands beside
 * (`DB_PASSWORD=…`), and by being a value the panel itself stores for something it runs. Files that are secret as a
 * whole are not read at all without `reveal`.
 * shortcut: a value the panel does not know, printed without its name (`cut -d= -f2`), is not recognised when it is
 * made of words, short, or hexadecimal like a commit or a digest; upgrade by running read-only commands as a user
 * without access to those files.
 */
import type { Context } from '../context.ts';
import { shellWords, splitCommand, type Word } from './risk.ts';

export const HIDDEN = '[hidden]';
const SECRET_FIELD = /pass(word|phrase)?$|secret|token$|^token|api[-_]?key|private[-_]?key|credential|authorization|^dsn$|connection(string|url|uri)|hookurl|^(access|secret)key$|^webhook(url)?$|kubeconfig/i;
const NOT_SECRET_FIELD = /(id|at|hint|count|name|expires|public[-_]?key|fingerprint|kind|type|enabled)$/i;
const SECRET_VARIABLE = /(SECRET|TOKEN|PASSW|PASS$|PWD|_KEY$|^KEY$|APIKEY|PRIVATE|CREDENTIAL|DSN|DATABASE_URL|_URL$|_URI$|AUTH|SALT|CERT)/i;
// Anchored on `://`, not on the scheme before it: a long run of letters would be rescanned from each of them.
const URL_PASSWORD = /(:\/\/[^\s:/@]*:)([^\s@/]+)(@)/g;

// ---------------------------------------------------------------------------
// API answers
// ---------------------------------------------------------------------------

/** A copy of an API answer with passwords, tokens and keys replaced, so they are not sent to a model provider unasked. */
export function maskSecrets(value: unknown): { value: unknown; masked: boolean } {
  let masked = false;
  const hide = (): string => {
    masked = true;
    return HIDDEN;
  };
  // A Compose file, a log line, a cell of a table: text inside an answer is still text.
  const scrubText = (source: string): string => {
    const shown = maskText(source);
    masked ||= shown !== source;
    return shown;
  };
  const visit = (node: unknown, key: string | null): unknown => {
    if (typeof node === 'string') {
      // The next page is asked for with it.
      if (key !== null && /cursor$/i.test(key)) return node;
      if (key !== null && node.length > 0 && SECRET_FIELD.test(key) && !NOT_SECRET_FIELD.test(key)) return hide();
      return scrubText(node);
    }
    if (Array.isArray(node)) return node.map((item) => visit(item, key));
    if (typeof node === 'object' && node !== null) {
      const record = node as Record<string, unknown>;
      // An environment variable: its value is secret when its name says so.
      if (typeof record.key === 'string' && typeof record.value === 'string' && record.value.length > 0 && SECRET_VARIABLE.test(record.key)) {
        return { ...Object.fromEntries(Object.entries(record).map(([name, item]) => [name, name === 'value' ? hide() : visit(item, name)])) };
      }
      const out: Record<string, unknown> = {};
      for (const [name, item] of Object.entries(record)) {
        // `.env` text beside a list of variables holds the same values.
        if (name === 'text' && typeof item === 'string' && Array.isArray(record.variables)) {
          out[name] = item.replace(/^(\s*#?\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)(.+)$/gm, (line, head: string, variable: string) => (SECRET_VARIABLE.test(variable) ? `${head}${hide()}` : line));
        } else out[name] = visit(item, name);
      }
      return out;
    }
    return node;
  };
  return { value: visit(value, null), masked };
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Values recognised by their shape alone, wherever they are. */
const SHAPES: [RegExp, string][] = [
  // A TorexPloy API token, GitHub, GitLab, Stripe, OpenAI/Anthropic, Slack, AWS, Google, Telegram, JWT.
  [/\bploy_[A-Za-z0-9_-]{20,}/g, HIDDEN],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|[srp]k_(?:live|test)_\w{16,}|sk-[\w-]{20,}|xox[abeprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|\d{8,10}:AA[\w-]{33})/g, HIDDEN],
  [/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g, HIDDEN],
  [/\b(Bearer|Basic) +[A-Za-z0-9._~+/=-]{12,}/g, `$1 ${HIDDEN}`],
];
/** A long word of letters and digits: what a generated password or a token without a known form is made of. */
const LONG_WORD = /(?<![\w+/=-])[\w+/-]{20,}={0,2}/g;

/** Whether a word mixes capitals, small letters and digits the way chance does, and names, paths and digests do not. */
function looksRandom(word: string): boolean {
  // The checksum of a package and a public SSH key are as random, and nobody's secret.
  if (/^(sha\d{3}-|AAAA[BCE])/.test(word)) return false;
  const kinds = [...word.replace(/[^A-Za-z0-9]/g, '')].map((char) => (char <= '9' ? 0 : char <= 'Z' ? 1 : 2));
  if (new Set(kinds).size < 3) return false;
  // By chance six neighbours in ten are of different kinds; in words joined by capitals about three.
  return kinds.filter((kind, index) => index > 0 && kind !== kinds[index - 1]).length >= kinds.length * 0.42;
}

/** Password hashes as crypt(3), Apache and the common libraries write them. */
const PASSWORD_HASH = /\$(?:1|2[abxy]?|5|6|7|y|gy|apr1|argon2(?:id|i|d)|scrypt|pbkdf2[\w-]*)\$[^\s:"',]{8,}/g;
const PRIVATE_KEY = /(-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
/** `KEY=${OTHER}`, `KEY=$(command)`: a reference, not a value. */
const REFERENCE = /^["']?\$(\{[^}]*\}|\([^)]*\)|[A-Z_][A-Z0-9_]*)["']?$/;
const PLAIN = /^["']?(true|false|yes|no|on|off|null|none|\d{1,5})["']?,?$/i;

/** Whether a value beside this name is secret: environment style names by one list, the rest by the list for fields. */
function secretName(name: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(name) ? SECRET_VARIABLE.test(name) : SECRET_FIELD.test(name) && !NOT_SECRET_FIELD.test(name);
}

/** `NAME=value` anywhere in the text: at the start of a line, in a JSON array, in a command line, in /proc/…/environ. */
function maskAssignments(text: string, every: boolean): string {
  // The name starts where a word starts, so a long run of letters is scanned once.
  const names = /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*=/g;
  let out = '';
  let done = 0;
  for (let match = names.exec(text); match !== null; match = names.exec(text)) {
    const name = match[0].slice(0, -1);
    if (!every && !secretName(name)) continue;
    const start = match.index + match[0].length;
    const before = text[match.index - 1];
    const first = text[start];
    const lineStart = /(?:^|\n)(?:[^\s:=]{1,300}:\d+[:-])?[ \t]*#?[ \t]*(?:export[ \t]+)?$/.test(text.slice(Math.max(0, match.index - 400), match.index));
    // Where the value ends: its own quote, the quote around the whole assignment, the line, or the word.
    const quote = first === '"' || first === "'" ? first : before === '"' || before === "'" ? before : null;
    let end = quote !== null && quote === first ? start + 1 : start;
    for (; end < text.length; end += 1) {
      const char = text[end]!;
      if (char === '\n' || char === '\0') break;
      if (quote !== null) {
        if (char === '\\') end += 1;
        else if (char === quote) break;
      } else if (!lineStart && /\s/.test(char)) break;
    }
    if (quote !== null && quote === first && text[end] === quote) end += 1;
    const value = text.slice(start, Math.min(end, text.length));
    if (value.trim().length === 0 || value === '""' || value === "''" || REFERENCE.test(value.trim()) || value.includes(HIDDEN)) continue;
    out += text.slice(done, start) + HIDDEN;
    done = Math.min(end, text.length);
    names.lastIndex = done;
  }
  return out + text.slice(done);
}

export interface MaskOptions {
  /** The text is a `.env` file: every value in it counts, whatever its name. */
  dotenv?: boolean;
  /** The text is source code, where `password: string` is a type: only values recognised by shape are hidden. */
  code?: boolean;
  /** Values the panel stores, longest first. */
  known?: readonly string[];
}

/** Text with the secret values in it replaced by `[hidden]`; line numbers stay what they were. */
export function maskText(text: string, options: MaskOptions = {}): string {
  let out = text;
  for (const value of options.known ?? []) if (out.includes(value)) out = out.replaceAll(value, HIDDEN);
  out = out.replace(PRIVATE_KEY, (_match, head: string, body: string, tail: string) => `${head}${body.replace(/[^\r\n]+/g, HIDDEN)}${tail}`);
  for (const [shape, replacement] of SHAPES) out = out.replace(shape, replacement);
  out = out.replace(URL_PASSWORD, `$1${HIDDEN}$3`);
  if (options.dotenv === true) return maskAssignments(out, true);
  if (options.code === true) return out;
  out = maskAssignments(out.replace(PASSWORD_HASH, HIDDEN), false);
  // JSON, then `name: value` and `name = value` lines of YAML and ini files, and Redis.
  out = out.replace(/"([A-Za-z_][\w.-]*)"(\s*:\s*)"((?:[^"\\\n]|\\.)+)"/g, (whole, name: string, colon: string) => (secretName(name) || name === 'auth' ? `"${name}"${colon}"${HIDDEN}"` : whole));
  out = out.replace(/^([ \t]*(?:[^\s:=]{1,300}:\d+[:-][ \t]*)?(?:-[ \t]+)?)([A-Za-z_][\w.-]*)([ \t]*:[ \t]*|[ \t]*=[ \t]*)(\S.*)$/gm, (whole, head: string, name: string, sign: string, value: string) =>
    secretName(name) && !PLAIN.test(value.trim()) && !REFERENCE.test(value.trim()) ? `${head}${name}${sign}${HIDDEN}` : whole,
  );
  out = out.replace(/^([ \t]*(?:requirepass|masterauth)[ \t]+)(\S+)/gm, `$1${HIDDEN}`);
  return out.replace(LONG_WORD, (word, at: number, whole: string) => (looksRandom(word) && !/SHA256:$/i.test(whole.slice(Math.max(0, at - 7), at)) ? HIDDEN : word));
}

// ---------------------------------------------------------------------------
// Files that are secret as a whole
// ---------------------------------------------------------------------------

const DOTENV = /(^|\/)\.env(\.[\w.-]+)?$/;
const DOTENV_SAMPLE = /\.(example|sample|template|tpl|dist|defaults?|schema)$/i;
const SECRET_FILES: RegExp[] = [
  /(^|\/)g?shadow-?$/,
  /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)(_sk)?|ssh_host_\w+_key)$/,
  /\.(key|p12|pfx|jks|keystore|ppk|kdbx)$/i,
  /(^|\/)privkey\d*\.pem$/,
  /(^|\/)\.(pgpass|netrc|git-credentials|my\.cnf|mylogin\.cnf|npmrc|pypirc|htpasswd|vault-token|dockercfg)$/,
  /(^|\/)(\.docker\/config\.json|\.aws\/credentials|\.kube\/config|\.config\/gh\/hosts\.yml)$/,
  /(^|\/)(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
  /(^|\/)environ$/,
  /(^|\/)run\/secrets(\/|$)/,
];

export const isDotenv = (path: string): boolean => DOTENV.test(path) && !DOTENV_SAMPLE.test(path);

/** Whether a file holds nothing but secrets, so that hiding parts of it is not enough. (`.env` files are masked by name instead.) */
export const isSecretFile = (path: string): boolean => SECRET_FILES.some((pattern) => pattern.test(path));

/** Programs that say something about a file, or repeat their own arguments, but never print what is in it. */
const NOT_CONTENT = new Set(['ls', 'stat', 'find', 'test', '[', 'realpath', 'readlink', 'dirname', 'basename', 'du', 'df', 'file', 'wc', 'which', 'whereis', 'type', 'echo', 'printf', 'tree', 'lsof', 'pgrep', 'ps', 'getent', 'systemctl', 'docker', 'cmp']);
/** What a wildcard could stand for. */
const EXAMPLES = ['/etc/shadow', '/etc/gshadow', '/root/.env', '/root/.pgpass', '/root/.netrc', '/root/.git-credentials', '/root/.ssh/id_rsa', '/root/.ssh/id_ed25519', '/home/user/.env', '/home/user/.ssh/id_rsa', '/home/user/.ssh/id_ed25519', '/proc/1/environ', '/etc/ssl/private/server.key', '/run/secrets/db'];

function couldBeSecret(word: Word): boolean {
  const path = word.text.replace(/^--?[\w-]+=/, '');
  if (isSecretFile(path) || isDotenv(path)) return true;
  if (!word.wild) return false;
  // `$_` is the last word of the command before.
  if (/\$\{?_\b/.test(path)) return true;
  // `cat *`: too little to go by, and what it prints is masked by shape and by name anyway.
  const fixed = path.replace(/\$(\{[^}]*\}|\w+)/g, '*');
  if (fixed.replace(/[*?[\]{},/]/g, '').length < 2) return false;
  const pattern = fixed
    .replace(/[.+^$()|\\]/g, '\\$&')
    .replace(/\*+/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\{([^{}]*)\}/g, (_match, inner: string) => `(${inner.replace(/,/g, '|')})`);
  try {
    const matcher = new RegExp(fixed.startsWith('/') ? `^${pattern}$` : `(^|/)${pattern}$`);
    return EXAMPLES.some((example) => matcher.test(example));
  } catch {
    return true;
  }
}

/**
 * Why a reading command may not run without `reveal`: it prints a file that is secret as a whole, or it encodes
 * what it prints, so that secrets in it could not be recognised. Null when neither.
 */
export function readsSecrets(command: string): string | null {
  for (const segment of splitCommand(command) ?? []) {
    const parsed = shellWords(segment);
    if (parsed === null || parsed.words.length === 0) continue;
    const words = parsed.words[0]!.text === 'timeout' ? parsed.words.slice(2) : parsed.words;
    const program = words[0]?.text.split('/').pop() ?? '';
    const args = words.slice(1);
    if ((program === 'base64' && !args.some((word) => /^(-[a-zA-Z]*d|--decode)/.test(word.text))) || program === 'xxd' || program === 'od') return `${program} encodes what it prints`;
    if (NOT_CONTENT.has(program)) continue;
    const found = args.find(couldBeSecret);
    if (found !== undefined) return `${found.text} holds secrets`;
  }
  return null;
}

/** `grep -rn` output (`path:line:text`) with the text of secret files hidden. */
export function maskSearch(output: string, options: MaskOptions = {}): string {
  const lines = output.split('\n').map((line) => {
    const match = /^(.+?):(\d+):(.*)$/.exec(line);
    if (match === null) return line;
    if (isSecretFile(match[1]!)) return `${match[1]}:${match[2]}:${HIDDEN}`;
    return isDotenv(match[1]!) ? `${match[1]}:${match[2]}:${maskText(match[3]!, { ...options, dotenv: true })}` : line;
  });
  return maskText(lines.join('\n'), options);
}

// ---------------------------------------------------------------------------
// Values the panel stores
// ---------------------------------------------------------------------------

/** Long and mixed enough that hiding it everywhere does not blank out ordinary words (`postgres`, `production`). */
const distinctive = (value: string): boolean => value.length >= 16 || (value.length >= 8 && /\d/.test(value) && /[A-Za-z]/.test(value));

/** The secret variables and service passwords this panel holds, longest first. */
export function storedSecrets(ctx: Context): string[] {
  const values = new Set<string>();
  for (const { key, value } of ctx.stores.env.everything()) {
    if (!SECRET_VARIABLE.test(key)) continue;
    // An address is not a secret; the password inside it is.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) for (const match of value.matchAll(URL_PASSWORD)) values.add(match[2]!);
    else values.add(value);
  }
  for (const service of ctx.stores.services.listAll()) values.add(service.credentials.password);
  return [...values].filter((value) => typeof value === 'string' && distinctive(value)).sort((a, b) => b.length - a.length);
}
