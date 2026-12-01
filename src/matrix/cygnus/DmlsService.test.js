/*
SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

/* global globalThis */

import {DmlsService, DMLS_EVENT_TYPES, dmlsCapability, readBlobSeq} from "./DmlsService.js";
import {CygnusVerifier} from "./CygnusVerifier.js";
import {createMockStorage} from "../../mocks/Storage";
import {webcrypto} from "node:crypto";

// OpenMLS's wasm backend reaches `getrandom`, which needs a global WebCrypto.
// Node 18 does not expose one by default.
if (!globalThis.crypto) {
    globalThis.crypto = webcrypto;
}

const ROUTE_ROOM = "!dmls-route:example.org";
const KEY_ROOM = "!dmls-key:example.org";
const CAS_ROOM = "!dmls-cas:example.org";
const ALICE = "@dI_Nb8pazMUMAWyJ4zMFDtJnftNKYwQu2puGEkPBcKY";
const BOB = "@AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ALICE_SEED = "ISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISE";
const BOB_SEED = "IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI";
const UNKNOWN_GROUP = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function identity(principal, deviceId, deviceSeed) {
    return {principal, deviceId, deviceSeed, isRetired: false, isHandoffPending: false};
}

function captureSends() {
    const sent = [];
    const toDevice = [];
    return {
        sent,
        toDevice,
        sendEvent: async (roomId, type, content) => {
            const eventId = `$e${sent.length + 1}`;
            sent.push({roomId, type, content, eventId});
            return eventId;
        },
        sendToDevice: async (type, payload) => {
            toDevice.push({type, payload});
        },
    };
}

async function loadWasm() {
    const {readFile} = await import("node:fs/promises");
    await new CygnusVerifier().load(await readFile(
        new URL("./wasm/cygnus_wasm_bg.wasm", import.meta.url)));
}

const EMPTY_REGISTRY = '{"certificates":[],"masterKeys":[],"revoked":[],"roots":[]}';

async function makeService(storage, who, capture, extra = {}) {
    return new DmlsService({
        storage,
        getIdentity: () => who,
        subtleCrypto: webcrypto.subtle,
        getRandomValues: bytes => webcrypto.getRandomValues(bytes),
        sendEvent: capture.sendEvent,
        sendToDevice: capture.sendToDevice,
        ...extra,
    });
}

async function groupRecord(storage, groupId) {
    const txn = await storage.readTxn([storage.storeNames.dmlsGroups]);
    return txn.dmlsGroups.get(groupId);
}

