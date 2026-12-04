import { ProxyCore } from './proxy-core.mjs';
import { PanelServer } from './panel-server.mjs';

async function main() {
  const core = new ProxyCore();
  const inboundPort = await core.startInbound();

  let panel;
  const shutdown = async () => {
    core._removeRuntimeFile();
    await Promise.race([
      Promise.allSettled([panel ? panel.stop() : Promise.resolve(), core.stopInbound()]),
      new Promise((r) => setTimeout(r, 300)),
    ]);
    process.exit(0);
  };

  panel = new PanelServer(core, { onShutdown: shutdown });
  await panel.start();
  core._writeRuntimeFile({ panelUrl: panel.getUrl() });

  console.log(`Proxy inbound listening on http://127.0.0.1:${inboundPort}`);
  console.log(`Web panel available at ${panel.getUrl()}`);

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
