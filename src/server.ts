import http from "node:http";
import { autoImportAgent, handleDealBrainRequest } from "./app-handler.ts";

const port = Number(process.env.PORT ?? 3002);

autoImportAgent.start();

const server = http.createServer((req, res) => {
  void handleDealBrainRequest(req, res);
});

server.listen(port, () => {
  console.log(`Deal Brain listening on http://localhost:${port}`);
});
