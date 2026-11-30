/*
SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

/* global globalThis, process */

// Two clients and a fake homeserver, with the real wasm, registry builder,
// DMLS service and storage. Events follow the MSC00FC shapes and are really
// signed. Run it with `scripts/test-node18.sh`'s impunity command, using this
// file as the entry point. It is not in that script's list because it fails:
// `DMLS_E2E_WORKAROUNDS` (comma separated) patches over known gaps to show what
// works past them. With it unset nothing is patched. The whole-room case needs
// member-scope (the registry omits other members' certificates). The spec tip
// bundle case fails either way.

import * as wasm from "./wasm/cygnus_wasm.js";
import {DmlsService, DMLS_EVENT_TYPES} from "./DmlsService.js";
import {DmlsRegistry, canonicalJson} from "./DmlsRegistry.js";
import {CygnusCrypto} from "./CygnusCrypto.js";
import {createMockStorage} from "../../mocks/Storage";
import {webcrypto} from "node:crypto";

if (!globalThis.crypto) {
    globalThis.crypto = webcrypto;
}

const ROOM = "!dmls-e2e:chat.example.org";
const SERVER = "~1AreHGP7Cv7EMZkhE3ChnfH_mR6pqDmBL9CPpBr87yA";
const seed = byte => btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
// Genesis links: Alice's is the MSC00FC vector; Bob's was made with
// `cygnus_core::bootstrap::user_genesis` for master seed 0x45.
const USERS = {
    alice: {
        principal: "@dI_Nb8pazMUMAWyJ4zMFDtJnftNKYwQu2puGEkPBcKY",
        genesis: "AQIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABy6iILWoFoOE2EAX0t6CZlC2DPbWvaHgkZZa_PY5nW-tQK3hxj-wr-xDGZIRNwoZ3x_5keqag5gS_Qj6Qa_O8gAW4ywZdB8K-CYGEq6Z_RPYo4lEci4Ilk3SOXOPVSphU7ABdAYWxpY2U6Y2hhdC5leGFtcGxlLm9yZw",
        masterSeed: seed(0x2f), selfSigningSeed: seed(0x33), deviceId: "ALICE1", deviceSeed: seed(0x21),
    },
    bob: {
        principal: "@gdv2pd51toDM2MoAJ9NTzqfdLosLRE-LEPxso9JeIFY",
        genesis: "AQIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC98hIB5ZNfOzRGaxl6GtllcJGhHJOsoUtuQyOZEXDCNdQK3hxj-wr-xDGZIRNwoZ3x_5keqag5gS_Qj6Qa_O8gAWNVaRwXio_5EAenR4r7lV73NSxj57JXA5hM94sm4hpWABVAYm9iOmNoYXQuZXhhbXBsZS5vcmc",
        masterSeed: seed(0x45), selfSigningSeed: seed(0x46), deviceId: "BOB1", deviceSeed: seed(0x47),
    },
};

const workarounds = new Set((process.env.DMLS_E2E_WORKAROUNDS || "").split(",").filter(Boolean));

let wasmBytes;

