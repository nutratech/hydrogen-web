/*
SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import {CygnusCrypto} from "./CygnusCrypto.js";
import {CygnusIdentity, IDENTITY_SESSION_KEY, ROTATION_KEY_SECRET} from "./CygnusIdentity.js";
import {CygnusEventSigner, checkDraft, FLOORS_SESSION_KEY, signedEventKey} from "./CygnusEventSigner.js";
import {ConnectionError, HomeServerError} from "../error.js";
import {CygnusRooms} from "./CygnusRooms.js";
import {CygnusService} from "./CygnusService.js";
import {Room} from "../room/Room.js";
import {PowerLevels} from "../room/PowerLevels.js";
import {MemberDetailsViewModel} from "../../domain/session/rightpanel/MemberDetailsViewModel.js";
import {MemberTileViewModel} from "../../domain/session/rightpanel/MemberTileViewModel.js";
import {CYGNUS_ROOM_VERSION} from "./constants.js";
import anotherjson from "another-json";
import {webcrypto} from "node:crypto";

const anotherJson = value => anotherjson.stringify(value);

// MSC00FC Appendix A (pid_vectors.json): Alice's master and rotation seeds,
// her genesis link minted by server A, and server A's chain (pid_pdu_vectors.json event 0).
const USR_MSK = "Ly8vLy8vLy8vLy8vLy8vLy8vLy8vLy8vLy8vLy8vLy8";
const USR_ROT_1 = "ISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISE";
const USR_ROT_2 = "IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI";
const SELF_SIGNING = "MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";
const USR_USK = "NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ";
const U0 = "AQIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABy6iILWoFoOE2EAX0t6CZlC2DPbWvaHgkZZa_PY5nW-tQK3hxj-wr-xDGZIRNwoZ3x_5keqag5gS_Qj6Qa_O8gAW4ywZdB8K-CYGEq6Z_RPYo4lEci4Ilk3SOXOPVSphU7ABdAYWxpY2U6Y2hhdC5leGFtcGxlLm9yZw";
const USER_U = "@dI_Nb8pazMUMAWyJ4zMFDtJnftNKYwQu2puGEkPBcKY";
const SERVER_A = "~1AreHGP7Cv7EMZkhE3ChnfH_mR6pqDmBL9CPpBr87yA";
const SERVER_A_LINKS = [
    "AQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB_LjVaIv-BYnAih7bnqYkqlByvjgze1oFBXRvUvcl0b4qI4910CfGV_VLbLTy6XXLKZwm_HZQSG_N0iAG0D29cABBjaGF0LmV4YW1wbGUub3JnCK-nYNDic0Z89Ec_a2PGm3aq70QCRMlNp6PWikK9QAAUe3uL7tSPsdpcdmItB3XSgmkl9uP7p5zRTfGF1hfVDw",
    "AQHUCt4cY_sK_sQxmSETcKGd8f-ZHqmoOYEv0I-kGvzvIAAAAAAAAAAB1AreHGP7Cv7EMZkhE3ChnfH_mR6pqDmBL9CPpBr87yCKugXi5WhUkH8s2il7gpcAwEd6SJBdTaBMuPyGTjjVY-1JKMYo0cLG6ukDOJBZlWEpWSc6XGP5NjbBRhSshzfRABBjaGF0LmV4YW1wbGUub3JngTl3Dqh9F19Wo1Rmw0x-zMuNipG07jeiXfYPW4_Js5R_TYGHVQw9Gxe6s_WWRrk0LN-Up85Q5Mi6p5VlMumtQT01Mg8_o3W8rUuTCtPEbLFP5_Ck_aN1STehH6yNT54C",
];
const SERVER_B_GENESIS = "AQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAg7Gv0i1IhpKcpkCxlcL6u2ayzB1720Ay5JfeWWc1rENBKsjJ0K7SrOhNovUYV5ObQIkq3GgFrr4UgozLJd4c3ABJzZWNvbmQuZXhhbXBsZS5uZXSFcxcdq1hojScgCD7ojQDA_5zkeJGcEKU9LXMbg0Nzs_z6puybzVddbcWe_ZvWgvgSIwGpMWWZUoysf866ICkD";
const CUSTODIANS = {"chat.example.org": SERVER_A};
const ROOM_ID = "!room";
const ROOM_ID_2 = "!room2";

function fromBase64Url(value) {
    return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

/** A CSPRNG stand-in that hands out the given seeds first, then fixed filler. */
function seededRandom(seeds) {
    const queue = seeds.map(fromBase64Url);
    let counter = 0x40;
    return bytes => {
        bytes.set(queue.shift() ?? new Uint8Array(bytes.length).fill(counter++));
        return bytes;
    };
}

/**
 * Just enough of Hydrogen's storage: the `session` store, plus room state and
 * timeline events keyed by event ID for the stale-epoch check.
 */
function memoryStorage() {
    const values = new Map();
    const roomState = new Map();
    const events = new Map();
    const txn = () => ({
        session: {
            get: async key => values.get(key),
            set: (key, value) => values.set(key, JSON.parse(JSON.stringify(value))),
            remove: key => values.delete(key),
        },
        roomState: {get: async (roomId, type, stateKey) => roomState.get(`${roomId}|${type}|${stateKey}`)},
        timelineEvents: {getByEventId: async (roomId, eventId) => events.get(`${roomId}|${eventId}`)},
        complete: async () => {},
        abort: () => {},
    });
    /** Record an event as observed: in the timeline, and as current state when `current`. */
    const observe = (roomId, event, {current = true} = {}) => {
        events.set(`${roomId}|${event.event_id}`, {event});
        if (current) {
            roomState.set(`${roomId}|${event.type}|${event.state_key}`, {event});
        }
    };
    return {
        values, observe,
        storeNames: {session: "session", roomState: "roomState", timelineEvents: "timelineEvents"},
        readTxn: async () => txn(),
        readWriteTxn: async () => txn(),
    };
}

function request(result) {
    return {response: async () => {
        if (result instanceof Error) throw result;
        return result;
    }};
}

async function loadedCrypto(seeds = []) {
    const crypto = new CygnusCrypto(seededRandom(seeds));
    const {readFile} = await import("node:fs/promises");
    await crypto.load(await readFile(new URL("./wasm/cygnus_wasm_bg.wasm", import.meta.url)));
    return crypto;
}

/** A custodian that mints Alice's vector genesis link (it commits to USR_ROT_1). */
function custodianApi(crypto, overrides = {}) {
    const calls = {imports: []};
    const api = {
        cygnusCreatePrincipal: (masterKey, nextCommit) => {
            calls.created = {masterKey, nextCommit};
            return request({principal: USER_U, links: [U0]});
        },
        cygnusImportPrincipal: links => {
            calls.imports.push(links);
            return request({});
        },
        ...overrides,
    };
    return {api, calls};
}

/** Secret storage as `SecretFetcher` exposes it: unpadded standard base64 values. */
function memorySecrets(initial = {}) {
    const secrets = new Map(Object.entries(initial));
    const writes = [];
    return {
        hasSecretStorage: true,
        secrets, writes,
        readSecretStorage: async name => secrets.get(name),
        writeSecret: async (name, value) => { writes.push(name); secrets.set(name, value); },
        getSecret: async name => secrets.get(name),
        deleteSecret: async name => secrets.delete(name),
    };
}

