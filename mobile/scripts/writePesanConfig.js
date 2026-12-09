// Writes dist/pesan/config.js for the customer QR ordering page (public/pesan/).
//
// That page is plain HTML outside the Expo bundle, so it cannot read
// EXPO_PUBLIC_* itself. Run after `expo export -p web` (npm run build:web), with
// the same environment the web build uses. Both values are public by design —
// the publishable key already ships inside the app — but they are kept out of
// git like the app's own .env.
const fs = require("fs");
const path = require("path");

const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!url || !key) {
  console.error("writePesanConfig: EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY must be set.");
  process.exit(1);
}

const outDir = path.join(__dirname, "..", process.argv[2] || "dist", "pesan");
if (!fs.existsSync(outDir)) {
  console.error(`writePesanConfig: ${outDir} does not exist — run expo export first.`);
  process.exit(1);
}

const body = `window.PAPPER_CONFIG = ${JSON.stringify({ supabaseUrl: url, anonKey: key })};\n`;
fs.writeFileSync(path.join(outDir, "config.js"), body);
console.log(`writePesanConfig: wrote ${path.join(outDir, "config.js")}`);
