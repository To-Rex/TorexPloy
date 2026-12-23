/** What a model may read of an answer: secret values are hidden, everything else arrives as it was. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDotenv, isSecretFile, maskSearch, maskText, readsSecrets } from './secrets.ts';

const HASH = '$y$j9T$abcdefghijklmnop$QWERTYUIOPasdfghjklzxcvbnm0123456789abcdefg';

test('secret values in text are hidden by shape and by name, and the rest stays', () => {
  const cases: [string, string][] = [
    [`root:${HASH}:19000:0:99999:7:::`, 'root:[hidden]:19000:0:99999:7:::'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz\nAAAAC3Nz\n-----END OPENSSH PRIVATE KEY-----\nafter', '-----BEGIN OPENSSH PRIVATE KEY-----\n[hidden]\n[hidden]\n-----END OPENSSH PRIVATE KEY-----\nafter'],
    ['DB_PASSWORD=hunter2\nPORT=3000', 'DB_PASSWORD=[hidden]\nPORT=3000'],
    ['export API_TOKEN="a b c" # why', 'export API_TOKEN=[hidden] # why'],
    ['DB_PASSWORD=with spaces in it', 'DB_PASSWORD=[hidden]'],
    ['            "Env": ["POSTGRES_PASSWORD=p w d", "PATH=/bin"]', '            "Env": ["POSTGRES_PASSWORD=[hidden]", "PATH=/bin"]'],
    ['PATH=/bin\0SECRET_KEY=abc\0HOME=/root', 'PATH=/bin\0SECRET_KEY=[hidden]\0HOME=/root'],
    ['postgres://app:s3cr3t@db:5432/app redis://:pw@cache', 'postgres://app:[hidden]@db:5432/app redis://:[hidden]@cache'],
    ['{"user":"a","password":"x\\"y","auth":"dXNlcg=="}', '{"user":"a","password":"[hidden]","auth":"[hidden]"}'],
    ['  password: hunter2\n  passwordless: x\n  secret: true', '  password: [hidden]\n  passwordless: x\n  secret: true'],
    ['requirepass foobared', 'requirepass [hidden]'],
    ['Authorization: Bearer abcdefghijklmnop', 'Authorization: [hidden]'],
    ['curl -H "X: Bearer abcdefghijklmnop"', 'curl -H "X: Bearer [hidden]"'],
    [`token ghp_${'a'.repeat(36)} ploy_${'b'.repeat(40)}`, 'token [hidden] [hidden]'],
    ['/srv/app/run.sh:12:API_KEY=abc def', '/srv/app/run.sh:12:API_KEY=[hidden]'],
  ];
  for (const [text, expected] of cases) assert.equal(maskText(text), expected);
  assert.equal(maskText('stored value Zq8-long-enough here', { known: ['Zq8-long-enough'] }), 'stored value [hidden] here');
  assert.equal(maskText('NAME=x\nODD=y\n# OLD=z', { dotenv: true }), 'NAME=[hidden]\nODD=[hidden]\n# OLD=[hidden]');
});

test('ordinary output is not touched', () => {
  const plain = [
    'Filesystem      Size  Used Avail Use% Mounted on\n/dev/sda1        40G   12G   28G  30% /',
    'PermitRootLogin no\nPasswordAuthentication no\nAuthorizedKeysFile .ssh/authorized_keys',
    'passwd:         files systemd\nshadow:         files',
    'CONTAINER ID   IMAGE        COMMAND                  CREATED\n3f2a1b        postgres:17  "docker-entrypoint.s…"   2 days ago',
    'root:x:0:0:root:/root:/bin/bash\npostgres:x:999:999::/var/lib/postgresql:/bin/bash',
    '  "id": "app_1", "tokenCount": 5, "status": "running"',
    'PASSWORD=${DB_PASSWORD}\nTOKEN=$(cat /run/token)\nKEY=$OTHER',
    'GET /login?next=/ 200 12ms https://shop.example.uz/a:b@c',
    'Dec 24 02:26:01 host sshd[1]: Accepted publickey for root from 10.0.0.1 port 5 ssh2',
  ];
  for (const text of plain) assert.equal(maskText(text), text);
  // Source code: a name is not a value, but a real key is still a real key.
  const code = 'const API_KEY = process.env.API_KEY;\ntype A = { password: string };\n[hidden] { display: none }\nTOKEN=abc';
  assert.equal(maskText(code, { code: true }), code);
  assert.equal(maskText(`const key = "sk-${'a'.repeat(30)}";`, { code: true }), 'const key = "[hidden]";');
});

test('masking takes time that grows with the text, and keeps its lines', () => {
  const hostile = ['a'.repeat(1_000_000), 'A='.repeat(300_000), '"a":"'.repeat(150_000), '-----BEGIN PRIVATE KEY-----'.repeat(20_000), '$6$'.repeat(200_000), 'x:1:'.repeat(200_000), 'PASSWORD='.repeat(80_000), 'a://b:'.repeat(120_000)];
  for (const text of hostile) {
    const started = performance.now();
    maskText(text);
    assert.ok(performance.now() - started < 3_000, `${text.slice(0, 12)}… took ${Math.round(performance.now() - started)} ms`);
  }
  const lines = `a\nDB_PASSWORD=x\n-----BEGIN PRIVATE KEY-----\n1\n2\n-----END PRIVATE KEY-----\nz`;
  assert.equal(maskText(lines).split('\n').length, lines.split('\n').length);
});

test('files that are secret as a whole are known by name, however a command names them', () => {
  for (const path of ['/etc/shadow', '/etc/gshadow-', '/root/.ssh/id_ed25519', '/etc/ssh/ssh_host_rsa_key', '/data/secret.key', '/etc/letsencrypt/live/x/privkey.pem', '/root/.pgpass', '/root/.docker/config.json', '/proc/1/environ', '/run/secrets/db']) assert.ok(isSecretFile(path), path);
  for (const path of ['/etc/passwd', '/root/.ssh/id_rsa.pub', '/root/.ssh/authorized_keys', '/etc/letsencrypt/live/x/fullchain.pem', '/etc/docker/daemon.json', '/srv/app/config.json']) assert.ok(!isSecretFile(path), path);
  assert.ok(isDotenv('/srv/.env.production') && !isDotenv('/srv/.env.example') && !isDotenv('/srv/environment.ts'));

  const refused = String.raw`
cat /etc/shadow
sudo -n true; cat /etc/shadow
head -1 "/etc/sha"dow
cat /etc/sh\adow
cat /etc/sh?dow
cat /etc/s*
cat /etc/{shadow,hosts}
cat /etc/[s]hadow
cat /etc/sh$x/../shadow
cat $HOME/.pgp*
echo /run/secrets/db; cat $_
grep -r . /run/secrets
cat < /etc/shadow
awk -F: '{print $2}' /etc/shadow
cd /etc && cat shadow
grep root /etc/hosts /etc/shadow
timeout 5 cat /root/.ssh/id_rsa
cat $HOME/.ssh/id_ed25519
/usr/bin/tail -n 3 /srv/app/.env
strings /proc/1/environ
diff /etc/hosts /etc/shadow
sort /root/.pgpass | head
jq . /root/.docker/config.json
base64 /srv/app/config.yml
env | base64
cat /srv/x | xxd
od -c /srv/x
`.trim().split('\n');
  refused.push('cat /etc/sh${x}adow', 'cat "/etc/sh${x}adow"');
  for (const command of refused) assert.ok(readsSecrets(command) !== null, command);

  const allowed = String.raw`
ls -la /root/.ssh/id_rsa
stat -c '%a %U' /etc/shadow
find / -name shadow
find /srv -name ".env*"
cat /etc/passwd
cat /etc/*release
cat /srv/app/.env.example
wc -l /etc/shadow
echo aGk= | base64 -d
docker inspect api
env
grep -rn listen /etc/nginx
tail -n 50 /var/log/*.log
grep -E "[a-z]*" /etc/hosts
cat $HOME/notes.txt
cat "$FILE"
cat /etc/nginx/*.conf
cat /etc/ssh/sshd_config
`.trim().split('\n');
  for (const command of allowed) assert.equal(readsSecrets(command), null, command);
});

test('a search through secret files shows where, not what', () => {
  const output = '/srv/.env:3:STRIPE=abc\n/srv/.env.example:1:STRIPE=\n/etc/ssl/private/a.key:2:MIIE\n/srv/a.ts:9:const a = 1';
  assert.equal(maskSearch(output), '/srv/.env:3:STRIPE=[hidden]\n/srv/.env.example:1:STRIPE=\n/etc/ssl/private/a.key:2:[hidden]\n/srv/a.ts:9:const a = 1');
});