const toStandard = seed => seed.replace(/-/g, "+").replace(/_/g, "/");

async function aliceIdentity(extraSeeds = [], {secretFetcher} = {}) {
    const crypto = await loadedCrypto([USR_ROT_1, ...extraSeeds]);
    const storage = memoryStorage();
    const {api, calls} = custodianApi(crypto);
    const identity = await CygnusIdentity.create({
        storage, hsApi: api, crypto, secretFetcher,
        masterSeed: USR_MSK,
        selfSigningSeed: SELF_SIGNING,
        deviceId: "HYDROGEN",
        displayUserId: "@alice:chat.example.org",
        custodians: CUSTODIANS,
    });
    return {identity, crypto, storage, api, calls};
}

/** What a homeserver would propose for `request` in assisted mode. */
function draftFor(crypto, identity, req, {prevEvents = ["$prev"], authEvents = ["$auth"]} = {}) {
    const draft = {
        type: req.type,
        sender: identity.principal,
        content: req.content,
        origin_server_ts: 1792860000100,
        depth: 9,
        device_certificate: identity.deviceCertificate,
    };
    if (req.type !== "m.room.create") {
        draft.room_id = req.roomId;
        draft.prev_events = prevEvents;
        draft.auth_events = authEvents;
    }
    if (req.stateKey !== undefined) {
        draft.state_key = req.stateKey;
    }
    draft.hashes = {sha256: crypto.contentHash(draft).contentHash};
    return draft;
}

/**
 * A homeserver for assisted mode that checks the device signature on
 * `send_signed`. With `extendTip` it builds on the last event it accepted, as
 * a real one would; without it every draft cites a stale `$prev`.
 */
function assistedApi(crypto, identity, {draft, extendTip = true} = {}) {
    const sent = [];
    const drafts = [];
    const getIdentity = typeof identity === "function" ? identity : () => identity;
    let tip;
    const api = {
        cygnusEventDraft: body => {
            drafts.push(body);
            const currentIdentity = getIdentity();
            const req = {roomId: body.room_id, type: body.type, stateKey: body.state_key, content: body.content};
            const prevEvents = extendTip && tip ? [tip] : ["$prev"];
            return request({event: draft ? draft(req, prevEvents) : draftFor(crypto, currentIdentity, req, {prevEvents})});
        },
        cygnusSendSigned: (txnId, event) => {
            const cert = event.device_certificate;
            const verified = crypto.verifyDeviceSignature(event, event.sender, cert.device_id, cert.device_key);
            if (!verified.ok) {
                return request(new Error(`bad device signature: ${verified.error}`));
            }
            sent.push(event);
            tip = crypto.eventId(event).eventId;
            return request({event_id: tip});
        },
    };
    return {api, sent, drafts};
}

