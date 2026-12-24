import type http from "node:http";
import { handleDealBrainRequest } from "../src/app-handler.ts";

export default async function handler(req: http.IncomingMessage, res: http.ServerResponse) {
  await handleDealBrainRequest(req, res);
}
