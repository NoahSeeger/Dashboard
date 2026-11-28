/**
 * Server-side admin commands, run inside the container:
 *   docker exec kompass kompass pair <benutzername>
 */
import { join, resolve } from 'node:path';
import { Auth } from './auth.ts';
import { openDb } from './db.ts';
import { randomToken } from './lib/crypto.ts';

const HELP = `Kompass – Befehle

  kompass pair <benutzername>   Einmal-Link erzeugen, der ein Gerät anmeldet (10 Minuten gültig).
                                Gibt es noch keinen Benutzer, wird er als Administrator angelegt.

Für einen fertigen Link KOMPASS_PUBLIC_URL setzen, z. B. https://kompass.example.com`;

const [cmd, name] = process.argv.slice(2);
if (cmd !== 'pair' || !name) {
  // "kompass nowisch" – the user name without the command
  if (cmd && !name && !cmd.startsWith('-') && cmd !== 'help' && cmd !== 'pair') console.log(`Meintest du: kompass pair ${cmd}\n`);
  else if (cmd === 'pair') console.log('Es fehlt der Benutzername: kompass pair <benutzername>\n');
  console.log(HELP);
  process.exit(cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 1);
}

const db = openDb(join(resolve(process.env.KOMPASS_CONFIG_DIR ?? '/config'), 'kompass.db'));
const auth = new Auth(db);
let user = auth.getUserByName(name.trim());
if (!user && auth.userCount() === 0) {
  // First user: an admin without a usable password – devices sign in via links only.
  user = await auth.createUser(name, randomToken(), name, true);
  console.log(`Administrator „${user.username}“ angelegt.`);
}
if (!user) {
  console.error(`Benutzer „${name}“ gibt es nicht. Vorhanden: ${auth.listUsers().map((u) => u.username).join(', ')}`);
  process.exit(1);
}

const path = `/#/pair/${auth.createPairCode(user.id)}`;
const base = process.env.KOMPASS_PUBLIC_URL?.replace(/\/+$/, '');
console.log(`
Einmal-Link für „${user.username}“ – 10 Minuten gültig, funktioniert genau einmal:

  ${base ? base + path : `https://<deine-kompass-adresse>${path}`}

Auf dem Gerät öffnen, das angemeldet werden soll. Nicht weitergeben.`);
db.close();
