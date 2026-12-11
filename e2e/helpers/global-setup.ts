import { ensureDaemonBinaries } from "./daemon";

export default async function globalSetup() {
  await ensureDaemonBinaries();
}
