import { randomUUID } from "node:crypto";

/**
 * This process's identity, minted once per boot.
 *
 * Two things need to say "this node" in a vocabulary Postgres can compare:
 * the cross-instance bus, which drops the messages it published itself, and the
 * durable timer leases, which record which replica owns a wake (loom #380).
 * Both must agree, so the id is minted here — a module neither the HTTP layer
 * nor the composition root owns — rather than in whichever of them happened to
 * need it first.
 *
 * A uuid rather than the hostname or pod name deliberately: two replicas on one
 * host (a local `GENUI_CLUSTER=1` run, a rolling deploy mid-swap) would share a
 * hostname and therefore each other's lease.
 */
export const INSTANCE_ID = randomUUID();
