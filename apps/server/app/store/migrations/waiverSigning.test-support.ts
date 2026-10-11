import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type SignedWaiver, WAIVER_NAMESPACE, type Waiver, canonicalWaiver } from "./waivers";

// Throwaway approver keys for tests: real `ssh-keygen`, a temp dir, never a repo key.

export interface Approver {
  identity: string;
  keyFile: string;
}
export interface SigningWorld {
  dir: string;
  /** An `allowed_signers` file listing exactly `listed`. */
  allowedSigners: string;
  approvers: Record<string, Approver>;
}

function run(args: string[], input?: string): void {
  const r = spawnSync("ssh-keygen", args, { encoding: "utf8", ...(input && { input }) });
  if (r.status !== 0) throw new Error(`ssh-keygen ${args.join(" ")}: ${r.stderr || r.stdout}`);
}

/** Make an ed25519 key per identity; `listed` of them go into allowed_signers (the rest are strangers). */
export function makeSigningWorld(identities: string[], listed: string[]): SigningWorld {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-signers-"));
  const approvers: Record<string, Approver> = {};
  const lines: string[] = ["# throwaway test approvers"];
  for (const identity of identities) {
    const keyFile = path.join(dir, `${identity}.key`);
    run(["-q", "-t", "ed25519", "-N", "", "-C", identity, "-f", keyFile]);
    approvers[identity] = { identity, keyFile };
    if (listed.includes(identity)) {
      const pub = fs.readFileSync(`${keyFile}.pub`, "utf8").trim().split(" ");
      lines.push(`${identity} namespaces="${WAIVER_NAMESPACE}" ${pub[0]} ${pub[1]}`);
    }
  }
  const allowedSigners = path.join(dir, "allowed_signers");
  fs.writeFileSync(allowedSigners, `${lines.join("\n")}\n`);
  return { dir, allowedSigners, approvers };
}

/** Sign `canonicalWaiver(w)` with the approver's key (`-n genui-waiver`), exactly as the runbook says. */
export function signWaiver(w: Waiver, approver: Approver, dir: string): SignedWaiver {
  const msg = path.join(dir, `msg-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(msg, canonicalWaiver(w));
  run(["-Y", "sign", "-n", WAIVER_NAMESPACE, "-f", approver.keyFile, msg]);
  return { waiver: w, signature: fs.readFileSync(`${msg}.sig`, "utf8") };
}
