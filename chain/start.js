// Starts a node. It checks the Node.js version first, so an old one gets a clear message instead of an error, then
// loads the node (start-node.js). See README.md for the options. To mine on the testnet:
//   node start.js --mine <your address>
const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`Sphragis needs Node.js 22 or later, and this is Node.js ${process.versions.node}.
Get the LTS version from https://nodejs.org, or:
  Mac:      brew install node
  Windows:  winget install OpenJS.NodeJS.LTS
  Linux:    nvm install 22   (nvm: https://github.com/nvm-sh/nvm)`);
  process.exit(1);
}
await import('./start-node.js');
