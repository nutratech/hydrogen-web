/*
SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import {isPrincipal} from "./constants.js";

/** 00FC per-principal device-root state event. */
export const DEVICE_ROOT_TYPE = "m.room.device_root";
/** 00FC user epoch, which commits the master key. */
export const USER_EPOCH_TYPE = "m.room.user_epoch";
/** Always has its plan recomputed; see `recomputesPlan`. */
export const MERGE_EVENT_TYPE = "m.dmls.merge";
const COMMIT_EVENT_TYPE = "m.dmls.commit";

const B64U_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Decode unpadded base64url, returning undefined for anything malformed.
 * @param {unknown} value
 * @returns {Uint8Array|undefined}
 */
export function decodeB64u(value) {
    if (typeof value !== "string" || !B64U_RE.test(value)) {
        return undefined;
    }
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (value.length % 4)) % 4);
    try {
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
        const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        return canonical === value ? bytes : undefined;
    } catch (_) {
        return undefined;
    }
}

/** True for a canonical 32-byte unpadded base64url value. */
export function isB64u32(value) {
    return decodeB64u(value)?.length === 32;
}

/**
 * Canonical JSON: compact, object keys sorted at every depth. `registryJson` is
 * parsed strictly by `cygnus_dmls::registry_json`, which rejects any input that
 * does not round-trip through the same canonical writer.
 */
