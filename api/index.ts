import dotenv from "dotenv";
import { createApiApp } from "../serverApp.ts";

dotenv.config({ quiet: true });

const app = createApiApp();

export default app;