export function tests() {
    return {
        "creates an identity from the custodian's genesis link": async assert => {
            const {identity, crypto, calls, storage} = await aliceIdentity();
            assert.equal(calls.created.masterKey, crypto.publicKey(USR_MSK));
            assert.equal(calls.created.nextCommit, crypto.rotationCommitment(USR_ROT_1));
            assert.equal(identity.principal, USER_U);
            assert.equal(identity.custodian, SERVER_A);
            assert.equal(identity.displayUserId, "@alice:chat.example.org");
            assert.equal(identity.height, 0);
            assert.equal(identity.deviceCertificate.device_id, "HYDROGEN");
            assert.equal(storage.values.get(IDENTITY_SESSION_KEY).rotationSeed, USR_ROT_1);
            const reloaded = await CygnusIdentity.load({storage, hsApi: {}, crypto});
            assert.equal(reloaded.principal, USER_U);
        },
        "refuses a genesis link for a different master key": async assert => {
            const crypto = await loadedCrypto([USR_ROT_1]);
            const {api} = custodianApi(crypto);
            await assert.rejects(CygnusIdentity.create({
                storage: memoryStorage(), hsApi: api, crypto,
                masterSeed: SELF_SIGNING, selfSigningSeed: USR_MSK,
                deviceId: "HYDROGEN", displayUserId: "@alice:chat.example.org", custodians: CUSTODIANS,
            }), /genesis master key differs from request/);
        },
        "refuses to create an identity without the configured custodian": async assert => {
            for (const [custodians, expected] of [
                [undefined, /no trusted Cygnus custodian/],
                [{"other.example": SERVER_A}, /no trusted Cygnus custodian/],
                [{"chat.example.org": "~" + USER_U.slice(1)}, /genesis custodian differs/],
            ]) {
                const crypto = await loadedCrypto([USR_ROT_1]);
                const {api} = custodianApi(crypto);
                await assert.rejects(CygnusIdentity.create({
                    storage: memoryStorage(), hsApi: api, crypto, custodians,
                    masterSeed: USR_MSK, selfSigningSeed: SELF_SIGNING,
                    deviceId: "HYDROGEN", displayUserId: "@alice:chat.example.org",
                }), expected);
            }
        },
        "refuses a genesis link for another user ID": async assert => {
            const crypto = await loadedCrypto([USR_ROT_1]);
            const {api} = custodianApi(crypto);
            await assert.rejects(CygnusIdentity.create({
                storage: memoryStorage(), hsApi: api, crypto,
                masterSeed: USR_MSK, selfSigningSeed: SELF_SIGNING,
                deviceId: "HYDROGEN", displayUserId: "@mallory:chat.example.org", custodians: CUSTODIANS,
            }), /custodian minted .* expected @mallory:chat.example.org/);
        },
        "rotation extends the chain and commits to a fresh key": async assert => {
            const {identity, crypto, calls, storage} = await aliceIdentity([SELF_SIGNING, USR_ROT_2]);
            await identity.rotate();
            assert.equal(calls.imports.length, 1);
            assert.equal(identity.height, 1);
            assert.equal(identity.hasPendingRotation, false);
            assert.equal(crypto.verifyChain(identity.links).principal, USER_U);
            const tip = crypto.parseLink(identity.links[1]);
            assert.equal(tip.custodian, SERVER_A);
            assert.equal(tip.master_key, identity.masterKey);
            assert.equal(storage.values.get(IDENTITY_SESSION_KEY).rotationSeed, USR_ROT_2);
        },
        "a failed rotation keeps the signed link and resends it": async assert => {
            const {identity, storage} = await aliceIdentity([SELF_SIGNING, USR_ROT_2]);
            const sent = [];
            let fail = true;
            identity._hsApi = {cygnusImportPrincipal: links => {
                sent.push(links[0]);
                return request(fail ? new Error("offline") : {});
            }};
            await assert.rejects(identity.rotate());
            assert.equal(identity.hasPendingRotation, true);
            assert.equal(identity.height, 0);
            // the spent rotation key is still recorded, and the pending link persisted
            assert.equal(storage.values.get(IDENTITY_SESSION_KEY).pendingRotation.nextRotationSeed, USR_ROT_2);
            fail = false;
            await identity.rotate();
            assert.equal(sent.length, 2);
            assert.equal(sent[0], sent[1]);
            assert.equal(identity.height, 1);
            assert.equal(identity.hasPendingRotation, false);
        },
        "destination-session move transfers secrets, recertifies its device and retries rebinding": async assert => {
            const sourceSecrets = memorySecrets({
                "m.cross_signing.master": toStandard(USR_MSK),
                "m.cross_signing.self_signing": toStandard(SELF_SIGNING),
                "m.cross_signing.user_signing": toStandard(USR_USK),
            });
            const {identity, crypto, storage} = await aliceIdentity([SELF_SIGNING, USR_ROT_2], {secretFetcher: sourceSecrets});
            const sourceService = new CygnusService({
                storage, hsApi: {}, secretFetcher: sourceSecrets,
                userId: "@alice:chat.example.org", deviceId: "HYDROGEN", subtleCrypto: webcrypto.subtle,
            });
            sourceService._crypto = crypto;
            sourceService._isSupported = true;
            sourceService.identity.set(identity);
            const serverB = crypto.verifyChain([SERVER_B_GENESIS]).principal;
            const destinationSecrets = memorySecrets();
            const destinationStorage = memoryStorage();
            let destinationService;
            const {api: destination, sent, drafts} = assistedApi(crypto, () => destinationService.identity.get());
            destinationService = new CygnusService({
                storage: destinationStorage,
                hsApi: destination,
                secretFetcher: destinationSecrets,
                userId: "@alice:second.example.net",
                deviceId: "DESTINATION",
                subtleCrypto: webcrypto.subtle,
            });
            destinationService._crypto = crypto;
            destinationService._isSupported = true;
            destination.queryKeys = () => request({
                master_keys: {[destinationService._userId]: {keys: {master: crypto.publicKey(USR_MSK)}}},
                self_signing_keys: {[destinationService._userId]: {keys: {self_signing: crypto.publicKey(SELF_SIGNING)}}},
                user_signing_keys: {[destinationService._userId]: {keys: {user_signing: crypto.publicKey(USR_USK)}}},
            });
            const imports = [];
            let failImport = true;
            destination.cygnusImportPrincipal = (links, revoked) => {
                imports.push({links, revoked});
                assert.equal(destinationSecrets.secrets.get(ROTATION_KEY_SECRET), toStandard(USR_ROT_2));
                if (failImport) {
                    failImport = false;
                    return request(new Error("offline"));
                }
                return request({principal: USER_U, links});
            };
            const sendSigned = destination.cygnusSendSigned;
            let failSend = true;
            destination.cygnusSendSigned = (txnId, event, options) => {
                if (failSend) {
                    failSend = false;
                    return request(new Error("offline"));
                }
                return sendSigned(txnId, event, options);
            };
            const passphrase = "correct horse battery staple";
            const encryptedBundle = await sourceService.prepareMoveHandoff({
                custodian: serverB,
                displayUserId: "@alice:second.example.net",
                roomIds: [ROOM_ID, ROOM_ID_2],
                passphrase,
            });
            assert.equal(identity.isRetired, true);
            assert.equal(identity.rotationSeed, undefined);
            assert.equal(identity.deviceCertificate, undefined);
            assert.equal(identity.pendingMoveBundle, encryptedBundle);
            assert.equal(sourceSecrets.secrets.has(ROTATION_KEY_SECRET), false);
            await assert.rejects(identity.rotate());
            assert.throws(() => identity.signEvent({}), /not certified to sign/);
            await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, "a different passphrase", {
                sourceService, custodian: serverB,
            }), /could not decrypt/);
            await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                sourceService, custodian: serverB,
            }));
            assert.equal(identity.pendingMoveBundle, encryptedBundle);
            await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                sourceService, custodian: serverB,
            }), /offline/);
            assert.equal(imports.length, 2);
            assert.equal(imports[0].links.length, 2);
            assert.equal(imports[0].links[0], U0);
            assert.equal(imports[0].links[1], imports[1].links[1]);
            assert(imports[1].revoked.includes("HYDROGEN"));
            const movedIdentity = destinationService.identity.get();
            assert.equal(movedIdentity.custodian, serverB);
            assert.equal(movedIdentity.displayUserId, "@alice:second.example.net");
            assert.equal(movedIdentity.height, 1);
            assert.equal(crypto.parseLink(movedIdentity.links[1]).custodian, serverB);
            assert.equal(movedIdentity.deviceCertificate.device_id, "DESTINATION");
            assert.equal(destinationSecrets.secrets.get(ROTATION_KEY_SECRET), toStandard(USR_ROT_2));
            assert.equal(identity.isRetired, true);
            assert.equal(identity.pendingMoveBundle, undefined);
            assert.equal(storage.values.get(IDENTITY_SESSION_KEY).rotationSeed, undefined);
            // A confirmed destination join seeds the new device's room floors.
            await destinationService.resumeMoveRebinds();
            assert.deepEqual(sent.map(event => event.room_id).sort(), [ROOM_ID, ROOM_ID_2].sort());
            for (const event of sent) {
                assert.equal(event.type, "m.room.member");
                assert.equal(event.content.custodian, serverB);
                assert.equal(event.device_certificate.device_id, "DESTINATION");
            }
            assert.deepEqual(drafts[0].via, ["chat.example.org"]);
            for (const roomId of [ROOM_ID, ROOM_ID_2]) {
                const floorKey = JSON.stringify([USER_U, "DESTINATION", roomId]);
                assert.equal(destinationStorage.values.get(FLOORS_SESSION_KEY)[floorKey], crypto.eventId(sent.find(event => event.room_id === roomId)).eventId);
            }
            assert.equal(movedIdentity.pendingRebindRoomIds.length, 0);
        },
        "move retry certifies the destination before retiring the source": async assert => {
            const sourceSecrets = memorySecrets({
                "m.cross_signing.master": toStandard(USR_MSK),
                "m.cross_signing.self_signing": toStandard(SELF_SIGNING),
                "m.cross_signing.user_signing": toStandard(USR_USK),
            });
            const {identity, crypto, storage} = await aliceIdentity([SELF_SIGNING, USR_ROT_2], {secretFetcher: sourceSecrets});
            const sourceService = new CygnusService({
                storage, hsApi: {}, secretFetcher: sourceSecrets,
                userId: "@alice:chat.example.org", deviceId: "HYDROGEN", subtleCrypto: webcrypto.subtle,
            });
            sourceService._crypto = crypto;
            sourceService._isSupported = true;
            sourceService.identity.set(identity);
            const serverB = crypto.verifyChain([SERVER_B_GENESIS]).principal;
            const destinationSecrets = memorySecrets();
            const destinationStorage = memoryStorage();
            let destinationService;
            const {api: destination} = assistedApi(crypto, () => destinationService.identity.get());
            destinationService = new CygnusService({
                storage: destinationStorage,
                hsApi: destination,
                secretFetcher: destinationSecrets,
                userId: "@alice:second.example.net",
                deviceId: "DESTINATION",
                subtleCrypto: webcrypto.subtle,
            });
            destinationService._crypto = crypto;
            destinationService._isSupported = true;
            destination.queryKeys = () => request({
                master_keys: {[destinationService._userId]: {keys: {master: crypto.publicKey(USR_MSK)}}},
                self_signing_keys: {[destinationService._userId]: {keys: {self_signing: crypto.publicKey(SELF_SIGNING)}}},
                user_signing_keys: {[destinationService._userId]: {keys: {user_signing: crypto.publicKey(USR_USK)}}},
            });
            destination.cygnusImportPrincipal = links => request({principal: USER_U, links});
            const createCertificate = crypto.createDeviceCertificate.bind(crypto);
            let failCertification = true;
            crypto.createDeviceCertificate = (...args) => {
                if (failCertification) {
                    failCertification = false;
                    throw new Error("temporary certification failure");
                }
                return createCertificate(...args);
            };

            const passphrase = "correct horse battery staple";
            const encryptedBundle = await sourceService.prepareMoveHandoff({
                custodian: serverB,
                displayUserId: "@alice:second.example.net",
                passphrase,
            });
            await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                sourceService, custodian: serverB,
            }), /temporary certification failure/);
            const importedIdentity = destinationService.identity.get();
            assert.equal(importedIdentity.custodian, serverB);
            assert.equal(importedIdentity.deviceCertificate, undefined);
            assert.equal(importedIdentity.isHandoffPending, true);
            assert.equal(identity.isRetired, true);
            assert.equal(identity.pendingMoveBundle, encryptedBundle);

            // A retry must bind to the persisted completed move before publishing keys.
            const importedRecord = importedIdentity._record;
            for (const [field, value] of [
                ["links", [...importedRecord.links, U0]],
                ["rotationSeed", USR_ROT_1],
                ["pendingRevocationImport", "OTHER_DEVICE"],
            ]) {
                importedIdentity._record = {...importedRecord, [field]: value};
                await importedIdentity._persist();
                let publishedMismatch = false;
                await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                    sourceService, custodian: serverB,
                    publishCrossSigningKeys: async () => { publishedMismatch = true; },
                }), /destination identity does not match this move bundle/);
                assert.equal(publishedMismatch, false);
            }
            importedIdentity._record = importedRecord;
            await importedIdentity._persist();

            let published;
            await destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                sourceService, custodian: serverB,
                publishCrossSigningKeys: async seeds => { published = seeds; },
            });
            assert.equal(typeof published.masterSeed, "string");
            assert.equal(typeof published.selfSigningSeed, "string");
            assert.equal(published.userSigningSeed, toStandard(USR_USK));
            assert.equal(destinationService.identity.get().deviceCertificate.device_id, "DESTINATION");
            assert.equal(identity.isRetired, true);
            assert.equal(identity.pendingMoveBundle, undefined);
            assert.equal(destinationSecrets.secrets.has(ROTATION_KEY_SECRET), true);
            assert.equal(sourceSecrets.secrets.has(ROTATION_KEY_SECRET), false);
        },
        "a marker-only destination resumes only with its own bundle": async assert => {
            const sourceSecrets = memorySecrets({
                "m.cross_signing.master": toStandard(USR_MSK),
                "m.cross_signing.self_signing": toStandard(SELF_SIGNING),
                "m.cross_signing.user_signing": toStandard(USR_USK),
            });
            const {identity, crypto, storage} = await aliceIdentity([SELF_SIGNING, USR_ROT_2], {secretFetcher: sourceSecrets});
            const sourceService = new CygnusService({
                storage, hsApi: {}, secretFetcher: sourceSecrets,
                userId: "@alice:chat.example.org", deviceId: "HYDROGEN", subtleCrypto: webcrypto.subtle,
            });
            sourceService._crypto = crypto;
            sourceService._isSupported = true;
            sourceService.identity.set(identity);
            const serverB = crypto.verifyChain([SERVER_B_GENESIS]).principal;
            const destinationSecrets = memorySecrets();
            let destinationService;
            const {api: destination} = assistedApi(crypto, () => destinationService.identity.get());
            destinationService = new CygnusService({
                storage: memoryStorage(),
                hsApi: destination,
                secretFetcher: destinationSecrets,
                userId: "@alice:second.example.net",
                deviceId: "DESTINATION",
                subtleCrypto: webcrypto.subtle,
            });
            destinationService._crypto = crypto;
            destinationService._isSupported = true;
            destination.queryKeys = () => request({
                master_keys: {[destinationService._userId]: {keys: {master: crypto.publicKey(USR_MSK)}}},
                self_signing_keys: {[destinationService._userId]: {keys: {self_signing: crypto.publicKey(SELF_SIGNING)}}},
                user_signing_keys: {[destinationService._userId]: {keys: {user_signing: crypto.publicKey(USR_USK)}}},
            });
            let imports = 0;
            destination.cygnusImportPrincipal = links => {
                imports += 1;
                return request({principal: USER_U, links});
            };

            const passphrase = "correct horse battery staple";
            const encryptedBundle = await sourceService.prepareMoveHandoff({
                custodian: serverB,
                displayUserId: "@alice:second.example.net",
                passphrase,
            });
            // leave the state a restart between completeMove and its cleanup produces
            const clearPendingRevocationImport = CygnusIdentity.prototype.clearPendingRevocationImport;
            let failCleanup = true;
            CygnusIdentity.prototype.clearPendingRevocationImport = async function () {
                if (failCleanup) {
                    failCleanup = false;
                    throw new Error("temporary cleanup failure");
                }
                return clearPendingRevocationImport.call(this);
            };
            try {
                await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                    sourceService, custodian: serverB,
                }), /temporary cleanup failure/);
            } finally {
                CygnusIdentity.prototype.clearPendingRevocationImport = clearPendingRevocationImport;
            }
            const imported = destinationService.identity.get();
            assert.equal(imported.pendingMove, undefined);
            assert.equal(imported.pendingRevocationImport, "HYDROGEN");
            assert.equal(imports, 1);
            const rotationKey = destinationSecrets.secrets.get(ROTATION_KEY_SECRET);

            // another bundle for the same principal must not overwrite the secret or erase the marker
            imported._record = {...imported._record, pendingRevocationImport: "OTHER"};
            await assert.rejects(destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                sourceService, custodian: serverB,
            }), /does not match this move bundle/);
            assert.equal(destinationSecrets.secrets.get(ROTATION_KEY_SECRET), rotationKey);
            assert.equal(imported.pendingRevocationImport, "OTHER");
            assert.equal(imports, 1);

            imported._record = {...imported._record, pendingRevocationImport: "HYDROGEN"};
            await destinationService.importMoveHandoff(encryptedBundle, passphrase, {
                sourceService, custodian: serverB,
            });
            // the completed chain is not imported a second time
            assert.equal(imports, 1);
            assert.equal(destinationService.identity.get().pendingRevocationImport, undefined);
            assert.equal(destinationService.identity.get().deviceCertificate.device_id, "DESTINATION");
        },
        "join drafts carry via only when given": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api} = assistedApi(crypto, identity);
            const bodies = [];
            const draft = api.cygnusEventDraft;
            api.cygnusEventDraft = body => { bodies.push(body); return draft(body); };
            const rooms = new CygnusRooms({identity, signer: new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => `t${bodies.length}`})});
            await rooms.joinRoom(ROOM_ID, {via: ["second.example.net"]});
            await rooms.joinRoom("!other", {});
            assert.deepEqual(bodies[0].via, ["second.example.net"]);
            assert.equal("via" in bodies[1], false);
        },
        "service sends state and other-principal membership events as device-signed drafts": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, sent, drafts} = assistedApi(crypto, identity);
            api.cygnusLookupPrincipal = () => request({principal: USER_U});
            const service = new CygnusService({
                storage, hsApi: api, userId: "@alice:chat.example.org", deviceId: "HYDROGEN",
            });
            service._crypto = crypto;
            service._isSupported = true;
            service.identity.set(identity);
            await service.sendStateEvent(ROOM_ID, "m.room.topic", {topic: "Lobby"});
            // Room maps a kick to leave before it reaches the signer.
            await service.sendMembershipEvent(ROOM_ID, USER_U, "leave", "spam");
            assert.deepEqual(sent.map(e => e.type), ["m.room.topic", "m.room.member"]);
            assert.equal(drafts[0].state_key, "");
            assert.deepEqual(sent[0].content, {topic: "Lobby"});
            assert.equal(drafts[1].state_key, USER_U);
            // "kick" is not a membership: it is a leave event sent by someone else
            assert.deepEqual(sent[1].content, {membership: "leave", reason: "spam"});
        },
        "identical state sends get distinct default transaction IDs": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api} = assistedApi(crypto, identity);
            const txnIds = [];
            const sendSigned = api.cygnusSendSigned;
            api.cygnusSendSigned = (txnId, event, options) => {
                txnIds.push(txnId);
                return sendSigned(txnId, event, options);
            };
            const service = new CygnusService({
                storage, hsApi: api, userId: "@alice:chat.example.org", deviceId: "HYDROGEN",
            });
            service._crypto = crypto;
            service._isSupported = true;
            service.identity.set(identity);
            await service.sendStateEvent(ROOM_ID, "m.room.topic", {topic: "Lobby"});
            await service.sendStateEvent(ROOM_ID, "m.room.topic", {topic: "Lobby"});
            assert.equal(txnIds.length, 2);
            assert.notEqual(txnIds[0], txnIds[1]);
        },
        "a state-event retry resends the same signed event": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, drafts} = assistedApi(crypto, identity);
            const sendSigned = api.cygnusSendSigned;
            let fail = true;
            api.cygnusSendSigned = (...args) => {
                if (fail) {
                    fail = false;
                    return request(new Error("offline"));
                }
                return sendSigned(...args);
            };
            const service = new CygnusService({
                storage, hsApi: api, userId: "@alice:chat.example.org", deviceId: "HYDROGEN",
            });
            service._crypto = crypto;
            service._isSupported = true;
            service.identity.set(identity);
            await assert.rejects(service.sendStateEvent(ROOM_ID, "m.room.topic", {topic: "Lobby"}, "", undefined, "stable-retry"), /offline/);
            await service.sendStateEvent(ROOM_ID, "m.room.topic", {topic: "Lobby"}, "", undefined, "stable-retry");
            // the retry reused the stored signed event rather than drafting a second one
            assert.equal(drafts.length, 1);
        },
        "Room normalises kick to leave and returns event IDs on both paths": async assert => {
            const makeRoom = (roomVersion, cygnus) => {
                const room = Object.create(Room.prototype);
                room._roomId = ROOM_ID;
                room._summary = {data: {roomVersion}};
                room._getCygnus = () => cygnus;
                room._platform = {logger: {wrapOrRun: async (log, name, fn) => fn(log)}};
                return room;
            };
            const plainCalls = [];
            const plain = makeRoom(undefined);
            plain._hsApi = {
                sendState: (roomId, type, stateKey, content) => {
                    plainCalls.push({roomId, type, stateKey, content});
                    return request({event_id: "$plain"});
                },
                invite: (roomId, userId, reason) => {
                    plainCalls.push({roomId, userId, reason});
                    return request({});
                },
            };
            assert.equal(await plain.kickUser("@bob:hs.tld", "spam"), "$plain");
            assert.deepEqual(plainCalls[0].content, {membership: "leave", reason: "spam"});
            assert.equal(await plain.banUser("@bob:hs.tld", "spam"), "$plain");
            assert.deepEqual(plainCalls[1].content, {membership: "ban", reason: "spam"});
            await plain.inviteUser("@bob:hs.tld", "hello");
            assert.equal(plainCalls[2].userId, "@bob:hs.tld");

            const cygnusCalls = [];
            const cygnus = {
                lookupPrincipal: async () => USER_U,
                sendMembershipEvent: async (roomId, principal, membership, reason) => {
                    cygnusCalls.push({roomId, principal, membership, reason});
                    return "$cygnus";
                },
            };
            const cygnusRoom = makeRoom(CYGNUS_ROOM_VERSION, cygnus);
            cygnusRoom._hsApi = {};
            assert.equal(await cygnusRoom.kickUser(USER_U, "spam"), "$cygnus");
            assert.deepEqual(cygnusCalls[0], {roomId: ROOM_ID, principal: USER_U, membership: "leave", reason: "spam"});
            assert.equal(await cygnusRoom.banUser(USER_U, "spam"), "$cygnus");
            assert.equal(cygnusCalls[1].membership, "ban");
            await cygnusRoom.inviteUser("@alice:chat.example.org", "hello");
            assert.equal(cygnusCalls[2].principal, USER_U);
            assert.equal(cygnusCalls[2].membership, "invite");
        },
        "member tiles expose the principal behind a Cygnus display name": async assert => {
            const principal = "@Cl5rPGgj2s7JHMwFxSEOHfFYM_K0PDpnhXEMYwMgQuo";
            const tile = member => new MemberTileViewModel({member, mediaRepository: {}});
            assert.equal(tile({userId: principal, name: "@alice:hs.tld"}).principalTitle, principal);
            // no name learned yet: the principal is already what is shown
            assert.equal(tile({userId: principal, name: principal}).principalTitle, undefined);
            // plain Matrix members need no extra hover text
            assert.equal(tile({userId: "@bob:hs.tld", name: "Bob"}).principalTitle, undefined);
        },
        "member details gate kick and ban by level and current membership": async assert => {
            const alice = "@alice:hs.tld";
            const bob = "@bob:hs.tld";
            const powerLevels = new PowerLevels({
                powerLevelEvent: {content: {users: {[alice]: 50, [bob]: 25}}},
                ownUserId: alice,
                membership: "join",
            });
            // Bypass the constructor; only the getters under test need these fields.
            const viewModelFor = (member, ownUserIds = [alice]) => {
                const vm = Object.create(MemberDetailsViewModel.prototype);
                vm._member = member;
                vm._powerLevelsObservable = {get: () => powerLevels};
                vm._room = {ownUserIds};
                return vm;
            };
            const member = (userId, membership) => ({userId, membership});

            const present = viewModelFor(member(bob, "join"));
            assert.equal(present.canKick, true);
            assert.equal(present.canBan, true);

            // A leave can still be preemptively banned, but not kicked.
            const left = viewModelFor(member(bob, "leave"));
            assert.equal(left.canKick, false);
            assert.equal(left.canBan, true);

            // A banned member cannot be kicked (that would unban) or re-banned.
            const banned = viewModelFor(member(bob, "ban"));
            assert.equal(banned.canKick, false);
            assert.equal(banned.canBan, false);

            // Own membership, and peers at the same level, offer neither action.
            assert.equal(viewModelFor(member(alice, "join")).canKick, false);
            assert.equal(viewModelFor(member(alice, "join")).canBan, false);
            const peer = new PowerLevels({
                powerLevelEvent: {content: {users: {[alice]: 50, [bob]: 50}}},
                ownUserId: alice,
                membership: "join",
            });
            const equalLevel = viewModelFor(member(bob, "join"));
            equalLevel._powerLevelsObservable = {get: () => peer};
            assert.equal(equalLevel.canKick, false);
            assert.equal(equalLevel.canBan, false);
        },
        "kick and ban need a confirmation; cancel sends nothing and failures stay visible": async assert => {
            const alice = "@alice:hs.tld";
            const bob = "@bob:hs.tld";
            const powerLevels = new PowerLevels({
                powerLevelEvent: {content: {users: {[alice]: 50, [bob]: 25}}},
                ownUserId: alice,
                membership: "join",
            });
            const calls = [];
            let failNext = false;
            const room = {
                ownUserIds: [alice],
                kickUser: async (userId, reason) => {
                    calls.push(["kick", userId, reason]);
                    if (failNext) { failNext = false; throw new Error("refusing to sign"); }
                },
                banUser: async (userId, reason) => { calls.push(["ban", userId, reason]); },
            };
            const vm = Object.create(MemberDetailsViewModel.prototype);
            vm._member = {userId: bob, membership: "join"};
            vm._powerLevelsObservable = {get: () => powerLevels};
            vm._room = room;
            vm._options = {platform: {logger: {run: (_, fn) => fn({})}}, emitChange: () => {}};

            // starting an action sends nothing; cancelling leaves nothing sent
            vm.beginKick();
            assert.equal(vm.pendingAction, "kick");
            assert.equal(calls.length, 0);
            vm.cancelAction();
            assert.equal(vm.pendingAction, undefined);
            await vm.confirmAction("ignored");
            assert.equal(calls.length, 0);

            // a failure keeps the confirmation open with the error, and can be retried
            failNext = true;
            vm.beginKick();
            await vm.confirmAction("  spam  ");
            assert.equal(vm.pendingAction, "kick");
            assert.equal(vm.actionError, "refusing to sign");
            assert.equal(vm.actionBusy, false);
            await vm.confirmAction("spam");
            assert.equal(vm.pendingAction, undefined);
            assert.equal(vm.actionError, undefined);
            assert.deepEqual(calls, [["kick", bob, "spam"], ["kick", bob, "spam"]]);

            // an empty reason is omitted; ban goes through the same flow
            vm.beginBan();
            await vm.confirmAction("   ");
            assert.deepEqual(calls[2], ["ban", bob, undefined]);

            // actions that are not allowed cannot be started
            vm._member = {userId: bob, membership: "ban"};
            vm.beginKick();
            vm.beginBan();
            assert.equal(vm.pendingAction, undefined);
        },
        "creating an identity backs up the rotation key only after the custodian accepts": async assert => {
            const secrets = memorySecrets();
            const {calls} = await aliceIdentity([], {secretFetcher: secrets});
            assert(calls.created);
            assert.equal(secrets.secrets.get(ROTATION_KEY_SECRET), toStandard(USR_ROT_1));
            const failing = memorySecrets({[ROTATION_KEY_SECRET]: "other device's key"});
            const crypto = await loadedCrypto([USR_ROT_1]);
            const {api} = custodianApi(crypto, {cygnusCreatePrincipal: () => request(new Error("M_FORBIDDEN"))});
            await assert.rejects(CygnusIdentity.create({
                storage: memoryStorage(), hsApi: api, crypto, secretFetcher: failing,
                masterSeed: USR_MSK, selfSigningSeed: SELF_SIGNING,
                deviceId: "HYDROGEN", displayUserId: "@alice:chat.example.org", custodians: CUSTODIANS,
            }));
            assert.equal(failing.secrets.get(ROTATION_KEY_SECRET), "other device's key");
        },
        "retrying create resumes the missing rotation-key backup without minting a principal": async assert => {
            const {identity, storage} = await aliceIdentity();
            const secrets = memorySecrets();
            const service = new CygnusService({
                storage, hsApi: {}, userId: "@alice:chat.example.org", deviceId: "HYDROGEN",
                secretFetcher: secrets,
            });
            service._isSupported = true;
            service.identity.set(identity);
            identity.setSecretFetcher(secrets);
            service.load = async () => {};
            const resumed = await service.createIdentity();
            assert.equal(resumed.principal, identity.principal);
            assert.equal(secrets.secrets.get(ROTATION_KEY_SECRET), toStandard(USR_ROT_1));
        },
        "rotation stores the next key in secret storage before submitting the link": async assert => {
            const secrets = memorySecrets();
            const {identity} = await aliceIdentity([SELF_SIGNING, USR_ROT_2], {secretFetcher: secrets});
            let storedAtImport;
            identity._hsApi = {cygnusImportPrincipal: () => {
                storedAtImport = secrets.secrets.get(ROTATION_KEY_SECRET);
                return request({});
            }};
            await identity.rotate();
            assert.equal(storedAtImport, toStandard(USR_ROT_2));
            assert.equal(identity.height, 1);
        },
        "rotation refuses when secret storage holds another device's key": async assert => {
            const secrets = memorySecrets();
            const {identity, calls} = await aliceIdentity([SELF_SIGNING, USR_ROT_2], {secretFetcher: secrets});
            secrets.secrets.set(ROTATION_KEY_SECRET, toStandard(USR_ROT_2));
            await assert.rejects(identity.rotate());
            assert.equal(calls.imports.length, 0);
            assert.equal(identity.hasPendingRotation, false);
        },
        "rotation backs up a key that was never in secret storage": async assert => {
            const {identity} = await aliceIdentity([SELF_SIGNING, USR_ROT_2]);
            const secrets = memorySecrets();
            identity._secretFetcher = secrets;
            await identity.rotate();
            assert.deepEqual(secrets.writes, [ROTATION_KEY_SECRET, ROTATION_KEY_SECRET]);
            assert.equal(secrets.secrets.get(ROTATION_KEY_SECRET), toStandard(USR_ROT_2));
        },
        "revoking a device publishes it with a chain advancement": async assert => {
            const {identity, calls} = await aliceIdentity([SELF_SIGNING, USR_ROT_2]);
            identity._hsApi = {cygnusImportPrincipal: (links, revoked) => {
                calls.imports.push({links, revoked});
                return request({});
            }};
            const service = new CygnusService({storage: identity._storage, hsApi: {}, userId: "@alice:chat.example.org", deviceId: "HYDROGEN"});
            service._isSupported = true;
            service.identity.set(identity);
            await assert.rejects(service.revokeDevice("HYDROGEN"));
            await service.revokeDevice("LAPTOP");
            assert.deepEqual(calls.imports[0].revoked, ["LAPTOP"]);
            assert.equal(identity.height, 1);
        },
        "overlapping sends with one transaction ID sign and submit once": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, sent, drafts} = assistedApi(crypto, identity);
            const request = {roomId: ROOM_ID, type: "m.room.topic", stateKey: "", content: {topic: "Lobby"}};
            const first = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "same"});
            const second = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "same"});
            const [a, b] = await Promise.all([
                first.send(request, {txnId: "same"}),
                second.send(request, {txnId: "same"}),
            ]);
            assert.equal(drafts.length, 1);
            assert.equal(sent.length, 1);
            assert.equal(a.eventId, b.eventId);
        },
        "different transaction IDs are serialized through confirmation": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api} = assistedApi(crypto, identity);
            let releaseFirst;
            const firstDraftGate = new Promise(resolve => releaseFirst = resolve);
            let markFirstDraft;
            const firstDraftStarted = new Promise(resolve => markFirstDraft = resolve);
            let draftCount = 0;
            const draft = api.cygnusEventDraft;
            api.cygnusEventDraft = body => {
                draftCount += 1;
                if (draftCount === 1) {
                    markFirstDraft();
                    return {
                        response: async () => {
                            await firstDraftGate;
                            return draft(body).response();
                        },
                    };
                }
                return draft(body);
            };
            const signer = new CygnusEventSigner({
                identity, crypto, hsApi: api, storage, createTxnId: () => `t${draftCount}`,
            });
            const first = signer.send({roomId: ROOM_ID, type: "m.room.message", content: {body: "a"}},
                {txnId: "first"});
            const second = signer.send({roomId: ROOM_ID, type: "m.room.message", content: {body: "b"}},
                {txnId: "second"});
            await firstDraftStarted;
            await new Promise(resolve => setTimeout(resolve, 0));
            // the second send cannot draft until the first confirms its floor
            assert.equal(draftCount, 1);
            releaseFirst();
            const [a, b] = await Promise.all([first, second]);
            assert.equal(draftCount, 2);
            assert.notEqual(a.eventId, b.eventId);
        },
        "refuses a draft citing an older epoch than the one observed": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const epoch = (eventId, height) => ({event_id: eventId, type: "m.room.user_epoch", state_key: USER_U, content: {height}});
            storage.observe(ROOM_ID, epoch("$old", 0), {current: false});
            storage.observe(ROOM_ID, epoch("$new", 1));
            let authEvents;
            const {api} = assistedApi(crypto, identity, {draft: (req, prevEvents) => draftFor(crypto, identity, req, {prevEvents, authEvents})});
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => `t-${authEvents[0]}`});
            const send = cited => {
                authEvents = cited;
                return signer.send({roomId: ROOM_ID, type: "m.room.message", content: {body: "hi"}});
            };
            await assert.rejects(send(["$old"]));
            // the homeserver is usually ahead of /sync: an epoch not seen yet is accepted
            await send(["$unseen"]);
            await send(["$new"]);
        },
        "honours a device floor stored under the room ID alone": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            storage.values.set(FLOORS_SESSION_KEY, {[ROOM_ID]: "$floor"});
            const {api} = assistedApi(crypto, identity, {extendTip: false});
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "t1"});
            await assert.rejects(signer.send({roomId: ROOM_ID, type: "m.room.message", content: {body: "hi"}}));
        },
        "signs and submits an assisted-mode draft, then holds the device floor": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, sent} = assistedApi(crypto, identity, {extendTip: false});
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "t1"});
            const content = {msgtype: "m.text", body: "hello"};
            const {eventId} = await signer.send({roomId: ROOM_ID, type: "m.room.message", content});
            assert.equal(sent.length, 1);
            assert.equal(eventId, crypto.eventId(sent[0]).eventId);
            assert.equal(storage.values.get(FLOORS_SESSION_KEY)[JSON.stringify([USER_U, "HYDROGEN", ROOM_ID])], eventId);
            // the next draft omits the floor from prev_events, so it must be refused
            await assert.rejects(signer.send({roomId: ROOM_ID, type: "m.room.message", content}));
            assert.equal(sent.length, 1);
        },
        "a retry after a lost response resends the same signed event": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, sent} = assistedApi(crypto, identity);
            let drafts = 0;
            const draft = api.cygnusEventDraft;
            api.cygnusEventDraft = body => { drafts += 1; return draft(body); };
            const sendSigned = api.cygnusSendSigned;
            const txnIds = [];
            let lose = true;
            api.cygnusSendSigned = (txnId, event) => {
                txnIds.push(txnId);
                const result = sendSigned(txnId, event);
                if (lose) {
                    lose = false;
                    // the homeserver accepted it, but the response never arrived
                    return request(new ConnectionError("lost"));
                }
                return result;
            };
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "unused"});
            const req = {roomId: ROOM_ID, type: "m.room.message", content: {msgtype: "m.text", body: "once"}};
            await assert.rejects(signer.send(req, {txnId: "pending-1"}));
            assert(storage.values.has(signedEventKey("pending-1")));
            const {eventId} = await signer.send(req, {txnId: "pending-1"});
            assert.equal(drafts, 1);
            assert.deepEqual(txnIds, ["pending-1", "pending-1"]);
            assert.equal(anotherJson(sent[0]), anotherJson(sent[1]));
            assert.equal(eventId, crypto.eventId(sent[0]).eventId);
            assert.equal(storage.values.has(signedEventKey("pending-1")), false);
        },
        "a definite rejection drops the signed event so the retry drafts afresh": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api} = assistedApi(crypto, identity);
            let drafts = 0;
            const draft = api.cygnusEventDraft;
            api.cygnusEventDraft = body => { drafts += 1; return draft(body); };
            const sendSigned = api.cygnusSendSigned;
            let reject = true;
            api.cygnusSendSigned = (txnId, event) => {
                if (reject) {
                    reject = false;
                    return request(new HomeServerError("PUT", "/send_signed", {errcode: "M_FORBIDDEN"}, 403));
                }
                return sendSigned(txnId, event);
            };
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "unused"});
            const req = {roomId: ROOM_ID, type: "m.room.message", content: {msgtype: "m.text", body: "again"}};
            await assert.rejects(signer.send(req, {txnId: "pending-2"}));
            assert.equal(storage.values.has(signedEventKey("pending-2")), false);
            await signer.send(req, {txnId: "pending-2"});
            assert.equal(drafts, 2);
        },
        "a rejected pending transaction unblocks a new room send": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api} = assistedApi(crypto, identity);
            const sendSigned = api.cygnusSendSigned;
            let attempt = 0;
            api.cygnusSendSigned = (txnId, event, options) => {
                attempt += 1;
                if (attempt === 1) {
                    return request(new ConnectionError("temporary failure"));
                }
                if (attempt === 2) {
                    return request(new HomeServerError("PUT", "/send_signed", {errcode: "M_FORBIDDEN"}, 403));
                }
                return sendSigned(txnId, event, options);
            };
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => "unused"});
            const requestX = {roomId: ROOM_ID, type: "m.room.message", content: {body: "X"}};
            await assert.rejects(signer.send(requestX, {txnId: "X"}), /temporary failure/);
            await assert.rejects(signer.send(requestX, {txnId: "X"}));
            const result = await signer.send({
                roomId: ROOM_ID, type: "m.room.message", content: {body: "Y"},
            }, {txnId: "Y"});
            assert.equal(typeof result.eventId, "string");
            assert.equal(attempt, 3);
        },
        "rejects drafts that differ from the request": async assert => {
            const {identity, crypto} = await aliceIdentity();
            const req = {roomId: ROOM_ID, type: "m.room.message", content: {msgtype: "m.text", body: "hi"}};
            const deps = {identity, crypto};
            assert.equal(checkDraft(draftFor(crypto, identity, req), req, deps), undefined);
            const swapped = draftFor(crypto, identity, {...req, content: {msgtype: "m.text", body: "bye"}});
            assert(checkDraft(swapped, req, deps).includes("content"));
            const badHash = {...draftFor(crypto, identity, req), hashes: {sha256: "AAAA"}};
            assert(checkDraft(badHash, req, deps).includes("hash"));
            const otherRoom = draftFor(crypto, identity, {...req, roomId: "!other"});
            assert(checkDraft(otherRoom, req, deps).includes("room"));
            const presigned = {...draftFor(crypto, identity, req), signatures: {}};
            assert(checkDraft(presigned, req, deps).includes("signatures"));
            assert(checkDraft(draftFor(crypto, identity, req), req, {...deps, floor: "$floor"}).includes("floor"));
        },
        "creates a room: create, join and join rule, with the custodian's chain checked": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, sent} = assistedApi(crypto, identity, {draft: (req, prevEvents) => {
                const draft = draftFor(crypto, identity, req, {prevEvents});
                if (req.type === "m.room.create") {
                    draft.content = {...req.content, creator_links: {...req.content.creator_links, server: SERVER_A_LINKS}};
                    draft.hashes = {sha256: crypto.contentHash(draft).contentHash};
                }
                return draft;
            }});
            let txn = 0;
            const signer = new CygnusEventSigner({identity, crypto, hsApi: api, storage, createTxnId: () => `t${txn++}`});
            const roomId = await new CygnusRooms({identity, signer}).createRoom({name: "Lobby"});
            assert.deepEqual(sent.map(e => e.type), ["m.room.create", "m.room.member", "m.room.join_rules", "m.room.name"]);
            const create = sent[0];
            assert.equal(create.content.room_version, CYGNUS_ROOM_VERSION);
            assert.deepEqual(create.content.creator_links.user, identity.links);
            assert.equal(roomId, `!${crypto.eventId(create).eventId.slice(1)}`);
            assert.equal(sent[1].state_key, identity.principal);
            assert.deepEqual(sent[1].content, {membership: "join", custodian: SERVER_A});
            assert.equal(sent[1].room_id, roomId);
        },
        "confirmed setup steps are reused when setup resumes": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, drafts} = assistedApi(crypto, identity, {
                draft: (req, prevEvents) => {
                    const draft = draftFor(crypto, identity, req, {prevEvents});
                    if (req.type === "m.room.create") {
                        draft.content = {...req.content,
                            creator_links: {...req.content.creator_links, server: SERVER_A_LINKS}};
                        draft.hashes = {sha256: crypto.contentHash(draft).contentHash};
                    }
                    return draft;
                },
            });
            let failName = true;
            const draft = api.cygnusEventDraft;
            api.cygnusEventDraft = body => {
                if (body.type === "m.room.name" && failName) {
                    failName = false;
                    return request(new Error("name failed"));
                }
                return draft(body);
            };
            let counter = 0;
            const signer = new CygnusEventSigner({
                identity, crypto, hsApi: api, storage, createTxnId: () => `t${counter++}`,
            });
            const rooms = new CygnusRooms({identity, signer});
            let error;
            try {
                await rooms.createRoom({name: "Lobby"});
            } catch (err) {
                error = err;
            }
            assert.ok(error?.roomId);
            const before = drafts.length;
            await rooms.finishRoom(error.roomId, error.roomSetup);
            // the join and join rule were already confirmed, so only the failed name is drafted again
            assert.deepEqual(drafts.slice(before).map(body => body.type), ["m.room.name"]);
        },
        "leaving after rejoining uses a fresh transaction ID": async assert => {
            const {identity, crypto, storage} = await aliceIdentity();
            const {api, sent} = assistedApi(crypto, identity);
            let counter = 0;
            const signer = new CygnusEventSigner({
                identity, crypto, hsApi: api, storage, createTxnId: () => `t${counter++}`,
            });
            const txnIds = [];
            const send = signer.send.bind(signer);
            signer.send = (request, options = {}) => {
                txnIds.push(options.txnId);
                return send(request, options);
            };
            const rooms = new CygnusRooms({identity, signer});
            await rooms.joinRoom(ROOM_ID);
            const firstLeave = await rooms.leaveRoom(ROOM_ID);
            const firstLeaveTxn = txnIds[txnIds.length - 1];
            const sentAfterLeave = sent.length;
            // retrying the same leave reuses its confirmed result
            const retriedLeave = await rooms.leaveRoom(ROOM_ID);
            assert.equal(txnIds[txnIds.length - 1], firstLeaveTxn);
            assert.equal(retriedLeave.eventId, firstLeave.eventId);
            assert.equal(sent.length, sentAfterLeave);
            // a successful rejoin clears the leave, so the next leave gets a new transaction ID
            await rooms.joinRoom(ROOM_ID);
            await rooms.leaveRoom(ROOM_ID);
            assert.notEqual(txnIds[txnIds.length - 1], firstLeaveTxn);
        },
        "a failed room setup exposes the room so it can be finished without another room": async assert => {
            const sent = [];
            let failJoinRules = true;
            const signer = {
                send: async req => {
                    sent.push(req);
                    if (req.type === "m.room.join_rules" && failJoinRules) {
                        failJoinRules = false;
                        throw new Error("setup failed");
                    }
                    return {eventId: `$${sent.length}`, event: {}};
                },
            };
            const rooms = new CygnusRooms({identity: {links: ["L"]}, signer});
            let error;
            try {
                await rooms.createRoom({name: "Lobby"});
            } catch (err) {
                error = err;
            }
            assert.ok(error);
            assert.equal(error.roomId, "!1");
            assert.deepEqual(error.roomSetup, {name: "Lobby", topic: undefined, isPublic: false});
            const before = sent.map(e => e.type);
            assert.deepEqual(before, ["m.room.create", "m.room.member", "m.room.join_rules"]);

            await rooms.finishRoom(error.roomId, error.roomSetup);
            assert.deepEqual(sent.slice(before.length).map(e => e.type),
                ["m.room.member", "m.room.join_rules", "m.room.name"]);
            assert.ok(sent.slice(before.length).every(e => e.roomId === "!1"));
        },
        "refuses a create draft whose server chain is not the custodian's": async assert => {
            const {identity, crypto} = await aliceIdentity();
            const req = {type: "m.room.create", stateKey: "", content: {room_version: CYGNUS_ROOM_VERSION, creator_links: {user: identity.links}}};
            const withServer = server => {
                const draft = draftFor(crypto, identity, req);
                draft.content = {...req.content, creator_links: {...req.content.creator_links, server}};
                draft.hashes = {sha256: crypto.contentHash(draft).contentHash};
                return draft;
            };
            const deps = {identity, crypto};
            assert.equal(checkDraft(withServer(SERVER_A_LINKS), req, deps), undefined);
            assert(checkDraft(withServer([SERVER_B_GENESIS]), req, deps).includes("custodian"));
            assert(checkDraft(withServer([SERVER_A_LINKS[1]]), req, deps).includes("verify"));
        },
    };
}
