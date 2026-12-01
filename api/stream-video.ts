import type { IncomingMessage, ServerResponse } from "http";
import { handleStreamVideoRequest } from "../streamVideoProxy.js";

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  return handleStreamVideoRequest(req, res);
}
