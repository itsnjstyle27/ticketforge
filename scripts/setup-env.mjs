// Creates .env from .env.example and fills every empty secret with random bytes.
// Refuses to overwrite an existing .env so a rerun can never rotate secrets by accident.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(root, ".env");
if (existsSync(target)) {
  console.log(".env already exists; leaving it untouched.");
  process.exit(0);
}

const secret = () => randomBytes(48).toString("base64url");
const password = () => randomBytes(12).toString("base64url");
const generated = {
  JWT_ACCESS_SECRET: secret,
  TICKET_QR_SECRET: secret,
  EMAIL_TOKEN_SECRET: secret,
  MOCK_PAYMENT_SECRET: secret,
  SEED_ADMIN_PASSWORD: password,
  SEED_USER_PASSWORD: password,
};

const lines = readFileSync(path.join(root, ".env.example"), "utf8").split(/\r?\n/);
const output = lines.map((line) => {
  const match = /^([A-Z0-9_]+)=$/.exec(line);
  const make = match && generated[match[1]];
  return make ? `${match[1]}=${make()}` : line;
});
writeFileSync(target, output.join("\n"));

const env = Object.fromEntries(output.filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
console.log("Created .env with fresh secrets.");
console.log(`Demo logins after \`pnpm db:seed\`: admin@ticketforge.local / ${env.SEED_ADMIN_PASSWORD}`);
console.log(`                                 asha@ticketforge.local  / ${env.SEED_USER_PASSWORD}`);
