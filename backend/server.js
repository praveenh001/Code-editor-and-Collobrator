const { config } = require("./src/config/env");
const { createCodeSyncApp } = require("./src/app");

const { server, shutdown } = createCodeSyncApp(config);

server.listen(config.port, () => {
  console.log(`CodeSync backend listening on port ${config.port} (${config.nodeEnv})`);
});

const handleSignal = (signal) => {
  console.log(`Received ${signal}, shutting down gracefully...`);
  shutdown();
  process.exit(0);
};

process.on("SIGTERM", () => handleSignal("SIGTERM"));
process.on("SIGINT", () => handleSignal("SIGINT"));
