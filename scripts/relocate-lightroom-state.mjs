// Lightroom MCP 0.27.0 cannot create its bridge lock in the default profile
// directory from this client. Keep the upstream lock and broker together.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = path.join(root, 'runtime/lightroom/node/node_modules/@mskalski/lightroom-mcp');
const metadata = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
if (metadata.name !== '@mskalski/lightroom-mcp' || metadata.version !== '0.27.0') {
  throw new Error('Expected upstream Lightroom MCP 0.27.0');
}

const original = 'path.join(os.homedir(), ".config", "lightroom-mcp")';
const replacement = '(process.env.LIGHTROOM_MCP_STATE_DIR || ' + original + ')';
const changes = ['instance-lock.js', 'broker.js'].map(name => {
  const file = path.join(pkg, 'dist', name);
  const contents = fs.readFileSync(file, 'utf8');
  if (contents.split(original).length !== 2) {
    throw new Error('Unexpected upstream expression in ' + name);
  }
  return { file, contents, output: contents.includes(replacement)
    ? contents
    : contents.replace(original, replacement) };
});

for (const { file, contents, output } of changes) {
  if (contents !== output) fs.writeFileSync(file, output, 'utf8');
}
console.log('Lightroom MCP bridge state path is configurable.');
