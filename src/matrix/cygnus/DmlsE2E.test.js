/*
SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

/* global globalThis */

// Two clients and a fake homeserver, with the real wasm, registry builder,
// DMLS service and storage. Events follow the MSC00FC shapes and are really
// signed. It runs as part of `scripts/test-node18.sh`; the spec-style bundle
// includes the new principal-scoped identity events (MSC00FC §10.1), so both
// cases run without workarounds.

import * as wasm from "./wasm/cygnus_wasm.js";
import {DmlsService, DMLS_EVENT_TYPES} from "./DmlsService.js";
import {DmlsRegistry, canonicalJson, requestedBranchEventIds} from "./DmlsRegistry.js";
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
    carol: {
        principal: "@xkBi28VJV1K_OuzPty1jZorTRO7Ad4Rw-Y4ROk4XRE4",
        genesis: "AQIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACHU3feEHa40K51GH8uCfARlkBPk0qOvf_zX6mlLEs6p9QK3hxj-wr-xDGZIRNwoZ3x_5keqag5gS_Qj6Qa_O8gAcaCJjfH0xDsV2J74AuiWdJTdJ9Kr2REcM_75To19zJCABdAY2Fyb2w6Y2hhdC5leGFtcGxlLm9yZw",
        masterSeed: seed(0x55), selfSigningSeed: seed(0x56), deviceId: "CAROL1", deviceSeed: seed(0x54),
    },
};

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
        // The DMLS registry needs a device root (MSC00FD). It cites the
        // sender's epoch, and the master signature binds it to that epoch's
        // master key (MSC00FC §5.2.1).
        const selfSigningKey = crypto.publicKey(user.selfSigningSeed);
        const deviceRoot = addEvent({
            type: "m.room.device_root", state_key: user.principal, sender: user.principal,
            auth_events: [epoch.event_id], content: {
                self_signing_key: selfSigningKey,
                user_epoch_height: 0, generation: 1, previous_root: null,
                master_signature: crypto.signDeviceRootMaster(
                    user.principal, 0, 1, selfSigningKey, null, user.masterSeed),
            },
        }, signer);
        const member = addEvent({
            type: "m.room.member", state_key: user.principal, sender: user.principal,
            auth_events: [epoch.event_id, deviceRoot.event_id],
            content: {membership: "join", custodian: SERVER},
        }, signer);
        const own = [epoch, deviceRoot, member];

        // MSC00FC §9: a bundle promises the extremities and what the caller can
        // cite. §10.1 adds each group principal's identity state at the
        // branch. The mock slices at the requested branch, so a client can
        // never see a later room tip; `fullBundle` still only widens what is
        // visible up to that point.
        const identityTypes = new Set(["m.room.user_epoch", "m.room.device_root", "m.room.member"]);
        let bundleLimit = -1;
        let requestedIds = new Set();
        const limitTo = ids => {
            requestedIds = new Set(ids);
            const indexes = ids
                .map(id => events.findIndex(event => event.event_id === id))
                .filter(index => index >= 0);
            if (indexes.length > 0) {
                bundleLimit = Math.max(...indexes);
            }
        };
        const visibleEvents = () => events.slice(0, bundleLimit + 1);
        const hsApi = {cygnusTipBundle: () => ({response: async () => {
            const visible = visibleEvents();
            const identityEvents = visible.filter(event => identityTypes.has(event.type));
            const requested = visible.filter(event => requestedIds.has(event.event_id));
            return {
                events: fullBundle ? visible :
                    [...new Set([...own, ...identityEvents, ...requested,
                        ...visible.filter(e => e.type === DMLS_EVENT_TYPES.commit).slice(-1)])],
            };
        }})};
        const registry = new DmlsRegistry({
            hsApi, crypto, getRevokedDeviceKeys: async () => [],
        });
        const storage = await createMockStorage();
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
            getRegistryJson: (roomId, event, principals) => {
                const ids = event.type === "m.dmls.merge"
                    ? requestedBranchEventIds(event.content) : [event.event_id];
                limitTo(ids);
                return registry.getRegistryJson(roomId, event, principals);
            },
            getJoinRegistryJson: (roomId, ids) => {
                limitTo(ids);
                return registry.getRegistryJsonForBranches(roomId, ids);
            },
        });
        const registryForBranches = async ids => {
            limitTo(ids);
            return registry.getRegistryJsonForBranches(ROOM, ids);
        };
        return {user, service: makeService(), registryForBranches};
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

