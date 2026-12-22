// A fake Power Platform CLI. FAKE_PAC holds { fail }: `signed-out`, `exit` or `message`.
import * as fs from 'node:fs';
import * as https from 'node:https';

const args = process.argv.slice(2);
const { fail } = JSON.parse(process.env.FAKE_PAC ?? '{}');
const option = (name) => args[args.indexOf(name) + 1];
if (args.join(' ') === 'auth who') {
  console.log(fail === 'signed-out' ? 'No profiles were found' : 'Connected as dev@contoso.com\n\nType:   User\nCloud:  Public\nUser:   dev\n');
  process.exit(fail === 'signed-out' ? 1 : 0);
}
if (fail === 'message') {
  console.log('Connected...\nError: the file is locked');
  process.exit(0);
}
if (fail) {
  console.error('not allowed');
  process.exit(3);
}
const content = fs.readFileSync(option('--pluginFile'));
const version = /<version>(.*?)<\/version>/.exec(content.toString('latin1'))?.[1];
const body = JSON.stringify({ args, id: option('--pluginId'), version, content: content.toString('base64') });
const request = https.request(
  `${option('--environment')}/api/data/v9.2/FakePush`, { method: 'POST', ca: fs.readFileSync(process.env.SSL_CERT_FILE) },
  (response) => response.resume().on('end', () => console.log('Plug-in updated')),
);
request.end(body);
