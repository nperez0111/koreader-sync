import { serve } from "./src/index";

const port = Number(process.env.PORT) || 3000;
const hostname = process.env.HOST || "0.0.0.0";

// Docker runs this executable a second time to probe the running server.
if (Bun.argv[2] === "--healthcheck") {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  process.exit(response.ok ? 0 : 1);
}

const server = serve(hostname, port);
console.info(`KOReader Sync Server listening on ${server.url}`);