export function tests() {
    return {
        "capability requires a supported DMLS block on a Cygnus room": assert => {
            const create = {
                room_version: "tk.nutra.cygnus.12",
                "tk.nutra.cygnus.dmls": {version: 1, ciphersuite: "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519"},
            };
            assert.equal(dmlsCapability(create).capable, true);
            assert.equal(dmlsCapability({room_version: "tk.nutra.cygnus.12"}).reason, "absent");
            assert.equal(dmlsCapability({room_version: "12"}).reason, "not_cygnus");
            assert.equal(dmlsCapability({
                room_version: "tk.nutra.cygnus.12",
                "tk.nutra.cygnus.dmls": {version: 2},
            }).reason, "unsupported_version");
            assert.equal(dmlsCapability({
                room_version: "tk.nutra.cygnus.12",
                "tk.nutra.cygnus.dmls": {version: 1, ciphersuite: "other"},
            }).reason, "unsupported_ciphersuite");
        },

        "reads the version-1 blob sequence number": assert => {
            const bytes = new Uint8Array(14);
            bytes.set([0x43, 0x59, 0x44, 0x4d]);
            new DataView(bytes.buffer).setUint16(4, 1);
            new DataView(bytes.buffer).setBigUint64(6, 42n);
            let binary = "";
            for (const byte of bytes) {
                binary += String.fromCharCode(byte);
            }
            const b64 = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
            assert.equal(readBlobSeq(b64), 42);
            assert.throws(() => readBlobSeq("AAAA"));
        },

        "persists encrypted group state and routes a received commit": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const sends = captureSends();
            const alice = identity(ALICE, "A1", ALICE_SEED);
            const service = await makeService(storage, alice, sends, {
                getRegistryJson: async () => EMPTY_REGISTRY,
            });

            const created = await service.createGroup(ROUTE_ROOM);
            const groupId = created.groupId;
            const stored = await groupRecord(storage, groupId);
            assert.equal(stored.seq, 1);
            assert.equal(stored.roomId, ROUTE_ROOM);
            assert.equal(typeof stored.blob.ct, "string");
            assert.equal(JSON.stringify(stored).includes(created.stateB64), false);

            // The first Commit is on the genesis state.
            const commit = await service.sendCommit(ROUTE_ROOM, '{"op":"self_update"}', undefined);
            assert.equal(commit.eventType, DMLS_EVENT_TYPES.commit);
            assert.equal(sends.sent.length, 1);
            assert.equal(sends.sent[0].roomId, ROUTE_ROOM);
            const afterCommit = await groupRecord(storage, groupId);
            assert.equal(afterCommit.seq, 2);

            // Re-applying our own event is routed by type and idempotent.
            const applied = await service.handleRoomEvent(ROUTE_ROOM, {
                type: DMLS_EVENT_TYPES.commit,
                sender: ALICE,
                device_certificate: {device_id: "A1"},
                prev_events: ["$e1"],
                content: commit.content,
            });
            assert.equal(applied.status, "applied");
            assert.equal((await groupRecord(storage, groupId)).seq, 2);

            // A non-protocol event is not ours.
            assert.equal(await service.handleRoomEvent(ROUTE_ROOM, {type: "m.room.message"}), undefined);

            // A reboot naming a group we do not hold defers.
            const reboot = await service.handleRoomEvent(ROUTE_ROOM, {
                type: DMLS_EVENT_TYPES.reboot,
                sender: ALICE,
                device_certificate: {device_id: "A1"},
                prev_events: ["$e1"],
                content: {old_group_id: UNKNOWN_GROUP, reason: "state-loss", members: [], base: {}},
            });
            assert.equal(reboot.status, "deferred");
            assert.equal(reboot.reason, "missing_base_state");
        },

        "expires stored key packages and keeps unexpired packages": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const txn = await storage.readWriteTxn([storage.storeNames.dmlsKeyPackages]);
            const secret = {v: 1, iv: "iv", ct: "ciphertext"};
            txn.dmlsKeyPackages.set({keyPackageId: "expired", roomId: KEY_ROOM, secret, expiresTs: 9});
            txn.dmlsKeyPackages.set({keyPackageId: "valid", roomId: KEY_ROOM, secret, expiresTs: 11});
            await txn.complete();
            const service = new DmlsService({
                storage,
                getIdentity: () => identity(BOB, "B1", BOB_SEED),
                subtleCrypto: webcrypto.subtle,
                getRandomValues: bytes => webcrypto.getRandomValues(bytes),
                sendEvent: async () => "$unused",
                now: () => 10,
            });
            await service.keyPackage(KEY_ROOM);
            const read = await storage.readTxn([storage.storeNames.dmlsKeyPackages]);
            assert.equal(await read.dmlsKeyPackages.get("expired"), undefined);
            assert.equal((await read.dmlsKeyPackages.get("valid")).expiresTs, 11);
        },

        "installing a second room group deactivates the previous group": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const service = await makeService(storage, identity(ALICE, "A1", ALICE_SEED), captureSends());
            const first = await service.createGroup(KEY_ROOM);
            const second = await service.createGroup(`${KEY_ROOM}-replacement`);
            const secondRecord = await groupRecord(storage, second.groupId);
            const plaintext = await service._open("group", secondRecord.blob);
            const txn = await storage.readWriteTxn([storage.storeNames.dmlsGroups]);
            txn.dmlsGroups.remove(second.groupId);
            await txn.complete();
            await service._writeCas(
                second.groupId, KEY_ROOM, undefined, plaintext, secondRecord.seq);
            assert.equal((await groupRecord(storage, first.groupId)).active, false);
            assert.equal((await groupRecord(storage, second.groupId)).active, true);
            assert.equal((await service.activeGroup(KEY_ROOM)).groupId, second.groupId);
        },

        "preserves the deferred reason from the merge registry provider": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const sends = captureSends();
            const service = new DmlsService({
                storage,
                getIdentity: () => identity(ALICE, "A1", ALICE_SEED),
                subtleCrypto: webcrypto.subtle,
                getRandomValues: bytes => webcrypto.getRandomValues(bytes),
                sendEvent: sends.sendEvent,
                getRegistryJson: async () => ({deferred: "tip_bundle_unavailable"}),
            });
            const result = await service.handleRoomEvent(ROUTE_ROOM, {
                type: DMLS_EVENT_TYPES.merge,
                sender: ALICE,
                device_certificate: {device_id: "A1"},
                prev_events: [],
                content: {group_id: "not-used"},
            });
            assert.deepEqual(result, {
                status: "deferred", reason: "registry_unavailable", detail: "tip_bundle_unavailable",
            });
        },

        "defers a commit carrying a plan until a registry is available": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const service = await makeService(storage, identity(ALICE, "A1", ALICE_SEED), captureSends());
            const result = await service.handleRoomEvent(ROUTE_ROOM, {
                type: DMLS_EVENT_TYPES.commit,
                sender: ALICE,
                device_certificate: {device_id: "A1"},
                prev_events: [],
                content: {group_id: "not-used", plan: {removes: ["member"]}},
            });
            assert.deepEqual(result, {status: "deferred", reason: "registry_unavailable"});
        },

        "registry scope is the resulting tree, never a partial set": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const service = await makeService(storage, identity(ALICE, "A1", ALICE_SEED), captureSends());
            // A Welcome carries no GroupInfo: keep the whole bundle.
            assert.equal(await service._principalsFor(ROUTE_ROOM, {welcome: "x"}), undefined);
            // A malformed GroupInfo must not degrade to the plan's additions.
            assert.equal(await service._principalsFor(ROUTE_ROOM, {
                group_info: "not-base64",
                plan: {adds: [`${BOB}:B1`]},
            }), undefined);

        },

        "returns a rejection that created no group": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const service = await makeService(storage, identity(ALICE, "A1", ALICE_SEED), captureSends());
            const result = await service._mutateLocked(UNKNOWN_GROUP, KEY_ROOM,
                () => '{"status":"rejected","reason":"uncertified:leaf"}');
            assert.deepEqual(result, {status: "rejected", reason: "uncertified:leaf"});
            assert.equal(await groupRecord(storage, UNKNOWN_GROUP), undefined);
        },

        "sends the Welcome content without the wasm envelope": async assert => {
            await loadWasm();
            const sends = captureSends();
            const bob = await makeService(
                await createMockStorage(), identity(BOB, "B1", BOB_SEED), captureSends());
            const keyPackage = await bob.keyPackage(KEY_ROOM);
            const alice = await makeService(
                await createMockStorage(), identity(ALICE, "A1", ALICE_SEED), sends);
            const commit = await alice.sendCommit(`${KEY_ROOM}-welcome`, JSON.stringify(
                {op: "add", keyPackage: keyPackage.content.key_package}), undefined);
            assert.equal(sends.toDevice.length, 1);
            const sent = sends.toDevice[0].payload.messages[BOB].B1;
            assert.equal(sent.group_id, commit.groupId);
            assert.equal(sent.key_package_id, keyPackage.keyPackageId);
            assert.equal(sent.commit_event_id, commit.eventId);
            assert.equal(sent.eventType, undefined);
        },

        "defers a welcome join until its branch registry is available": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            let registryResult = {deferred: "revocations_unavailable"};
            let registryCalls = 0;
            const service = await makeService(
                storage, identity(ALICE, "A1", ALICE_SEED), captureSends(), {
                    getJoinRegistryJson: async () => {
                        registryCalls++;
                        return registryResult;
                    },
                });
            const pkg = await service.keyPackage(KEY_ROOM);
            const result = await service.handleToDevice({
                type: DMLS_EVENT_TYPES.welcome,
                content: {
                    group_id: UNKNOWN_GROUP,
                    key_package_id: pkg.keyPackageId,
                    commit_event_id: "$commit",
                },
            });
            assert.deepEqual(result, {
                status: "deferred", reason: "registry_unavailable", detail: "revocations_unavailable",
            });
            // The Welcome may only arrive once; keep the secret and Welcome for a retry.
            let txn = await storage.readTxn([storage.storeNames.dmlsKeyPackages]);
            assert(txn.dmlsKeyPackages.get(pkg.keyPackageId));
            assert.equal((await txn.dmlsKeyPackages.get(pkg.keyPackageId)).pendingWelcome.length > 0, true);

            registryResult = {deferred: "tip_bundle_unavailable"};
            await service.retryPendingWelcomes(KEY_ROOM);
            assert.equal(registryCalls, 2);
            txn = await storage.readTxn([storage.storeNames.dmlsKeyPackages]);
            assert.equal((await txn.dmlsKeyPackages.get(pkg.keyPackageId)).pendingWelcome.includes("$commit"), true);
        },

        "defers an external join until its target registry is available": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const service = await makeService(
                storage, identity(ALICE, "A1", ALICE_SEED), captureSends(), {
                    getJoinRegistryJson: async (_roomId, requested) => {
                        assert.deepEqual(requested, ["$target"]);
                        return {deferred: "tip_bundle_unavailable"};
                    },
                });
            const result = await service.sendExternalCommit(
                ROUTE_ROOM, '{"event_id":"$target"}', "{}");
            assert.deepEqual(result, {
                status: "deferred", reason: "registry_unavailable", detail: "tip_bundle_unavailable",
            });
        },

        "stores key-package secrets encrypted and writes them before publishing": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const sends = captureSends();
            const service = await makeService(storage, identity(BOB, "B1", BOB_SEED), sends);
            const out = await service.keyPackage(KEY_ROOM);
            const txn = await storage.readTxn([storage.storeNames.dmlsKeyPackages]);
            const stored = await txn.dmlsKeyPackages.get(out.keyPackageId);
            assert.equal(stored.roomId, KEY_ROOM);
            assert.equal(typeof stored.secret.ct, "string");
            assert.equal(JSON.stringify(stored).includes(out.secretsB64), false);
            assert.equal(sends.sent.length, 0);

            await service.publishKeyPackage(KEY_ROOM);
            assert.equal(sends.sent.length, 1);
            assert.equal(sends.sent[0].type, DMLS_EVENT_TYPES.keyPackage);

            // A Welcome for a package we do not own is a protocol status.
            const joined = await service.handleToDevice({
                type: DMLS_EVENT_TYPES.welcome,
                content: {group_id: UNKNOWN_GROUP, key_package_id: UNKNOWN_GROUP},
            });
            assert.equal(joined.status, "wrong_key_package");
        },

        "refuses a stored record whose blob sequence was changed": async assert => {
            await loadWasm();
            const storage = await createMockStorage();
            const service = await makeService(
                storage, identity(ALICE, "A1", ALICE_SEED), captureSends());
            const {groupId} = await service.createGroup(CAS_ROOM);
            const record = await groupRecord(storage, groupId);
            const txn = await storage.readWriteTxn([storage.storeNames.dmlsGroups]);
            txn.dmlsGroups.set({...record, seq: record.seq + 5});
            await txn.complete();
            await assert.rejects(
                service.sendCommit(CAS_ROOM, '{"op":"self_update"}', undefined),
                /bad_state: blob seq does not match its record/,
            );
        },
    };
}
