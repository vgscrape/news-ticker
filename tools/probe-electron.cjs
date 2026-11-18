// Runs tools/probe.mjs inside Electron so its requests use the app's network stack and Reddit
// can be read in a hidden window. A CommonJS launcher, because Electron doesn't fire "ready"
// while an ES module entry point is still awaiting at the top level.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, net } = require('electron');

// The Reddit reader opens and closes a hidden window; closing the last one mustn't end the run.
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  require('../src/feeds.js').setFetch(net.fetch);
  try {
    await import(pathToFileURL(path.join(__dirname, 'probe.mjs')).href);
    app.quit();
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
