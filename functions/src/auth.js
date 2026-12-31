/**
 * Bearer-token authentication for routes that need to know who is calling.
 *
 * The rest of this API is open: every route on the Express app is reachable by
 * anyone who knows the URL, and the released apps send no token at all. That is
 * a real problem, but it is not one this middleware can fix by being applied
 * globally -- doing so would 401 every client already in the field. So it is
 * mounted only on the payment routes, which are new and whose clients can be
 * built to send a token from their first release.
 *
 * Anything that moves money must be behind this. A caller's identity may never
 * be taken from the request body, because a body is whatever the sender typed.
 */

const admin = require("firebase-admin");
const functions = require("firebase-functions");

module.exports.requireAuth = requireAuth;
module.exports.requireGroupAdmin = requireGroupAdmin;
module.exports.isGroupAdmin = isGroupAdmin;
module.exports.isAdminOf = isAdminOf;
module.exports.adminIdsFor = adminIdsFor;

const GROUPS = "groups-v2";
const USERS = "approvedNumbers";

/**
 * Verifies the `Authorization: Bearer <idToken>` header and hangs the decoded
 * token on `req.auth`. Rejects with 401 rather than continuing anonymously.
 */
async function requireAuth(req, res, next) {
    const header = req.get("Authorization") || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        res.status(401).json({ error: "Sign in to continue." });
        return;
    }

    try {
        const decoded = await admin.auth().verifyIdToken(match[1]);
        req.auth = decoded;
        req.userId = decoded.uid;
        next();
    } catch (e) {
        // Expired tokens are ordinary -- the app refreshes and retries -- so this
        // is logged at info rather than as an error worth waking anyone for.
        functions.logger.info("Rejected a request with an unusable token", {
            reason: String(e?.message || e),
            url: req.originalUrl,
        });
        res.status(401).json({ error: "Your session has expired. Please sign in again." });
    }
}

/**
 * Every id this user could be filed under in a group's admin map.
 *
 * Admins were keyed by phone number and by email before firebase ids were
 * written, and both spellings are still on record, so a lookup has to try all
 * three. The app's User model answers the same question the same way.
 */
async function adminIdsFor(firebaseId) {
    const snapshot = await admin.database().ref(USERS).child(firebaseId).get();
    const user = snapshot.val() || {};
    return [firebaseId, user.phoneNumber, user.email].filter(
        (id) => typeof id === "string" && id.length > 0,
    );
}

/** Whether [firebaseId] administers [groupId], under any of their ids. */
async function isGroupAdmin(firebaseId, groupId) {
    if (!firebaseId || !groupId) return false;
    const snapshot = await admin.database().ref(GROUPS).child(groupId).child("admins").get();
    return matchesAdmins(await adminIdsFor(firebaseId), snapshot.val());
}

/**
 * The same question against a group record already in hand, so a caller that
 * has loaded the group doesn't read it again -- which matters in a loop over
 * every player in a match.
 *
 * Note this is not ladder_matches.js's own `isAdmin`, which compares the admin
 * map against a single raw id. An admin filed under their phone number or email
 * -- and plenty are, from before firebase ids were written -- is invisible to
 * that one. Anything that decides what a person may *not* do has to use this.
 */
async function isAdminOf(firebaseId, group) {
    if (!firebaseId || group == null) return false;
    return matchesAdmins(await adminIdsFor(firebaseId), group.admins);
}

/** Whether any of [ids] appears in a group's admin map. */
function matchesAdmins(ids, admins) {
    return Object.values(admins || {}).some((entry) => ids.includes(entry));
}

/**
 * Middleware for routes only a group's admins may call -- setting a season's
 * price, opening a payout account, issuing a refund.
 *
 * Runs after [requireAuth] and reads the group id from the body, which is safe
 * because the membership question is asked of the *verified* caller.
 */
function requireGroupAdmin(req, res, next) {
    const groupId = req.body?.groupId;
    if (!groupId) {
        res.status(400).json({ error: "groupId is required." });
        return;
    }
    isGroupAdmin(req.userId, groupId)
        .then((allowed) => {
            if (!allowed) {
                res.status(403).json({ error: "Only a group admin can do that." });
                return;
            }
            next();
        })
        .catch((e) => {
            functions.logger.error("Admin check failed", { error: String(e?.message || e) });
            res.status(500).json({ error: "Something went wrong. Please try again." });
        });
}