/** The content of the most recent Welcome delivered to a device. */
function latestWelcome(room) {
    const message = room.toDevice[room.toDevice.length - 1];
    return Object.values(Object.values(message.payload.messages)[0])[0];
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

async function carolJoinsAfterBob(assert, {fullBundle}) {
    const room = await setup(assert);
    const alice = await room.client(USERS.alice, {fullBundle});
    const bob = await room.client(USERS.bob, {fullBundle});

    const bobPackage = await bob.service.publishKeyPackage(ROOM);
    const addBob = await alice.service.sendCommit(
        ROOM, JSON.stringify({op: "add", keyPackage: bobPackage.content.key_package}), undefined);
    takeTurn(addBob.groupId);
    const bobJoined = await bob.service.handleToDevice({
        type: DMLS_EVENT_TYPES.welcome, content: latestWelcome(room),
    });
    assert.equal(bobJoined.status, "applied", `bob join: ${JSON.stringify(bobJoined)}`);

    // Bob's join left his group loaded; drop it before Alice's next send.
    takeTurn(addBob.groupId);
    const carol = await room.client(USERS.carol, {fullBundle});
    const carolPackage = await carol.service.publishKeyPackage(ROOM);
    const addCarol = await alice.service.sendCommit(
        ROOM, JSON.stringify({op: "add", keyPackage: carolPackage.content.key_package}),
        JSON.stringify({mls_epoch: addBob.epoch, commit_id: addBob.commitId, event_id: addBob.eventId}));

    // Bob is already a member: applying this commit needs Alice's and Carol's
    // identity state, which the commit's auth_events deliberately do not cite.
    takeTurn(addCarol.groupId);
    const applied = await bob.service.handleRoomEvent(
        ROOM, room.events.find(event => event.event_id === addCarol.eventId));
    assert.equal(applied.status, "applied", `bob applies Carol's add: ${JSON.stringify(applied)}`);

    takeTurn(addCarol.groupId);
    const carolJoined = await carol.service.handleToDevice({
        type: DMLS_EVENT_TYPES.welcome, content: latestWelcome(room),
    });
    assert.equal(carolJoined.status, "applied", `carol join: ${JSON.stringify(carolJoined)}`);

    takeTurn(addCarol.groupId);
    const encrypted = await alice.service._readLocked(addCarol.groupId, () =>
        wasm.dmlsEncrypt(addCarol.groupId, alice.user.deviceSeed, ROOM, "m.room.message",
            '{"body":"welcome carol"}', undefined));
    for (const receiver of [bob, carol]) {
        takeTurn(addCarol.groupId);
        const decrypted = await receiver.service._readLocked(addCarol.groupId, () =>
            wasm.dmlsDecrypt(addCarol.groupId, JSON.stringify(encrypted.content), ROOM));
        assert.equal(decrypted.status, "ok",
            `decrypt by ${receiver.user.deviceId}: ${JSON.stringify(decrypted)}`);
        takeTurn(addCarol.groupId);
    }
}

/**
 * Alice removes Carol and also merges two branches. The merged tree no longer
 * holds Carol, but merge planning still needs her certificates: either to
 * remove her leaf from Bob's branch, or, when she was removed before the fork
 * (`removeBeforeFork`), because both branches still record the removal.
 */
async function mergeAfterRemovingCarol(assert, {fullBundle, removeBeforeFork = false}) {
    const room = await setup(assert);
    const alice = await room.client(USERS.alice, {fullBundle});
    const bob = await room.client(USERS.bob, {fullBundle});
    const carol = await room.client(USERS.carol, {fullBundle});

    const bobPackage = await bob.service.publishKeyPackage(ROOM);
    const addBob = await alice.service.sendCommit(
        ROOM, JSON.stringify({op: "add", keyPackage: bobPackage.content.key_package}), undefined);
    takeTurn(addBob.groupId);
    const bobJoined = await bob.service.handleToDevice({
        type: DMLS_EVENT_TYPES.welcome, content: latestWelcome(room),
    });
    assert.equal(bobJoined.status, "applied", `bob join: ${JSON.stringify(bobJoined)}`);

    takeTurn(addBob.groupId);
    const carolPackage = await carol.service.publishKeyPackage(ROOM);
    const addCarol = await alice.service.sendCommit(
        ROOM, JSON.stringify({op: "add", keyPackage: carolPackage.content.key_package}),
        JSON.stringify({mls_epoch: addBob.epoch, commit_id: addBob.commitId, event_id: addBob.eventId}));
    takeTurn(addCarol.groupId);
    const bobAppliesCarol = await bob.service.handleRoomEvent(
        ROOM, room.events.find(event => event.event_id === addCarol.eventId));
    assert.equal(bobAppliesCarol.status, "applied",
        `bob applies Carol's add: ${JSON.stringify(bobAppliesCarol)}`);
    takeTurn(addCarol.groupId);
    const carolJoined = await carol.service.handleToDevice({
        type: DMLS_EVENT_TYPES.welcome, content: latestWelcome(room),
    });
    assert.equal(carolJoined.status, "applied", `carol join: ${JSON.stringify(carolJoined)}`);

    const base = JSON.stringify({
        mls_epoch: addCarol.epoch, commit_id: addCarol.commitId, event_id: addCarol.eventId,
    });
    // Branch A: Alice removes Carol's only device.
    takeTurn(addCarol.groupId);
    const removal = await alice.service.sendCommit(ROOM, JSON.stringify({
        op: "remove", member: `${USERS.carol.principal}:${USERS.carol.deviceId}`,
    }), base);

    const applyAs = async (client, commit, label) => {
        takeTurn(addCarol.groupId);
        const result = await client.service.handleRoomEvent(
            ROOM, room.events.find(event => event.event_id === commit.eventId));
        assert.equal(result.status, "applied", `${label}: ${JSON.stringify(result)}`);
    };

    // Branch B: Bob updates, either from the same base (so his branch still
    // holds Carol) or after applying her removal.
    let left = removal;
    let forkBase = base;
    if (removeBeforeFork) {
        await applyAs(bob, removal, "bob applies Carol's removal");
        forkBase = JSON.stringify({
            mls_epoch: removal.epoch, commit_id: removal.commitId, event_id: removal.eventId,
        });
        takeTurn(addCarol.groupId);
        left = await alice.service.sendCommit(ROOM, '{"op":"self_update"}', forkBase);
    }
    takeTurn(addCarol.groupId);
    const update = await bob.service.sendCommit(ROOM, '{"op":"self_update"}', forkBase);

    // Each side now holds both extremities, without either being merged yet.
    await applyAs(bob, left, "bob applies Alice's branch");
    await applyAs(alice, update, "alice applies Bob's update");

    const registryJson = await alice.registryForBranches([left.eventId, update.eventId]);
    assert.equal(typeof registryJson, "string", JSON.stringify(registryJson));
    takeTurn(removal.groupId);
    const merged = await alice.service.sendMerge(ROOM, JSON.stringify([
        {commit_id: left.commitId, event_id: left.eventId},
        {commit_id: update.commitId, event_id: update.eventId},
    ]), registryJson, undefined);
    assert.equal(merged.status, "merged", JSON.stringify(merged));

    takeTurn(merged.groupId);
    const applied = await bob.service.handleRoomEvent(
        ROOM, room.events.find(event => event.event_id === merged.eventId));
    assert.equal(applied.status, "applied", `bob applies the merge: ${JSON.stringify(applied)}`);

    takeTurn(merged.groupId);
    const info = await bob.service._readLocked(merged.groupId, () =>
        wasm.dmlsMembers(merged.groupId, merged.commitId));
    assert.equal(info.status, "ok");
    assert.equal(info.members.some(member => member.startsWith(USERS.carol.principal)), false,
        `Carol still a member: ${JSON.stringify(info.members)}`);
    takeTurn(merged.groupId);
}

export function tests() {
    return {
        "e2e: Bob joins and applies the next commit (whole room in bundle)": assert =>
            aliceAddsBobAndCommitsAgain(assert, {fullBundle: true}),
        "e2e: Bob joins and applies the next commit (spec tip bundle)": assert =>
            aliceAddsBobAndCommitsAgain(assert, {fullBundle: false}),
        "e2e: Carol joins after Bob and he applies it (whole room in bundle)": assert =>
            carolJoinsAfterBob(assert, {fullBundle: true}),
        "e2e: Carol joins after Bob and he applies it (spec tip bundle)": assert =>
            carolJoinsAfterBob(assert, {fullBundle: false}),
        "e2e: a merge removes Carol's last device (whole room in bundle)": assert =>
            mergeAfterRemovingCarol(assert, {fullBundle: true}),
        "e2e: a merge removes Carol's last device (spec tip bundle)": assert =>
            mergeAfterRemovingCarol(assert, {fullBundle: false}),
        "e2e: a merge after Carol's removal applies (whole room in bundle)": assert =>
            mergeAfterRemovingCarol(assert, {fullBundle: true, removeBeforeFork: true}),
        "e2e: a merge after Carol's removal applies (spec tip bundle)": assert =>
            mergeAfterRemovingCarol(assert, {fullBundle: false, removeBeforeFork: true}),
    };
}