async function setup(assert) {
    const {readFile} = await import("node:fs/promises");
    const crypto = new CygnusCrypto(bytes => webcrypto.getRandomValues(bytes));
    wasmBytes = wasmBytes || await readFile(new URL("./wasm/cygnus_wasm_bg.wasm", import.meta.url));
    await crypto.load(wasmBytes);

    const events = [];
    const toDevice = [];
    const addEvent = (event, sign) => {
        const full = {
            room_id: ROOM, prev_events: events.map(e => e.event_id),
            depth: events.length + 1, origin_server_ts: events.length + 1, ...event,
        };
        const signed = sign ? crypto.signEvent(
            {...full, device_certificate: sign.certificate},
            sign.principal, sign.deviceId, sign.deviceSeed) : full;
        signed.event_id = wasm.eventId(canonicalJson(signed));
        events.push(signed);
        return signed;
    };

    async function client(user, {fullBundle}) {
        const certificate = crypto.createDeviceCertificate(
            user.principal, user.masterSeed, user.selfSigningSeed, user.deviceId, user.deviceSeed);
        const signer = {...user, certificate};
        // MSC00FC §4.1: besides `links`, the content restates the tip link. At
        // genesis the tip digest is the principal's root.
        const link = crypto.parseLink(user.genesis);
        assert.equal(link.custodian, SERVER, "genesis names the fixture custodian");
        const content = {
            status: "active", links: [user.genesis], height: 0,
            tip: user.principal.slice(1), custodian: link.custodian,
            display_user_id: link.display_user_id, master_key: link.master_key,
        };
        const epoch = addEvent({
            type: "m.room.user_epoch", state_key: user.principal, sender: user.principal,
            auth_events: [], content,
        });
        // The DMLS registry needs a device root (MSC00FD). The fixture cites it
        // in `auth_events` so the builder can find it; MSC00FC §5.1 does not
        // yet select it, and nothing here runs room authorization. The
        // builder does not check `master_signature`, so it is a placeholder.
        const deviceRoot = addEvent({
            type: "m.room.device_root", state_key: user.principal, sender: user.principal,
            auth_events: [epoch.event_id], content: {
                self_signing_key: crypto.publicKey(user.selfSigningSeed),
                user_epoch_height: 0, generation: 1, previous_root: null,
                master_signature: "unchecked",
            },
        }, signer);
        const member = addEvent({
            type: "m.room.member", state_key: user.principal, sender: user.principal,
            auth_events: [epoch.event_id, deviceRoot.event_id],
            content: {membership: "join", custodian: SERVER},
        }, signer);
        const own = [epoch, deviceRoot, member];

        // MSC00FC §9: a bundle promises the extremities and what the *caller*
        // can cite. `fullBundle` instead returns the whole room.
        const hsApi = {cygnusTipBundle: () => ({response: async () => ({
            events: fullBundle ? events.slice() :
                [...new Set([...own, events[events.length - 1], ...latestCommit()])],
        })})};
        const registry = new DmlsRegistry({
            hsApi, crypto, getRevokedDeviceKeys: async () => [],
        });
        const forBranches = registry.getRegistryJsonForBranches.bind(registry);
        registry.getRegistryJsonForBranches = (roomId, ids) => forBranches(roomId, scoped(ids));
        const storage = await createMockStorage();
        // The builder takes certificates only from the requested events' auth
        // ancestry. This also requests each member's key package or commit,
        // whose ancestry holds that member's identity events.
        const scoped = ids => {
            if (!workarounds.has("member-scope")) {
                return ids;
            }
            const latestBySender = new Map(events
                .filter(e => e.type.startsWith("m.dmls.")).map(e => [e.sender, e.event_id]));
            return [...new Set([...ids, ...latestBySender.values()])];
        };
        const makeService = () => new DmlsService({
            storage,
            getIdentity: () => ({...user, isRetired: false, isHandoffPending: false}),
            subtleCrypto: webcrypto.subtle,
            getRandomValues: bytes => webcrypto.getRandomValues(bytes),
            sendEvent: async (roomId, type, body) => addEvent({
                type, sender: user.principal, content: body,
                auth_events: own.map(e => e.event_id),
            }, signer).event_id,
            sendToDevice: async (type, payload) => toDevice.push({type, payload}),
            getRegistryJson: (roomId, event) => registry.getRegistryJson(roomId, event),
            getJoinRegistryJson: (roomId, ids) => registry.getRegistryJsonForBranches(roomId, ids),
        });
        return {user, service: makeService()};
    }

    function latestCommit() {
        return events.filter(e => e.type === DMLS_EVENT_TYPES.commit).slice(-1);
    }

    return {events, toDevice, client};
}

/**
 * Both clients share one wasm instance, which real clients never do. Dropping
 * the group before each turn makes the service reload it from its own storage.
 */
function takeTurn(groupId) {
    if (groupId && wasm.dmlsHasGroup(groupId)) {
        wasm.dmlsForget(groupId);
    }
}

async function aliceAddsBobAndCommitsAgain(assert, {fullBundle}) {
    const room = await setup(assert);
    const alice = await room.client(USERS.alice, {fullBundle});
    const bob = await room.client(USERS.bob, {fullBundle});

    const keyPackage = await bob.service.publishKeyPackage(ROOM);
    const add = await alice.service.sendCommit(
        ROOM, JSON.stringify({op: "add", keyPackage: keyPackage.content.key_package}), undefined);
    assert.equal(room.toDevice.length, 1, "Alice sent a Welcome");
    // what the recipient receives as the to-device event's content
    const welcome = Object.values(Object.values(room.toDevice[0].payload.messages)[0])[0];

    takeTurn(add.groupId);
    const joined = await bob.service.handleToDevice({type: DMLS_EVENT_TYPES.welcome, content: welcome});
    assert.equal(joined.status, "applied", `join: ${JSON.stringify(joined)}`);

    takeTurn(add.groupId);
    const next = await alice.service.sendCommit(ROOM, '{"op":"self_update"}', JSON.stringify(
        {mls_epoch: 1, commit_id: add.commitId, event_id: add.eventId}));
    takeTurn(add.groupId);
    const applied = await bob.service.handleRoomEvent(
        ROOM, room.events.find(e => e.event_id === next.eventId));
    assert.equal(applied.status, "applied", `next commit: ${JSON.stringify(applied)}`);

    // `DmlsService` has no send/receive message API yet, so call wasm on the
    // state each client just loaded.
    for (const [sender, receiver] of [[alice, bob], [bob, alice]]) {
        takeTurn(add.groupId);
        const encrypted = await sender.service._readLocked(add.groupId, () =>
            wasm.dmlsEncrypt(add.groupId, sender.user.deviceSeed, ROOM, "m.room.message",
                '{"body":"hi"}', undefined));
        takeTurn(add.groupId);
        const decrypted = await receiver.service._readLocked(add.groupId, () =>
            wasm.dmlsDecrypt(add.groupId, JSON.stringify(encrypted.content), ROOM));
        assert.equal(decrypted.status, "ok", `decrypt: ${JSON.stringify(decrypted)}`);
        takeTurn(add.groupId);
    }
}

export function tests() {
    return {
        "e2e: Bob joins and applies the next commit (whole room in bundle)": assert =>
            aliceAddsBobAndCommitsAgain(assert, {fullBundle: true}),
        "e2e: Bob joins and applies the next commit (spec tip bundle)": assert =>
            aliceAddsBobAndCommitsAgain(assert, {fullBundle: false}),
    };
}
