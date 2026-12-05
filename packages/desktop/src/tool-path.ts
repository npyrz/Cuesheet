import { posix } from "node:path";

/** Finder and login items launch the embedded daemon without a shell profile.
 * Extend its inherited PATH once so probes, shebangs and terminal commands
 * all resolve the same tools, including an explicitly preferred installation. */
export function macToolPath(
  inherited: string | undefined,
  home: string,
  arch: string,
): string {
  const dirs = (inherited || "/usr/bin:/bin:/usr/sbin:/sbin").split(":");
  dirs.push(posix.join(home, ".local", "bin"));
  if (arch === "arm64") dirs.push("/opt/homebrew/bin");
  dirs.push("/usr/local/bin");
  return [...new Set(dirs)].join(":");
}