export function canonicalJson(value) {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(",")}]`;
    }
    if (value && typeof value === "object") {
        const keys = Object.keys(value).sort();
        return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
    }
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
        throw new Error("registryJson numbers must be safe integers");
    }
    return JSON.stringify(value);
}

function defer(reason) {
    return {reason};
}

function isObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function isUint(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function parseLink(crypto, link) {
    try {
        return crypto.parseLink(link);
    } catch (_) {
        return undefined;
    }
}

/** Why `event` cannot join the hash chain, or undefined when it can. */
function verifyEvent(crypto, event) {
    const id = event?.event_id;
    if (typeof id !== "string" || !crypto.verifyEventId(event, id).ok) {
        return "bad_event_id";
    }
    // Epochs carry only server signatures; their link chains authenticate them.
    if (event.type === USER_EPOCH_TYPE || event.type === "m.room.server_epoch") {
        return undefined;
    }
    if (!isPrincipal(event.sender)) {
        return "bad_sender";
    }
    const certificate = event.device_certificate;
    if (!isObject(certificate) || !crypto.verifyDeviceSignature(
        event, event.sender, certificate.device_id, certificate.device_key).ok) {
        return "bad_signature";
    }
    return undefined;
}

/**
 * Reassemble and verify one principal's active epoch links. Epoch events carry
 * slices: an introduction has genesis, an advancement extends the tip cited in
 * `auth_events`, so the full chain is the union across the ancestry.
 */
function verifyUserEpochs(crypto, principal, epochEvents) {
    const byHeight = new Map();
    for (const event of epochEvents) {
        // A relayed event's restatement is unauthenticated, so one malformed
        // relay must not poison a principal whose own chain is valid. Only a
        // self-sent epoch's defects are fatal; a relay's structurally broken
        // slice is ignored. Genuine links still merge, and a differing link at
        // a known height freezes as `master_conflict` because a relay cannot
        // forge a signature.
        const selfSent = event.sender === principal;
        const links = event.content?.links;
        const height = event.content?.height;
        const slice = [];
        let sliceHeight = -1;
        let sliceMaster;
        let malformed = !Array.isArray(links) || links.length === 0 || !isUint(height);
        for (const link of malformed ? [] : links) {
            if (typeof link !== "string") {
                malformed = true;
                break;
            }
            const parsed = parseLink(crypto, link);
            if (!parsed || !isUint(Number(parsed.height))) {
                malformed = true;
                break;
            }
            slice.push({link, parsed});
            if (Number(parsed.height) >= sliceHeight) {
                sliceHeight = Number(parsed.height);
                sliceMaster = parsed.master_key;
            }
        }
        if (malformed) {
            if (selfSent) {
                return {reason: "bad_user_epoch"};
            }
            continue;
        }
        // A self-sent epoch must restate its own slice tip exactly. A relay
        // that restates something else contributes its verified links only.
        if (selfSent && (sliceHeight !== height || sliceMaster !== event.content.master_key)) {
            return {reason: "bad_user_epoch"};
        }
        for (const {link, parsed} of slice) {
            const known = byHeight.get(parsed.height);
            if (known && known.link !== link) {
                return {reason: "master_conflict"};
            }
            byHeight.set(parsed.height, {link, parsed});
        }
    }
    const chain = [...byHeight.entries()]
        .sort(([left], [right]) => Number(left) - Number(right))
        .map(([, entry]) => entry);
    const verified = crypto.verifyChain(chain.map(entry => entry.link));
    if (!verified.ok || verified.principal !== principal) {
        return {reason: "bad_user_chain"};
    }
    const master = chain[0]?.parsed.master_key;
    if (!isB64u32(master) || chain.some(entry => entry.parsed.master_key !== master)) {
        return {reason: "bad_user_chain"};
    }
    // Only the links are authenticated; the tip is the highest verified link.
    return {height: Number(chain[chain.length - 1].parsed.height), master};
}

/**
 * The event ids a merge or plan-bearing commit's registry must be scoped to:
 * the branches it resolves.
 * Each reference is `{mls_epoch, commit_id, event_id}`; the genesis reference
 * has no room event.
 * @param {object} content
 * @returns {string[]}
 */
export function requestedBranchEventIds(content) {
    const resolves = content?.resolves;
    if (!Array.isArray(resolves)) {
        return [];
    }
    const ids = [];
    for (const ref of resolves) {
        if (typeof ref?.event_id === "string" && !ids.includes(ref.event_id)) {
            ids.push(ref.event_id);
        }
    }
    return ids;
}

/**
 * Derive the canonical `registryJson` for one merge or plan-bearing commit from
 * a bundle of events the caller has already verified.
 *
 * The registry is a trust boundary: the bundle must contain the requested
 * branch events and, transitively, every event their `auth_events` cite. With
 * `crypto`, those events and every identity event used must hash to their IDs,
 * non-epoch ones must carry a valid device signature, each device root a valid
 * `master_signature`, and active user epochs must reconstruct one verified
 * genesis-first link chain whose master key matches their `master_key` field.
 * A burned principal defers the build unless the caller already lists every
 * visible device key as revoked; burn proofs cannot be checked here.
 * The builder never falls back to current room state, never guesses at a
 * missing root or certificate, and never mutates the bundle. Any gap returns
 * `{reason}`, which keeps the apply or join deferred and changes nothing.
 *
 * @param {object} input
 * @param {object[]} input.events full events
 * @param {string[]} input.requested event ids of the branches being merged
 * @param {string[]} input.revoked 32-byte unpadded base64url device keys the
 *     caller's source confirms are revoked; `[]` means it confirms none is.
 *     This is required so silence can never be read as "nothing revoked".
 * @param {{principal: string, deviceId: string}[]} [input.revokedDevices]
 *     device IDs to revoke, resolved to keys through the ancestry's certificates
 * @param {object} [input.crypto] loaded `CygnusVerifier`-compatible checker.
 *     When supplied, the checks above run. Server/custodian signatures are
 *     not checked here.
 * @returns {{registryJson: string}|{reason: string}}
 */
export function buildRegistryJson({
    events, requested, revoked, revokedDevices = [], crypto, principals,
}) {
    if (!Array.isArray(events)) {
        return defer("bundle_events");
    }
    if (!Array.isArray(requested) || requested.length === 0) {
        return defer("missing_requested");
    }
    if (!Array.isArray(revoked)) {
        return defer("bad_revocations");
    }

    const byId = new Map();
    for (const event of events) {
        if (!isObject(event) || typeof event.event_id !== "string") {
            return defer("bundle_event");
        }
        if (byId.has(event.event_id)) {
            return defer("bundle_duplicate_event");
        }
        byId.set(event.event_id, event);
    }

    // Walk `auth_events` from every requested branch. Identity entries come from
    // the auth ancestry, not from the branch events themselves.
    const ancestry = new Map();
    const queue = [];
    for (const id of requested) {
        const branch = byId.get(id);
        if (!branch) {
            return defer("missing_branch");
        }
        queue.push(branch);
    }
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const event = queue[cursor];
        if (ancestry.has(event.event_id)) {
            continue;
        }
        ancestry.set(event.event_id, event);
        const authEvents = event.auth_events ?? [];
        if (!Array.isArray(authEvents)) {
            return defer("bad_auth_events");
        }
        for (const authId of authEvents) {
            const authEvent = byId.get(authId);
            if (!authEvent) {
                return defer("missing_auth_event");
            }
            queue.push(authEvent);
        }
    }
    // Identity state is scoped to the requested branch, not to its
    // `auth_events`: those cite only the sender's own epoch and device root
    // (00FC §5.1), so a joiner would never see other members. The bundle is
    // delivered for this branch, and every identity event used below is
    // verified on its own. v1 trusts delivery for causal scoping and
    // completeness; nothing here detects a withheld newer root.
    const identityEvents = events;
    // `principals` optionally restricts the registry to the group's branches
    // and resulting tree (00FC §10.1, Rule 7), including members a merge
    // removes. Without it, an unrelated room principal's incomplete identity
    // events could defer every build.
    const inScope = principal => !principals || principals.has(principal);
    if (crypto) {
        // The registry is only as trustworthy as the event IDs and signatures
        // it was derived from: auth_events and previous_root are hashes, so a
        // mutated event must never contribute identity state.
        // Certificate carriers outside the ancestry are verified below, once
        // the principals with roots are known.
        const upfront = new Set([...ancestry.values(), ...identityEvents.filter(
            event => inScope(event.state_key) &&
                (event.type === USER_EPOCH_TYPE || event.type === DEVICE_ROOT_TYPE))]);
        for (const event of upfront) {
            const failure = verifyEvent(crypto, event);
            if (failure) {
                return defer(failure);
            }
        }
    }

    // `m.room.user_epoch`: one master key per principal, at the highest height.
    const epochsByPrincipal = new Map();
    for (const event of identityEvents) {
        if (event.type !== USER_EPOCH_TYPE || event.content?.status !== "active") {
            continue;
        }
        if (!inScope(event.state_key)) {
            continue;
        }
        // Any member may relay an epoch (00FC §5.3); the verified link chain
        // authenticates it. Without `crypto` nothing does, so require self.
        if (!isPrincipal(event.state_key) || (!crypto && event.sender !== event.state_key)) {
            return defer("bad_user_epoch");
        }
        const events = epochsByPrincipal.get(event.state_key) ?? [];
        events.push(event);
        epochsByPrincipal.set(event.state_key, events);
    }
    const masterByPrincipal = new Map();
    for (const [principal, epochEvents] of epochsByPrincipal) {
        if (crypto) {
            const checked = verifyUserEpochs(crypto, principal, epochEvents);
            if (checked.reason) {
                return defer(checked.reason);
            }
            masterByPrincipal.set(principal, {height: checked.height, key: checked.master});
            continue;
        }
        for (const event of epochEvents) {
            const masterKey = event.content?.master_key;
            const height = event.content?.height;
            if (!isB64u32(masterKey) || !isUint(height)) {
                return defer("bad_master_key");
            }
            const previous = masterByPrincipal.get(principal);
            if (previous && previous.height === height && previous.key !== masterKey) {
                return defer("master_conflict");
            }
            if (!previous || height > previous.height) {
                masterByPrincipal.set(principal, {height, key: masterKey});
            }
        }
    }

    // A burned principal must never resolve from its earlier active state.
    // The builder cannot verify the equivocation proof, so it accepts a burn
    // only when the caller has already revoked every device certified under
    // that principal's active root. Those are the only devices that can still
    // be active; certificates under superseded roots are already inactive and
    // need not be revoked. A burn with no resolvable active root defers.
    const burned = identityEvents.filter(
        event => event.type === USER_EPOCH_TYPE && event.content?.status === "burned" &&
            inScope(event.state_key));
    const burnedPrincipals = new Set(burned.map(event => event.state_key));

    // `m.room.device_root`: the complete chain per principal, ascending by
    // (userEpochHeight, generation). The native parser requires exactly that
    // principal-major order, so sort it here.
    const rootsByPrincipal = new Map();
    for (const event of identityEvents) {
        if (event.type !== DEVICE_ROOT_TYPE) {
            continue;
        }
        if (!inScope(event.state_key)) {
            continue;
        }
        if (!isPrincipal(event.state_key) || event.sender !== event.state_key) {
            return defer("bad_device_root");
        }
        const content = event.content ?? {};
        const height = content.user_epoch_height;
        const generation = content.generation;
        const previousRoot = content.previous_root ?? null;
        if (!isB64u32(content.self_signing_key) || !isUint(height) || !isUint(generation) ||
            generation < 1 || (previousRoot !== null && typeof previousRoot !== "string")) {
            return defer("bad_device_root");
        }
        if (crypto) {
            const master = masterByPrincipal.get(event.state_key);
            // 00FC §2.5 keeps `master_key` identical across every user link, so
            // one verified key covers all epoch heights. `height` is the root's
            // claimed epoch height; a value above the authenticated epoch tip
            // is not in this branch's causal past.
            if (!master || height > master.height) {
                return defer(burnedPrincipals.has(event.state_key)
                    ? "principal_burned" : "missing_master_key");
            }
            if (typeof content.master_signature !== "string" ||
                !crypto.verifyDeviceRootMaster(event.state_key, height, generation,
                    content.self_signing_key, previousRoot, master.key, content.master_signature).ok) {
                return defer("bad_device_root_signature");
            }
        }
        const roots = rootsByPrincipal.get(event.state_key) ?? [];
        roots.push({height, generation, eventId: event.event_id, key: content.self_signing_key, previousRoot});
        rootsByPrincipal.set(event.state_key, roots);
    }

    const roots = [];
    for (const [principal, chain] of [...rootsByPrincipal.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        if (!masterByPrincipal.has(principal)) {
            return defer(burnedPrincipals.has(principal) ? "principal_burned" : "missing_master_key");
        }
        chain.sort((a, b) => a.height === b.height ? a.generation - b.generation : a.height - b.height);
        // A root names the event it replaces. If that event is absent from the
        // bundle, this is an incomplete state, not a permanent conflict: keep
        // it retryable instead of letting wasm reject the whole registry.
        const rootIds = new Set(chain.map(root => root.eventId));
        // Generation increments within an epoch height and restarts at 1
        // when a higher user epoch re-anchors the root chain.
        let previous = null;
        for (const root of chain) {
            if (root.previousRoot !== null && !rootIds.has(root.previousRoot)) {
                return defer("root_previous");
            }
            if (!previous) {
                if (root.generation !== 1) {
                    return defer("root_gap");
                }
                if (root.previousRoot !== null) {
                    return defer("root_previous");
                }
            } else if (root.height === previous.height) {
                if (root.generation !== previous.generation + 1) {
                    return defer("root_gap");
                }
                if (root.previousRoot !== previous.eventId) {
                    return defer("root_previous");
                }
            } else {
                // A higher user epoch re-anchors at generation 1, naming either
                // the last root at a lower height or null.
                if (root.generation !== 1) {
                    return defer("root_gap");
                }
                if (root.previousRoot !== null && root.previousRoot !== previous.eventId) {
                    return defer("root_previous");
                }
            }
            roots.push({
                principal,
                userEpochHeight: root.height,
                generation: root.generation,
                selfSigningKey: root.key,
            });
            previous = root;
        }
    }

    // Device certificates, including stale ones: merge planning needs them to
    // recognise and remove a device that rotated.
    const certificateByDeviceKey = new Map();
    const certificates = [];
    for (const event of identityEvents) {
        const certificate = event.device_certificate;
        if (certificate === undefined) {
            continue;
        }
        // Certificates outside the in-scope identity state (for example a
        // sender whose root this bundle does not carry) are not part of the
        // registry; they must not make an otherwise complete state fail.
        if (!inScope(event.sender) || !rootsByPrincipal.has(event.sender)) {
            continue;
        }
        if (!isPrincipal(event.sender) || !isObject(certificate)) {
            return defer("bad_certificate");
        }
        if (crypto) {
            const failure = verifyEvent(crypto, event);
            if (failure) {
                return defer(failure);
            }
        }
        const {version, device_id: deviceId, device_key: deviceKey,
            self_signing_key: selfSigningKey, self_signing_signature: selfSigningSignature,
            device_key_signature: deviceKeySignature} = certificate;
        if (version !== 1 || typeof deviceId !== "string" || deviceId.length === 0 ||
            !isB64u32(deviceKey) || !isB64u32(selfSigningKey) ||
            typeof selfSigningSignature !== "string" || !B64U_RE.test(selfSigningSignature) ||
            typeof deviceKeySignature !== "string" || !B64U_RE.test(deviceKeySignature)) {
            return defer("bad_certificate");
        }
        const existing = certificateByDeviceKey.get(deviceKey);
        if (existing) {
            if (existing.principal !== event.sender || existing.deviceId !== deviceId ||
                existing.canonical !== canonicalJson(certificate)) {
                return defer("certificate_conflict");
            }
            continue;
        }
        certificateByDeviceKey.set(deviceKey, {principal: event.sender, deviceId, canonical: canonicalJson(certificate)});
        certificates.push({principal: event.sender, certificate: {
            version, device_id: deviceId, device_key: deviceKey,
            self_signing_key: selfSigningKey,
            self_signing_signature: selfSigningSignature,
            device_key_signature: deviceKeySignature,
        }});
    }
    certificates.sort((a, b) => {
        const left = `${a.principal}\u0000${a.certificate.device_id}\u0000${a.certificate.device_key}`;
        const right = `${b.principal}\u0000${b.certificate.device_id}\u0000${b.certificate.device_key}`;
        return left < right ? -1 : left > right ? 1 : 0;
    });

    if (burnedPrincipals.size > 0) {
        // The active root is the highest one in the resolved chain; a device
        // is active only when certified by one of that root's self-signing
        // keys (compare `DeviceRootRegistry::member_key_is_active`).
        const activeKeys = new Map();
        for (const entry of roots) {
            const current = activeKeys.get(entry.principal);
            if (!current || entry.userEpochHeight > current.height) {
                activeKeys.set(entry.principal, {
                    height: entry.userEpochHeight,
                    keys: new Set([entry.selfSigningKey]),
                });
            } else if (entry.userEpochHeight === current.height) {
                current.keys.add(entry.selfSigningKey);
            }
        }
        for (const principal of burnedPrincipals) {
            const active = activeKeys.get(principal);
            if (!active) {
                return defer("principal_burned");
            }
            const covered = certificates
                .filter(entry => entry.principal === principal &&
                    active.keys.has(entry.certificate.self_signing_key))
                .every(entry => revoked.includes(entry.certificate.device_key) ||
                    revokedDevices.some(device => device.principal === principal &&
                        device.deviceId === entry.certificate.device_id));
            if (!covered) {
                return defer("principal_burned");
            }
        }
    }

    // A root with no certified device in ancestry cannot be resolved by wasm.
    for (const [principal] of rootsByPrincipal) {
        if (!certificates.some(entry => entry.principal === principal)) {
            return defer("root_without_certificate");
        }
    }

    // Every principal in the resulting tree must be covered. Leaving one out
    // makes wasm reject the commit permanently (`UncertifiedDevice`), so an
    // incomplete bundle defers instead.
    if (principals) {
        for (const principal of principals) {
            if (!masterByPrincipal.has(principal)) {
                return defer(burnedPrincipals.has(principal)
                    ? "principal_burned" : "missing_master_key");
            }
            if (!rootsByPrincipal.has(principal)) {
                return defer(burnedPrincipals.has(principal)
                    ? "principal_burned" : "missing_device_root");
            }
        }
    }

    const revokedKeys = [];
    const byDevice = certificates
        .filter(entry => revokedDevices.some(device => device.principal === entry.principal &&
            device.deviceId === entry.certificate.device_id))
        .map(entry => entry.certificate.device_key);
    for (const key of [...revoked, ...byDevice]) {
        if (!isB64u32(key)) {
            return defer("bad_revocation");
        }
        if (!revokedKeys.includes(key)) {
            revokedKeys.push(key);
        }
    }
    revokedKeys.sort();

    const masterKeys = [...masterByPrincipal.entries()]
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([principal, master]) => ({principal, key: master.key}));

    if (masterKeys.length === 0) {
        return defer("missing_master_key");
    }

    try {
        return {registryJson: canonicalJson({masterKeys, roots, certificates, revoked: revokedKeys})};
    } catch (_) {
        return defer("bad_registry");
    }
}

/**
 * Whether applying `event` makes wasm recompute a merge plan: every merge, and
 * a commit carrying a plan (a one-tip merge removing a revoked device).
 * @param {object} event
 * @returns {boolean}
 */
export function recomputesPlan(event) {
    if (event?.type === MERGE_EVENT_TYPE) {
        return true;
    }
    return event?.type === COMMIT_EVENT_TYPE &&
        Object.values(event.content?.plan ?? {}).some(list => Array.isArray(list) && list.length > 0);
}

/**
 * Fetch the tip bundle for a received commit, external commit or merge and
 * derive its registry.
 *
 * Returns the registry JSON string on success, or `{deferred: reason}` when the
 * bundle is unavailable, incomplete, or fails a rule. `DmlsService` turns the
 * latter into `deferred` / `registry_unavailable` with the reason attached.
 *
 * The registry is per call and never cached: revocation and rotation are
 * exactly what it must reflect.
 *
 * A merge registry always states whether any device is revoked, and wasm
 * trusts that statement. So `revoked: []` is only meaningful when a real
 * source confirms nothing is revoked for the requested branches. Without
 * such a source there is no defensible registry: the client defers with
 * `revocations_unavailable` rather than let the default empty list stand in
 * for "nobody is revoked".
 */
export class DmlsRegistry {
    /**
     * @param {object} options
     * @param {object} [options.hsApi] HomeServerApi with `cygnusTipBundle`
     * @param {(roomId: string, requested: string[]) => Promise<string[]>} [options.getRevokedDeviceKeys]
     *     Returns every revoked device key relevant to the requested branch
     *     events. Returning `[]` asserts that none is revoked; the source must
     *     cover every principal in scope, not just the local user's devices.
     * @param {() => {principal: string, deviceId: string}[]} [options.getRevokedDevices]
     *     devices this client knows are revoked, resolved through certificates
     *     in the registry's auth ancestry
     * @param {object} [options.crypto] loaded wasm verifier used to check event
     *     IDs, device signatures and user-epoch link chains
     */
    constructor({hsApi, getRevokedDeviceKeys, getRevokedDevices, crypto} = {}) {
        this._hsApi = hsApi;
        this._getRevokedDeviceKeys = getRevokedDeviceKeys;
        this._getRevokedDevices = getRevokedDevices;
        this._crypto = crypto;
    }

    /**
     * A merge or plan-bearing commit is scoped to the branches it resolves;
     * any other commit is scoped to the event itself.
     * @param {string} roomId
     * @param {object} event a received commit, external commit or merge
     * @param {Set<string>} [principals] principals in the resulting MLS tree
     * @returns {Promise<string|{deferred: string}>}
     */
    async getRegistryJson(roomId, event, principals) {
        const requested = recomputesPlan(event) ?
            requestedBranchEventIds(event.content) : [event.event_id];
        if (requested.length === 0) {
            return {deferred: "missing_requested"};
        }
        return this.getRegistryJsonForBranches(roomId, requested, principals);
    }

    /**
     * Derive the registry for an explicit set of branch event ids. Joins use
     * this with the Commit that creates the state (the Welcome's
     * `commit_event_id`, or an external commit's `target.event_id`).
     * @param {string} roomId
     * @param {string[]} requested branch event ids
     * @param {Set<string>} [principals] principals in the resulting MLS tree;
     *     out-of-scope identity state is ignored. `undefined` keeps the whole
     *     bundle, which an unrelated principal can stall.
     * @returns {Promise<string|{deferred: string}>}
     */
    async getRegistryJsonForBranches(roomId, requested, principals) {
        if (!Array.isArray(requested) || requested.length === 0) {
            return {deferred: "missing_requested"};
        }
        if (requested.some(id => typeof id !== "string" || !id.startsWith("$"))) {
            return {deferred: "missing_requested"};
        }
        // Fail closed before any work: a registry must never claim that
        // nothing is revoked on behalf of a source that does not exist.
        if (!this._getRevokedDeviceKeys) {
            return {deferred: "revocations_unavailable"};
        }
        if (!this._hsApi?.cygnusTipBundle) {
            return {deferred: "tip_bundle_unavailable"};
        }
        let bundle;
        try {
            bundle = await this._hsApi.cygnusTipBundle(roomId).response();
        } catch (_) {
            return {deferred: "tip_bundle_unavailable"};
        }
        const events = Array.isArray(bundle) ? bundle : bundle?.events;
        if (!Array.isArray(events)) {
            return {deferred: "tip_bundle_shape"};
        }
        let revoked;
        try {
            revoked = await this._getRevokedDeviceKeys(roomId, requested);
        } catch (_) {
            return {deferred: "revocations_unavailable"};
        }
        if (!Array.isArray(revoked)) {
            return {deferred: "revocations_unavailable"};
        }
        const result = buildRegistryJson({
            events, requested, revoked, principals,
            revokedDevices: this._getRevokedDevices?.() ?? [],
            crypto: this._crypto,
        });
        return result.registryJson ?? {deferred: result.reason};
    }
}
